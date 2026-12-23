const mockMkdirSync = jest.fn();
const mockReadFileSync = jest.fn();
const mockWriteFileSync = jest.fn();
const mockUnlinkSync = jest.fn();
const mockRenameSync = jest.fn();
const mockReaddirSync = jest.fn(() => []);
const mockStatSync = jest.fn();
jest.mock('node:fs', () => ({
  readdirSync: (...args) => mockReaddirSync(...args),
  statSync: (...args) => mockStatSync(...args),
  mkdirSync: (...args) => mockMkdirSync(...args),
  readFileSync: (...args) => mockReadFileSync(...args),
  writeFileSync: (...args) => mockWriteFileSync(...args),
  unlinkSync: (...args) => mockUnlinkSync(...args),
  renameSync: (...args) => mockRenameSync(...args),
}));

const {
  createColibriService,
  createMemoryStorage,
  MEMORY_CACHE_MAX_BYTES,
  serializeError,
  STALE_TMP_MS,
} = require('./colibri-worker');

const STORAGE_DIR = '/tmp/freedom-test-userdata/colibri';
const CONFIG = { chainId: 1, proverUrl: 'https://test-prover.example', zkProof: true };

function fakeRuntime() {
  const instances = [];
  const VerifiedOnly = Symbol('VerifiedOnly');
  class FakeColibri {
    constructor(config) {
      this.config = config;
      this.destroy = jest.fn();
      this.request = jest.fn().mockResolvedValue('0x2a');
      instances.push(this);
    }
  }
  FakeColibri.register_storage = jest.fn(() => Promise.resolve());
  let resetListener = null;
  return {
    instances,
    runtime: {
      Colibri: FakeColibri,
      Strategy: { VerifiedOnly },
      setRuntimeResetListener: (listener) => { resetListener = listener; },
    },
    trap: (err) => resetListener(err),
    VerifiedOnly,
  };
}

function setup() {
  const fake = fakeRuntime();
  const posted = [];
  const service = createColibriService({
    runtime: fake.runtime,
    storageDir: STORAGE_DIR,
    post: (message) => posted.push(message),
  });
  return { ...fake, posted, service };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Persistent implementations set by one test must not leak into the next.
  mockRenameSync.mockReset();
  mockStatSync.mockReset();
  mockUnlinkSync.mockReset();
  mockReaddirSync.mockReset().mockReturnValue([]);
});

describe('colibri worker service', () => {
  test('builds each client with the pinned verifier config on first use', async () => {
    const { service, instances, posted, VerifiedOnly } = setup();
    await service.init();
    await service.handle({
      type: 'request', id: 7, clientId: 3, config: CONFIG,
      method: 'eth_getBalance', params: ['0xabc', 'latest'],
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].config).toEqual({
      chainId: 1,
      prover: ['https://test-prover.example'],
      zk_proof: true,
      privacy_mode: 'basic',
      proofStrategy: VerifiedOnly,
      max_latest_age_seconds: 60,
      // No beacon-API fork-schedule refresh (3.2.5): the fork table stays
      // built in. colibri-no-local-proving.test.js shows the real client
      // then asks the prover first and nothing else.
      skip_fork_schedule: true,
    });
    expect(instances[0].request).toHaveBeenCalledWith({
      method: 'eth_getBalance', params: ['0xabc', 'latest'],
    });
    expect(posted).toEqual([{ type: 'result', id: 7, ok: true, result: '0x2a' }]);
  });

  test('reuses a client per id and destroys it on request', async () => {
    const { service, instances } = setup();
    const req = (id) => service.handle({
      type: 'request', id, clientId: 1, config: CONFIG, method: 'eth_blockNumber', params: [],
    });
    await req(1);
    await req(2);
    expect(instances).toHaveLength(1);
    await service.handle({ type: 'destroy', clientId: 1 });
    expect(instances[0].destroy).toHaveBeenCalledTimes(1);
    await req(3);
    expect(instances).toHaveLength(2);
  });

  test('serializes a Colibri error with its code and revert data only', async () => {
    const { service, instances, posted } = setup();
    await service.handle({
      type: 'request', id: 1, clientId: 1, config: CONFIG, method: 'eth_call', params: [],
    });
    const err = Object.assign(new Error('execution reverted'), {
      name: 'ProviderRpcError', code: 3, data: '0xdeadbeef', secret: { nested: true },
    });
    instances[0].request.mockRejectedValueOnce(err);
    await service.handle({
      type: 'request', id: 2, clientId: 1, config: CONFIG, method: 'eth_call', params: [],
    });
    expect(posted[1]).toEqual({
      type: 'result', id: 2, ok: false,
      error: { name: 'ProviderRpcError', message: 'execution reverted', code: 3, data: '0xdeadbeef' },
    });
  });

  test('marks a request the retired WASM instance refused as retryable, and only that', async () => {
    const { service, instances, posted } = setup();
    const ask = (id) => service.handle({
      type: 'request', id, clientId: 1, config: CONFIG, method: 'eth_blockNumber', params: [],
    });
    await ask(1);
    // As upstream wraps it: the refusal from colibri-runtime.js's guard.
    instances[0].request.mockRejectedValueOnce(Object.assign(new Error(
      'Error in rpc call eth_blockNumber[] : ' +
      'Colibri WASM runtime was retired after a trap; refusing execute()'
    ), { name: 'ProviderRpcError', code: -32603 }));
    await ask(2);
    instances[0].request.mockRejectedValueOnce(Object.assign(
      new Error('Error in rpc call eth_getTransactionReceipt[] : memory access out of bounds'),
      { name: 'ProviderRpcError', code: -32603 }
    ));
    await ask(3);
    expect(posted[1]).toMatchObject({ id: 2, ok: false, retry: true });
    expect(posted[2]).toEqual({
      type: 'result', id: 3, ok: false,
      error: {
        name: 'ProviderRpcError', code: -32603,
        message: 'Error in rpc call eth_getTransactionReceipt[] : memory access out of bounds',
      },
    });
  });

  test('answers a liveness ping', async () => {
    const { service, posted } = setup();
    await service.handle({ type: 'ping', id: 11 });
    expect(posted).toEqual([{ type: 'pong', id: 11 }]);
  });

  test('reports a WASM trap so the host can replace the worker', async () => {
    const { service, posted, trap } = setup();
    await service.init();
    trap(new WebAssembly.RuntimeError('memory access out of bounds'));
    expect(posted).toEqual([{ type: 'trap', message: 'memory access out of bounds' }]);
  });

  test('serializeError tolerates non-Error values', () => {
    expect(serializeError('boom')).toEqual({ name: 'Error', message: 'boom' });
    expect(serializeError(undefined)).toEqual({ name: 'Error', message: 'unknown error' });
  });
});

describe('disk storage adapter', () => {
  async function captureStorage() {
    const { service, runtime } = setup();
    await service.init();
    expect(runtime.Colibri.register_storage).toHaveBeenCalledTimes(1);
    return runtime.Colibri.register_storage.mock.calls[0][0];
  }

  test('creates the storage directory the host passed in', async () => {
    await captureStorage();
    expect(mockMkdirSync).toHaveBeenCalledWith(STORAGE_DIR, { recursive: true });
  });

  test('get/set/del route through fs against the colibri subdirectory', async () => {
    const storage = await captureStorage();
    mockReadFileSync.mockReturnValue(Buffer.from([1, 2, 3]));
    expect(storage.get('states_1')).toEqual(Buffer.from([1, 2, 3]));
    expect(mockReadFileSync).toHaveBeenCalledWith(`${STORAGE_DIR}/states_1`);

    storage.set('sync_1_42', new Uint8Array([9, 9]));
    expect(mockWriteFileSync).toHaveBeenCalledTimes(1);
    const [tmp, bytes] = mockWriteFileSync.mock.calls[0];
    expect(bytes).toEqual(new Uint8Array([9, 9]));
    expect(mockRenameSync).toHaveBeenCalledWith(tmp, `${STORAGE_DIR}/sync_1_42`);

    storage.del('states_1');
    expect(mockUnlinkSync).toHaveBeenCalledWith(`${STORAGE_DIR}/states_1`);
  });

  // A retiring worker and its same-chain replacement share these keys (#500
  // R1-M1): the key file itself must never be truncated in place, or the
  // other thread can read it half-written.
  test('set writes a unique temp file in the same directory, then renames it over the key', async () => {
    const storage = await captureStorage();
    storage.set('states_1', Buffer.from([1]));
    storage.set('states_1', Buffer.from([2]));

    const targets = mockWriteFileSync.mock.calls.map(([file]) => file);
    expect(targets).not.toContain(`${STORAGE_DIR}/states_1`);
    expect(new Set(targets).size).toBe(2);
    for (const file of targets) {
      expect(file.startsWith(`${STORAGE_DIR}/.states_1.`)).toBe(true);
      expect(file.endsWith('.tmp')).toBe(true);
    }
    expect(mockRenameSync.mock.calls).toEqual([
      [targets[0], `${STORAGE_DIR}/states_1`],
      [targets[1], `${STORAGE_DIR}/states_1`],
    ]);
    // Write before rename, every time.
    expect(mockWriteFileSync.mock.invocationCallOrder[1])
      .toBeLessThan(mockRenameSync.mock.invocationCallOrder[1]);
  });

  test('set removes its temp file and rethrows when the write or rename fails', async () => {
    const storage = await captureStorage();
    mockRenameSync.mockImplementationOnce(() => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); });
    expect(() => storage.set('states_1', Buffer.from([1]))).toThrow(/EXDEV/);
    const tmp = mockWriteFileSync.mock.calls[0][0];
    expect(mockUnlinkSync).toHaveBeenCalledWith(tmp);

    mockWriteFileSync.mockImplementationOnce(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
    mockUnlinkSync.mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    expect(() => storage.set('states_1', Buffer.from([2]))).toThrow(/ENOSPC/);
  });

  // A worker terminated between the temp write and the rename leaves its
  // uniquely-named temp behind for good (#500 R2-M1).
  test('creating the storage sweeps stale temp files but keeps fresh ones and keys', async () => {
    const now = Date.now();
    mockReaddirSync.mockReturnValueOnce([
      'states_1',
      '.states_1.4242-3-7.tmp',
      '.sync_1_42.4242-3-8.tmp',
      '.states_1.999-1-1.tmp',
      'notes.tmp',
    ]);
    mockStatSync.mockImplementation((file) => ({
      mtimeMs: file.endsWith('-8.tmp') ? now - 1000 : now - STALE_TMP_MS - 1000,
    }));
    await captureStorage();
    expect(mockReaddirSync).toHaveBeenCalledWith(STORAGE_DIR);
    expect(mockUnlinkSync.mock.calls.map(([f]) => f).sort()).toEqual([
      `${STORAGE_DIR}/.states_1.4242-3-7.tmp`,
      `${STORAGE_DIR}/.states_1.999-1-1.tmp`,
    ]);
  });

  test('a failing sweep never blocks storage creation', async () => {
    mockReaddirSync.mockImplementationOnce(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    const storage = await captureStorage();
    expect(typeof storage.set).toBe('function');

    mockReaddirSync.mockReturnValueOnce(['.states_1.1-1-1.tmp']);
    mockStatSync.mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    await expect(captureStorage()).resolves.toBeDefined();
  });

  // Windows: AV/indexer handles make a rename over a fresh file fail
  // transiently (#500 R2-M2).
  test('set retries a rename that fails with EPERM/EACCES/EBUSY, then succeeds', async () => {
    const storage = await captureStorage();
    mockRenameSync
      .mockImplementationOnce(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    expect(() => storage.set('states_1', Buffer.from([1]))).not.toThrow();
    const tmp = mockWriteFileSync.mock.calls[0][0];
    expect(mockRenameSync).toHaveBeenCalledTimes(4);
    for (const call of mockRenameSync.mock.calls) expect(call).toEqual([tmp, `${STORAGE_DIR}/states_1`]);
    expect(mockUnlinkSync).not.toHaveBeenCalled();
  });

  test('set gives up on a persistent EPERM after bounded retries and cleans up', async () => {
    const storage = await captureStorage();
    mockRenameSync.mockImplementation(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
    const started = Date.now();
    expect(() => storage.set('states_1', Buffer.from([1]))).toThrow(/EPERM/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(mockRenameSync).toHaveBeenCalledTimes(7);
    expect(mockUnlinkSync).toHaveBeenCalledWith(mockWriteFileSync.mock.calls[0][0]);
  });

  test('set does not retry a rename failure that is not transient', async () => {
    const storage = await captureStorage();
    mockRenameSync.mockImplementationOnce(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
    expect(() => storage.set('states_1', Buffer.from([1]))).toThrow(/ENOSPC/);
    expect(mockRenameSync).toHaveBeenCalledTimes(1);
  });

  test('get returns null when the underlying file is missing (warm-cache miss)', async () => {
    const storage = await captureStorage();
    mockReadFileSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    expect(storage.get('missing')).toBeNull();
  });

  test('del absorbs ENOENT but rethrows other errors (e.g. permission)', async () => {
    const storage = await captureStorage();
    mockUnlinkSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
    expect(() => storage.del('already-gone')).not.toThrow();

    mockUnlinkSync.mockImplementation(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    expect(() => storage.del('locked')).toThrow(/EACCES/);
  });
});

// A private window's worker (#1058): the host passes no storage dir, and the
// verifier's state stays in the worker's memory.
describe('memory storage for a private worker', () => {
  async function captureStorage(storageDir) {
    const fake = fakeRuntime();
    const service = createColibriService({ runtime: fake.runtime, storageDir, post: () => {} });
    await service.init();
    expect(fake.runtime.Colibri.register_storage).toHaveBeenCalledTimes(1);
    return fake.runtime.Colibri.register_storage.mock.calls[0][0];
  }

  test.each([
    ['no storage dir', null],
    ['an undefined one', undefined],
    ['an empty one', ''],
  ])('with %s, keeps every key in memory and never touches the disk', async (_label, dir) => {
    const storage = await captureStorage(dir);
    const address = '0x00000000000000000000000000000000000000aa';

    expect(storage.get(`call_1_${address}`)).toBeNull();
    storage.set(`call_1_${address}`, new Uint8Array([1, 2]));
    storage.set('tx_cache_1', Buffer.from([3]));
    expect(storage.get(`call_1_${address}`)).toEqual(Buffer.from([1, 2]));
    storage.del('tx_cache_1');
    expect(storage.get('tx_cache_1')).toBeNull();

    for (const fn of [mockMkdirSync, mockReaddirSync, mockReadFileSync, mockWriteFileSync,
      mockRenameSync, mockUnlinkSync]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  test('hands out copies, so a caller cannot change what is stored', async () => {
    const storage = await captureStorage(null);
    const value = new Uint8Array([7]);
    storage.set('code_0x01', value);
    value[0] = 8;
    const read = storage.get('code_0x01');
    read[0] = 9;
    expect(storage.get('code_0x01')).toEqual(Buffer.from([7]));
  });

  test('two private workers do not share a store', async () => {
    const first = await captureStorage(null);
    const second = await captureStorage(null);
    first.set('headers_1', Buffer.from([1]));
    expect(second.get('headers_1')).toBeNull();
  });

  // A private window can stay open for days: the cache records a page's
  // calls leave behind share a byte budget, and the least recently used one
  // goes first. The verifier's own state is never dropped.
  test('drops the least recently used cache record once the byte budget is spent', () => {
    const storage = createMemoryStorage({ maxCacheBytes: 10 });
    storage.set('states_1', Buffer.alloc(50, 1));
    storage.set('sync_1_7', Buffer.alloc(50, 2));
    storage.set('call_1_0xaa', Buffer.alloc(4, 3));
    storage.set('code_0xbb', Buffer.alloc(4, 4));
    // A read counts as a use: call_ is now newer than code_.
    expect(storage.get('call_1_0xaa')).toEqual(Buffer.alloc(4, 3));
    storage.set('tx_cache_1', Buffer.alloc(4, 5));

    expect(storage.get('code_0xbb')).toBeNull();
    expect(storage.get('call_1_0xaa')).toEqual(Buffer.alloc(4, 3));
    expect(storage.get('tx_cache_1')).toEqual(Buffer.alloc(4, 5));
    expect(storage.get('states_1')).toEqual(Buffer.alloc(50, 1));
    expect(storage.get('sync_1_7')).toEqual(Buffer.alloc(50, 2));
  });

  test('frees the old size when a record is overwritten or deleted', () => {
    const storage = createMemoryStorage({ maxCacheBytes: 10 });
    storage.set('call_1_0xaa', Buffer.alloc(6));
    storage.set('call_1_0xaa', Buffer.alloc(6));
    storage.set('code_0xbb', Buffer.alloc(4));
    expect(storage.get('call_1_0xaa')).not.toBeNull();
    storage.del('call_1_0xaa');
    storage.set('code_0xcc', Buffer.alloc(6));
    expect(storage.get('code_0xbb')).not.toBeNull();
    expect(storage.get('code_0xcc')).not.toBeNull();
  });

  test('does not keep a cache record bigger than the whole budget', () => {
    const storage = createMemoryStorage({ maxCacheBytes: 10 });
    storage.set('code_0xbb', Buffer.alloc(4));
    storage.set('code_0xcc', Buffer.alloc(11));
    expect(storage.get('code_0xcc')).toBeNull();
    expect(storage.get('code_0xbb')).not.toBeNull();
  });

  test('a private worker holds its cache records to the default budget', async () => {
    const storage = await captureStorage(null);
    const record = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 40; i += 1) storage.set(`call_1_0x${i}`, record);
    let kept = 0;
    for (let i = 0; i < 40; i += 1) if (storage.get(`call_1_0x${i}`)) kept += 1;
    expect(kept * record.length).toBeLessThanOrEqual(MEMORY_CACHE_MAX_BYTES);
    expect(storage.get('call_1_0x39')).not.toBeNull();
    expect(storage.get('call_1_0x0')).toBeNull();
  });
});

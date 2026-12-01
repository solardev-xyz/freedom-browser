/**
 * Storage extension service (#1405): chain checks for swarm_addBatch, the
 * node's answers to Ant's connect route, status, and the sign-in message.
 */

const { Interface, verifyMessage } = require('ethers');

const mockRequest = jest.fn();
jest.mock('../networks/chain-data-router', () => ({ request: (...args) => mockRequest(...args) }));

// Foundry's anvil key #0, the key of the SWIP storage extension's test vector.
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const mockKeys = { current: { beeWallet: { privateKey: KEY, address: OWNER } } };
jest.mock('../identity-manager', () => ({ getDerivedKeys: () => mockKeys.current }));

const mockConnect = jest.fn();
const mockAddresses = jest.fn();
jest.mock('./ant-storage-api', () => ({
  connectBatch: (...args) => mockConnect(...args),
  getAddresses: (...args) => mockAddresses(...args),
}));

/** Ant's `GET /addresses`, for a node that stamps with `ethereum`. */
const nodeKey = (ethereum) => ({
  ok: true,
  status: 200,
  data: { ethereum, overlay: 'cd'.repeat(32) },
});

const storage = require('./storage-service');

const POSTAGE = new Interface([
  'function batches(bytes32) view returns (address owner, uint8 depth, uint8 bucketDepth, bool immutableFlag, uint256 normalisedBalance, uint256 lastUpdatedBlockNumber)',
  'function remainingBalance(bytes32) view returns (uint256)',
  'function lastPrice() view returns (uint64)',
]);
const BATCH = 'ab'.repeat(32);

/** A PostageStamp that holds one batch. */
function chainWith({
  owner = OWNER,
  remaining = 17280n * 210000n,
  price = 210000n,
  unverified = [],
} = {}) {
  mockRequest.mockImplementation(async (chainId, method, [{ to, data }]) => {
    expect(chainId).toBe(100);
    expect(method).toBe('eth_call');
    expect(to).toBe(storage.POSTAGE_STAMP);
    const fn = POSTAGE.parseTransaction({ data }).name;
    const values = {
      batches: [owner, 22, 16, true, 0, 0],
      remainingBalance: [remaining],
      lastPrice: [price],
    }[fn];
    return { result: POSTAGE.encodeFunctionResult(fn, values), verified: !unverified.includes(fn) };
  });
}

beforeEach(() => {
  mockRequest.mockReset();
  mockConnect.mockReset();
  // Ant reports its address in lower case, as bee does.
  mockAddresses.mockReset().mockResolvedValue(nodeKey(OWNER.toLowerCase()));
  mockKeys.current = { beeWallet: { privateKey: KEY, address: OWNER } };
});

const OTHER_NODE = '0x6a70ef321aa56ee5f143e3c0f21a03798a18c62e';

describe('swarm_getStorageOwner', () => {
  test('is the node wallet', async () => {
    expect(await storage.getStorageOwner()).toEqual({
      ok: true,
      value: { owner: OWNER, identityMode: 'bee-wallet' },
    });
  });

  test('needs an unlocked vault', async () => {
    mockKeys.current = null;
    expect(await storage.getStorageOwner()).toMatchObject({ ok: false, reason: 'vault_locked' });
  });

  // A node that self-initialized its key (started before the identity was
  // set up, a failed re-key, an external node) can't use a batch bought for
  // the vault's node wallet.
  test("is refused while Ant stamps with another key, or can't be asked", async () => {
    mockAddresses.mockResolvedValue(nodeKey(OTHER_NODE));
    expect(await storage.getStorageOwner()).toMatchObject({
      ok: false,
      code: 4900,
      reason: 'node-not-ready',
    });
    mockAddresses.mockResolvedValue(nodeKey(undefined));
    expect(await storage.getStorageOwner()).toMatchObject({
      ok: false,
      code: 4900,
      reason: 'node-not-ready',
    });
    mockAddresses.mockResolvedValue({ ok: false, status: 0, unreachable: true });
    expect(await storage.getStorageOwner()).toMatchObject({
      ok: false,
      code: 4900,
      reason: 'node-stopped',
    });
    mockAddresses.mockResolvedValue({ ok: false, status: 0, notSent: true });
    expect(await storage.getStorageOwner()).toMatchObject({
      ok: false,
      code: 4900,
      reason: 'node-stopped',
    });
  });
});

describe('relay URLs', () => {
  test.each([
    'wss://relay.example/chunks/stream',
    'wss://relay.example:8443/v1/chunks/stream',
    'ws://127.0.0.1:1735/chunks/stream',
  ])('accepts %s', (url) => {
    expect(storage.validateRelay(url)).toEqual({ ok: true, value: url });
  });

  test.each([
    'ws://relay.example/chunks/stream',
    'https://relay.example/chunks/stream',
    'wss://relay.example/',
    'wss://user:pw@relay.example/chunks/stream',
    'wss://relay.example/chunks/stream?x=1',
    42,
  ])('refuses %s', (url) => {
    expect(storage.validateRelay(url)).toMatchObject({ ok: false, reason: 'invalid_relay' });
  });
});

describe('swarm_addBatch checks', () => {
  test('describes a funded batch owned by the node, from the chain', async () => {
    chainWith();
    const described = await storage.describeAddBatch({
      batchId: `0x${BATCH.toUpperCase()}`,
      relay: 'wss://relay.example/chunks/stream',
    });
    expect(described.ok).toBe(true);
    expect(described.value).toMatchObject({
      batchId: BATCH,
      owner: OWNER,
      depth: 22,
      bucketDepth: 16,
      relay: 'wss://relay.example/chunks/stream',
      relayHost: 'relay.example',
      verified: true,
    });
    // 17280 blocks of balance at today's price: a day.
    const hours = (Date.parse(described.value.expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
  });

  test('is unverified when any of the three chain reads came from a single source', async () => {
    for (const fn of ['batches', 'remainingBalance', 'lastPrice']) {
      chainWith({ unverified: [fn] });
      const described = await storage.describeAddBatch({ batchId: BATCH });
      expect(described.ok).toBe(true);
      expect(described.value.verified).toBe(false);
    }
  });

  test('refuses, without reading the chain, while Ant stamps with another key', async () => {
    chainWith();
    mockAddresses.mockResolvedValue(nodeKey(OTHER_NODE));
    expect(await storage.describeAddBatch({ batchId: BATCH })).toMatchObject({
      code: 4900,
      reason: 'node-not-ready',
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test('refuses a batch another address owns, an unknown one and an expired one', async () => {
    chainWith({ owner: '0x1111111111111111111111111111111111111111' });
    expect(await storage.describeAddBatch({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'not_batch_owner',
    });
    chainWith({ owner: '0x0000000000000000000000000000000000000000' });
    expect(await storage.describeAddBatch({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'batch_not_found',
    });
    chainWith({ remaining: 0n });
    expect(await storage.describeAddBatch({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'batch_expired',
    });
  });

  test('refuses bad parameters without reading the chain', async () => {
    expect(await storage.describeAddBatch({ batchId: 'xyz' })).toMatchObject({
      reason: 'invalid_batch_id',
    });
    expect(
      await storage.describeAddBatch({ batchId: BATCH, relay: 'http://x/chunks/stream' })
    ).toMatchObject({
      reason: 'invalid_relay',
    });
    expect(await storage.describeAddBatch({ batchId: BATCH, label: 'x' })).toMatchObject({
      reason: 'unsupported_option',
      option: 'label',
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test("maps the node's answers to Ant's connect route", async () => {
    const cases = [
      [{ ok: true, status: 200 }, { ok: true }],
      [{ ok: false, status: 403, message: 'batch is owned by 0x…' }, { reason: 'not_batch_owner' }],
      [{ ok: false, status: 404, message: 'batch not found' }, { reason: 'batch_not_found' }],
      [
        { ok: false, status: 404, message: 'not found' },
        { code: 4900, reason: 'node-not-ready' },
      ],
      [{ ok: false, status: 410, message: 'batch has expired' }, { reason: 'batch_expired' }],
      [
        { ok: false, status: 400, message: 'batch registered, but its relay was not set: …' },
        { reason: 'invalid_relay' },
      ],
      [
        { ok: false, unreachable: true, message: 'down' },
        { code: 4900, reason: 'node-not-ready' },
      ],
    ];
    for (const [answer, want] of cases) {
      mockConnect.mockResolvedValueOnce(answer);
      expect(await storage.connectBatch({ batchId: BATCH, relay: null })).toMatchObject(want);
    }
  });
});

describe('swarm_getStorageStatus', () => {
  test("reports the origin's batches as the node does, and the ones it lost", () => {
    const status = storage.storageStatus(
      [
        { batchId: BATCH, relay: 'wss://r.example/chunks/stream' },
        { batchId: 'cd'.repeat(32), relay: null },
      ],
      [
        {
          batchId: BATCH.toUpperCase(),
          depth: 22,
          usable: true,
          sizeBytes: 1000,
          remainingBytes: 250,
          ttlSeconds: 86_400,
          expiresApprox: '2026-12-01T00:00:00.000Z',
          relay: 'wss://r.example/chunks/stream',
        },
      ],
      OWNER
    );
    expect(status).toEqual([
      {
        batchId: BATCH,
        owner: OWNER,
        depth: 22,
        capacityBytes: 1000,
        usedBytes: 750,
        expiresAt: '2026-12-01T00:00:00.000Z',
        relay: 'wss://r.example/chunks/stream',
        usable: true,
        reason: null,
      },
      {
        batchId: 'cd'.repeat(32),
        owner: OWNER,
        depth: null,
        capacityBytes: 0,
        usedBytes: 0,
        expiresAt: null,
        relay: null,
        usable: false,
        reason: 'not-on-node',
      },
    ]);
  });

  test('a batch the network is still learning of is propagating, not unusable', () => {
    const stamp = {
      batchId: BATCH,
      depth: 17,
      usable: false,
      sizeBytes: 1000,
      remainingBytes: 1000,
      ttlSeconds: 86_400,
    };
    const reasons = [true, false].map(
      (pending) =>
        storage.storageStatus([{ batchId: BATCH, relay: null }], [{ ...stamp, pending }], OWNER)[0]
    );
    expect(reasons.map((b) => [b.usable, b.reason])).toEqual([
      [false, 'propagating'],
      [false, 'not-usable'],
    ]);
  });
});

describe('swarm_signIn', () => {
  afterEach(() => jest.useRealTimers());

  test("produces the SWIP storage extension's test vector", async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-29T12:00:00Z'),
      doNotFake: ['nextTick', 'setImmediate'],
    });
    const signed = await storage.signIn('https://storage.example', { nonce: '8f3a2c1d9e7b4a60' });
    expect(signed.ok).toBe(true);
    expect(signed.value.message).toBe(
      [
        'storage.example wants you to sign in with your Ethereum account:',
        OWNER,
        '',
        'Sign in with the key that owns your Swarm storage.',
        '',
        'URI: https://storage.example',
        'Version: 1',
        'Chain ID: 100',
        'Nonce: 8f3a2c1d9e7b4a60',
        'Issued At: 2026-11-29T12:00:00Z',
        'Resources:',
        '- urn:swarm-provider:storage-owner',
      ].join('\n')
    );
    expect(signed.value.signature).toBe(
      '0xc89c8332bf0d94987fc1dc3490b18edac0ec4cf4ef96af01e29802fb3218d0ac' +
        '6b86ccc92ae384d493018698ce7f2d54bf158ab8c1adc6f2ff3d62c5704c065c1c'
    );
    expect(verifyMessage(signed.value.message, signed.value.signature)).toBe(OWNER);
  });

  test('only web origins sign in, with a valid nonce and expiry', async () => {
    expect(await storage.signIn('myapp.eth', { nonce: 'abcdefgh' })).toMatchObject({
      reason: 'unsupported_origin',
    });
    expect(await storage.signIn('bzz://abc', { nonce: 'abcdefgh' })).toMatchObject({
      reason: 'unsupported_origin',
    });
    expect(await storage.signIn('http://example.com', { nonce: 'abcdefgh' })).toMatchObject({
      reason: 'unsupported_origin',
    });
    expect(await storage.signIn('https://a.example', { nonce: 'short' })).toMatchObject({
      reason: 'invalid_params',
    });
    expect(
      await storage.signIn('https://a.example', {
        nonce: 'abcdefgh',
        expirationTime: '2001-01-01T00:00:00Z',
      })
    ).toMatchObject({
      reason: 'invalid_params',
    });
    expect(
      await storage.signIn('https://a.example', { nonce: 'abcdefgh', statement: 'pwned' })
    ).toMatchObject({
      reason: 'unsupported_option',
    });
    // Loopback http works (development); the scheme is then in the message.
    const local = await storage.signIn('http://localhost:8787', { nonce: 'abcdefgh' });
    expect(local.value.message.startsWith('http://localhost:8787 wants you to sign in')).toBe(true);
  });

  test('needs an unlocked vault', async () => {
    mockKeys.current = null;
    expect(await storage.signIn('https://a.example', { nonce: 'abcdefgh' })).toMatchObject({
      reason: 'vault_locked',
    });
  });

  test("doesn't sign while Ant stamps with another key", async () => {
    mockAddresses.mockResolvedValue(nodeKey(OTHER_NODE));
    expect(await storage.signIn('https://a.example', { nonce: 'abcdefgh' })).toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });
  });
});

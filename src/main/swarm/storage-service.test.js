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
const mockStamps = jest.fn();
const mockHealth = jest.fn();
jest.mock('./ant-storage-api', () => ({
  connectBatch: (...args) => mockConnect(...args),
  getAddresses: (...args) => mockAddresses(...args),
  getStamps: (...args) => mockStamps(...args),
  getHealth: (...args) => mockHealth(...args),
  // The real classification of a write that got no answer.
  isUncertainWrite: (res) =>
    !!res && !res.ok && !res.notSent && !res.refused &&
    (res.status === 504 || res.timedOut === true || res.unreachable === true),
}));
const { advanceVaultEpoch } = require('../identity/vault-epoch');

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
const SITE = 'https://shop.example';

/** describeAddBatch for SITE, with no batch claimed by any origin. */
const describeAdd = (params, context = {}) =>
  storage.describeAddBatch(params, { origin: SITE, claimedBy: () => null, ...context });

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
  // The node holds no batches yet.
  mockStamps.mockReset().mockResolvedValue({ ok: true, status: 200, data: { stamps: [] } });
  // Done rediscovering its wallet's batches.
  mockHealth.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    data: { version: 'antd/0.5.80', walletScan: { state: 'done' } },
  });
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
    const described = await describeAdd({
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
      const described = await describeAdd({ batchId: BATCH });
      expect(described.ok).toBe(true);
      expect(described.value.verified).toBe(false);
    }
  });

  test('refuses, without reading the chain, while Ant stamps with another key', async () => {
    chainWith();
    mockAddresses.mockResolvedValue(nodeKey(OTHER_NODE));
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      code: 4900,
      reason: 'node-not-ready',
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  test('refuses a batch another address owns, an unknown one and an expired one', async () => {
    chainWith({ owner: '0x1111111111111111111111111111111111111111' });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'not_batch_owner',
    });
    chainWith({ owner: '0x0000000000000000000000000000000000000000' });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'batch_not_found',
    });
    chainWith({ remaining: 0n });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      code: -32602,
      reason: 'batch_expired',
    });
  });

  // R1-F1: Ant's connect re-binds a registered batch's relay, so a batch the
  // node already holds (the user's own, or one another site added) is
  // refused before any prompt, with one reason for both.
  test('refuses a batch the node already holds unless this origin added it', async () => {
    chainWith();
    mockStamps.mockResolvedValue({
      ok: true,
      status: 200,
      data: { stamps: [{ batchID: `0x${BATCH.toUpperCase()}`, usable: true }] },
    });
    expect(await describeAdd({ batchId: BATCH, relay: 'wss://b.example/chunks/stream' })).toMatchObject({
      ok: false,
      code: -32602,
      reason: 'batch_in_use',
    });

    // Another origin added it (its grant may be revoked since): refused,
    // whether or not the node lists it.
    mockStamps.mockResolvedValue({ ok: true, status: 200, data: { stamps: [] } });
    const claimedBy = jest.fn(() => 'https://a.example');
    expect(await describeAdd({ batchId: BATCH }, { claimedBy })).toMatchObject({
      ok: false,
      reason: 'batch_in_use',
    });
    expect(claimedBy).toHaveBeenCalledWith(BATCH);

    // This origin added it: a re-add (a new relay, a retry) goes through,
    // even though the node lists it.
    mockStamps.mockResolvedValue({
      ok: true,
      status: 200,
      data: { stamps: [{ batchID: BATCH, usable: true }] },
    });
    expect(await describeAdd({ batchId: BATCH }, { claimedBy: () => SITE })).toMatchObject({
      ok: true,
      value: { addedBefore: true },
    });

    // Nobody added it and the node doesn't hold it: a first add, which the
    // storage auto-approve doesn't answer (R2-M1).
    mockStamps.mockResolvedValue({ ok: true, status: 200, data: { stamps: [] } });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      ok: true,
      value: { addedBefore: false },
    });
  });

  // Ant v0.5.81 (freedom-hq/ant#368) registers a batch another address
  // bought for the node wallet once its background scan finds it, after
  // walletScan is done. Listed before any site added it, it is the node's.
  test('refuses a provider batch the node found on its own before the first add', async () => {
    chainWith();
    mockHealth.mockResolvedValue({
      ok: true,
      status: 200,
      data: { version: 'antd/0.5.81', walletScan: { state: 'done' } },
    });
    mockStamps.mockResolvedValue({
      ok: true,
      status: 200,
      data: { stamps: [{ batchID: BATCH, usable: true, stampedChunks: 0 }] },
    });
    expect(
      await describeAdd({ batchId: BATCH, relay: 'wss://relay.example/chunks/stream' })
    ).toMatchObject({ ok: false, code: -32602, reason: 'batch_in_use' });
  });

  test("fails closed when the node's batches can't be read", async () => {
    chainWith();
    mockStamps.mockResolvedValue({ ok: false, status: 500, message: 'boom' });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({
      ok: false,
      code: 4900,
      reason: 'node-not-ready',
    });
    mockStamps.mockResolvedValue({ ok: false, status: 0, unreachable: true });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({ ok: false, reason: 'node-stopped' });
  });

  // While Ant rediscovers the wallet's batches, /stamps can leave out the
  // user's own batch, so the check can't trust it yet.
  test("fails closed while the node is still finding its wallet's batches", async () => {
    chainWith();
    for (const data of [
      { version: 'antd/0.5.80', walletScan: { state: 'scanning', from: 1, scannedThrough: 2, head: 9 } },
      { version: 'antd/0.5.80', walletScan: { state: 'pending' } },
      { version: 'antd/0.5.80', walletScan: { state: 'retrying', error: 'x' } },
      { version: 'antd/0.5.80', walletScan: { state: 'something-new' } },
      { version: 'antd/0.5.58' },
    ]) {
      mockHealth.mockResolvedValue({ ok: true, status: 200, data });
      expect(await describeAdd({ batchId: BATCH })).toMatchObject({
        ok: false,
        code: 4900,
        reason: 'node-not-ready',
      });
    }
    expect(mockStamps).not.toHaveBeenCalled();
    // Finished (or a node that does no background rediscovery): checked.
    for (const data of [
      { version: 'antd/0.5.80', walletScan: { state: 'confirming' } },
      { version: 'antd/0.5.80' },
    ]) {
      mockHealth.mockResolvedValue({ ok: true, status: 200, data });
      expect(await describeAdd({ batchId: BATCH })).toMatchObject({ ok: true });
    }
    mockHealth.mockResolvedValue({ ok: false, status: 0, unreachable: true });
    expect(await describeAdd({ batchId: BATCH })).toMatchObject({ ok: false, reason: 'node-stopped' });
  });

  test('needs the requesting origin and a claim lookup', async () => {
    await expect(storage.describeAddBatch({ batchId: BATCH })).rejects.toThrow(TypeError);
    await expect(
      storage.describeAddBatch({ batchId: BATCH }, { origin: SITE })
    ).rejects.toThrow(TypeError);
  });

  test('refuses bad parameters without reading the chain', async () => {
    expect(await describeAdd({ batchId: 'xyz' })).toMatchObject({
      reason: 'invalid_batch_id',
    });
    expect(
      await describeAdd({ batchId: BATCH, relay: 'http://x/chunks/stream' })
    ).toMatchObject({
      reason: 'invalid_relay',
    });
    expect(await describeAdd({ batchId: BATCH, label: 'x' })).toMatchObject({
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
        { code: 4900, reason: 'node-not-ready', uncertain: true },
      ],
      [
        { ok: false, timedOut: true, message: 'timed out' },
        { code: 4900, reason: 'node-not-ready', uncertain: true },
      ],
      [
        { ok: false, refused: true, message: 'refused' },
        { code: 4900, reason: 'node-not-ready' },
      ],
    ];
    for (const [answer, want] of cases) {
      mockConnect.mockResolvedValueOnce(answer);
      const got = await storage.connectBatch({ batchId: BATCH, relay: null });
      expect(got).toMatchObject(want);
      if (!want.uncertain) expect(got.uncertain).toBeUndefined();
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
          fullness: 0.75,
          stampedChunks: null,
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
        fullness: 0.75,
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
        fullness: 0,
        expiresAt: null,
        relay: null,
        usable: false,
        reason: 'not-on-node',
      },
    ]);
  });

  // freedom-hq/pinnow#17: 40 kB in a fresh depth-20 batch put one chunk in
  // some buckets, a 16th of a bucket each. usedBytes is what was stamped
  // (the SWIP's "stamps issued × 4096"); fullness keeps the fullest bucket.
  test('usedBytes is what the node stamped; fullness is the fullest bucket', () => {
    const { normalizeBatch } = jest.requireActual('./stamp-service');
    const beeJs = { batchID: BATCH, depth: 20, usable: true, usage: 1 / 16 };
    const counted = normalizeBatch(beeJs, { usable: true, stampedChunks: 12 });
    const [status] = storage.storageStatus([{ batchId: BATCH, relay: null }], [counted], OWNER);
    expect(status).toMatchObject({
      capacityBytes: 687_620_000,
      usedBytes: 12 * 4096,
      fullness: 1 / 16,
      usable: true,
    });
    // A node that doesn't count: the fullest bucket's figure, as before.
    const [old] = storage.storageStatus(
      [{ batchId: BATCH, relay: null }],
      [normalizeBatch(beeJs, { usable: true })],
      OWNER
    );
    expect(old.usedBytes).toBe(687_620_000 - Math.ceil(687_620_000 * (15 / 16)));
    expect(old.fullness).toBe(1 / 16);
  });

  // R1-M2: only a node that says so (Ant's `propagating`) makes a batch
  // propagating; bee's "exists, awaiting confirmations" guess (`pending`)
  // can't tell a fresh batch from a stuck or rejected one.
  test('a batch the node says is propagating is propagating; a guessed one is not-usable', () => {
    const stamp = {
      batchId: BATCH,
      depth: 17,
      usable: false,
      sizeBytes: 1000,
      remainingBytes: 1000,
      ttlSeconds: 86_400,
    };
    const reasons = [
      { pending: true, propagating: true },
      { pending: true, propagating: false },
      { pending: false, propagating: false },
    ].map(
      (flags) =>
        storage.storageStatus([{ batchId: BATCH, relay: null }], [{ ...stamp, ...flags }], OWNER)[0]
    );
    expect(reasons.map((b) => [b.usable, b.reason])).toEqual([
      [false, 'propagating'],
      [false, 'not-usable'],
      [false, 'not-usable'],
    ]);
  });

  // R1-M1: an expired batch comes from stamp-service with bee-js's clamped
  // TTL of 1 s, so it is read from `expired` (the raw /stamps), never from
  // ttlSeconds. Built through the real normalizeBatch.
  test('an expired batch is expired, with no expiry date', () => {
    const { normalizeBatch } = jest.requireActual('./stamp-service');
    const clamped = { toSeconds: () => 1, toEndDate: () => new Date(Date.now() + 1000) };
    const beeJs = { batchID: BATCH, depth: 17, usable: false, usage: 0, duration: clamped };
    for (const raw of [
      { usable: false, propagating: false, exists: true, batchTTL: 0 },
      { usable: false, exists: false, batchTTL: -1 },
    ]) {
      const stamp = normalizeBatch(beeJs, raw);
      expect(stamp.ttlSeconds).toBe(1);
      const [status] = storage.storageStatus([{ batchId: BATCH, relay: null }], [stamp], OWNER);
      expect([status.usable, status.reason, status.expiresAt]).toEqual([false, 'expired', null]);
    }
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

  // R1-M3: the key is read again after the node is asked, and must be the
  // same vault session's and the address the message states.
  test('refuses when the vault is re-keyed or locked while the node is asked', async () => {
    const OTHER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const OTHER_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    // Re-unlocked into another identity (no lock in between).
    mockAddresses.mockImplementation(async () => {
      mockKeys.current = { beeWallet: { privateKey: OTHER_KEY, address: OTHER_ADDRESS } };
      return nodeKey(OWNER.toLowerCase());
    });
    expect(await storage.signIn('https://a.example', { nonce: 'abcdefgh' })).toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });

    // Locked and unlocked again into the same identity: a new epoch.
    mockKeys.current = { beeWallet: { privateKey: KEY, address: OWNER } };
    mockAddresses.mockImplementation(async () => {
      advanceVaultEpoch();
      return nodeKey(OWNER.toLowerCase());
    });
    expect(await storage.signIn('https://a.example', { nonce: 'abcdefgh' })).toMatchObject({
      ok: false,
      reason: 'vault_locked',
    });

    // A key set whose address doesn't match its private key isn't used.
    mockAddresses.mockResolvedValue(nodeKey(OWNER.toLowerCase()));
    mockKeys.current = { beeWallet: { privateKey: OTHER_KEY, address: OWNER } };
    expect(await storage.signIn('https://a.example', { nonce: 'abcdefgh' })).toMatchObject({
      ok: false,
      reason: 'node-not-ready',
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

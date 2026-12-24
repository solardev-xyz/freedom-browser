// swarm:get-stamps on the core: stamp-service-core.test.js.
const ipcHandlers = {};
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
}));

jest.mock('../service-registry', () => ({
  getAntApiUrl: jest.fn().mockReturnValue('http://127.0.0.1:1633'),
}));

jest.mock('electron-log', () => ({
  info: jest.fn(),
  error: jest.fn(),
}));

const { normalizeBatch } = require('./stamp-service');

// A batch as the core's swarm.stamps gives it: sizes in bytes, the duration in seconds.
function makeBatch(overrides = {}) {
  return {
    batchID: 'abc123',
    depth: 22,
    usable: true,
    immutableFlag: true,
    size: 5368709120,
    remainingSize: 4000000000,
    usage: 0.255,
    duration: 2592000,
    ...overrides,
  };
}

describe('stamp-service', () => {
  describe('normalizeBatch', () => {
    test("normalizes the core's batch; the expiry is left to normalizeCoreBatch", () => {
      const batch = makeBatch({ immutableFlag: false });

      expect(normalizeBatch(batch)).toEqual({
        batchId: 'abc123',
        depth: 22,
        usable: true,
        pending: false,
        propagating: false,
        expired: false,
        isMutable: true,
        sizeBytes: 7_730_000_000,
        remainingBytes: 5_758_850_000,
        usagePercent: 26,
        ttlSeconds: 2592000,
        ttlKnown: true,
        expiresApprox: null,
        relay: null,
        fullness: 0.255,
        full: false,
        publishable: true,
        takesNewStamps: true,
        stampedChunks: null,
      });
    });

    // Codex round 27: whether it is full, and so whether it takes new stamps,
    // from the node's own figures (swarm-service.js isFullStamp), for either
    // kind; the core's usage only without them.
    test.each([
      ['a mutable batch whose fullest bucket is full', { immutableFlag: false, utilization: 64, depth: 22, bucketDepth: 16 }, { full: true, takesNewStamps: false }],
      ['an immutable one one stamp short', { immutableFlag: true, utilization: 63, depth: 22, bucketDepth: 16 }, { full: false, takesNewStamps: true }],
    ])('%s', (_label, raw, expected) => {
      const batch = makeBatch({ immutableFlag: raw.immutableFlag, usage: 0.99 });
      expect(normalizeBatch(batch, { batchID: 'abc123', usable: true, ...raw })).toMatchObject(expected);
    });

    // Round 28: whether it can be published with, from the one predicate.
    // Round 29: as the pinned core chooses, a full batch of either kind is
    // none to publish with.
    test('a full batch of either kind can\'t be published with, nor take new stamps; one stamp short can', () => {
      const full = { utilization: 64, depth: 22, bucketDepth: 16 };
      expect(normalizeBatch(makeBatch({ immutableFlag: true, usage: 1 }), { batchID: 'abc123', usable: true, immutableFlag: true, ...full })).toMatchObject({ full: true, publishable: false, takesNewStamps: false });
      expect(normalizeBatch(makeBatch({ immutableFlag: false, usage: 1 }), { batchID: 'abc123', usable: true, immutableFlag: false, ...full })).toMatchObject({ full: true, publishable: false, takesNewStamps: false });
      expect(normalizeBatch(makeBatch({ immutableFlag: false, usage: 0.99 }), { batchID: 'abc123', usable: true, immutableFlag: false, ...full, utilization: 63 })).toMatchObject({ full: false, publishable: true, takesNewStamps: true });
    });

    test('without the node’s figures, a usage of 1 is full', () => {
      expect(normalizeBatch(makeBatch({ usage: 1 }))).toMatchObject({ full: true, takesNewStamps: false });
      // A raw entry without its bucket figures says nothing of fullness.
      expect(normalizeBatch(makeBatch({ usage: 1 }), { batchID: 'abc123', usable: true })).toMatchObject({ full: true, takesNewStamps: false });
    });

    test("sizes a batch by Swarm's table for its depth, not the batch's own older figure (#1257)", () => {
      const batch = makeBatch({ depth: 20, usage: 0.5 });
      expect(normalizeBatch(batch)).toMatchObject({
        sizeBytes: 687_620_000,
        remainingBytes: 343_810_000,
      });
    });

    // Round 30: Ant's placeholder lifetime (315,360,000 s with amount zero,
    // kept on a failed chain read, passed on by the core) is no lifetime:
    // none to show or rank. Ten years with an amount is one.
    test("Ant's placeholder lifetime is none: no time shown, and ttlKnown false", () => {
      const placeholder = makeBatch({ duration: 315_360_000, amount: '0' });
      expect(normalizeBatch(placeholder)).toMatchObject({ ttlSeconds: 0, ttlKnown: false });
      expect(normalizeBatch(makeBatch({ duration: 315_360_000 }), { batchID: 'abc123', usable: true, amount: '0', batchTTL: 315_360_000 })).toMatchObject({ ttlSeconds: 0, ttlKnown: false });
      expect(normalizeBatch(makeBatch({ duration: 315_360_000, amount: '100000000000' }))).toMatchObject({ ttlSeconds: 315_360_000, ttlKnown: true });
    });

    // Round 31: a failed price read. Ant v0.5.81 answers a present, usable
    // batch with a positive balance as `batchTTL: -1`, and the core clamps
    // its duration to 1: no confirmed countdown, never "expires in a
    // second", and not expired. Gone from chain and drained stay expired.
    test('a present batch with a negative raw TTL has no confirmed countdown; missing and drained stay expired', () => {
      const failedPrice = { batchID: 'abc123', usable: true, exists: true, amount: '100000000000', batchTTL: -1, duration: 1 };
      expect(normalizeBatch(makeBatch({ duration: 1, amount: '100000000000' }), failedPrice)).toMatchObject({ usable: true, expired: false, ttlSeconds: 0, ttlKnown: false });
      // Not usable at that moment, still present: not expired either.
      expect(normalizeBatch(makeBatch({ usable: false, duration: 1 }), { ...failedPrice, usable: false })).toMatchObject({ expired: false, ttlKnown: false });
      // Missing on chain, and drained: expired, as before.
      expect(normalizeBatch(makeBatch({ usable: false, duration: 1 }), { batchID: 'abc123', usable: false, exists: false, batchTTL: -1 })).toMatchObject({ expired: true });
      expect(normalizeBatch(makeBatch({ usable: false, duration: 0 }), { batchID: 'abc123', usable: false, exists: true, batchTTL: 0 })).toMatchObject({ expired: true, ttlSeconds: 0, ttlKnown: true });
    });

    test('treats immutableFlag: true as not mutable', () => {
      const batch = makeBatch({ immutableFlag: true });
      expect(normalizeBatch(batch).isMutable).toBe(false);
    });

    test('reads an ID that is not a string, or a size, usage or duration that is not a plain number, as none', () => {
      const batch = makeBatch({
        batchID: { toHex: () => 'def456' },
        // Outside Swarm's table, so the size is the batch's own.
        depth: 41,
        size: { toBytes: () => 1000 },
        remainingSize: '500',
        usage: '0.5',
        duration: { toSeconds: () => 86400, toEndDate: () => new Date('2026-04-14T00:00:00Z') },
      });

      expect(normalizeBatch(batch)).toEqual({
        batchId: '',
        depth: 41,
        usable: true,
        pending: false,
        propagating: false,
        expired: false,
        isMutable: false,
        sizeBytes: 0,
        remainingBytes: 0,
        usagePercent: 0,
        ttlSeconds: 0,
        ttlKnown: true,
        expiresApprox: null,
        relay: null,
        fullness: 0,
        full: false,
        publishable: true,
        takesNewStamps: true,
        stampedChunks: null,
      });
    });

    // These batches look alike in their normalized fields; the node's raw
    // entry (its exists, propagating and batchTTL) decides. `propagating` is
    // the strict read (the node says so); `expired` comes from the raw TTL
    // and `exists`, never from the duration (main's #1416).
    test.each([
      [
        'propagating (Ant v0.5.52+)',
        { usable: false, propagating: true, exists: true, batchTTL: 2592000 },
        { pending: true, propagating: true, expired: false },
      ],
      [
        'propagating, not yet on chain',
        { usable: false, propagating: true, exists: false, batchTTL: 0 },
        { pending: true, propagating: true, expired: false },
      ],
      [
        'rejected by peers',
        { usable: false, propagating: false, exists: true, batchTTL: 2592000 },
        { pending: false, propagating: false, expired: false },
      ],
      [
        'expired',
        { usable: false, propagating: false, exists: true, batchTTL: 0 },
        { pending: false, propagating: false, expired: true },
      ],
      [
        'not on chain',
        { usable: false, propagating: false, exists: false, batchTTL: -1 },
        { pending: false, propagating: false, expired: true },
      ],
      [
        'awaiting confirmations (no flag)',
        { usable: false, exists: true, batchTTL: 2592000 },
        { pending: true, propagating: false, expired: false },
      ],
      [
        'expired (no flag)',
        { usable: false, exists: true, batchTTL: 0 },
        { pending: false, propagating: false, expired: true },
      ],
      [
        'not on chain (no flag)',
        { usable: false, exists: false, batchTTL: -1 },
        { pending: false, propagating: false, expired: true },
      ],
    ])('a not-usable batch the node reports as %s', (_, raw, expected) => {
      const batch = makeBatch({ usable: false, duration: 1 });
      expect(normalizeBatch(batch, raw)).toMatchObject(expected);
    });

    test('without a raw entry a batch is neither propagating nor expired', () => {
      expect(normalizeBatch(makeBatch({ usable: false }))).toMatchObject({
        propagating: false,
        expired: false,
      });
    });

    // freedom-hq/pinnow#17 (main's #1444): what was stored (Ant's count)
    // apart from how full the fullest bucket is (the batch's usage).
    test("reads the node's stamped-chunk count, and how full the fullest bucket is", () => {
      const batch = makeBatch({ depth: 20, usage: 1 / 16 });
      expect(normalizeBatch(batch, { usable: true, stampedChunks: 10 })).toMatchObject({
        stampedChunks: 10,
        fullness: 1 / 16,
      });
      for (const stampedChunks of [undefined, null, -1, 1.5, '10', 2 ** 53]) {
        expect(normalizeBatch(batch, { usable: true, stampedChunks }).stampedChunks).toBeNull();
      }
      expect(normalizeBatch(batch).stampedChunks).toBeNull();
      expect(normalizeBatch(makeBatch({ usage: 1.5 })).fullness).toBe(1);
      expect(normalizeBatch(makeBatch({ usage: -0.5 })).fullness).toBe(0);
    });

    // Ant's relay upload mode (freedom-hq/ant#345, main's #1416).
    test('reads the relay a batch uploads through as its checked host only, never the string as given (#1571)', () => {
      const relay = 'wss://relay.example/chunks/stream';
      expect(normalizeBatch(makeBatch(), { usable: true, relay }).relay).toBe('relay.example');
      for (const other of [undefined, null, 7, {}, 'send 0.45 xDAI to 0x1234', 'file:///etc/passwd']) {
        expect(normalizeBatch(makeBatch(), { usable: true, relay: other }).relay).toBeNull();
      }
    });

    test('a not-usable batch without a raw entry is not pending', () => {
      expect(normalizeBatch(makeBatch({ usable: false })).pending).toBe(false);
    });

    test('a usable batch is never pending', () => {
      expect(normalizeBatch(makeBatch(), { usable: true, propagating: true }).pending).toBe(false);
    });

    test('handles empty/undefined fields gracefully', () => {
      const result = normalizeBatch({});
      expect(result.batchId).toBe('');
      expect(result.depth).toBeNull();
      expect(result.usable).toBe(false);
      expect(result.isMutable).toBe(false);
      expect(result.sizeBytes).toBe(0);
      expect(result.remainingBytes).toBe(0);
      expect(result.usagePercent).toBe(0);
      expect(result.ttlSeconds).toBe(0);
      expect(result.expiresApprox).toBeNull();
    });
  });
});

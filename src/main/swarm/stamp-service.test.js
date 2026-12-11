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
        isMutable: true,
        sizeBytes: 7_730_000_000,
        remainingBytes: 5_758_850_000,
        usagePercent: 26,
        ttlSeconds: 2592000,
        expiresApprox: null,
      });
    });

    test("sizes a batch by Swarm's table for its depth, not the batch's own older figure (#1257)", () => {
      const batch = makeBatch({ depth: 20, usage: 0.5 });
      expect(normalizeBatch(batch)).toMatchObject({
        sizeBytes: 687_620_000,
        remainingBytes: 343_810_000,
      });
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
        isMutable: false,
        sizeBytes: 0,
        remainingBytes: 0,
        usagePercent: 0,
        ttlSeconds: 0,
        expiresApprox: null,
      });
    });

    // These batches look alike in their normalized fields; the node's raw
    // entry (its exists, propagating and batchTTL) decides.
    test.each([
      [
        'propagating (Ant v0.5.52+)',
        { usable: false, propagating: true, exists: true, batchTTL: 2592000 },
        true,
      ],
      [
        'rejected by peers',
        { usable: false, propagating: false, exists: true, batchTTL: 2592000 },
        false,
      ],
      ['expired', { usable: false, propagating: false, exists: true, batchTTL: 0 }, false],
      ['not on chain', { usable: false, propagating: false, exists: false, batchTTL: -1 }, false],
      [
        'awaiting confirmations (no flag)',
        { usable: false, exists: true, batchTTL: 2592000 },
        true,
      ],
      ['expired (no flag)', { usable: false, exists: true, batchTTL: 0 }, false],
      ['not on chain (no flag)', { usable: false, exists: false, batchTTL: -1 }, false],
    ])('a not-usable batch the node reports as %s: pending is %s', (_, raw, pending) => {
      const batch = makeBatch({ usable: false, duration: 1 });
      expect(normalizeBatch(batch, raw).pending).toBe(pending);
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

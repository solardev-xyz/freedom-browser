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

// Helper to create batch objects that mimic bee-js class instances
function makeBatchId(hex) {
  return { toHex: () => hex, toString: () => hex };
}

function makeBatch(overrides = {}) {
  return {
    batchID: makeBatchId('abc123'),
    depth: 22,
    usable: true,
    immutableFlag: true,
    size: { toBytes: () => 5368709120 },
    remainingSize: { toBytes: () => 4000000000 },
    usage: 0.255,
    duration: { toSeconds: () => 2592000, toEndDate: () => new Date('2026-04-14T00:00:00Z') },
    ...overrides,
  };
}

describe('stamp-service', () => {
  describe('normalizeBatch', () => {
    test('normalizes a bee-js batch using public class methods', () => {
      const batch = makeBatch({ immutableFlag: false });

      expect(normalizeBatch(batch)).toEqual({
        batchId: 'abc123',
        depth: 22,
        usable: true,
        pending: false,
        isMutable: true,
        sizeBytes: 5368709120,
        remainingBytes: 4000000000,
        usagePercent: 26,
        ttlSeconds: 2592000,
        expiresApprox: '2026-04-14T00:00:00.000Z',
      });
    });

    test('treats immutableFlag: true as not mutable', () => {
      const batch = makeBatch({ immutableFlag: true });
      expect(normalizeBatch(batch).isMutable).toBe(false);
    });

    test('falls back to plain numbers when class methods are absent', () => {
      const batch = {
        batchID: 'def456',
        usable: false,
        immutableFlag: true,
        size: 1000,
        remainingSize: 500,
        usage: 0.5,
        duration: 86400,
      };

      expect(normalizeBatch(batch)).toEqual({
        batchId: 'def456',
        depth: null,
        usable: false,
        pending: false,
        isMutable: false,
        sizeBytes: 1000,
        remainingBytes: 500,
        usagePercent: 50,
        ttlSeconds: 86400,
        expiresApprox: null,
      });
    });

    // bee-js drops `exists` and `propagating` and clamps an expired batchTTL
    // to 1, so these batches look alike to it; the node's raw entry decides.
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
      const beeJs = makeBatch({ usable: false, duration: { toSeconds: () => 1 } });
      expect(normalizeBatch(beeJs, raw).pending).toBe(pending);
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

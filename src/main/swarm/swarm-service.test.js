/**
 * The postage-batch predicates (swarm-service.js) publish readiness and the
 * Storage screen's batch list share.
 */

const {
  isUsableStamp,
  isPendingStamp,
  isPropagatingStamp,
  isFullStamp,
  hasUnconfirmedTtl,
} = require('./swarm-service');

describe('swarm-service', () => {
  test('isUsableStamp: only a batch the node calls usable', () => {
    expect(isUsableStamp({ usable: true })).toBe(true);
    expect(isUsableStamp({ usable: 'true' })).toBe(false);
    expect(isUsableStamp({ usable: false })).toBe(false);
    expect(isUsableStamp(null)).toBe(false);
  });

  describe('isFullStamp', () => {
    const batch = { usable: true, immutableFlag: true, depth: 20, bucketDepth: 16 };
    test.each([
      ['an immutable batch at its bucket limit', { ...batch, utilization: 16 }, true],
      ['an immutable batch one chunk short', { ...batch, utilization: 15 }, false],
      // Full of either kind (round 29): Freedom publishes with neither.
      ['a full mutable batch', { ...batch, immutableFlag: false, utilization: 16 }, true],
      ['a batch without utilization', batch, false],
      ['nothing', null, false],
    ])('%s: full %s', (_, input, full) => {
      expect(isFullStamp(input)).toBe(full);
    });
  });

  // Rounds 30 and 31: no confirmed countdown, one predicate for every shape:
  // Ant's placeholder (ten years, amount zero), and a batch present on chain
  // whose raw TTL is negative (a failed price read; the core clamps its
  // duration to 1). Gone from chain and drained are expired, not this.
  test.each([
    ['the placeholder, raw', { amount: '0', batchTTL: 315_360_000 }, true],
    ["the placeholder, as the core's duration", { amount: '0', duration: 315_360_000 }, true],
    ['ten years with an amount', { amount: '100000000000', batchTTL: 315_360_000 }, false],
    ['amount zero with another lifetime', { amount: '0', batchTTL: 315_359_999 }, false],
    ['no amount', { batchTTL: 315_360_000 }, false],
    ['a failed price read: present, positive balance, raw -1, the core\'s duration 1', { amount: '100000000000', exists: true, usable: true, batchTTL: -1, duration: 1 }, true],
    ['missing on chain: exists false, -1', { exists: false, usable: false, batchTTL: -1 }, false],
    ['drained: unusable, TTL 0', { exists: true, usable: false, batchTTL: 0 }, false],
    ['nothing', null, false],
  ])('hasUnconfirmedTtl: %s', (_, input, unconfirmed) => {
    expect(hasUnconfirmedTtl(input)).toBe(unconfirmed);
  });

  describe('isPendingStamp and isPropagatingStamp', () => {
    test.each([
      ['usable', { usable: true, propagating: false, exists: true, batchTTL: 900 }, false, false],
      [
        'propagating',
        { usable: false, propagating: true, exists: true, batchTTL: 900 },
        true,
        true,
      ],
      [
        'rejected by peers',
        { usable: false, propagating: false, exists: true, batchTTL: 900 },
        false,
        false,
      ],
      ['expired', { usable: false, propagating: false, exists: true, batchTTL: 0 }, false, false],
      [
        'not on chain',
        { usable: false, propagating: false, exists: false, batchTTL: -1 },
        false,
        false,
      ],
      [
        'no flag, awaiting confirmations',
        { usable: false, exists: true, batchTTL: 900 },
        true,
        false,
      ],
      ['no flag, expired', { usable: false, exists: true, batchTTL: 0 }, false, false],
      ['no flag, not on chain', { usable: false, exists: false, batchTTL: -1 }, false, false],
      ['missing', null, false, false],
    ])('%s: pending %s, propagating %s', (_, batch, pending, propagating) => {
      expect(isPendingStamp(batch)).toBe(pending);
      expect(isPropagatingStamp(batch)).toBe(propagating);
    });
  });
});

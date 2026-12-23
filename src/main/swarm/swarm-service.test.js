/**
 * The postage-batch predicates (swarm-service.js) publish readiness and the
 * Storage screen's batch list share.
 */

const {
  isUsableStamp,
  isPendingStamp,
  isPropagatingStamp,
  isFullStamp,
  hasPlaceholderTtl,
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

  // Round 30: Ant's placeholder lifetime (ten years, amount zero) is none.
  test.each([
    ['the placeholder, raw', { amount: '0', batchTTL: 315_360_000 }, true],
    ["the placeholder, as the core's duration", { amount: '0', duration: 315_360_000 }, true],
    ['ten years with an amount', { amount: '100000000000', batchTTL: 315_360_000 }, false],
    ['amount zero with another lifetime', { amount: '0', batchTTL: 315_359_999 }, false],
    ['no amount', { batchTTL: 315_360_000 }, false],
    ['nothing', null, false],
  ])('hasPlaceholderTtl: %s', (_, input, placeholder) => {
    expect(hasPlaceholderTtl(input)).toBe(placeholder);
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

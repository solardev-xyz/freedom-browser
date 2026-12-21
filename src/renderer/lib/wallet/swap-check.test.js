import { swapHeld, topUpHeld, nextHoldEnd } from './swap-check.js';

test("a swap holds while main's record does, through its end, as main counts it", () => {
  expect(swapHeld({ pendingSwap: { since: 0, until: 1000 } }, 1000)).toBe(true);
  expect(swapHeld({ pendingSwap: { since: 0, until: 1000 } }, 1001)).toBe(false);
  expect(swapHeld({ pendingSwap: null }, 0)).toBe(false);
  expect(swapHeld({ pendingSwap: { since: 0 } }, 0)).toBe(false);
  expect(swapHeld(null, 0)).toBe(false);
});

test('a top-up holds until main says it expired, or its end passes first on a quiet node', () => {
  expect(topUpHeld({ until: 1000, expired: false }, 1000)).toBe(true);
  expect(topUpHeld({ until: 1000, expired: false }, 1001)).toBe(false);
  expect(topUpHeld({ until: 1000, expired: true }, 0)).toBe(false);
  expect(topUpHeld(null, 0)).toBe(false);
});

test('the next hold end ahead, for a screen to look again', () => {
  const state = { pendingSwap: { until: 3000 }, pendingDeposit: { until: 2000, expired: false } };
  expect(nextHoldEnd(state, 0)).toBe(2000);
  expect(nextHoldEnd(state, 2500)).toBe(3000);
  expect(nextHoldEnd(state, 3000)).toBe(3000);
  expect(nextHoldEnd(state, 3001)).toBeNull();
  expect(nextHoldEnd({ pendingDeposit: { until: 2000, expired: true } }, 0)).toBeNull();
});

test('a confirmed top-up holds within its hour; past it, nothing is held back, whatever the balance (#1568)', () => {
  expect(topUpHeld({ landed: true, awaitingRead: true, expired: false, until: 9000 }, 5000)).toBe(true);
  expect(topUpHeld({ landed: true, awaitingRead: true, expired: true, until: 0 }, 5000)).toBe(false);
  expect(topUpHeld({ landed: true, awaitingRead: false, expired: true, until: 0 }, 5000)).toBe(false);
});

test("Top Up waits for main's latest hold on the chequebook, whichever record speaks (round 13 on #1568)", () => {
  // An unresolved attempt speaks until 2000; a confirmation holds to 9000.
  const both = { until: 2000, expired: false, holdUntil: 9000 };
  expect(topUpHeld(both, 2500)).toBe(true);
  expect(topUpHeld(both, 9000)).toBe(true);
  expect(topUpHeld(both, 9001)).toBe(false);
  // Nothing holds any more: an expired caution beside a deliberate top-up.
  expect(topUpHeld({ until: 2000, expired: true, holdUntil: null }, 0)).toBe(false);
  // The screen looks again at the speaking record's end, then at the last hold's.
  const state = { pendingDeposit: both };
  expect(nextHoldEnd(state, 0)).toBe(2000);
  expect(nextHoldEnd(state, 2001)).toBe(9000);
});

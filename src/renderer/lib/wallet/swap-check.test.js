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

test('a confirmed top-up whose balance was read before it stays held past its end, until a read since answers (#1568)', () => {
  expect(topUpHeld({ landed: true, awaitingRead: true, expired: true, until: 0 }, 5000)).toBe(true);
  expect(topUpHeld({ landed: true, awaitingRead: false, expired: true, until: 0 }, 5000)).toBe(false);
  expect(topUpHeld({ landed: true, awaitingRead: false, expired: false, until: 9000 }, 5000)).toBe(true);
});

import {
  openPayments,
  paymentNotes,
  swapHeld,
  topUpHeld,
  landedUnread,
  paymentTime,
  describePayment,
  describeOpenPayments,
  describePaymentNotes,
  describeSettledPayments,
  settledPayments,
} from './swap-check.js';

const HASH = `0x${'7'.repeat(64)}`;
const NOW = new Date(2026, 11, 21, 15, 0).getTime();
const AT = new Date(2026, 11, 21, 14, 5).getTime();
const topUp = {
  id: 'deposit|a',
  kind: 'deposit',
  amountPlur: '1000000000000000',
  at: AT,
  hash: HASH,
};
const swap = { id: 'swap|b', kind: 'swap', amountPlur: null, at: AT, hash: null };

test("main's open payments, by kind; notes apart; nothing from a state without them (#1571)", () => {
  const state = { payments: { open: [topUp, swap], notes: [topUp], landed: null } };
  expect(openPayments(state)).toEqual([topUp, swap]);
  expect(paymentNotes(state)).toEqual([topUp]);
  expect(topUpHeld(state)).toBe(true);
  expect(swapHeld(state)).toBe(true);
  expect(topUpHeld({ payments: { open: [swap] } })).toBe(false);
  expect(swapHeld({ payments: { open: [topUp] } })).toBe(false);
  for (const nothing of [null, {}, { payments: null }, { payments: { open: 'x', notes: 1 } }]) {
    expect(openPayments(nothing)).toEqual([]);
    expect(paymentNotes(nothing)).toEqual([]);
    expect(topUpHeld(nothing)).toBe(false);
  }
});

test('a landing counts for advice only once a balance read since its receipt is shown (the freshness rule)', () => {
  expect(
    landedUnread({ payments: { landed: { amountPlur: '1', at: AT, fresh: false } } })
  ).toMatchObject({ amountPlur: '1' });
  expect(
    landedUnread({ payments: { landed: { amountPlur: '1', at: AT, fresh: true } } })
  ).toBeNull();
  expect(landedUnread({ payments: { landed: null } })).toBeNull();
});

test('each payment in words: what, how much, when and its hash if known; the list says to check before paying again', () => {
  expect(paymentTime(AT, NOW)).toBe('14:05');
  expect(paymentTime(new Date(2026, 11, 20, 9, 30).getTime(), NOW)).toBe('Dec 20, 09:30');
  expect(paymentTime(undefined, NOW)).toBe('');
  expect(describePayment(topUp, NOW)).toBe('A top-up of 0.1 xBZZ started at 14:05 (0x77777777…7777)');
  // Sent only on the bridge's word that it was (round 21, #1571).
  // Its time is when it started (its admission), sent or not (round 25).
  expect(describePayment({ ...topUp, sent: true }, NOW)).toBe('A top-up of 0.1 xBZZ started at 14:05 and sent (0x77777777…7777)');
  expect(describePayment({ ...topUp, sent: false }, NOW)).toBe('A top-up of 0.1 xBZZ started at 14:05 (0x77777777…7777)');
  expect(describePayment(swap, NOW)).toBe('A swap of xDAI for xBZZ started at 14:05');
  expect(describeOpenPayments([topUp], NOW)).toBe(
    "A top-up of 0.1 xBZZ started at 14:05 (0x77777777…7777), waiting for confirmation. The balance can't tell whether it went through: check it before you pay again."
  );
  expect(describeOpenPayments([topUp, swap], NOW)).toContain('they went through');
  expect(describeOpenPayments([], NOW)).toBe('');
  // A swap's own amount is its xDAI, as the bridge saw it.
  expect(describePayment({ ...swap, amountWei: '432000000000000000' }, NOW)).toBe('A swap of 0.432 xDAI for xBZZ started at 14:05');
  expect(describePaymentNotes([topUp], NOW)).toBe(
    'Never confirmed: A top-up of 0.1 xBZZ started at 14:05 (0x77777777…7777). It no longer holds back a top-up.'
  );
  expect(describePaymentNotes([], NOW)).toBe('');
});

// Round 24 on #1571: Check Deposit shows each payment and whether it landed,
// the place every "may have gone out" points to.
test('settled payments in words: each once, sent, with whether it landed', () => {
  const landed = { ...topUp, sent: false, outcome: 'landed' };
  const reverted = { ...swap, amountWei: '432000000000000000', outcome: 'reverted' };
  expect(settledPayments({ payments: { settled: [landed] } })).toEqual([landed]);
  expect(settledPayments({ payments: {} })).toEqual([]);
  expect(describeSettledPayments([landed, reverted], NOW)).toBe(
    "Confirmed on Gnosis Chain: A top-up of 0.1 xBZZ started at 14:05 and sent (0x77777777…7777): landed; A swap of 0.432 xDAI for xBZZ started at 14:05 and sent: reverted, so its amount didn't move."
  );
  expect(describeSettledPayments([], NOW)).toBe('');
});

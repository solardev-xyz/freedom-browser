/**
 * Payments of the node's wallet that may still land (publish-setup-service.js
 * `payments`, kept with the profile, #1571): top-ups of the chequebook
 * deposit and swaps of xDAI for xBZZ. Only a verified receipt, or the bridge
 * handing one back, settles a payment; a balance never does. While one is
 * open (for a day), no screen says the deposit is used up or offers a plain
 * top-up: they list it, and offer to go on once the user has checked.
 */
import { formatXbzz } from './browsing-credit.js';

/** xDAI from wei as a decimal, trailing zeros dropped. */
function formatXdai(wei) {
  try {
    const value = BigInt(wei);
    const whole = value / 10n ** 18n;
    const fraction = (value % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : `${whole}`;
  } catch {
    return '?';
  }
}

/** Open payments holding back another (`{ id, kind, amountPlur, at, hash }`). */
export function openPayments(state) {
  return Array.isArray(state?.payments?.open) ? state.payments.open : [];
}

/** Open payments past their day, not dismissed: notes, holding nothing back. */
export function paymentNotes(state) {
  return Array.isArray(state?.payments?.notes) ? state.payments.notes : [];
}

/** A swap from the node's wallet that may still land. */
export function swapHeld(state) {
  return openPayments(state).some((payment) => payment.kind === 'swap');
}

/** A top-up that may still land. */
export function topUpHeld(state) {
  return openPayments(state).some((payment) => payment.kind === 'deposit');
}

/** The latest landing, when no balance read since it is shown: advice waits for one. */
export function landedUnread(state) {
  const landed = state?.payments?.landed;
  return landed && landed.fresh !== true ? landed : null;
}

/** "HH:MM" today, else "Mon D, HH:MM", of a time in ms, or ''. */
export function paymentTime(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return time;
  return `${date.toLocaleString('en-US', { month: 'short' })} ${date.getDate()}, ${time}`;
}

/**
 * One payment in words: what, how much, when, and its hash if known; with
 * `account`, the wallet a swap is from or the chequebook a top-up goes to,
 * where a screen lists it beside another that reads the account now.
 */
export function describePayment(payment, now = Date.now(), { account = false } = {}) {
  // As the chain bridge saw it: a top-up's xBZZ, a swap's xDAI.
  const what =
    payment.kind === 'swap'
      ? `A swap of ${payment.amountWei ? `${formatXdai(payment.amountWei)} xDAI` : 'xDAI'} for xBZZ`
      : `A top-up${payment.amountPlur ? ` of ${formatXbzz(payment.amountPlur)} xBZZ` : ''}`;
  const at = paymentTime(payment.at, now);
  const hash =
    typeof payment.hash === 'string'
      ? ` (${payment.hash.slice(0, 10)}…${payment.hash.slice(-4)})`
      : '';
  // The time is when it started (its admission); sent only on the bridge's
  // word that it was (`sent`): an admission alone may still be refused or
  // handed back.
  const started = at ? ` started at ${at}` : '';
  const of = !account ? '' : payment.kind === 'swap' ? (shortAddress(payment.wallet) ? ` from ${shortAddress(payment.wallet)}` : '') : shortAddress(payment.chequebook) ? ` into chequebook ${shortAddress(payment.chequebook)}` : '';
  return `${what}${of}${started}${payment.sent === true ? `${started ? ' and' : ','} sent` : ''}${hash}`;
}

/** The open payments in words, each "waiting for confirmation"; `account` as describePayment. */
export function describeOpenPayments(payments, now = Date.now(), { account = false } = {}) {
  if (payments.length === 0) return '';
  const lines = payments.map(
    (payment) => `${describePayment(payment, now, { account })}, waiting for confirmation`
  );
  const them = payments.length > 1 ? 'they' : 'it';
  return `${lines.join('. ')}. The balance can't tell whether ${them} went through: check it before you pay again.`;
}

/** Payments the chain settled that main still keeps (a day), each with its `outcome`. */
export function settledPayments(state) {
  return Array.isArray(state?.payments?.settled) ? state.payments.settled : [];
}

/**
 * Settled payments in words, each with whether it landed (#1571): with the
 * open ones and the notes, every payment main knows of and its state, one
 * line per transaction.
 */
export function describeSettledPayments(settled, now = Date.now()) {
  if (settled.length === 0) return '';
  // A revert moved none of its amount; a network fee may still have gone.
  const lines = settled.map((payment) => `${describePayment({ ...payment, sent: true }, now)}: ${payment.outcome === 'landed' ? 'landed' : 'reverted, so its amount didn\'t move'}`);
  return `Confirmed on Gnosis Chain: ${lines.join('; ')}.`;
}

/** Notes in words: open past their day, holding nothing back. */
export function describePaymentNotes(notes, now = Date.now()) {
  if (notes.length === 0) return '';
  // One a shown result points to stays listed, said on its line in place of
  // a Dismiss that would do nothing (`kept`, Codex round 27).
  const lines = notes.map((payment) => `${describePayment(payment, now)}${payment.kept === true ? ' (kept while its purchase is among the recent results)' : ''}`);
  return `Never confirmed: ${lines.join('; ')}. ${notes.length > 1 ? 'They no longer hold' : 'It no longer holds'} back a top-up.`;
}

/** The notes a Dismiss can clear: those no shown result keeps. */
export function dismissibleNotes(notes) {
  return notes.filter((payment) => payment.kept !== true);
}

/** An address as its ends: "0x1234…5678". */
function shortAddress(address) {
  return typeof address === 'string' && address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : '';
}

/**
 * A result's own transactions in words (main's `transactions`, Codex round
 * 27): each with its amount, the account it was made from (and a top-up's
 * chequebook), its hash and its state, whatever account the screens read
 * now. With none for a purchase that may have paid, what has no record here.
 */
export function describeTransactions(operation) {
  const transactions = Array.isArray(operation?.transactions) ? operation.transactions : [];
  if (transactions.length === 0) {
    // A failure or cancellation that didn't say it sent nothing (a missing
    // outcome is never "nothing sent") says what has no record here.
    const ended = operation?.phase === 'failed' || operation?.phase === 'cancelled';
    return ended && operation.outcome !== 'nothing-sent'
      ? 'Freedom recorded no top-up or swap of it. Network fees and storage payments have no record here.'
      : '';
  }
  const lines = transactions.map((tx) => {
    const amount = tx.kind === 'swap' ? (tx.amount ? `${formatXdai(tx.amount)} xDAI` : 'xDAI') : tx.amount ? `${formatXbzz(tx.amount)} xBZZ` : '';
    const what = tx.kind === 'swap' ? `A swap of ${amount} for xBZZ` : `A top-up${amount ? ` of ${amount}` : ''}`;
    const from = shortAddress(tx.wallet) ? ` from ${shortAddress(tx.wallet)}` : '';
    const to = tx.kind === 'deposit' && shortAddress(tx.chequebook) ? ` to chequebook ${shortAddress(tx.chequebook)}` : '';
    const hash = typeof tx.hash === 'string' ? ` (${tx.hash.slice(0, 10)}…${tx.hash.slice(-4)})` : '';
    const state = {
      landed: 'landed, by its verified receipt',
      reverted: "reverted, by its verified receipt, so its amount didn't move",
      'not-sent': 'handed back, never sent by this purchase',
    }[tx.state] ?? (tx.sent === true ? 'sent, waiting for confirmation' : 'waiting for confirmation');
    // The same transaction from another purchase, said beside this one's
    // own give-back (Codex round 29).
    const other = {
      landed: '; the same transaction from another purchase landed, by its verified receipt',
      reverted: "; the same transaction from another purchase reverted, by its verified receipt",
      sent: '; the same transaction from another purchase was sent and waits for confirmation',
      uncertain: '; the same transaction from another purchase may have been sent',
    }[tx.elsewhere] ?? '';
    return `${what}${from}${to}${hash}: ${state}${other}`;
  });
  return `Its transactions: ${lines.join('; ')}.`;
}

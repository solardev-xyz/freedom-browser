'use strict';

/**
 * The account the user saw when they approved a token that signs directly
 * (a wallet send, a manual x402 payment, a sign-in): its index, the
 * address shown and its kind, kept by the token until the token is used
 * (Codex's ninth look at #1566).
 *
 * The core's token binds the account's index, and an index can sign as
 * another address than the one shown: a locked vault account is shown by
 * the address its record stores, and once unlocked its key may be another.
 * So the flow that uses the token asks the core again right before it
 * signs, and goes on only while the account signs as the address and kind
 * that were approved (`stillApproved`): on any change it stops, and the
 * user is asked afresh.
 */

const { canonicalAddress } = require('./account-resolve');

// Tokens live two minutes; a few are ever outstanding at once.
const MAX_KEPT = 64;
const kept = new Map(); // token -> { index, address, type }

/** Keeps what the user approved `token` for: `{ index, address, type }`. */
function bind(token, account) {
  if (typeof token !== 'string' || !account) return;
  kept.delete(token);
  kept.set(token, { index: account.index, address: canonicalAddress(account.address), type: account.type ?? null });
  while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
}

/** What `token` was approved for, or null (a token main didn't mint, or one forgotten). */
function approvedFor(token) {
  return typeof token === 'string' ? (kept.get(token) ?? null) : null;
}

/** Forgets `token`'s account (the token used or burnt). */
function forget(token) {
  if (typeof token === 'string') kept.delete(token);
}

/**
 * The address and kind the core says account `account` signs as now
 * (`accounts.resolve`): a vault account's key while unlocked, a device's
 * recorded address; null for a vault the lock still stops (the core refuses
 * it as locked, and the flow offers the unlock).
 */
function signsAs(account) {
  const { typeOf } = require('./account-resolve');
  const type = typeOf(account);
  if (account?.kind === 'vault') return account.can_sign === true ? { address: canonicalAddress(account.address), type } : null;
  return { address: canonicalAddress(account?.recorded_address ?? account?.address), type };
}

/**
 * Throws, the token's account changed, unless `account` (the core's answer
 * now) signs as the address and kind `token` was approved for. A token with
 * no kept account (minted elsewhere) is the core's to check alone.
 */
function stillApproved(token, account) {
  const approved = approvedFor(token);
  if (!approved) return;
  const now = signsAs(account);
  if (now === null) return;
  if (account.index !== approved.index || now.type !== approved.type || (approved.address !== null && now.address !== approved.address)) {
    throw Object.assign(
      new Error('This account signs as another address than the one you approved, so nothing was signed. Check the account and try again.'),
      { code: 'ACCOUNT_CHANGED' }
    );
  }
}

module.exports = { bind, approvedFor, forget, signsAs, stillApproved };

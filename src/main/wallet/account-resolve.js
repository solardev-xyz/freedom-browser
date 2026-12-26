'use strict';

/**
 * Which account signs, as the identity core answers it (`accounts.resolve`,
 * freedom-core design 0013; freedom-browser #1566, option B). Main no longer
 * reads vault-meta.json for a decision: every path that signs, sends, mints
 * a token, removes an account or labels an approval asks here, and the core
 * answers as its own signing reads the file.
 *
 * Each answer maps to the browser's behaviour:
 * - `ok`: the account (`kind`, `address`, `recorded_address`, `can_sign`,
 *   `reason`). A `reason` other than `locked` is the refusal signing would
 *   answer, said here before anything is asked (`signingRefusal`); `locked`
 *   goes on, so the flow offers the unlock when the core asks for it.
 * - `ambiguous`: two records name the index, or more than one may sign for
 *   the address: refused, ACCOUNT_AMBIGUOUS.
 * - `absent`: no record at a device index, or no record holds the address:
 *   ACCOUNT_ABSENT by index; by address, no account (null).
 * - `unavailable` (by address): the vault is locked and a record only it
 *   could give an address to may be the one: ACCOUNTS_LOCKED, unlock first.
 * - `metadata: 'set_aside'`: the core found the file unreadable and moved it
 *   aside, so it answers as if there were none: ACCOUNTS_UNAVAILABLE.
 * - `storage`, or a reply too large to say (`state_unknown`):
 *   ACCOUNTS_UNAVAILABLE, "can't read the wallet's accounts right now".
 * - Before the metadata handoff the core answers `not_moved` (an older core
 *   `requirement_unmet`): its error goes on as it is, as its signing
 *   refuses then too.
 */

const UNREADABLE = "Freedom couldn't read the wallet's accounts right now. Try again.";
const AMBIGUOUS = "Two accounts in your wallet have this account's number, so Freedom can't tell which one this is.";
const AMBIGUOUS_ADDRESS = "More than one account in your wallet has this address, so Freedom can't tell which one signs.";
const ABSENT = 'Device account no longer exists; reconnect the device';
const LOCKED = 'Unlock your wallet so Freedom can tell which account this is.';

// `reason`'s refusals, as signing words them (wallet/signers.js before #1566).
const REASONS = Object.freeze({
  device_gone: ABSENT,
  safe: 'Safe accounts cannot sign directly — execute through the Safe flow',
  on_device: 'This account keeps its key on another device; sign via its device signer',
  path: "This account's derivation path can't be used to sign.",
  ledger_record: "This Ledger account's record doesn't match a key the Ledger signs with.",
  address: "This phone account's address names no key.",
  unknown_type: "Freedom doesn't know how to sign as this account.",
  index: 'This account number is past what can sign.',
  shadowed: AMBIGUOUS,
});

const coded = (message, code) => Object.assign(new Error(message), { code });

/**
 * The resolver over `ask(query, caller)`, the core's raw answer to
 * `accounts.resolve` (core/vault-backend.js `accounts.resolve`; a test's
 * fake core, test/helpers/accounts-resolve-core.js), and `vaultExists()`,
 * whether there is a vault (`vault.status`).
 *
 * No file (`metadata: none`) beside a vault isn't "no accounts": the
 * metadata is missing, not the accounts removed (Codex rounds 6 and 7 on
 * #1563, and the eighth look at #1566). So an answer that says an account
 * isn't there (`absent`, or no records at all) is ACCOUNTS_UNAVAILABLE
 * then, and nothing decides the account was removed.
 */
function createAccountResolve(ask, { vaultExists = async () => false } = {}) {
  /** Whether `answer` is no file beside a vault: then no account found is no answer. */
  async function missingBesideVault(answer) {
    return answer.metadata === 'none' && (await vaultExists()) === true;
  }

  /** The core's answer to `query`, its errors mapped (`storage`, `state_unknown`). */
  async function answerTo(query, caller) {
    let answer;
    try {
      answer = await ask(query, caller);
    } catch (err) {
      if (err?.code === 'storage' || err?.code === 'state_unknown' || err?.code === 'too_large') {
        throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
      }
      throw err;
    }
    if (!answer || typeof answer !== 'object') throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    if (answer.metadata === 'set_aside') throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    return answer;
  }

  /**
   * The account at `index`, as signing reads it: `{ account, unlocked }`.
   * Throws ACCOUNT_AMBIGUOUS, ACCOUNT_ABSENT or ACCOUNTS_UNAVAILABLE.
   */
  async function resolveIndex(index, { caller = null } = {}) {
    const answer = await answerTo({ index }, caller);
    if (answer.status === 'ambiguous') throw coded(AMBIGUOUS, 'ACCOUNT_AMBIGUOUS');
    if (answer.status === 'absent' && (await missingBesideVault(answer))) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    if (answer.status === 'absent') throw coded(ABSENT, 'ACCOUNT_ABSENT');
    if (answer.status !== 'ok' || !answer.account) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    return { account: answer.account, unlocked: answer.unlocked === true };
  }

  /**
   * The account that signs for `address` (`preferIndex`: the payment's
   * recorded index, which wins when it is a candidate): the account, or
   * null when no record holds it (`absent`). Throws ACCOUNT_AMBIGUOUS,
   * ACCOUNTS_LOCKED (`unavailable`: unlock first) or ACCOUNTS_UNAVAILABLE.
   */
  async function resolveAddress(address, { preferIndex = null, caller = null } = {}) {
    const query = { address };
    if (Number.isSafeInteger(preferIndex) && preferIndex >= 0) query.prefer_index = preferIndex;
    const answer = await answerTo(query, caller);
    if (answer.status === 'absent' && (await missingBesideVault(answer))) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    if (answer.status === 'absent') return null;
    if (answer.status === 'ambiguous') throw coded(AMBIGUOUS_ADDRESS, 'ACCOUNT_AMBIGUOUS');
    if (answer.status === 'unavailable') throw coded(LOCKED, 'ACCOUNTS_LOCKED');
    if (answer.status !== 'ok' || !answer.account) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    return answer.account;
  }

  /** Every record as the core reads it, with `duplicate` and `shadowed`: `{ accounts, activeIndex, unlocked }`. */
  async function resolveAll({ caller = null } = {}) {
    const answer = await answerTo({}, caller);
    if (!Array.isArray(answer.accounts)) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    if (await missingBesideVault(answer)) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    return { accounts: answer.accounts, activeIndex: answer.active_index ?? null, unlocked: answer.unlocked === true };
  }

  /**
   * The active account's index, as the core reads it (`accounts.resolve
   * {}`'s `active_index`): the account an x402 payment or the wallet's own
   * send acts as (Codex's eighth look at #1566). A file the core set aside,
   * or can't read now, is ACCOUNTS_UNAVAILABLE, never index 0.
   */
  async function resolveActiveIndex({ caller = null } = {}) {
    const answer = await answerTo({}, caller);
    // No file beside a vault names no active account: the core's 0 then is
    // its default, not the one last used (Codex's ninth look at #1566), so
    // nothing acts as it unasked.
    if (await missingBesideVault(answer)) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    const active = answer.active_index;
    if (!Number.isSafeInteger(active) || active < 0) throw coded(UNREADABLE, 'ACCOUNTS_UNAVAILABLE');
    return active;
  }

  return { resolveIndex, resolveAddress, resolveAll, resolveActiveIndex };
}

/** The refusal signing would answer for `account`, or null: it signs, or only the lock stops it. */
function signingRefusal(account) {
  if (!account) return coded(ABSENT, 'ACCOUNT_ABSENT');
  if (account.can_sign === true || account.reason === 'locked') return null;
  return coded(REASONS[account.reason] ?? REASONS.unknown_type, account.reason === 'shadowed' ? 'ACCOUNT_AMBIGUOUS' : 'ACCOUNT_REFUSED');
}

// The core's `kind`, as main's record types name it.
const TYPES = Object.freeze({ vault: 'mnemonic', ledger: 'ledger', phone: 'remote', safe: 'safe' });

/** `account`'s record type (identity-manager.js WALLET_TYPES), or null for one the core doesn't know. */
const typeOf = (account) => TYPES[account?.kind] ?? null;

/**
 * An address in any form a record may hold, as the core reads it (with or
 * without `0x`, any valid case, ICAP; `0X` refused), checksummed: to
 * compare a stored address the core hands back as it is stored (a Safe's
 * owners) with the core's `recorded_address`. Null for anything else.
 */
function canonicalAddress(value) {
  if (typeof value !== 'string' || value.startsWith('0X')) return null;
  const { getAddress } = require('ethers');
  try {
    return getAddress(/^[0-9a-fA-F]{40}$/.test(value) ? `0x${value}` : value);
  } catch {
    return null;
  }
}

/** `message` with `then` after it, as two sentences: "…the device. Nothing was asked." */
const withSentence = (message, then) => `${/[.!?]$/.test(message) ? message : `${message}.`} ${then}`;

/** Whether `error` is one of this module's refusals (a decision, not a fault). */
const isAccountRefusal = (error) =>
  ['ACCOUNTS_UNAVAILABLE', 'ACCOUNTS_LOCKED', 'ACCOUNT_AMBIGUOUS', 'ACCOUNT_ABSENT', 'ACCOUNT_REFUSED'].includes(error?.code);

// The app's: the core's own answer (core/vault-backend.js).
const resolver = createAccountResolve(
  (query, caller) => require('../core/vault-backend').vaultBackend.accounts.resolve(query, caller),
  { vaultExists: async () => (await require('../core/vault-backend').vaultBackend.status())?.exists === true }
);

module.exports = {
  UNREADABLE,
  createAccountResolve,
  ...resolver,
  signingRefusal,
  typeOf,
  isAccountRefusal,
  withSentence,
  canonicalAddress,
};

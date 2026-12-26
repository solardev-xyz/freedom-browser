'use strict';

/**
 * A Safe's accounts as the identity core reads them (`accounts.resolve {}`,
 * wallet/account-resolve.js `resolveAll`; freedom-core design 0013): the
 * one check each Safe step makes before it shows, signs, proposes, deploys
 * or completes anything (Codex's fifth, sixth and eighth looks at #1566).
 * The core signs for a Safe with the first record at each index, so main
 * goes on only where each account it names is one record the core reads.
 *
 * - **The Safe:** its index is named by one record only, a Safe's (`kind`
 *   'safe'), and where the step knows the Safe's address (main's record of
 *   it, `fromRecord`), that record's `recorded_address` is it.
 * - **Each owner:** its index is named by one record only. Where the Safe's
 *   state names the owner's address (the core's board and message states,
 *   which give it as the owner's record stores it: with or without `0x`,
 *   any case, ICAP), that record's `recorded_address` is it, compared once
 *   both are checksummed (`canonicalAddress`). Before the core has a state
 *   (a proposal, a message's start, an activation), the owners are the
 *   indexes main's record of the Safe lists.
 * - **The executor,** where a state names one: its index is named by one
 *   record only.
 *
 * Anything else is refused ACCOUNT_UNKNOWN, in plain words, with `reason`
 * saying which account (`safe`, `owner`, `executor`). Accounts the core
 * can't read now (account-resolve.js's refusals) refuse the same way, with
 * `reason: 'unreadable'`; before the metadata handoff the core's own error
 * (`not_moved`) goes on as it is, as its signing refuses then too.
 */

const ACCOUNT_UNKNOWN = 'ACCOUNT_UNKNOWN';

const UNREADABLE_TEXT = "Freedom couldn't read the wallet's accounts right now, so nothing was signed or sent. Try again.";
const SAFE_DUPLICATE_TEXT =
  "Two accounts in your wallet have this Safe's number, so Freedom can't tell which one it is. Nothing was signed or sent.";
const SAFE_CHANGED_TEXT = "This Safe isn't the account in your wallet at its number any more, so nothing was signed or sent.";
const OWNER_DUPLICATE_TEXT =
  "Two accounts in your wallet have the number of one of this Safe's owners, so Freedom can't tell which one signs. Nothing was signed or sent.";
const OWNER_CHANGED_TEXT =
  "An owner of this Safe isn't the account in your wallet at its number any more, so nothing was signed or sent.";
const EXECUTOR_DUPLICATE_TEXT =
  "Two accounts in your wallet have the number of the account that pays this Safe's network fees, so Freedom can't tell which one pays. Nothing was signed or sent.";

const refusal = (message, reason) => Object.assign(new Error(message), { code: ACCOUNT_UNKNOWN, reason });

const resolve = () => require('../account-resolve');

/**
 * What main's record of Safe `safeIndex` names, for a step the core has no
 * state for yet: its address, and its owners by index. A record that isn't
 * a Safe's with an address and a list of owners is refused.
 */
function fromRecord(safeIndex) {
  const { getWalletRecord, WALLET_TYPES } = require('../../identity-manager');
  const record = getWalletRecord(safeIndex);
  if (record?.type !== WALLET_TYPES.SAFE || typeof record.address !== 'string' || !Array.isArray(record.owners)) {
    throw refusal(SAFE_CHANGED_TEXT, 'safe');
  }
  return { address: record.address, owners: record.owners.map((index) => ({ index })) };
}

/** What a state of the core's names (a send's board, a message session's): its owners and their addresses, and its executor. */
function fromState(state) {
  const owners = Array.isArray(state?.owners) ? state.owners : [];
  return {
    owners: owners.map((owner) => ({ index: owner?.index, address: owner?.address ?? null })),
    executorIndex: state?.executorIndex ?? null,
  };
}

/**
 * @param {object} [deps]
 * @param {() => Promise<{accounts: object[]}>} [deps.resolveAll] every record as the core
 *   reads it (account-resolve.js `resolveAll`).
 */
function createSafeAccounts({ resolveAll = () => resolve().resolveAll() } = {}) {
  /**
   * The wallet's accounts as the core reads them, by index: the first
   * record at each, as signing reads it, and `duplicates`, the indexes more
   * than one record names.
   */
  async function read() {
    let accounts;
    try {
      ({ accounts } = await resolveAll());
    } catch (err) {
      if (resolve().isAccountRefusal(err)) throw refusal(UNREADABLE_TEXT, 'unreadable');
      throw err;
    }
    const wallets = new Map();
    wallets.duplicates = new Set();
    for (const account of Array.isArray(accounts) ? accounts : []) {
      if (!Number.isSafeInteger(account?.index)) continue;
      if (account.duplicate === true) wallets.duplicates.add(account.index);
      if (!wallets.has(account.index)) wallets.set(account.index, account);
    }
    return wallets;
  }

  /**
   * Whether `wallets` hold, at `index`, an account whose recorded address is
   * `address` in any form a record may hold, and, for a vault account the
   * core derives now (unlocked), whose key is that address too: a record
   * storing a stale address would sign as another key (Codex's ninth look at
   * #1566).
   */
  function holds(wallets, index, address) {
    const { canonicalAddress } = resolve();
    const named = canonicalAddress(address);
    const account = wallets.get(index);
    if (named === null || canonicalAddress(account?.recorded_address) !== named) return false;
    return !(account.kind === 'vault' && account.can_sign === true && canonicalAddress(account.address) !== named);
  }

  /**
   * Safe `safeIndex` and the accounts `safe` names (`{ address?, owners,
   * executorIndex? }`; an owner `{ index, address? }`, its address compared
   * where it is given), each one account in `wallets`; or the refusal.
   */
  function verify(wallets, safeIndex, { address = null, owners = [], executorIndex = null } = {}) {
    if (wallets.duplicates.has(safeIndex)) throw refusal(SAFE_DUPLICATE_TEXT, 'safe');
    if (wallets.get(safeIndex)?.kind !== 'safe') throw refusal(SAFE_CHANGED_TEXT, 'safe');
    if (address !== null && !holds(wallets, safeIndex, address)) throw refusal(SAFE_CHANGED_TEXT, 'safe');
    for (const owner of owners) {
      if (!Number.isSafeInteger(owner?.index)) throw refusal(OWNER_CHANGED_TEXT, 'owner');
      if (wallets.duplicates.has(owner.index)) throw refusal(OWNER_DUPLICATE_TEXT, 'owner');
      if (Object.hasOwn(owner, 'address') && !holds(wallets, owner.index, owner.address)) {
        throw refusal(OWNER_CHANGED_TEXT, 'owner');
      }
    }
    if (Number.isSafeInteger(executorIndex) && wallets.duplicates.has(executorIndex)) {
      throw refusal(EXECUTOR_DUPLICATE_TEXT, 'executor');
    }
  }

  /**
   * Safe `safeIndex` and the accounts `safe` names checked against the
   * core's reading (`wallets`, one made already, else one made now):
   * resolves the reading, by index, or refuses ACCOUNT_UNKNOWN.
   */
  async function check(safeIndex, safe, wallets = null) {
    const reading = wallets ?? (await read());
    verify(reading, safeIndex, safe);
    return reading;
  }

  /** Safe `safeIndex` as main's record names it (`fromRecord`), its owners `owners` where a state names them. */
  async function checkRecord(safeIndex, { owners = null } = {}) {
    const named = fromRecord(safeIndex);
    return check(safeIndex, owners === null ? named : { address: named.address, owners });
  }

  return { read, verify, check, checkRecord };
}

const shared = createSafeAccounts();

/**
 * The core's `expect` for Safe `safeIndex`'s own steps: the Safe at the
 * address main's record of it holds (wallet/approved-accounts.js
 * `expectSafe`), or null for none.
 */
function expectFor(safeIndex) {
  let named;
  try {
    named = fromRecord(safeIndex);
  } catch {
    return null;
  }
  return require('../approved-accounts').expectSafe(named.address);
}

module.exports = {
  ACCOUNT_UNKNOWN,
  createSafeAccounts,
  expectFor,
  fromRecord,
  fromState,
  check: shared.check,
  checkRecord: shared.checkRecord,
};

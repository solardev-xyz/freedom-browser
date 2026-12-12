/**
 * Safe send orchestration — a user-paced task board, not a pipeline.
 *
 * Collecting owner signatures is fundamentally asynchronous: devices
 * need to be plugged in or fetched, and the user decides which owner
 * signs when. So the API is granular — prepare and propose once, sign one
 * owner at a time, execute as its own idempotent step — and every
 * intermediate state is the identity core's (one pending SafeTx per Safe,
 * `safe-pending.json`), so a rejection, an unreachable device, or an app
 * restart never loses collected signatures. A signature failure is an
 * OWNER-row fact, never a transaction failure.
 *
 * Every step is freedom-cored's (freedom-core design 0016, SAFE-3;
 * `core-sends.js`): the wallet's own send prepared, approved and proposed
 * there, the board `safe.pending`'s (`getSafeSendState` and
 * `getAllSafeSendStates` resolve it), its owners `safe.sign_owner`'s, its
 * discard `safe.discard`'s, and its execution `safe.execute`'s, signed by
 * the executor with the core's token, journaled and broadcast, then told
 * (`safe.executed`): the executor's fee the core's check stops is
 * confirmed by the ask main holds (`fee_ack`), never with a token. A
 * site's send (under the hello's `safe3`) is the core's too: its `{ device
 * }` token, minted for the page and bound to the SafeTx the core's prompt
 * showed, proposed under the page (`proposeSiteSafeSend`), and its
 * execution run past the site's guard (`guardSiteSafeSend`). Main builds
 * no SafeTx and writes no pending entry itself.
 *
 * This module also tells each pending SafeTx's outcome (`onSafeSendSettled`)
 * and holds the guards of the page requests that started a site's SafeTx.
 */

const { codedError, SAFE_SITE_WITHDRAWN, SAFE_SITE_WITHDRAWING } = require('./errors');

const core = () => require('./core-sends');

// Who hears a pending SafeTx's outcome (onSafeSendSettled).
const settledListeners = new Set();

/**
 * Hear each pending SafeTx's outcome as main records it: `{ safeIndex,
 * safeTxHash, outcome: 'executed', hash }` once its execution lands, or
 * `{ safeIndex, safeTxHash, outcome: 'discarded' }` once it is discarded.
 * A page's Safe send waits on this for its answer (page/page-core-sends.js),
 * whichever screen executed or discarded it. Returns the way to stop.
 *
 * @param {(event: object) => void} listener
 * @returns {() => void}
 */
function onSafeSendSettled(listener) {
  if (typeof listener !== 'function') return () => {};
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

// A site's SafeTx: the guard of the page request that started it, by SafeTx
// hash (guardSiteSafeSend).
const siteGuards = new Map();

/**
 * A page's request guards the site's SafeTx it started (freedom-core design
 * 0011, PRQ-5b, "After a waiting signature or send"). Before each execution
 * of it, `guard(execute)` checks the site's name and key, and that the
 * requesting document is live, and runs `execute` itself in the same run as
 * its last check, or throws SAFE_SITE_WITHDRAWN. The execution waits on the
 * core's answer, the site's turn and the executor's signer, so the same
 * guard runs again at its last step: after the executor's signature and
 * before the first commit, or before a held execution's bytes go out again
 * (core-sends.js `underSiteGuard`). Returns the way to stop.
 *
 * A site's SafeTx with no guard (its request has ended, its page gone, or
 * main restarted since) is never executed for the site either. Whenever the
 * check fails, the SafeTx isn't executed: it stays pending as the wallet's
 * own, with no site, for the user to execute or discard: the site is taken
 * from an execution already held for it (a first attempt committed, then not
 * sent), durably, and only then from the SafeTx. If the held execution's
 * records can't be rewritten, nothing changes and nothing is sent
 * (SAFE_SITE_WITHDRAWING): the next attempt, with no guard, tries again.
 *
 * @param {string} safeTxHash
 * @param {(execute: () => Promise<object>) => Promise<object>} guard
 * @returns {() => void}
 */
function guardSiteSafeSend(safeTxHash, guard) {
  if (typeof safeTxHash !== 'string' || typeof guard !== 'function') return () => {};
  siteGuards.set(safeTxHash, guard);
  return () => {
    if (siteGuards.get(safeTxHash) === guard) siteGuards.delete(safeTxHash);
  };
}

/** The guard a page's request holds for the site's SafeTx `safeTxHash`, or null. */
function siteGuardFor(safeTxHash) {
  return typeof safeTxHash === 'string' ? siteGuards.get(safeTxHash) ?? null : null;
}

function siteWithdrawing() {
  return codedError(
    "The site that asked for this transaction no longer holds it, so it wasn't sent. " +
      "The wallet couldn't record it as your own yet: try again.",
    SAFE_SITE_WITHDRAWING
  );
}

function siteWithdrawn() {
  return codedError(
    "The site that asked for this transaction no longer holds it, so it wasn't sent for the site. " +
      "It is now your wallet's own: execute it again, or discard it.",
    SAFE_SITE_WITHDRAWN
  );
}

function settled(event) {
  for (const listener of [...settledListeners]) {
    try {
      listener(Object.freeze({ ...event }));
    } catch {
      // One listener's failure never changes the outcome, or what the others hear.
    }
  }
}

/**
 * The board's render model: a promise of the core's board for the Safe
 * (`safe.pending`), null when nothing is pending.
 *
 * @returns {Promise<{safeIndex: number, chainId: number, safeTxHash: string,
 *   threshold: number, collected: number,
 *   owners: Array<{index: number, address: string|null, type: string, signed: boolean}>,
 *   executorIndex: number|null, display: Object, createdAt: number,
 *   status: 'awaiting'|'superseded'}|null>}
 */
function getSafeSendState(safeIndex) {
  return core().readState(safeIndex);
}

/**
 * Sign the pending SafeTx: without `ownerIndex` the vault owners' sweep,
 * with one that owner (`safe.sign_owner`), naming the SafeTx the board
 * showed (`safeTxHash`). A Ledger owner signs under main's approval record
 * of the SafeTx (ledger-owners.js). No owner is confirmed again with a
 * token: its proposal authorized them, and an `approval` is refused.
 *
 * @param {number} safeIndex
 * @param {number} [ownerIndex]
 * @param {{ safeTxHash?: string, approval?: null }} [options]
 * @returns {Promise<Object>} SafeSendState
 */
function signSafePending(safeIndex, ownerIndex, { safeTxHash = null, approval = null } = {}) {
  return core().signOwner(safeIndex, ownerIndex, { safeTxHash, approval });
}

/**
 * Execute the fully-signed SafeTx through the executor EOA (`safe.execute`
 * with the core's token). Idempotent: called automatically by the board at
 * threshold and re-called safely after any failure (signatures survive —
 * the SafeTx nonce only advances when an execution lands; a held execution
 * is sent again as it was).
 *
 * `feeConfirmation`: `{ feeAskId }`, the user's confirmation of the fee ask
 * main holds; `safeTxHash` required; `asker`, the chrome that asks
 * (core-sends.js). A site's SafeTx runs past its request's guard
 * (`siteGuardFor`).
 *
 * @param {number} safeIndex
 * @param {{ feeConfirmation?: Object, safeTxHash?: string, asker?: object }} [options]
 * @returns {Promise<Object>} SafeSendState; on success carries
 *   `executed: {hash, explorerUrl}`
 */
async function executeSafePending(safeIndex, { feeConfirmation = null, safeTxHash = null, asker = null } = {}) {
  const state = await core().execute(safeIndex, { feeConfirmation, safeTxHash, asker });
  if (state?.status === 'executed') {
    settled({ safeIndex, safeTxHash: state.safeTxHash, outcome: 'executed', hash: state.executed.hash });
  }
  return state;
}

/**
 * Render models of every pending SafeTx, across all Safes — the wallet's
 * "unfinished transactions" overview: a promise of the core's board
 * (`safe.pending`).
 * @returns {Promise<Array<Object>>} SafeSendStates
 */
function getAllSafeSendStates() {
  return core().readStates();
}

/**
 * The name the core gave a damaged pending-transactions file it set aside,
 * as the board last said (main's #1086), or null.
 */
function getPendingSetAside() {
  return core().pendingSetAside();
}

/**
 * Discard the pending SafeTx the board shows (`safeTxHash`, required;
 * collected signatures are thrown away): `safe.discard`. Refused while a
 * step of the Safe runs.
 */
async function cancelSafeSend(safeIndex, { safeTxHash = null } = {}) {
  const outcome = await core().discard(safeIndex, { safeTxHash });
  if (outcome) settled(outcome);
}

/**
 * The chrome's confirmation of its own Safe send, the SafeTx prepared by
 * the core, approved and its design 0016 `safe-send` minted
 * (`wallet:confirm-signing`); and that token's SafeTx proposed
 * (`wallet:safe-send`).
 */
function confirmSafeSend(options) {
  return core().confirmWalletSend(options);
}

function proposeSafeSend(options) {
  return core().propose(options);
}

/**
 * A site's Safe send (core-sends.js `proposeForSite`): the core's `{
 * device }` token for the page and its handle, binding the SafeTx the
 * core's prompt showed, recorded and proposed under the page. Resolves the
 * board's state.
 *
 * @param {{ safeIndex: number, payload: object, token: string, handle: string,
 *   page: object, display?: object }} options
 */
function proposeSiteSafeSend(options) {
  return core().proposeForSite(options);
}

/**
 * The chrome's execution of the SafeTx `safeTxHash` its board shows
 * (`wallet:safe-execute`). Its fee confirmation is `{ feeAskId }`, the ask
 * main showed that chrome (core-sends.js): with the approvals document on
 * (`approvals`), asked in the window's panel, the chrome's word counting
 * for nothing; with it off, the chrome's own confirmation of the ask shown
 * to it, twice for a fee above the threshold (`confirmFeeOnChrome`).
 *
 * @param {{ sender: object, safeIndex: number, safeTxHash?: string,
 *   feeConfirmation?: object, approvals: object|null }} options
 */
async function executeChromeSafeSend({ sender, safeIndex, safeTxHash = null, feeConfirmation = null, approvals }) {
  let confirmed = feeConfirmation ?? null;
  const askId = typeof confirmed?.feeAskId === 'string' ? confirmed.feeAskId : null;
  if (askId !== null && approvals) {
    const outcome = await core().confirmOfferedFee({ approvals, sender, safeIndex, askId });
    if (!outcome.approved) throw codedError(outcome.error, outcome.code);
    confirmed = outcome.feeConfirmation;
  } else if (askId !== null) {
    confirmed = core().confirmFeeOnChrome(safeIndex, askId, sender);
  }
  return executeSafePending(safeIndex, { feeConfirmation: confirmed, safeTxHash, asker: sender ?? null });
}

module.exports = {
  confirmSafeSend,
  proposeSafeSend,
  proposeSiteSafeSend,
  executeChromeSafeSend,
  signSafePending,
  executeSafePending,
  getSafeSendState,
  getAllSafeSendStates,
  getPendingSetAside,
  cancelSafeSend,
  onSafeSendSettled,
  guardSiteSafeSend,
  // core-sends.js's execution of a site's SafeTx.
  siteGuardFor,
  siteWithdrawn,
  siteWithdrawing,
};

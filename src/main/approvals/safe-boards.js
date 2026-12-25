'use strict';

/**
 * The Safe signing boards in the approvals document (freedom-core design
 * 0011, "The approvals document"; step APS-3b).
 *
 * Three boards collect a Safe's owner signatures:
 *
 *   eth.safe_message   a page's Safe message, after the user approved the
 *                      Safe's `eth.sign` (or the site's rule answered);
 *   eth.safe_send      a page's Safe send, after the user approved its
 *                      `eth.send`;
 *   wallet.safe_board  the wallet's own SafeTx: after its `wallet.safe_send`
 *                      approval, or a parked one taken up again.
 *
 * Main runs each board as a loop and the chrome
 * renders none of them. Each turn main reads its own state of the session
 * or the SafeTx and shows the board in the window's panel with main's view
 * of it: the Safe, the threshold, the signatures collected, the owners
 * (with main's names for them), the SafeTx main holds (a send's) or the
 * method (a message's), and the executor. The message session's token,
 * main's own capability for the session, never goes into a view.
 *
 * The user picks one choice and presses Approve: an owner to sign with, or
 * (a send) discarding the SafeTx, which asks again before it discards.
 * Main does it, and shows the board again with the new state. A Ledger or a
 * phone owner shows the panel's device wait while main signs: the
 * decision's invocation is answered (`released`) only once the step is
 * done. A locked vault asks for its unlock in the panel. Reject leaves the
 * board: a send's SafeTx waits (parked, as before), a message is cancelled.
 *
 * Once the threshold is met, main completes a message (the caller,
 * `page-devices.js`) or executes a send. An executor's fee the fee check
 * stops for is asked in the panel as `wallet.executor_send`, from the offer
 * main itself made, and asked again above the threshold
 * (`wallet-approvals.js`). A failed execution shows the board with the
 * reason and a "try again" choice; a SafeTx another transaction superseded
 * offers only its discard. An attempt that didn't land, or one the user
 * stopped (the fee or the unlock declined), keeps every later board for
 * that SafeTx at "try again", across restarts (wallet/safe/execution-holds.js):
 * only the proposal's approval executes on its own, once.
 *
 * A send's board is bound to one SafeTx (its hash): the one its page's
 * request started, or (the wallet's) the one pending when it opens. Each
 * turn reads that entry's state and SafeTx together, and each step after a
 * wait (a signature, a discard, an execution) names it, in the same run as
 * the step (`safe-transactions.js` refuses another). Once another SafeTx,
 * or none, is pending, the board ends (`gone`): a choice made on one SafeTx
 * never acts on another.
 *
 * The wallet's board lives as long as its window. Closed during a device's
 * or the unlock's wait, the board ends there: nothing more is asked or
 * executed. A signature the device returns meanwhile is kept, on the SafeTx
 * it was made for, which waits (parked) as after Reject.
 *
 * A board's decision mints nothing (`page-requests.js`): the Safe's request
 * was approved, and its one token minted, before the board opened. A send
 * board's state and steps are the core's (freedom-core design 0016,
 * SAFE-3; `coreSends`): its proposal authorized every owner, so no token is
 * minted again, and its executor's fee is the core's offer, confirmed in
 * the panel by the ask main holds for it (`fee_ack`), with no
 * 'executor-send' token. A Ledger or phone owner signs only under main's
 * approval record of the SafeTx (SAFE-3's PR 8; the phone-owners plan's
 * P1): with none (main restarted since the
 * approval: SAFE_APPROVAL_NEEDED), the "confirm again" step shows
 * `wallet.safe_send` from the pending entry's fields, and the user's
 * approval there is main's decision alone, which records the SafeTx anew
 * (`confirmLedgerOwnerAgain`); the owner then signs under it.
 *
 * Two of the core's states offer less (SAFE-3's PR 9; `core-sends.js`).
 * An entry from an older version (`older`: no proposal mark of the core's,
 * so no owner signs it) has no sweep and no automatic execution: its board
 * says so and offers its discard, and its execution ("Send") only once it
 * has its threshold. A Safe whose setup changed outside Freedom
 * (`setupChanged`) offers only the discard.
 *
 * Each turn, and right before an owner signs or a send executes, the Safe,
 * its owners and the executor must each be one account the core reads,
 * each owner's record holding the address the state names
 * (wallet/safe/safe-accounts.js). A message's board refuses otherwise
 * (ACCOUNT_UNKNOWN). A send's offers only the discard, shown as a changed
 * Safe's board is (Codex's eighth look at #1566): its entry can still be
 * discarded, and nothing else is signed or executed for it. Accounts the
 * core can't read now refuse either board, and so does a send's state that
 * can't be read again right before its execution (Codex's ninth look at
 * #1566): an execution is checked on the state it reads then, never on one
 * read before.
 */

const { withHashOnlyTarget } = require('../wallet/ledger/hash-only-warning');
const { memoryExecutionHolds } = require('../wallet/safe/execution-holds');
const { canonicalAddress } = require('../wallet/account-resolve');
const { createSafeAccounts, fromState } = require('../wallet/safe/safe-accounts');

const BOARD_KINDS = Object.freeze({
  MESSAGE: 'eth.safe_message',
  SEND: 'eth.safe_send',
  WALLET: 'wallet.safe_board',
});
const BOARD_KIND_SET = new Set(Object.values(BOARD_KINDS));

// What a board shows: the owners to sign with, an execution to try again,
// a superseded SafeTx's discard, or a discard to confirm; on the core, an
// entry from an older version (its discard, and its execution at the
// threshold), or a changed Safe's discard.
const STEPS = Object.freeze({
  COLLECT: 'collect',
  RETRY: 'retry',
  SUPERSEDED: 'superseded',
  DISCARD: 'discard',
  OLDER: 'older',
  CHANGED: 'changed',
});
// The names the core gives what changed of a Safe's setup (design 0016).
const SETUP_NAMES = new Set(['singleton', 'owners', 'threshold', 'guard', 'handler', 'module']);

// A device's own "declined" is a row's note; a closed QR is no note at all.
const DECLINED = new Set(['LEDGER_USER_REJECTED', 'REMOTE_USER_REJECTED']);
const QUIET = new Set(['REMOTE_USER_CANCELLED']);
const FEE_CHECK_NEEDS_CONFIRMATION = 'FEE_CHECK_NEEDS_CONFIRMATION';
const SAFE_NEEDS_FUNDS = 'SAFE_NEEDS_FUNDS';
// Another SafeTx (or none) pending than the one the step names.
const SAFE_DISCARDED = 'SAFE_DISCARDED';
// No Safe approval held for the SafeTx: it is confirmed again first.
const SAFE_APPROVAL_NEEDED = 'SAFE_APPROVAL_NEEDED';
// The most of main's own error message a view carries.
const MAX_MESSAGE = 300;

const noChoices = (raw) => (Object.keys(raw).length === 0 ? {} : null);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const messageOf = (err) =>
  typeof err?.message === 'string' && err.message.length > 0 ? err.message.slice(0, MAX_MESSAGE) : null;

const approved = (decision) => decision?.approve === true;

/**
 * What a board's decision may choose, for the view main shows: an unsigned
 * owner of that view to sign with, its execution tried again, or (a send's)
 * discard; an older entry's execution ("Send") once it has its threshold.
 * Anything else is refused, and the prompt stays.
 */
function boardChoices(board, view) {
  const unsigned = new Set(view.owners.filter((owner) => !owner.signed).map((owner) => owner.index));
  return (raw) => {
    if (!isPlainObject(raw)) return null;
    const keys = Object.keys(raw);
    if (raw.action === 'sign') {
      return view.step === STEPS.COLLECT &&
        keys.length === 2 &&
        keys.includes('owner') &&
        Number.isSafeInteger(raw.owner) &&
        unsigned.has(raw.owner)
        ? { action: 'sign', owner: raw.owner }
        : null;
    }
    if (keys.length !== 1) return null;
    if (raw.action === 'retry') return view.step === STEPS.RETRY ? { action: 'retry' } : null;
    if (raw.action === 'discard') return board === 'send' ? { action: 'discard' } : null;
    if (raw.action === 'send') {
      return board === 'send' && view.step === STEPS.OLDER && view.collected >= view.threshold ? { action: 'send' } : null;
    }
    return null;
  };
}

/** What changed of the Safe's setup, as a send's state says (core-sends.js), or null. */
function setupChangedOf(state) {
  return Array.isArray(state?.setupChanged) ? state.setupChanged.filter((name) => SETUP_NAMES.has(name)) : null;
}

// Whether window `windowId` is open: then `onClosed` runs once it closes,
// until the returned stop is called. Null for a window already closed.
function defaultWatchWindow(windowId, onClosed) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.fromId(windowId);
  if (!win || win.isDestroyed()) return null;
  win.once('closed', onClosed);
  return () => {
    try {
      win.removeListener('closed', onClosed);
    } catch {
      // Gone with its window.
    }
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<{accounts: object[]}>} [deps.resolveAccounts] every record as the
 *   core reads it (`accounts.resolve {}`, wallet/account-resolve.js `resolveAll`).
 * @param {(chainId: number) => string|null} [deps.chainName]
 * @param {(chainId: number) => string|null} [deps.nativeSymbol]
 * @param {object} deps.sends `{ state(i), sign(i, owner?, safeTxHash), execute(i, options),
 *   cancel(i, safeTxHash), tx(i, safeTxHash), refresh?(i) }` (`safe-transactions.js`): `state`
 *   and `tx` read synchronously, `tx` the SafeTx main holds while it is `safeTxHash`'s; `sign`,
 *   `cancel` and `execute` (`options.safeTxHash`) refuse another SafeTx with SAFE_DISCARDED.
 *   `refresh`, where the state is the core's (SAFE-3), reads it again before each turn reads it.
 * @param {object} deps.messages `{ state(i, token), sign(i, owner?, token) }` (`core-messages.js`).
 * @param {(err: Error) => boolean} [deps.isVaultLocked]
 * @param {(windowId: number, spec: object) => Promise<object>} deps.walletPrompt
 *   a window's own prompt (`page-requests.js`).
 * @param {(windowId: number, view: object) => Promise<object>} deps.walletUnlock
 *   a window's own vault unlock (`page-requests.js`).
 * @param {(windowId: number, offer: object) => Promise<object|null>} deps.confirmExecutorFee
 *   the executor's fee asked in the panel: the fee confirmation, or null.
 * @param {(windowId: number, safeIndex: number, call: object) => Promise<object|null>} [deps.confirmSafeSend]
 *   a pending SafeTx confirmed again in the panel for a Ledger owner
 *   (`confirmLedgerOwnerAgain`): the board's confirmation, or null.
 * @param {(tx: object) => object|null} [deps.transferOf]
 * @param {(windowId: number, onClosed: Function) => (Function|null)} [deps.watchWindow]
 *   a window's close heard, until the stop it returns; null for a window closed already.
 * @param {object} [deps.executionHolds] which SafeTx waits for "Try again"
 *   (wallet/safe/execution-holds.js): the app's is durable, in its file and
 *   the intent journal; a test's default is in memory.
 */
// A wallet board's opening, settled: one of its prompts was shown.
const OPENED = 'opened';

function createSafeBoards({
  resolveAccounts = () => require('../wallet/account-resolve').resolveAll(),
  chainName = () => null,
  nativeSymbol = () => null,
  sends,
  messages,
  isVaultLocked = (err) => err?.code === 'VAULT_LOCKED',
  walletPrompt,
  walletUnlock,
  confirmExecutorFee,
  confirmSafeSend: confirmSafeAgain = async () => null,
  transferOf = () => null,
  watchWindow = defaultWatchWindow,
  executionHolds = memoryExecutionHolds(),
}) {
  // The Safes whose wallet board is open: one at a time each.
  const walletBoards = new Map(); // safeIndex -> { opening }: the board starting or up
  // A SafeTx whose last execution attempt didn't land, or that the user
  // stopped (its fee or its unlock declined), waits for "Try again" on every
  // board that shows it next, a page's or the wallet's, in this run of main
  // or a later one (Codex rounds 2 and 3 on #1563): its proposal's approval
  // executes it once, at its threshold, and a retry is the user's own
  // decision. Durable (execution-holds.js): an execution held in the intent
  // journal, or main's mark of the attempt. Checked right before every
  // execution a board would run on its own.
  const holds = executionHolds;
  // One automatic execution at a time per SafeTx, across a page's boards and
  // the wallet's (Codex round 4 on #1563): from the check of its record
  // through its fee and unlock prompts to its end. Another board waits its
  // turn, then reads the record again, and finds that attempt's mark.
  const autoTurns = new Map(); // `${safeIndex}:${hash}` -> the turn's end
  async function autoTurn(safeIndex, safeTxHash) {
    const key = `${safeIndex}:${String(safeTxHash).toLowerCase()}`;
    let done;
    const mine = new Promise((resolve) => {
      done = resolve;
    });
    const before = autoTurns.get(key) ?? Promise.resolve();
    const chain = before.then(() => mine);
    autoTurns.set(key, chain);
    await before;
    return () => {
      done();
      if (autoTurns.get(key) === chain) autoTurns.delete(key);
    };
  }
  const quietly = (step) => {
    try {
      step();
    } catch {
      // A mark main couldn't save stays for this run (execution-holds.js).
    }
  };

  // The Safe, its owners and the executor, each one account as the core
  // reads them (wallet/safe/safe-accounts.js; Codex's fifth, sixth and
  // eighth looks at #1566).
  const safeAccounts = createSafeAccounts({ resolveAll: resolveAccounts });

  const nameOf = (wallets, index) => {
    const name = wallets.get(index)?.name;
    return typeof name === 'string' ? name : '';
  };
  const addressOf = (value) => (typeof value === 'string' ? value : null);

  function accountOf(wallets, index) {
    const account = wallets.get(index);
    return { index, name: nameOf(wallets, index), address: addressOf(account?.address ?? account?.recorded_address) };
  }

  function chainOf(chainId) {
    let name;
    let symbol;
    try {
      name = chainName(chainId) || null;
    } catch {
      name = null;
    }
    try {
      symbol = nativeSymbol(chainId) || null;
    } catch {
      symbol = null;
    }
    return { id: chainId, name, symbol: symbol || 'xDAI' };
  }

  function decimal(value) {
    try {
      const n = BigInt(value ?? 0);
      return n < 0n ? '0' : n.toString();
    } catch {
      return '0';
    }
  }

  // The SafeTx main holds, as it executes it.
  function txOf(source) {
    const data = typeof source?.data === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(source.data) ? source.data.toLowerCase() : '0x';
    return { to: typeof source?.to === 'string' ? source.to : '', value: decimal(source?.value), data };
  }

  /**
   * Main's view of a board: no token, nothing the chrome said. Each account
   * as the core's reading `wallets` names it: its name, and its recorded
   * address, checksummed (a state gives an owner's address as its record
   * stores it). A refused board's (`wallets` null: its accounts aren't each
   * one account, so it offers only the discard) names none of them, and
   * shows each owner by the address its Safe knows it by.
   */
  function viewOf(board, safeIndex, state, { step, notes, error, wallets }) {
    const account = (index) => (wallets ? accountOf(wallets, index) : { index, name: '', address: null });
    const view = {
      safe: account(safeIndex),
      threshold: state.threshold,
      collected: state.collected,
      owners: (Array.isArray(state.owners) ? state.owners : []).map((owner) => ({
        index: owner.index,
        name: wallets ? nameOf(wallets, owner.index) : '',
        address: wallets ? addressOf(wallets.get(owner.index)?.recorded_address) : canonicalAddress(owner.address),
        type: typeof owner.type === 'string' ? owner.type : 'mnemonic',
        signed: owner.signed === true,
      })),
      notes: [...notes].map(([owner, note]) => ({ owner, note: note.note, message: note.message })),
      step,
      error,
    };
    if (board === 'message') {
      view.method = state.display?.method === 'personal_sign' ? 'personal_sign' : 'eth_signTypedData_v4';
      return view;
    }
    // Read with the state, from the same entry (`runBoard`).
    const tx = txOf(state.tx);
    let transfer;
    try {
      transfer = transferOf(tx) || null;
    } catch {
      transfer = null;
    }
    view.chain = chainOf(state.chainId);
    view.tx = tx;
    view.transfer = transfer;
    view.executor = wallets && Number.isSafeInteger(state.executorIndex) ? accountOf(wallets, state.executorIndex) : null;
    // A changed Safe's board names what changed, as the core said.
    if (step === STEPS.CHANGED) view.changed = setupChangedOf(state) ?? [];
    return view;
  }

  /**
   * One board, from its first view to its end. `ask({ view, choices,
   * released })` shows the board and settles with the decision; `unlock`
   * asks for the vault unlocked and resolves whether it is; `confirmFee`
   * asks for the executor's fee. The decision names the handle of the
   * prompt it was made on (`page-requests.js`), for a Ledger owner's
   * hash-only warning. Resolves with the board's outcome:
   * `complete` (a message whose threshold is met), `executed`, `parked`,
   * `discarded`, `rejected` (a message), `closed`, `gone` (nothing left to
   * show, or another SafeTx pending than the board's), or `{ error }`.
   * `safeTxHash` binds a send's board to that SafeTx; without it, to the
   * one pending as it opens. `signal`, aborted, ends the board after the
   * wait it is in (`closed`). `windowId`: the window it shows in, where
   * the request's own isn't (the wallet's board).
   */
  async function runBoard(
    board,
    {
      safeIndex,
      safeTxHash = null,
      token = null,
      ask,
      unlock,
      confirmFee,
      confirmSafe = async () => null,
      signal = null,
      windowId = null,
    }
  ) {
    // The SafeTx a send's board shows and acts on, once known.
    let bound = board === 'message' || typeof safeTxHash !== 'string' ? null : safeTxHash;
    // A send's state and the SafeTx it shows, read in one run from the
    // board's entry: null once another one, or none, is pending.
    const sendState = () => {
      const state = sends.state(safeIndex);
      if (!state || typeof state.safeTxHash !== 'string') return null;
      if (bound === null) bound = state.safeTxHash;
      if (state.safeTxHash !== bound) return null;
      const tx = sends.tx(safeIndex, bound);
      return tx ? { ...state, tx } : null;
    };
    const api =
      board === 'message'
        ? {
            state: () => messages.state(safeIndex, token),
            sign: (owner) => messages.sign(safeIndex, owner, token),
          }
        : {
            state: sendState,
            sign: (owner, confirmation) =>
              confirmation
                ? sends.signConfirmed(safeIndex, owner, bound, confirmation)
                : sends.sign(safeIndex, owner, bound),
          };
    // After each wait: the window closed (the wallet's board), or the
    // board's SafeTx no longer the one pending, ends the board.
    const ended = () => {
      if (signal?.aborted === true) return { outcome: 'closed', reason: 'closed' };
      if (board === 'message') return null;
      let current;
      try {
        current = sends.state(safeIndex)?.safeTxHash;
      } catch {
        current = null;
      }
      return bound !== null && current === bound ? null : { outcome: 'gone' };
    };
    const notes = new Map(); // owner index -> { note, message }
    let error = null; // { code, message }: why the last execution didn't land
    // The user chose "Try again" on this board since its last attempt: the
    // next execution is that decision's, whatever the durable record says.
    let retryChosen = false;
    // The attempt goes on: its fee confirmed, or the vault unlocked, in it.
    let continuing = false;
    // An attempt that didn't land, or the user stopped: shown, and kept
    // durably for the boards after this one.
    // Written only while the board's SafeTx is still the Safe's pending one
    // (Codex round 5 on #1563): a late answer on a discarded or replaced
    // SafeTx writes nothing.
    const stillPending = () => {
      let current;
      try {
        current = sends.state(safeIndex)?.safeTxHash;
      } catch {
        current = null;
      }
      return bound !== null && typeof current === 'string' && current.toLowerCase() === String(bound).toLowerCase();
    };
    const failed = (reason) => {
      error = reason;
      retryChosen = false;
      if (stillPending()) quietly(() => holds.mark(safeIndex, bound, reason));
    };
    let confirming = false; // a send's discard, asked again
    let sending = false; // an older entry's execution, chosen ("Send")
    let feeConfirmation = null;
    // The last decision's invocation, answered once what it started is done.
    let release = () => {};
    const releasePrevious = () => {
      const done = release;
      release = () => {};
      done();
    };
    // The board's state, read again: null when none (or another SafeTx) is
    // pending, or when the read fails. `strict`, a read that fails throws
    // instead: an execution never goes on from the state last read.
    const readState = async ({ strict = false } = {}) => {
      try {
        if (board !== 'message' && sends.refresh) await sends.refresh(safeIndex);
        return (await api.state()) || null;
      } catch (err) {
        if (strict) throw err;
        return null;
      }
    };

    /**
     * The wallet's accounts for `state`, as the core reads them now: the
     * reading, by index, once the Safe, its owners (each at the address the
     * state names) and the executor are each one account (safe-accounts.js).
     * Otherwise a send's board gets null, and offers only its discard, so an
     * entry already pending can still be discarded (Codex's eighth look at
     * #1566); a message's board, and accounts the core can't read now,
     * refuse (ACCOUNT_UNKNOWN). Nothing is signed or executed on either.
     */
    const accountsFor = async (state) => {
      try {
        return await safeAccounts.check(safeIndex, fromState(state));
      } catch (err) {
        if (board !== 'message' && err?.code === 'ACCOUNT_UNKNOWN' && err.reason !== 'unreadable') return null;
        throw err;
      }
    };

    // `handle`: the board prompt's the decision was made on (`ask` names it);
    // `shown`, the state the board showed it on.
    async function signOwner(owner, handle, shown) {
      notes.delete(owner);
      let confirmation = null;
      let confirmed = false;
      for (let attempt = 0; ; attempt += 1) {
        // After the wait it follows (the board's decision, an unlock, the
        // SafeTx confirmed again), right before the owner signs: the Safe
        // and its owners still each one account, as the core reads them now
        // (Codex's eighth look at #1566). A send's that aren't shows its
        // board again, offering only the discard; a message's refuses.
        if ((await accountsFor(shown)) === null || ended()) return;
        try {
          // A Ledger owner's hash-only warning shows in this board's
          // waiting state: for that very approval (the prompt's handle) and
          // the owner row the user picked, never another board's with the
          // same owner (wallet/ledger/hash-only-warning.js; LDG-3's PR 11).
          const target = { windowId, owner, handle: typeof handle === 'string' ? handle : undefined };
          await withHashOnlyTarget(target, () => api.sign(owner, confirmation));
          return;
        } catch (err) {
          confirmation = null;
          // Not the board's SafeTx: the next turn ends the board.
          if (err?.code === SAFE_DISCARDED) return;
          if (err?.code === SAFE_APPROVAL_NEEDED && board !== 'message' && !confirmed) {
            // The SafeTx confirmed again, as the wallet's own, once.
            confirmed = true;
            releasePrevious();
            const call = sends.call(safeIndex, bound);
            try {
              confirmation = call ? await confirmSafe(call) : null;
            } catch {
              confirmation = null;
            }
            if (ended()) return;
            if (confirmation) continue;
            notes.set(owner, { note: 'failed', message: messageOf(err) });
            return;
          }
          if (attempt === 0 && isVaultLocked(err)) {
            releasePrevious();
            if (await unlock('sign')) {
              if (ended()) return;
              continue;
            }
            notes.set(owner, { note: 'locked', message: null });
            return;
          }
          if (DECLINED.has(err?.code)) notes.set(owner, { note: 'declined', message: null });
          else if (!QUIET.has(err?.code)) notes.set(owner, { note: 'failed', message: messageOf(err) });
          return;
        }
      }
    }

    // A send's execution: its outcome, or null to show the board again.
    async function execute() {
      releasePrevious();
      // Its executor and owners still each one account, as the core reads
      // them, on its state read again now: otherwise the board shows again,
      // offering only its discard. A read that fails ends the board with
      // its error, and none pending ends it: the check is never skipped
      // (Codex's ninth look at #1566: a failed `safe.pending` read after the
      // fee's approval executed the SafeTx last read, its accounts
      // unchecked).
      const current = await readState({ strict: true });
      if (!current) return { outcome: 'gone' };
      if ((await accountsFor(current)) === null) return null;
      // The board's SafeTx, named in the same run as its execution.
      const end = ended();
      if (end) return end;
      const confirmation = feeConfirmation;
      feeConfirmation = null;
      let result;
      try {
        result = await sends.execute(safeIndex, {
          ...(confirmation ? { feeConfirmation: confirmation } : {}),
          safeTxHash: bound,
        });
      } catch (err) {
        if (err?.code === SAFE_DISCARDED) {
          quietly(() => holds.clear(safeIndex, bound));
          return { outcome: 'gone' };
        }
        if (isVaultLocked(err)) {
          if (!(await unlock('send'))) failed({ code: 'locked', message: null });
          else continuing = true;
          return null;
        }
        if (err?.code === FEE_CHECK_NEEDS_CONFIRMATION && isPlainObject(err.offer)) {
          // Main's own offer, never the chrome's copy of it.
          let confirmed;
          try {
            confirmed = await confirmFee(err.offer);
          } catch {
            confirmed = null;
          }
          if (confirmed) {
            feeConfirmation = confirmed;
            continuing = true;
          } else failed({ code: 'fee', message: null });
          return null;
        }
        failed({ code: err?.code === SAFE_NEEDS_FUNDS ? 'needs-funds' : 'failed', message: messageOf(err) });
        return null;
      }
      quietly(() => holds.clear(safeIndex, bound));
      if (result?.status === 'executed' && typeof result.executed?.hash === 'string') {
        return {
          outcome: 'executed',
          safeTxHash: result.safeTxHash,
          display: result.display,
          executed: { hash: result.executed.hash, explorerUrl: result.executed.explorerUrl ?? null },
        };
      }
      // Superseded: the board says so. Anything else is no execution.
      if (result?.status !== 'superseded') failed({ code: 'failed', message: null });
      return null;
    }

    // On the core (a send's): an entry from an older version, which no
    // owner signs, and a Safe whose setup changed, which nothing signs or
    // executes for.
    const olderOf = (state) => board !== 'message' && state?.older === true;
    const changedOf = (state) => board !== 'message' && setupChangedOf(state) !== null;

    try {
      let state = await readState();
      // Before anything signs or executes on its own: a send whose accounts
      // aren't each one sweeps nothing.
      const opened = state ? await accountsFor(state) : null;
      // The sweep when a board opens: the free vault signatures.
      if (
        opened &&
        state.status !== 'superseded' &&
        !olderOf(state) &&
        !changedOf(state) &&
        state.collected < state.threshold
      ) {
        try {
          await api.sign(undefined);
        } catch {
          // A locked vault: its owners stay rows to sign.
        }
      }
      for (;;) {
        // The window closed during the last wait (a device's, the unlock's,
        // the fee's): nothing more is asked or executed.
        if (signal?.aborted === true) return { outcome: 'closed', reason: 'closed' };
        state = await readState();
        if (!state) return { outcome: 'gone' };
        const wallets = await accountsFor(state);
        const superseded = board !== 'message' && state.status === 'superseded';
        // A send whose accounts aren't each one offers only its discard, as
        // a changed Safe's does.
        const changed = !superseded && (wallets === null || changedOf(state));
        // An older entry executes only once its "Send" is chosen.
        const older = olderOf(state) && !sending;
        if (!superseded && !changed && !older && !confirming && !error && state.collected >= state.threshold) {
          if (board === 'message') return { outcome: 'complete' };
          // An execution the board would run on its own: the one the
          // proposal's approval allows, once. Never one of a SafeTx whose
          // attempt was started before, on this board or another, unless the
          // user chose "Try again" here (or "Send", an older entry's). Read
          // with the hash the board is bound to, however late it bound, in
          // the SafeTx's turn, and kept before it starts.
          if (!retryChosen && !sending) {
            const leave = await autoTurn(safeIndex, bound);
            try {
              const stale = ended();
              if (stale) return stale;
              let pending;
              try {
                pending = await holds.needsRetry(safeIndex, bound, state.chainId);
              } catch {
                pending = { code: 'failed', message: null };
              }
              // Still the Safe's pending SafeTx after the journal's answer.
              const gone = ended();
              if (gone) return gone;
              if (!pending && holds.marked(safeIndex, bound)) pending = { code: 'failed', message: null };
              if (!pending && !holds.attempt(safeIndex, bound)) {
                // Not kept: nothing starts on its own. "Try again" is the user's.
                pending = { code: 'failed', message: null };
              }
              if (pending) {
                error = pending;
                continue;
              }
              let done = await execute();
              while (!done && continuing) {
                continuing = false;
                done = await execute();
              }
              if (done) return done;
              continue;
            } finally {
              continuing = false;
              leave();
            }
          }
          const done = await execute();
          if (done) return done;
          continue;
        }
        const step = confirming
          ? STEPS.DISCARD
          : superseded
            ? STEPS.SUPERSEDED
            : changed
              ? STEPS.CHANGED
              : error
                ? STEPS.RETRY
                : olderOf(state)
                  ? STEPS.OLDER
                  : STEPS.COLLECT;
        const view = viewOf(board, safeIndex, state, { step, notes, error, wallets });
        const stale = ended();
        if (stale) return stale;
        let releaseThis;
        const released = new Promise((resolve) => {
          releaseThis = resolve;
        });
        // Shown first, then the last decision answered: the panel goes from
        // one board to the next without closing between them.
        const pending = ask({ view, choices: boardChoices(board, view), released });
        releasePrevious();
        release = releaseThis;
        const decision = await pending;
        if (decision?.error) return { error: decision.error };
        if (decision?.closed) return { outcome: 'closed', reason: decision.closed };
        // A choice on the SafeTx shown, and only while it is still pending.
        const end = ended();
        if (end) return end;
        if (!approved(decision)) {
          if (confirming) {
            // "Keep": back to the board.
            confirming = false;
            continue;
          }
          return { outcome: board === 'message' ? 'rejected' : 'parked' };
        }
        const choice = decision.choices || {};
        if (choice.action === 'discard') {
          if (!confirming) {
            confirming = true;
            continue;
          }
          confirming = false;
          try {
            await sends.cancel(safeIndex, bound);
          } catch (err) {
            if (err?.code === SAFE_DISCARDED) return { outcome: 'gone' };
            error = { code: 'failed', message: messageOf(err) };
            continue;
          }
          quietly(() => holds.clear(safeIndex, bound));
          return { outcome: 'discarded', safeTxHash: bound };
        }
        confirming = false;
        if (choice.action === 'retry') {
          // The user's decision: this board executes once more. The mark
          // stays until the SafeTx executes, is discarded or is superseded.
          error = null;
          retryChosen = true;
          continue;
        }
        if (choice.action === 'send') {
          // The older entry's execution, chosen: the next turn runs it.
          sending = true;
          continue;
        }
        if (choice.action === 'sign') await signOwner(choice.owner, decision.handle, state);
      }
    } finally {
      releasePrevious();
    }
  }

  const unlockWith = (prompt) => async (reason) => {
    try {
      return approved(await prompt({ kind: 'vault.unlock', view: { reason }, choices: noChoices }));
    } catch {
      return false;
    }
  };

  /** A page's Safe message, its session `token` main's: `complete` once its owners have signed. */
  function runMessageBoard(context, { safeIndex, token }) {
    return runBoard('message', {
      safeIndex,
      token,
      ask: ({ view, choices, released }) => context.prompt({ kind: BOARD_KINDS.MESSAGE, view, choices, released }),
      unlock: unlockWith((spec) => context.prompt(spec)),
      confirmFee: async () => null,
    });
  }

  /**
   * A page's Safe send, the SafeTx `safeTxHash` its request started:
   * `executed`, `parked` or `discarded`, among others.
   */
  function runSendBoard(context, { safeIndex, safeTxHash }) {
    return runBoard('send', {
      safeIndex,
      safeTxHash,
      ask: ({ view, choices, released }) => context.prompt({ kind: BOARD_KINDS.SEND, view, choices, released }),
      unlock: unlockWith((spec) => context.prompt(spec)),
      confirmFee: (offer) => confirmExecutorFee(context.requester?.window, offer),
      confirmSafe: (call) => confirmSafeAgain(context.requester?.window, safeIndex, call),
    });
  }

  /**
   * The wallet's own board for the Safe's pending SafeTx, in window
   * `windowId`'s panel: a window prompt, shown whichever tab is in front.
   * One at a time per Safe (`open` for another while it runs). It ends
   * when its window closes, whatever wait it is in. `onOpened` runs once its
   * first prompt is in the panel; a board that ends before (no window,
   * nothing pending, a prompt refused, an execution needing no prompt) never
   * runs it. Resolves with how the board ended.
   */
  async function openWalletBoard(windowId, safeIndex, { onOpened = () => {} } = {}) {
    if (!Number.isInteger(windowId)) return { outcome: 'no-window' };
    if (!Number.isSafeInteger(safeIndex) || safeIndex < 0) return { outcome: 'gone' };
    // The Safe's board, starting or up (any window's): this request shares
    // its opening, and its end stays with the window that started it
    // (#1599). Opened, this one is `open`; ended before it showed, this one
    // ends so too.
    const running = walletBoards.get(safeIndex);
    if (running) {
      const first = await running.opening;
      if (first === OPENED) {
        onOpened();
        return { outcome: 'open' };
      }
      return first.ended;
    }
    const lifetime = new AbortController();
    let unwatch;
    try {
      unwatch = watchWindow(windowId, () => lifetime.abort());
    } catch {
      unwatch = null;
    }
    if (typeof unwatch !== 'function') return { outcome: 'no-window' };
    // Starting until one of the board's prompts is shown in the panel (its
    // own, or a step before it: the vault's unlock, the executor's fee),
    // which is when it is open (`onOpened`). A prompt queued behind another
    // and closed unseen, or refused, opens nothing.
    let settleOpening;
    const opening = new Promise((resolve) => (settleOpening = resolve));
    let opened = false;
    const shown = () => {
      if (opened) return;
      opened = true;
      settleOpening(OPENED);
      onOpened();
    };
    walletBoards.set(safeIndex, { opening });
    let outcome;
    try {
      outcome = await runBoard('send', {
        safeIndex,
        signal: lifetime.signal,
        windowId,
        ask: ({ view, choices, released }) =>
          walletPrompt(windowId, { kind: BOARD_KINDS.WALLET, view, choices, released, onShown: shown }),
        unlock: async (reason) => {
          try {
            return approved(await walletUnlock(windowId, { reason }, { onShown: shown }));
          } catch {
            return false;
          }
        },
        confirmFee: (offer) => confirmExecutorFee(windowId, offer, { onShown: shown }),
        confirmSafe: (call) => confirmSafeAgain(windowId, safeIndex, call),
      });
      return outcome;
    } finally {
      settleOpening({ ended: outcome ?? { outcome: 'closed', reason: 'closed' } });
      walletBoards.delete(safeIndex);
      unwatch();
    }
  }

  return { runMessageBoard, runSendBoard, openWalletBoard, viewOf, boardChoices };
}

/**
 * The executor's fee, asked in window `windowId`'s panel as
 * `wallet.executor_send` (`wallet-approvals.js`): the core's offer
 * (freedom-core design 0016, SAFE-3; the plan's point 8), the ask main
 * holds for the Safe, shown with the core's verdict and confirmed by its ID
 * (`fee_ack`), never minted as an 'executor-send' token. Resolves with the
 * fee confirmation `executeSafePending` takes, or null.
 */
async function confirmExecutorFee(windowId, offer, { onShown } = {}) {
  const approvals = require('./wallet-approvals').getWalletApprovals();
  if (!Number.isInteger(windowId) || !isPlainObject(offer)) return null;
  if (typeof offer.feeAskId !== 'string' || !Number.isSafeInteger(offer.safeIndex)) return null;
  const { confirmOfferedFee } = require('../wallet/safe/core-sends');
  const outcome = await confirmOfferedFee({ approvals, windowId, safeIndex: offer.safeIndex, askId: offer.feeAskId, onShown });
  return outcome.approved ? outcome.feeConfirmation : null;
}

/**
 * A Ledger or phone owner's SafeTx confirmed again (freedom-core design 0016, "Approval records"; SAFE-3's PR 8, the plan's
 * point 6), in window `windowId`'s panel as `wallet.safe_send`, shown from
 * the pending entry's fields that main reads itself (`call` names only the
 * board's SafeTx): main's decision only, nothing minted, which records the
 * approval (`safe/core-sends.js` `confirmAgain`). Resolves the board's
 * confirmation, `{ recorded: safeTxHash }`, or null.
 */
async function confirmLedgerOwnerAgain(windowId, safeIndex, call) {
  const approvals = require('./wallet-approvals').getWalletApprovals();
  if (!Number.isInteger(windowId) || typeof call?.safeTxHash !== 'string') return null;
  const { confirmAgain } = require('../wallet/safe/core-sends');
  const approved = await confirmAgain({ approvals, windowId, safeIndex, safeTxHash: call.safeTxHash });
  return approved ? { recorded: call.safeTxHash } : null;
}

/**
 * A send board's steps (freedom-core design 0016, SAFE-3;
 * `safe/core-sends.js`): its state the core's board, read again
 * before each turn (`refresh`, `safe.pending`) and in between as last read
 * (`state`), its SafeTx's call as the core's state shows it (`tx`), and
 * each step the core's, naming the board's SafeTx. No token is minted
 * again: its proposal authorized every owner. A Ledger or phone owner with
 * no approval record main holds (SAFE_APPROVAL_NEEDED) is confirmed again
 * (`call` names the board's SafeTx for `confirmLedgerOwnerAgain`), and
 * then signs (`signConfirmed`) under the record that decision made.
 */
function coreSends(transactions) {
  const cached = (safeIndex) => require('../wallet/safe/core-sends').cachedState(safeIndex);
  return {
    refresh: (safeIndex) => transactions().getSafeSendState(safeIndex),
    state: (safeIndex) => cached(safeIndex),
    sign: (safeIndex, owner, safeTxHash) => transactions().signSafePending(safeIndex, owner, { safeTxHash }),
    execute: (safeIndex, options) => transactions().executeSafePending(safeIndex, options),
    cancel: (safeIndex, safeTxHash) => transactions().cancelSafeSend(safeIndex, { safeTxHash }),
    call: (_safeIndex, safeTxHash) => (typeof safeTxHash === 'string' ? { safeTxHash } : null),
    signConfirmed: async (safeIndex, owner, safeTxHash, confirmation) => {
      // A token is never presented on the core.
      if (typeof confirmation === 'string') {
        require('../wallet/signing-confirmation').discardConfirmation(confirmation);
        throw new Error('This transaction needs no new confirmation');
      }
      // Main's own record of the decision (`confirmLedgerOwnerAgain`) is
      // what the owner signs under, read again by the step itself.
      return transactions().signSafePending(safeIndex, owner, { safeTxHash });
    },
    tx: (safeIndex, safeTxHash) => {
      const state = cached(safeIndex);
      return state && state.safeTxHash === safeTxHash ? (state.call ?? null) : null;
    },
  };
}

let shared = null;
/** The app's one instance. */
function getSafeBoards() {
  if (!shared) {
    const registry = () => require('../networks/network-registry').getAllNetworks() || {};
    const transactions = () => require('../wallet/safe/safe-transactions');
    const safeMessages = () => require('../wallet/safe/core-messages');
    const pageRequests = () => require('../page/page-requests').getPageRequests();
    shared = createSafeBoards({
      chainName: (chainId) => registry()?.[chainId]?.name ?? null,
      nativeSymbol: (chainId) => {
        const symbol = registry()?.[chainId]?.nativeSymbol;
        return typeof symbol === 'string' ? symbol : null;
      },
      sends: coreSends(transactions),
      messages: {
        state: (safeIndex, token) => safeMessages().state(safeIndex, token),
        sign: (safeIndex, owner, token) => safeMessages().sign(safeIndex, owner, token),
      },
      isVaultLocked: (err) =>
        err?.code === 'VAULT_LOCKED' || require('../wallet/vault-errors').isVaultLockedError(err),
      walletPrompt: (windowId, spec) => pageRequests().walletPrompt(windowId, spec),
      walletUnlock: (windowId, view, options) => pageRequests().walletUnlock(windowId, view, options),
      confirmExecutorFee,
      confirmSafeSend: confirmLedgerOwnerAgain,
      transferOf: (tx) => require('./wallet-approvals').transferOf(tx),
      executionHolds: require('../wallet/safe/execution-holds').getExecutionHolds(),
    });
  }
  return shared;
}

module.exports = {
  BOARD_KINDS,
  BOARD_KIND_SET,
  STEPS,
  boardChoices,
  createSafeBoards,
  confirmExecutorFee,
  confirmLedgerOwnerAgain,
  coreSends,
  getSafeBoards,
};

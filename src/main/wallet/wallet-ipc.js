/**
 * Wallet IPC Handlers
 *
 * Registers IPC handlers for wallet operations.
 */

const { ipcMain } = require('electron');
const QRCode = require('qrcode');
const { getAllBalances, getBalancesWithCache, clearBalanceCache } = require('./balance-service');
const { getChain, getAllChains } = require('./chains');
const { testProvider } = require('./provider-manager');
const {
  estimateGas,
  getGasPrices,
  buildErc20TransferData,
  parseAmount,
  getTransactionStatus,
  waitForTransaction,
  namesOwnFees,
} = require('./transaction-service');
const { signAndRecord, KINDS: PAYMENT_KINDS } = require('./tx-recorder');
const { intentFailure } = require('./intent-ipc');
const { redactedHandler } = require('./rpc-errors');
const { forSenderWindow } = require('../windows/request-window');
const { getSigner } = require('./signers');
const { LEDGER_ERROR_CODES, createLedgerError } = require('./ledger/errors');
const { isVaultLockedError } = require('./vault-errors');
const {
  KINDS: CONFIRM_KINDS,
  NOT_CONFIRMED,
  isPageKind,
  bindingFor,
  issueConfirmation,
  confirmationFor,
  discardConfirmation,
  withConfirmation,
} = require('./signing-confirmation');
const {
  FEE_CHECK_ASK_AGAIN,
  checkFees,
  feeNotShownError,
} = require('./fee-check');
const { guestHostedBy } = require('./agent-tab-custody');

// x402's refusals of a payment its card can't pay any more, at the
// approvals panel as at Pay (x402/intercept.js `STALE_AUTO_PAY`,
// `SUPERSEDED_PAYMENT`): the card hands over on them (#1599).
const X402_HANDOFF_CODES = new Set(['X402_STALE_AUTO_PAY', 'X402_SUPERSEDED']);

// The renderer's context is display data for the history row. An intent
// key in it would name a held intent to send again, outside this request's
// authorization: keys come only from main's own callers (Safe execution and
// deployment), so any key-like field is dropped here.
const RENDERER_KEY_FIELD = /^(intent_?key|key)$/i;

// A send's payment-history context: the renderer's display data, tagged
// with the kind main gives it.
function buildTxRecordContext(kind, context = {}) {
  const display = Object.fromEntries(
    Object.entries(context ?? {}).filter(([name]) => !RENDERER_KEY_FIELD.test(name))
  );
  return { ...display, kind };
}

// The page kinds, whose methods main serves (freedom-core design 0011,
// "Approval tokens"; PRQ-5): `personal_sign` and `eth_signTypedData_v4`
// (PRQ-5a) and `eth_sendTransaction` (PRQ-5b), from a Safe account too. The
// identity core mints their tokens on its own prompt for a page's request
// (`eip1193.request`, design 0012; main has no page issuer since APB-5b),
// so the chrome's `wallet:confirm-signing` refuses them,
// and a Safe send that names a site with them (`isPageKind`). The signing
// handlers refuse the chrome's `{ autoApprove, webContentsId }` claim
// outright: main reads a site's rules itself, for the requester's attested
// key, and no other kind has a rule. The wallet's own kinds stay the
// chrome's to confirm until APS-3.
const CHROME_REFUSED_KINDS = new Set([
  CONFIRM_KINDS.DAPP_SEND,
  CONFIRM_KINDS.SIGN_MESSAGE,
  CONFIRM_KINDS.SIGN_TYPED_DATA,
  CONFIRM_KINDS.SAFE_MESSAGE,
]);
const PAGE_KIND_REFUSED = 'This request comes from a page: main confirms it itself';
// The wallet's own sends, by the chain their payload names: none is asked
// for on a chain Freedom sends nothing on (freedom-browser #1665).
const CHAIN_CHECKED_KINDS = new Set([
  CONFIRM_KINDS.WALLET_SEND,
  CONFIRM_KINDS.SAFE_SEND,
  CONFIRM_KINDS.INTENT_RESEND,
  CONFIRM_KINDS.INTENT_REPLACE,
]);
// A Safe executor's fee: confirmed by the ask main holds for it, never with
// a token of main's (freedom-core design 0016, C1).
const EXECUTOR_FEE_ON_CORE = "This fee is confirmed through the identity core's own offer: nothing was minted";

function notAuthorized(reason) {
  const err = new Error(`Signing was not confirmed: ${reason}`);
  err.code = NOT_CONFIRMED;
  return err;
}

/**
 * Gate every signing handler (security audit O-7). A request is signed only
 * when the caller presents `{ confirmation }`: a token the identity core
 * issued through `wallet:confirm-signing` for exactly this request (single
 * use, short-lived — see signing-confirmation.js). Anything else throws
 * SIGNING_NOT_CONFIRMED before a key is touched.
 *
 * Returns the confirmation, read as the core binds it (freedom-core design
 * 0012, APB-1): the handler's signer presents it to the core with the
 * signature, which spends it there, or spends it first for a device; the
 * handler burns it once its request has ended (`withConfirmation`), so a
 * token is never presented twice.
 *
 * The chrome's `{ autoApprove, webContentsId }` claim of a site's rule is
 * refused for every kind (freedom-core design 0011, PRQ-5): a page's rules,
 * its signing rule and its contract rules, are main's to read for the
 * request it holds (page/page-signing.js, page/page-sends.js), and the
 * wallet's own kinds have none.
 *
 * @returns {Promise<object>} the confirmation (`signing-confirmation.js`)
 */
async function authorizeSigning(authorization, kind, accountIndex, payload) {
  if (authorization?.autoApprove !== undefined) {
    if (authorization?.confirmation) discardConfirmation(authorization.confirmation);
    throw notAuthorized("main reads a page's rules itself");
  }
  if (authorization?.confirmation) {
    return confirmationFor(authorization.confirmation, kind, accountIndex, payload);
  }
  throw notAuthorized('no confirmation token');
}

// The kinds whose signing account main asks the core about before the
// panel asks the user (`signingAccount`).
const SIGNER_CHECKED_KINDS = new Set([
  CONFIRM_KINDS.WALLET_SEND,
  CONFIRM_KINDS.X402_PAYMENT,
  CONFIRM_KINDS.SIGN_IN,
  CONFIRM_KINDS.INTENT_REPLACE,
]);

// The confirmations whose transaction main signs with the fees the user saw:
// the fee check at confirmation runs for them (design 0005, A). A phone
// account's payment is not among them in effect: the phone picks its own
// fees, signs and broadcasts, and main signs nothing (the core's `kind`
// for the account, `signingAccount`).
const FEE_CHECKED_KINDS = new Set([
  CONFIRM_KINDS.WALLET_SEND,
  CONFIRM_KINDS.DAPP_SEND,
  CONFIRM_KINDS.INTENT_REPLACE,
]);

/**
 * `wallet:confirm-signing` for the wallet's own Safe send (freedom-core
 * design 0016, SAFE-3; safe/core-sends.js): the
 * SafeTx prepared by the core, approved in the approvals document, then its
 * token minted. A refusal keeps its code: the core's (SAFE_*, VAULT_LOCKED's
 * `vault_locked`), the document's, or SIGNING_NOT_CONFIRMED.
 */
async function confirmCoreSafeSend(sender, safeIndex, payload, asset) {
  try {
    const { confirmSafeSend } = require('./safe/safe-transactions');
    const outcome = await confirmSafeSend({
      sender,
      safeIndex,
      request: payload,
      approvals: require('../approvals/wallet-approvals').getWalletApprovals(),
      // Against the SafeTx the core built, main's own (freedom-core #784).
      assetCheck: ({ chainId, safeTx }) => assertTxAsset({ chainId, ...safeTx }, asset),
    });
    if (!outcome.approved) return { success: false, error: outcome.error, code: outcome.code };
    return { success: true, token: outcome.token, expiresAt: outcome.expiresAt };
  } catch (err) {
    const code = isVaultLockedError(err) ? 'VAULT_LOCKED' : err?.code;
    return { success: false, error: err.message, ...(typeof code === 'string' ? { code } : {}) };
  }
}

// ERC-20's transfer(address,uint256) selector: a call's data that starts
// with it moves the token at the call's target.
const ERC20_TRANSFER = '0xa9059cbb';

/**
 * Which asset transaction `tx` (`{ to, value, data }`) moves, read from the
 * transaction itself, never from what a window says of it: a string, the
 * ERC-20 contract its `transfer` data calls (with no native value beside
 * it); null, the chain's native currency (any other call, or none: its
 * value is in native units); undefined for a transfer that also carries a
 * native value, which no one asset covers.
 */
function amountContract(tx) {
  const data = typeof tx?.data === 'string' ? tx.data.toLowerCase() : '0x';
  if (!data.startsWith(ERC20_TRANSFER)) return null;
  let value;
  try {
    value = BigInt(tx?.value ?? 0);
  } catch {
    return undefined;
  }
  return value === 0n && typeof tx?.to === 'string' ? tx.to : undefined;
}

/**
 * The wallet's own sends name the token their amount's atomic units were
 * computed from (`options.asset`: `{ chainId, address, decimals, symbol }`).
 * Main asks and mints only while that is the wallet's token now, on the
 * chain of `tx`, main's own record of the transaction (the send it binds,
 * or the SafeTx the core built), and is the asset `tx` moves
 * (`amountContract`): an ERC-20's transfer data names its contract, a send
 * without it is native (freedom-core #784; Codex on freedom-browser #1663,
 * B4). Throws the `ASSET_CHANGED` refusal otherwise. Checked before
 * anything is asked, right before the prompt is shown and while it is up,
 * and last right before the token is minted (wallet-approvals.js
 * `confirm`). An approval already given is never touched.
 */
function assertTxAsset(tx, asset) {
  const tokens = require('../token-registry');
  const contract = amountContract(tx);
  if (contract !== undefined && tokens.assetCurrent(asset, { chainId: tx?.chainId, contract })) return;
  throw tokens.assetChangedError();
}

/**
 * The account a token for `index` signs with, as the core answers it
 * (`accounts.resolve`, ./account-resolve.js; freedom-browser #1566), asked
 * before anything is shown or minted: `{ account }`, or `{ refused }`, the
 * answer to give. Accounts the core can't read now, two records at the
 * index, a device account gone, or a record signing would refuse ask
 * nothing; a vault account the lock alone stops goes on (the signature
 * offers the unlock). A refusal of the core's own (before the metadata
 * handoff) is thrown, as its signing refuses then too.
 */
async function signingAccount(index) {
  const resolve = require('./account-resolve');
  try {
    const { account } = await resolve.resolveIndex(index);
    const refused = resolve.signingRefusal(account);
    if (refused) throw refused;
    return { account };
  } catch (err) {
    const refused = accountRefusal(err);
    if (!refused) throw err;
    return { refused };
  }
}

/** The answer for account-resolve.js's refusal `err` (nothing asked), or null for any other error. */
function accountRefusal(err) {
  const resolve = require('./account-resolve');
  if (!resolve.isAccountRefusal(err)) return null;
  const error = err.code === 'ACCOUNTS_UNAVAILABLE' ? ACCOUNTS_UNREADABLE : resolve.withSentence(err.message, 'Nothing was asked.');
  return { success: false, error, code: NOT_CONFIRMED };
}

const ACCOUNTS_UNREADABLE = "Freedom couldn't read the wallet's accounts right now, so nothing was asked. Try again.";

/**
 * A resend's binding as the journal holds the payment now (Codex round 5 on
 * #1563): replaced since the chrome's list was read, its current
 * transaction, so the panel asks once with that one's fee and Safe. The
 * chrome's own binding otherwise, which the panel refuses without an entry.
 */
async function currentResendBinding(payload) {
  try {
    const view = typeof payload?.intentId === 'string' ? await require('./intent-store').getIntentStore().get(payload.intentId) : null;
    const asked = String(payload?.hash).toLowerCase();
    // Replaced: the hash asked about is one this payment was signed as
    // before, and the journal now holds another. Any other hash isn't.
    // Each of `hashes` is a signed copy, `{ hash, raw, via }` (intent-store.js).
    const earlier =
      Array.isArray(view?.hashes) && view.hashes.some((signed) => String(signed?.hash ?? signed).toLowerCase() === asked);
    if (view && view.state === 'held' && typeof view.hash === 'string' && String(view.hash).toLowerCase() !== asked && earlier) {
      return require('./intent-ipc').resendBinding(view);
    }
  } catch {
    // The panel reads the journal again, and refuses if it can't.
  }
  return payload;
}

/**
 * The account that signs a held intent again, which an intent-replace token
 * binds (freedom-core design 0012, "Replacing an intent"): the core's
 * answer for the payment's sender, its recorded index preferred
 * (intent-ipc.js `replacementAccountOf`), the one `wallet:intent-replace`
 * signs with. Null when the wallet has no such account; a journal that
 * can't be read throws, and so does the core's refusal (account-resolve.js,
 * said by `accountRefusal`; Codex's fourth and fifth looks at #1566): no
 * token is minted for no account.
 */
async function intentAccount(intentId) {
  let view;
  try {
    view = typeof intentId === 'string' ? await require('../approvals/wallet-approvals').readHeldIntent(intentId) : null;
  } catch {
    // The journal's error, as the resend says it.
    throw Object.assign(new Error("Freedom couldn't read this payment's record, so nothing was asked. Try again."), {
      code: 'INTENT_UNREADABLE',
    });
  }
  return view ? require('./intent-ipc').replacementAccountOf(view) : null;
}

// The wallet's own send. A dApp's is the identity core's prompt for a
// page's request (`eip1193.request`, page/page-eip1193.js): the core mints
// its token when the prompt is approved, and main signs, records and sends
// it under the requester's key (page/page-core-sends.js).
//
// `cancel` is the user's Cancel (`wallet:cancel-send`, `cancellableSend`),
// for a Ledger: its `signal` goes with the
// signature (signers.js), and its abort is main's own cancel of the core's
// `sign.transaction`, the device let go at once; the send then fails
// before its commit, its nonce released (nonce-reservations.js), with
// LEDGER_CANCELLED's text. Its commit boundary (`signed()`) runs in the
// same run as the commit of the signed bytes (`guardCommit`): a Cancel
// that came first wins and nothing is committed or sent; one after it
// reaches nothing, and the send goes out.
async function handleSendTransaction(walletIndex, params, context = {}, authorization = null, cancel = null, contents = null) {
  try {
    const { to, value, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId } = params || {};
    if (!to || chainId === undefined || !gasLimit) {
      return { success: false, error: 'Missing required parameters: to, chainId, gasLimit' };
    }
    const tx = { to, value, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId };
    const confirmation = await authorizeSigning(authorization, CONFIRM_KINDS.WALLET_SEND, walletIndex, tx);
    return await withConfirmation(confirmation.token, async () => {
      // A Cancel that came before the signer is built stops any send:
      // nothing is signed yet.
      if (cancel?.signal.aborted) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
      // `expect`: the signer the user approved (approved-accounts.js).
      const expect = require('./approved-accounts').expectFor(confirmation.token);
      const signer = await getSigner(
        walletIndex,
        cancel
          ? { confirmation, expect, signal: cancel.signal, aroundDevice: ledgerTurn(contents, cancel, sendSummary(tx)) }
          : { confirmation, expect }
      );
      // The Cancel is retired only once the signer's backend is chosen
      // (Codex's ninth look at #1566): a Ledger's keeps it, with its hold
      // and commit guard; any other has no device step to cancel, and a
      // Cancel that already came stops it, nothing signed yet.
      if (cancel && signer.kind !== 'ledger') {
        const cancelled = cancel.signal.aborted;
        cancel.release();
        cancel = null;
        if (cancelled) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
      }
      // The account signs as the one the user approved, asked right before it
      // signs: a vault account unlocked since may be another key (Codex's
      // ninth look at #1566).
      const approvedAccounts = require('./approved-accounts');
      approvedAccounts.stillApproved(confirmation.token, (await require('./account-resolve').resolveIndex(walletIndex)).account);
      approvedAccounts.forget(confirmation.token);
      // Main never signs fees the user didn't see: a send that doesn't name
      // its own would be given today's after its confirmation
      // (resolveFeeParams). It goes back to its screen instead, with nothing
      // signed. A phone picks its own fees (its signer sends itself).
      if (!namesOwnFees(tx) && typeof signer.sendTransaction !== 'function') throw feeNotShownError();
      // The core spends the token as it signs exactly this send.
      const result = await signAndRecord(
        tx,
        signer,
        buildTxRecordContext(PAYMENT_KINDS.WALLET_SEND, context),
        cancel ? { walletIndex, guardCommit: commitUnlessCancelled(cancel) } : { walletIndex }
      );
      return { success: true, ...result };
    });
  } catch (err) {
    console.error('[WalletIPC] wallet-send transaction failed:', err);
    // A send that got as far as an intent reports it (its id, outcome and a
    // summary), so the screen can offer to send those same bytes again. One
    // its fee check refused carries the verdict.
    return {
      success: false,
      error: err.message,
      ...(await intentFailure(err)),
      ...(err.feeCheck ? { feeCheck: err.feeCheck } : {}),
      // The user's Cancel: the send screen says so in its own title.
      ...(err?.code === LEDGER_ERROR_CODES.CANCELLED ? { code: err.code } : {}),
    };
  }
}

/**
 * The user's Cancel for the wallet's own sends (design 0016, "Deadlines,
 * cancel and unplugging", deviation `cancel`; the LDG-3 plan's PR 10 and
 * its point 5), for a Ledger's send: each chrome window has
 * at most one send in flight (the send screen holds the sidebar while it
 * signs, signature-flight.js), keyed here by the window's chrome.
 * `wallet:cancel-send` from that chrome aborts it until its signature is
 * committed: the core's `sign.transaction` is cancelled through the relay,
 * which closes the device at once (ledger-relay.js, main's own cancel).
 */
const sendCancels = new Map(); // chrome webContents id -> its send's AbortController

/**
 * A send's Cancel, for the chrome `event` came from: `{ signal, signed,
 * release, abort }`, or null for no chrome. Taken before the account is
 * known; a send whose account isn't a Ledger's has nothing here to stop,
 * and goes without it (`wallet:send-transaction`). `signed()`
 * is the send's commit boundary: true, and from then on the Cancel reaches
 * nothing; false once the Cancel came, and nothing may be committed.
 * `release()` ends it with the send. `abort()` is main's own Cancel (the
 * chrome that owns the send has gone).
 */
function cancellableSend(event) {
  const id = event?.sender?.id;
  if (!Number.isInteger(id)) return null;
  const controller = new AbortController();
  // One send per window at a time; an older one's Cancel no longer reaches.
  sendCancels.set(id, controller);
  const release = () => {
    if (sendCancels.get(id) === controller) sendCancels.delete(id);
  };
  return {
    signal: controller.signal,
    signed: () => {
      if (controller.signal.aborted) return false;
      release();
      return true;
    },
    release,
    abort: () => {
      if (sendCancels.get(id) === controller) controller.abort();
    },
  };
}

/**
 * A wallet send's turn on the Ledger, for chrome `contents`, `cancel` its
 * Cancel (`cancellableSend`), `summary` what it pays ("Send 0.01 xDAI"):
 * the signer's `aroundDevice` (signers.js), which runs the device's
 * request. The core queues that request on its Ledger lane, the device
 * doing one at a time, and spends the send's confirmation as it queues it.
 * While it runs, the window's approvals panel is held
 * (`holdApprovalsForDeviceWait`): no prompt covers the send screen's
 * "Confirm on your Ledger" and its Cancel, and what already covers it (an
 * approval still signing on the device, a phone's code) shows a line with
 * this send's Cancel. The hold ends the moment the device answers, the
 * Cancel comes, or the request fails; a step before the device (the
 * account's lock, its nonce) holds nothing, and the commit boundary
 * (`signed()`) is untouched.
 */
function ledgerTurn(contents, cancel, summary) {
  return async (ask) => {
    if (cancel.signal.aborted) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
    const release = require('../approvals/approvals-document').holdApprovalsForDeviceWait(contents, {
      summary,
      cancel: () => cancel.abort(),
    });
    cancel.signal.addEventListener('abort', release, { once: true });
    try {
      return await ask();
    } finally {
      cancel.signal.removeEventListener('abort', release);
      release();
    }
  };
}

/** What a wallet send pays, in words, for its Ledger line ("Send 0.01 xDAI"). */
function sendSummary(tx) {
  try {
    const summary = require('../approvals/wallet-approvals').getWalletApprovals().sendSummary(tx);
    if (typeof summary === 'string' && summary) return summary;
  } catch {
    // The line says less, and still cancels.
  }
  return 'Send a payment';
}

/**
 * Main's own Cancel of a Ledger send when the chrome that owns it reloads
 * or goes: its send screen, where its outcome shows (and its Cancel, which
 * otherwise only a line over that screen carries), has gone with it, so
 * the device is let go rather than left signing a payment no screen
 * follows. Before the commit only, as any Cancel. Returns the listeners'
 * removal.
 */
function cancelWithChrome(contents, cancel) {
  if (!contents || typeof contents.on !== 'function') return () => {};
  const onNavigation = (details, _url, isInPlace, isMainFrame) => {
    const mainFrame = details?.isMainFrame ?? isMainFrame;
    const inPlace = details?.isSameDocument ?? isInPlace;
    if (mainFrame === true && inPlace !== true) cancel.abort();
  };
  const onGone = () => cancel.abort();
  contents.on('did-start-navigation', onNavigation);
  contents.on('render-process-gone', onGone);
  contents.once?.('destroyed', onGone);
  return () => {
    contents.removeListener?.('did-start-navigation', onNavigation);
    contents.removeListener?.('render-process-gone', onGone);
    contents.removeListener?.('destroyed', onGone);
  };
}

// A cancellable send's guard (`signAndRecord`'s `guardCommit`), after the
// device signed: it commits in the same run as its commit boundary, or,
// the Cancel having come first, withdraws the send with LEDGER_CANCELLED,
// nothing recorded or sent and the nonce released.
const commitUnlessCancelled = (cancel) => (commit) => {
  if (!cancel.signed()) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
  return commit();
};

/**
 * `wallet:cancel-send`: the window's send in flight, cancelled; or why not:
 * no send, or one whose signature is already committed (`signed()`), which
 * goes on.
 */
function cancelSend(event) {
  const controller = sendCancels.get(event?.sender?.id);
  if (!controller || controller.signal.aborted) {
    return { success: false, error: 'No send is waiting on a Ledger here' };
  }
  controller.abort();
  return { success: true };
}

// The pending Safe transactions' file can't be read: the notice's code
// (main's #1086).
const SAFE_PENDING_UNREADABLE = 'SAFE_PENDING_UNREADABLE';

/**
 * What the wallet says about the pending Safe transactions' file itself, or
 * null: a damaged copy the core set aside in this run (main's #1086), named
 * where it is, as the board's own answer said (`safe.pending`'s
 * `set_aside`), so a core that ends after it can't lose it.
 */
function safePendingNotice() {
  let name;
  try {
    name = require('./safe/safe-transactions').getPendingSetAside();
  } catch {
    return null;
  }
  if (typeof name !== 'string' || !name) return null;
  // Where it is, or its name alone: the notice never fails the list.
  let where = name;
  try {
    where = require('../profile-paths').getFreedomDataPath(name);
  } catch {
    // keep the name
  }
  return {
    message:
      'The unfinished Safe transactions file was damaged and has been set aside as ' +
      `${where}. It may still hold collected signatures; ` +
      'unfinished transactions start fresh from here.',
  };
}

/**
 * A wallet handler, registered with its replies redacted (#1040): many
 * answer a failure with `err.message`, and an RPC error can quote a keyed
 * provider's URL, with the user's API key in it. Main's providers already
 * throw none (rpc-errors.js); this is the second line, for every handler.
 */
function handle(channel, listener) {
  // Run for the window of the chrome that called: a phone account's job
  // shows its QR in that window's sidebar (APS-4, `request-window.js`).
  ipcMain.handle(channel, redactedHandler(forSenderWindow(listener)));
}

/**
 * Register wallet IPC handlers
 */
// A wallet send's confirmation asked while main's active account is no
// longer the one the chrome reviewed it on (#1599): nothing asked or minted.
const ACCOUNT_CHANGED = 'ACCOUNT_CHANGED';
const ACCOUNT_CHANGED_ERROR =
  'The active account changed after this payment was reviewed, so nothing was asked or sent. Open Send again to pay from the account selected now.';

/** Whether account `index` is the one `expected` names: its index, and its address when named. */
function isExpectedAccount(index, expected, account) {
  if (!Number.isInteger(expected?.index) || expected.index !== index) return false;
  if (typeof expected.address !== 'string' || !expected.address) return true;
  // The account's address as the core answers it (`accounts.resolve`,
  // freedom-browser #1566: the vault's own key for a vault account, the
  // record's for a device), never main's own reading of the file.
  const address = account?.address ?? account?.recorded_address;
  return typeof address === 'string' && address.toLowerCase() === expected.address.toLowerCase();
}

function registerWalletIpc() {
  // Get all balances for an address (always fetches fresh)
  handle('wallet:get-balances', async (_event, address) => {
    try {
      if (!address) {
        return { success: false, error: 'Address is required' };
      }
      // A fresh read covers the core's built-in tokens: only once the
      // running core has answered them (networks/core-builtins.js).
      await require('../networks/core-builtins').ready();
      const balances = await getAllBalances(address);
      return { success: true, balances, fromCache: false };
    } catch (err) {
      console.error('[WalletIPC] Failed to get balances:', err);
      return { success: false, error: err.message };
    }
  });

  // Startup display reads cached data only; visible wallet refresh owns fetching.
  handle('wallet:get-balances-cached', async (_event, address) => {
    try {
      if (!address) {
        return { success: false, error: 'Address is required' };
      }
      const { balances, fromCache } = await getBalancesWithCache(address, false);
      return { success: true, balances, fromCache };
    } catch (err) {
      console.error('[WalletIPC] Failed to get cached balances:', err);
      return { success: false, error: err.message };
    }
  });

  // Clear balance cache
  handle('wallet:clear-balance-cache', async (_event, address) => {
    try {
      clearBalanceCache(address);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get chain configuration
  handle('wallet:get-chain', async (_event, chainId) => {
    try {
      // Only once the running core has answered its built-in chains
      // (networks/core-builtins.js); else its refusal.
      await require('../networks/core-builtins').ready();
      const chain = getChain(chainId);
      if (!chain) {
        return { success: false, error: `Chain ${chainId} not supported` };
      }
      return { success: true, chain };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get all supported chains
  handle('wallet:get-chains', async () => {
    try {
      // Only once the running core has answered its built-in chains
      // (networks/core-builtins.js); else its refusal.
      await require('../networks/core-builtins').ready();
      const chains = getAllChains();
      return { success: true, chains };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Test provider connectivity
  handle('wallet:test-provider', async (_event, chainId) => {
    try {
      const result = await testProvider(chainId);
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Generate QR code as data URL
  handle('wallet:generate-qr', async (_event, text, options = {}) => {
    try {
      if (!text) {
        return { success: false, error: 'Text is required' };
      }
      const dataUrl = await QRCode.toDataURL(text, {
        width: options.width || 200,
        margin: options.margin || 2,
        color: {
          dark: options.dark || '#000000',
          light: options.light || '#ffffff',
        },
        errorCorrectionLevel: options.errorCorrectionLevel || 'M',
      });
      return { success: true, dataUrl };
    } catch (err) {
      console.error('[WalletIPC] Failed to generate QR code:', err);
      return { success: false, error: err.message };
    }
  });

  // ============================================
  // Transaction handlers
  // ============================================

  // Estimate gas for a transaction
  handle('wallet:estimate-gas', async (_event, params) => {
    try {
      const { from, to, value, data, chainId, includeL1Fee } = params;
      if (!from || !to || chainId === undefined) {
        return { success: false, error: 'Missing required parameters: from, to, chainId' };
      }
      const result = await estimateGas({
        from,
        to,
        value,
        data,
        chainId,
        includeL1Fee: includeL1Fee === true,
      });
      return { success: true, ...result };
    } catch (err) {
      console.error('[WalletIPC] Gas estimation failed:', err);
      return { success: false, error: err.message };
    }
  });

  // Get current gas prices
  handle('wallet:get-gas-price', async (_event, chainId) => {
    try {
      if (chainId === undefined) {
        return { success: false, error: 'Chain ID is required' };
      }
      const prices = await getGasPrices(chainId);
      return { success: true, ...prices };
    } catch (err) {
      console.error('[WalletIPC] Failed to get gas prices:', err);
      return { success: false, error: err.message };
    }
  });

  // Build ERC-20 transfer data
  handle('wallet:build-erc20-data', async (_event, to, amount) => {
    try {
      if (!to || !amount) {
        return { success: false, error: 'Recipient and amount are required' };
      }
      const data = buildErc20TransferData(to, amount);
      return { success: true, data };
    } catch (err) {
      console.error('[WalletIPC] Failed to build ERC-20 data:', err);
      return { success: false, error: err.message };
    }
  });

  // Parse amount to smallest unit
  handle('wallet:parse-amount', async (_event, amount, decimals = 18) => {
    try {
      if (amount === undefined || amount === null || amount === '') {
        return { success: false, error: 'Amount is required' };
      }
      const parsed = parseAmount(amount.toString(), decimals);
      return { success: true, value: parsed.toString() };
    } catch (err) {
      console.error('[WalletIPC] Failed to parse amount:', err);
      return { success: false, error: err.message };
    }
  });

  // The fee check of a transaction about to be shown for confirmation
  // (design 0005, A): the most it can cost and how its fee compares with
  // today's network fee, from evidence main keeps for up to 60 s.
  handle('wallet:fee-check', async (_event, tx) => {
    try {
      return { success: true, feeCheck: await checkFees(tx) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Issue a confirmation token for a request the user approves in the
  // window's approvals document (O-7). The signing handler below it will
  // sign exactly this request, once. A wallet send binds the account active right now,
  // and so does an x402 payment, which `x402:approve` signs with the active
  // account (x402/ipc.js). An x402 payment is confirmed only by the chrome
  // window that hosts its tab, the one window `x402:approve` takes it from.
  //
  // A transaction's confirmation is also the moment of its approval for the
  // fee check (design 0005, A): judged against evidence at most 60 s old, a
  // send above the threshold gets no token unless the user confirmed it
  // again, which the approvals document asks (wallet-approvals.js).
  handle('wallet:confirm-signing', async (event, kind, accountIndex, payload, options = {}) => {
    try {
      // A page's signature or send is confirmed by the identity core, on the
      // decision of its own prompt (`eip1193.request`, design 0012), never
      // here: a dApp send and a Safe send that names a site among them.
      if (CHROME_REFUSED_KINDS.has(kind) || isPageKind(kind, payload)) {
        return { success: false, error: PAGE_KIND_REFUSED, code: NOT_CONFIRMED };
      }
      // Nothing is sent on a chain whose currency doesn't have 18 decimals
      // (freedom-browser #1665): nothing is asked for a send on one. The
      // send itself checks main's own record of its chain again before it
      // signs (transaction-service.js); an x402 payment's entry is checked
      // where it is read (x402/sign-flow.js `assertPayableAccept`).
      if (CHAIN_CHECKED_KINDS.has(kind)) {
        const registry = require('../networks/network-registry');
        if (!registry.chainSendable(payload?.chainId)) {
          return { success: false, error: registry.CHAIN_NOT_SENDABLE, code: NOT_CONFIRMED };
        }
      }
      // The wallet's own Safe send (freedom-core design 0016, SAFE-3):
      // prepared by the core first, so its approval shows the SafeTx its
      // token binds (safe/core-sends.js). Never the legacy form.
      // An amount in a token's units: asked only while that token is the
      // wallet's (freedom-core #784), and minted only while it still is.
      // A Safe send's is checked against the SafeTx the core builds.
      if (kind === CONFIRM_KINDS.WALLET_SEND) assertTxAsset(payload, options?.asset);
      if (kind === CONFIRM_KINDS.SAFE_SEND) {
        return await confirmCoreSafeSend(event?.sender, accountIndex, payload, options?.asset);
      }
      // A Safe executor's token is the core's, minted at `safe.execute` and
      // `safe.deploy` (design 0016, C1: under the hello's `safe3` the core
      // mints none on `approval.issue`), and its fee is confirmed in the
      // approvals panel by main's own steps: never minted here.
      if (kind === CONFIRM_KINDS.EXECUTOR_SEND) {
        return { success: false, error: EXECUTOR_FEE_ON_CORE, code: NOT_CONFIRMED };
      }
      // A sign-in (#1152): main's own message for the card's challenge and
      // account, only for the window hosting the tab that asked.
      if (kind === CONFIRM_KINDS.SIGN_IN) {
        // The selected account, as the core answers it, before the sign-in
        // is read or asked (Codex's sixth look at #1566).
        const { refused } = await signingAccount(accountIndex);
        if (refused) return refused;
        payload = require('../siwe-auth/intercept').signInApprovalRequest(event?.sender, payload, accountIndex);
      }
      if (kind === CONFIRM_KINDS.X402_PAYMENT && !guestHostedBy(event?.sender, payload?.webContentsId)) {
        return { success: false, error: 'This payment is not on a tab of this window' };
      }
      // An auto-pay cap's edit is the identity core's decision (X402-2),
      // never a token of main's: refused, with nothing asked or minted.
      if (kind === CONFIRM_KINDS.INTENT_RESEND) payload = await currentResendBinding(payload);
      if (kind === CONFIRM_KINDS.X402_CAP_UPDATE) {
        return { success: false, error: require('../x402/ipc').CAP_EDIT_REFUSED, code: NOT_CONFIRMED };
      }
      let index;
      if (kind === CONFIRM_KINDS.INTENT_REPLACE) {
        // The core's refusal of the replacement's account is said as the
        // other kinds' are: nothing asked.
        try {
          index = await intentAccount(payload?.intentId);
        } catch (err) {
          const refused = accountRefusal(err);
          if (refused) return refused;
          throw err;
        }
      } else if (kind === CONFIRM_KINDS.WALLET_SEND || kind === CONFIRM_KINDS.X402_PAYMENT) {
        // The active account as the core has it (Codex's eighth look at
        // #1566), never main's own reading of the file.
        try {
          index = await require('./account-resolve').resolveActiveIndex();
        } catch (err) {
          const refused = accountRefusal(err);
          if (refused) return refused;
          throw err;
        }
      } else {
        index = accountIndex;
      }
      // A wallet send, or an x402 payment, reviewed on one account (the
      // chrome's expectation, never its choice: main's active account
      // decides): asked for only while that is still main's account.
      // Another window can switch it without this one hearing yet, and
      // nothing is asked for another payer (#1599). An x402 card always
      // names the account it was read for; one read with none (a locked
      // vault) names none, and is read again.
      const expectsAccount =
        (kind === CONFIRM_KINDS.WALLET_SEND && options?.expectAccount) ||
        (kind === CONFIRM_KINDS.X402_PAYMENT && options && 'expectAccount' in options);
      // Another account active than the one reviewed: said first, before
      // the core is asked about the new one. Its address is checked once
      // the core has answered for the account (below).
      if (expectsAccount && options.expectAccount?.index !== index) {
        return { success: false, error: ACCOUNT_CHANGED_ERROR, code: ACCOUNT_CHANGED };
      }
      // A replacement whose signer the wallet can't name mints nothing.
      if (kind === CONFIRM_KINDS.INTENT_REPLACE && !Number.isSafeInteger(index)) {
        return { success: false, error: "This payment's account isn't in your wallet: add it again to replace the payment.", code: NOT_CONFIRMED };
      }
      // The account that signs a send, a manual x402 payment, a sign-in or a
      // replacement, as the core answers it, before anything is asked
      // (Codex's fifth and sixth looks at #1566; option B).
      let account = null;
      if (SIGNER_CHECKED_KINDS.has(kind)) {
        const checked = await signingAccount(index);
        if (checked.refused) return checked.refused;
        account = checked.account;
      }
      // Another record at the reviewed index (an account removed and another
      // added) is another account too (#1599).
      if (expectsAccount && !isExpectedAccount(index, options.expectAccount, account)) {
        return { success: false, error: ACCOUNT_CHANGED_ERROR, code: ACCOUNT_CHANGED };
      }
      // A phone account's send: the phone picks its fee, so the core's fee
      // check at minting skips it, as main's does.
      const phoneSigns = account?.kind === 'phone';
      const phone = kind === CONFIRM_KINDS.WALLET_SEND && phoneSigns;
      // A Ledger account's send: its device step can be cancelled from the
      // send screen (`cancellableSend`). Said with the token, from main's
      // account for this send: the window's own idea of the active account
      // can be out of date when another window switched it.
      const sendCancels = kind === CONFIRM_KINDS.WALLET_SEND && account?.kind === 'ledger';
      const confirmed = (token, expiresAt) => ({ success: true, token, expiresAt, ...(sendCancels ? { cancellable: true } : {}) });
      // The wallet's own kinds are minted only on the user's approval in the
      // window's approvals document (design 0011, APS-3), which shows main's
      // view of exactly the request the token binds, checked first, and asks
      // again for a fee above the threshold itself: the chrome's
      // acknowledgement counts for nothing. An x402 payment too (APS-5), as
      // main's record of its detection has it, not as the chrome's card says.
      // A kind the document has no prompt for gets no token.
      const walletApprovals = require('../approvals/wallet-approvals');
      if (!walletApprovals.PROMPT_KINDS[kind]) {
        return { success: false, error: `Unknown confirmation kind: ${String(kind).slice(0, 40)}`, code: NOT_CONFIRMED };
      }
      // The amount's token, checked against main's own record (the send it
      // binds, x402's entry for the payment) right before the prompt, while
      // it is up, and last right before the mint (wallet-approvals.js
      // `confirm`; Codex on freedom-browser #1663, B1).
      let current = null;
      if (kind === CONFIRM_KINDS.WALLET_SEND) {
        const sent = payload;
        current = () => assertTxAsset(sent, options?.asset);
      }
      if (kind === CONFIRM_KINDS.X402_PAYMENT) {
        const approval = require('../x402/ipc').paymentApproval(event?.sender, payload, { asset: options?.asset });
        payload = approval.request;
        current = approval.assetCheck;
      }
      bindingFor(kind, index, payload);
      // Minted on the approval, before the panel's decision is answered. The
      // core runs its own fee check at minting, on the evidence main's check
      // read.
      const outcome = await walletApprovals.getWalletApprovals().confirm(
        {
          sender: event?.sender,
          kind,
          index,
          payload,
          feeChecked: FEE_CHECKED_KINDS.has(kind) && !phoneSigns,
          ...(current ? { current } : {}),
        },
        // No await before the core's `approval.issue`: `current` ran last.
        ({ feeAcknowledged } = {}) => issueConfirmation(kind, index, payload, { feeAcknowledged, phone })
      );
      if (!outcome.approved) return { success: false, error: outcome.error, code: outcome.code };
      // The account the user saw, kept with the token: the send, payment or
      // sign-in that uses it signs only as that address and kind (Codex's
      // ninth look at #1566).
      if (SIGNER_CHECKED_KINDS.has(kind)) require('./approved-accounts').bind(outcome.token, outcome.account);
      return confirmed(outcome.token, outcome.expiresAt);
    } catch (err) {
      if (err?.code === FEE_CHECK_ASK_AGAIN) {
        return { success: false, error: err.message, code: err.code, feeCheck: err.feeCheck };
      }
      // An x402 payment main no longer holds as the card's (another 402
      // replaced it, its page was left): said with x402's code, so the card
      // hands over to the tab's own payment (x402/ipc.js, #1599).
      const x402Refusal = kind === CONFIRM_KINDS.X402_PAYMENT && X402_HANDOFF_CODES.has(err?.code);
      const assetRefusal = err?.code === require('../token-registry').ASSET_CHANGED;
      return {
        success: false,
        error: err.message,
        ...(err?.code === NOT_CONFIRMED || x402Refusal || assetRefusal ? { code: err.code } : {}),
      };
    }
  });

  handle('wallet:send-transaction', async (event, params, context, authorization) => {
    // The send's Cancel, taken in the turn the send arrives, before the
    // core is asked anything: a Cancel pressed while it answers reaches the
    // send (Codex's eighth look at #1566). A chrome that reloads or goes
    // cancels it too.
    const cancel = cancellableSend(event);
    const unwatch = cancel ? cancelWithChrome(event.sender, cancel) : () => {};
    try {
      // The active account as the core has it: the one the send's token
      // binds, or the token is refused. Whether a device step is there to
      // cancel is the signer's backend's to say (`handleSendTransaction`).
      const resolve = require('./account-resolve');
      let walletIndex;
      try {
        walletIndex = await resolve.resolveActiveIndex();
        await resolve.resolveIndex(walletIndex);
      } catch (err) {
        if (authorization?.confirmation) discardConfirmation(authorization.confirmation);
        if (err?.code === 'ACCOUNTS_UNAVAILABLE') {
          return { success: false, error: "Freedom couldn't read the wallet's accounts right now, so nothing was sent. Try again." };
        }
        return { success: false, error: resolve.isAccountRefusal(err) ? resolve.withSentence(err.message, 'Nothing was sent.') : err.message };
      }
      return await handleSendTransaction(walletIndex, params, context, authorization, cancel, event.sender);
    } finally {
      unwatch();
      cancel?.release();
    }
  });

  // The send screen's Cancel while a Ledger waits (core backend only).
  handle('wallet:cancel-send', (event) => cancelSend(event));

  // Get transaction status
  handle('wallet:get-transaction-status', async (_event, txHash, chainId) => {
    try {
      if (!txHash || chainId === undefined) {
        return { success: false, error: 'Transaction hash and chain ID are required' };
      }
      const status = await getTransactionStatus(txHash, chainId);
      return { success: true, ...status };
    } catch (err) {
      console.error('[WalletIPC] Failed to get transaction status:', err);
      return { success: false, error: err.message };
    }
  });

  // Wait for transaction confirmation
  handle('wallet:wait-for-transaction', async (_event, txHash, chainId, confirmations = 1) => {
    try {
      if (!txHash || chainId === undefined) {
        return { success: false, error: 'Transaction hash and chain ID are required' };
      }
      const result = await waitForTransaction(txHash, chainId, confirmations);
      return { success: true, ...result };
    } catch (err) {
      console.error('[WalletIPC] Wait for transaction failed:', err);
      return { success: false, error: err.message };
    }
  });

  // Safe account lifecycle: the core's (safe/core-accounts.js). A refusal
  // keeps the core's code, so the Safe screen can offer Check on Phone for
  // a phone owner that isn't checked (REMOTE_ACCOUNT_UNCHECKED).
  handle('wallet:create-safe', async (_event, name, ownerIndexes, threshold) => {
    try {
      const { createSafeAccount } = require('./safe/core-accounts');
      const wallet = await createSafeAccount({ name, ownerIndexes, threshold });
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, ...(typeof err?.code === 'string' ? { code: err.code } : {}) };
    }
  });

  handle('wallet:get-safe-status', async (_event, index) => {
    try {
      const { getSafeStatus } = require('./safe/core-accounts');
      const status = await getSafeStatus(index);
      return { success: true, status };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // The core judges the activation's fee and mints the executor's token
  // itself (freedom-core design 0016, SAFE-3). A Safe's activation, its speed-up, or a held activation's resend: asked
  // in this window's approvals panel every time (safe/core-accounts.js);
  // the chrome's word on the fee or the deployment counts for nothing.
  handle('wallet:activate-safe', async (event, index, options) => {
    try {
      const { activateSafe } = require('./safe/core-accounts');
      const result = await activateSafe(index, {
        sender: event?.sender ?? null,
        // A held deployment's speed-up (SAFE-3's PR 7): `safe.deploy`'s
        // send signed at its nonce (safe/core-accounts.js).
        speedUp: options?.speedUp === true,
      });
      return { success: true, ...result };
    } catch (err) {
      // The identity core's errors carry their own code (`vault_locked`);
      // the renderer's contract is VAULT_LOCKED.
      const code = isVaultLockedError(err) ? 'VAULT_LOCKED' : err.code;
      // `hash`: the deployment was sent, but isn't verified (SAFE_UNVERIFIED).
      const sent = typeof err.hash === 'string' ? { hash: err.hash } : {};
      return { success: false, error: err.message, code, ...sent };
    }
  });

  // The account list file (#1037): names and addresses out, verified back
  // in. Main shows the save and open dialogs and reads the file itself; the
  // renderer only holds a token for an opened file.
  const accountListHandler =
    (fn) =>
    async (event, ...args) => {
      try {
        return {
          success: true,
          ...(await fn(event?.sender?.getOwnerBrowserWindow?.() ?? null, ...args)),
        };
      } catch (err) {
        return { success: false, error: err.message, code: err.code };
      }
    };
  handle(
    'wallet:export-account-list',
    accountListHandler((win) => require('./account-list').exportAccountList(win))
  );
  handle(
    'wallet:open-account-list',
    accountListHandler((win) => require('./account-list').openAccountList(win))
  );
  handle(
    'wallet:preview-account-list-import',
    accountListHandler((_win, token) => require('./account-list').previewImport(token))
  );
  handle(
    'wallet:import-account-list',
    accountListHandler((_win, token) => require('./account-list').importAccountList(token))
  );

  // Safe sends, the core's (safe/core-sends.js): the chrome proposes (+ the
  // vault owners' silent signatures) and reads state; every later step (an
  // owner's signature, the execution, a discard) is decided on the board in
  // the window's approvals panel (`wallet:safe-board`, approvals/safe-boards.js).
  // Half-signed transactions are the core's (safe-pending.json); signature
  // failures never destroy them.
  const safeStateHandler = (fn) => async (_event, ...args) => {
    try {
      const state = await fn(...args);
      return { success: true, state };
    } catch (err) {
      // A locked vault is recoverable — the renderer walks the user
      // through the standard unlock and retries.
      // The identity core's errors carry their own code (`vault_locked`);
      // the renderer's contract is VAULT_LOCKED.
      const code = isVaultLockedError(err) ? 'VAULT_LOCKED' : err.code;
      return { success: false, error: err.message, code };
    }
  };

  handle(
    'wallet:safe-send',
    safeStateHandler(async (safeIndex, tx, display, chainId, authorization) => {
      // Proposing the SafeTx is the confirmation point: the core signs with
      // the vault owners, and every later step on the panel's board only
      // acts on this SafeTx. There is no auto-approve for Safe sends.
      const site = display?.site ?? undefined;
      if (site !== undefined) {
        // A site's Safe send is a page's, confirmed for its page by the
        // core's own prompt (page/page-core-sends.js): never on the chrome's
        // token.
        if (authorization?.confirmation) discardConfirmation(authorization.confirmation);
        throw notAuthorized('request differs from what was confirmed');
      }
      // The token's SafeTx, which main prepared and minted it for, proposed
      // by the core (safe/core-sends.js).
      const { proposeSafeSend } = require('./safe/safe-transactions');
      return proposeSafeSend({ safeIndex, tx, chainId, display, authorization });
    })
  );

  handle(
    'wallet:safe-state',
    safeStateHandler((safeIndex) => {
      const { getSafeSendState } = require('./safe/safe-transactions');
      return getSafeSendState(safeIndex);
    })
  );

  // The wallet's own Safe board in the window's approvals document (design
  // 0011, APS-3b): main runs it, for the Safe's pending SafeTx. It answers
  // as soon as the board's first prompt is in the panel, `{ opened: true,
  // boardId }`, and how the board ended comes from `wallet:safe-board-end`
  // (executed, parked, discarded…, for the chrome's summary): the chrome
  // can tell a board that opened from one that couldn't (#1599). A board
  // that ended before it showed answers with its outcome at once: `opened`
  // when it ran to one on its own (an execution needing no prompt, or the
  // Safe's board already up), not when there was no window, nothing pending,
  // or the panel refused its prompt.
  const BOARD_RAN = new Set(['executed', 'parked', 'discarded', 'complete', 'open']);
  const boardEnds = new Map(); // boardId -> { sender, end }
  const boardAnswer = (outcome) =>
    outcome?.error
      ? { success: false, error: outcome.error.message || 'The board could not open' }
      : { success: true, outcome };
  handle('wallet:safe-board', async (event, safeIndex) => {
    try {
      const boards = require('../approvals/safe-boards').getSafeBoards();
      const { BrowserWindow } = require('electron');
      const win = BrowserWindow.fromWebContents(event?.sender);
      const windowId = win && !win.isDestroyed() && win.webContents === event?.sender ? win.id : null;
      let markOpened;
      const opened = new Promise((resolve) => (markOpened = resolve));
      const end = boards
        .openWalletBoard(windowId, safeIndex, { onOpened: () => markOpened(true) })
        .then(boardAnswer, (err) => ({ success: false, error: err.message }));
      const first = await Promise.race([opened, end.then((answer) => ({ ended: answer }))]);
      if (first !== true) {
        const answer = first.ended;
        return { ...answer, opened: answer.success === true && BOARD_RAN.has(answer.outcome?.outcome) };
      }
      const boardId = require('crypto').randomUUID();
      // A window gone before it asked how its board ended: nothing to keep.
      const forget = () => boardEnds.delete(boardId);
      event?.sender?.once?.('destroyed', forget);
      const detach = () => event?.sender?.removeListener?.('destroyed', forget);
      boardEnds.set(boardId, { sender: event?.sender?.id ?? null, end, detach });
      return { success: true, opened: true, boardId };
    } catch (err) {
      return { success: false, opened: false, error: err.message };
    }
  });

  // How an opened board ended, once (`wallet:safe-board`'s boardId), for
  // the window that opened it.
  handle('wallet:safe-board-end', async (event, boardId) => {
    const entry = boardEnds.get(boardId);
    if (!entry || entry.sender !== (event?.sender?.id ?? null)) {
      return { success: false, error: 'No board of this window by that id' };
    }
    boardEnds.delete(boardId);
    entry.detach();
    return entry.end;
  });

  handle('wallet:safe-pending-list', async () => {
    try {
      const { getAllSafeSendStates } = require('./safe/safe-transactions');
      // The core's board, read (`safe.pending`), and what the user must hear
      // about its file (main's #1086).
      const states = await getAllSafeSendStates();
      return { success: true, states, storeNotice: safePendingNotice() };
    } catch (err) {
      // The file can't be read now: nothing was changed (the core's own text).
      const unreadable = err?.code === 'storage' && err?.data?.store === 'safe_pending';
      return { success: false, error: err.message, ...(unreadable ? { code: SAFE_PENDING_UNREADABLE } : {}) };
    }
  });

  console.log('[WalletIPC] Handlers registered');
}

module.exports = {
  CHROME_REFUSED_KINDS,
  authorizeSigning,
  buildTxRecordContext,
  registerWalletIpc,
};

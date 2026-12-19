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
const { getActiveWalletIndex, getWalletRecord, WALLET_TYPES } = require('../identity-manager');
const { getEffectiveRpcUrls } = require('./rpc-manager');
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
  checkAtApproval,
  feeCheckError,
  feeNotShownError,
} = require('./fee-check');
const { guestHostedBy } = require('./agent-tab-custody');

/**
 * Validate that an RPC URL is a known, trusted endpoint.
 * Builds an allowlist from all chain configs + configured provider URLs.
 */
function isAllowedRpcUrl(rpcUrl) {
  try {
    const parsed = new URL(rpcUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
  } catch {
    return false;
  }

  // Allowlist = the registry's resolved rpc pool for every known chain.
  const chains = getAllChains();
  for (const chain of Object.values(chains)) {
    const providerUrls = getEffectiveRpcUrls(chain.chainId);
    for (const url of providerUrls) {
      if (url === rpcUrl) return true;
    }
  }

  return false;
}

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

/** What a Safe board needs to ask for its executor's fee the core's check
 * stopped (safe/core-sends.js): the core's verdict and the offer, which
 * carries the ID of the ask main holds. */
function feeAsk(err) {
  return err?.feeCheck && err?.offer ? { feeCheck: err.feeCheck, offer: err.offer } : {};
}

/** The same for a Safe's activation with the approvals document off
 * (safe/core-accounts.js): the core's verdict, and the ID of the ask main
 * holds for it, which the card's confirmation returns (`feeAskAgain`: a
 * fee above the threshold, pressed once), never a token. */
function coreFeeAsk(err) {
  return err?.feeCheck && typeof err?.feeAskId === 'string'
    ? { feeCheck: err.feeCheck, feeAskId: err.feeAskId, feeAskAgain: err.feeAskAgain === true }
    : {};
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

// The confirmations whose transaction main signs with the fees the user saw:
// the fee check at confirmation runs for them (design 0005, A). A phone
// account's payment is not among them in effect: the phone picks its own
// fees, signs and broadcasts, and main signs nothing (phoneSigner).
const FEE_CHECKED_KINDS = new Set([
  CONFIRM_KINDS.WALLET_SEND,
  CONFIRM_KINDS.DAPP_SEND,
  CONFIRM_KINDS.INTENT_REPLACE,
]);

/**
 * `wallet:confirm-signing` for the wallet's own Safe send (freedom-core
 * design 0016, SAFE-3; safe/core-sends.js): the
 * SafeTx prepared by the core, approved in the approvals document, then its
 * token minted. With the document off, the chrome confirms that SafeTx's
 * nonce first: the answer is SAFE_TX_PREPARED with `prepared` (`{ id,
 * nonce }`), and the token comes for the request again with `prepared:
 * id`. A refusal keeps its code: the core's (SAFE_*, VAULT_LOCKED's
 * `vault_locked`), the document's, or SIGNING_NOT_CONFIRMED.
 */
async function confirmCoreSafeSend(sender, safeIndex, payload) {
  try {
    const { confirmSafeSend } = require('./safe/safe-transactions');
    const outcome = await confirmSafeSend({
      sender,
      safeIndex,
      request: payload,
      approvals: require('../approvals/wallet-approvals').getWalletApprovals(),
    });
    if (!outcome.approved) {
      return {
        success: false,
        error: outcome.error,
        code: outcome.code,
        ...(outcome.prepared ? { prepared: outcome.prepared } : {}),
      };
    }
    return { success: true, token: outcome.token, expiresAt: outcome.expiresAt };
  } catch (err) {
    const code = isVaultLockedError(err) ? 'VAULT_LOCKED' : err?.code;
    return { success: false, error: err.message, ...(typeof code === 'string' ? { code } : {}) };
  }
}

/**
 * The SafeTx a step of the chrome's Safe board names, the one it shows:
 * required, or the step is refused unsent
 * (SAFE_DISCARDED), as for one that was replaced.
 */
function shownSafeTx(safeTxHash) {
  if (typeof safeTxHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(safeTxHash)) return safeTxHash;
  throw Object.assign(new Error('This transaction was discarded or replaced'), { code: 'SAFE_DISCARDED' });
}

/** Whether `walletIndex` is a phone account, which signs and pays itself. */
function phoneSigner(walletIndex) {
  if (!Number.isInteger(walletIndex)) return false;
  try {
    return typeof getSigner(walletIndex)?.sendTransaction === 'function';
  } catch {
    return false;
  }
}

/**
 * The account that signs a held intent again: main's record of it, which
 * an intent-replace token binds (freedom-core design 0012, "Replacing an
 * intent"). Null when unknown: its replacement is refused when signed.
 */
async function intentAccount(intentId) {
  try {
    const view = typeof intentId === 'string' ? await require('./intent-store').getIntentStore().get(intentId) : null;
    const walletIndex = view?.context?.walletIndex;
    return Number.isSafeInteger(walletIndex) && walletIndex >= 0 ? walletIndex : null;
  } catch {
    return null;
  }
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
async function handleSendTransaction(walletIndex, params, context = {}, authorization = null, cancel = null) {
  try {
    const { to, value, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId } = params || {};
    if (!to || chainId === undefined || !gasLimit) {
      return { success: false, error: 'Missing required parameters: to, chainId, gasLimit' };
    }
    const tx = { to, value, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId };
    const confirmation = await authorizeSigning(authorization, CONFIRM_KINDS.WALLET_SEND, walletIndex, tx);
    return await withConfirmation(confirmation.token, async () => {
      // Main never signs fees the user didn't see: a send that doesn't name
      // its own would be given today's after its confirmation
      // (resolveFeeParams). It goes back to its screen instead, with nothing
      // signed. A phone picks its own fees.
      if (!namesOwnFees(tx) && !phoneSigner(walletIndex)) throw feeNotShownError();
      // The core spends the token as it signs exactly this send.
      const result = await signAndRecord(
        tx,
        getSigner(walletIndex, cancel ? { confirmation, signal: cancel.signal } : { confirmation }),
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
 * A send's Cancel, for the chrome `event` came from, sending from wallet
 * `walletIndex`: `{ signal, signed, release }`, or null (an account other
 * than a Ledger, which nothing here could stop). `signed()`
 * is the send's commit boundary: true, and from then on the Cancel reaches
 * nothing; false once the Cancel came, and nothing may be committed.
 * `release()` ends it with the send.
 */
function cancellableSend(event, walletIndex) {
  const id = event?.sender?.id;
  if (!Number.isInteger(id)) return null;
  if (getWalletRecord(walletIndex)?.type !== WALLET_TYPES.LEDGER) return null;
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
function registerWalletIpc() {
  // Get all balances for an address (always fetches fresh)
  handle('wallet:get-balances', async (_event, address) => {
    try {
      if (!address) {
        return { success: false, error: 'Address is required' };
      }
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
      const { from, to, value, data, chainId } = params;
      if (!from || !to || chainId === undefined) {
        return { success: false, error: 'Missing required parameters: from, to, chainId' };
      }
      const result = await estimateGas({ from, to, value, data, chainId });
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

  // Issue a confirmation token for a request the user just confirmed on an
  // approval screen (O-7). The signing handler below it will sign exactly
  // this request, once. A wallet send binds the account active right now,
  // and so does an x402 payment, which `x402:approve` signs with the active
  // account (x402/ipc.js). An x402 payment is confirmed only by the chrome
  // window that hosts its tab, the one window `x402:approve` takes it from.
  //
  // A transaction's confirmation is also the moment of its approval for the
  // fee check (design 0005, A): judged against evidence at most 60 s old, a
  // send above the threshold gets no token unless the user confirmed it
  // again (`options.feeAcknowledged`), and the screen asks again with the
  // verdict it gets back.
  handle('wallet:confirm-signing', async (event, kind, accountIndex, payload, options) => {
    try {
      // A page's signature or send is confirmed by the identity core, on the
      // decision of its own prompt (`eip1193.request`, design 0012), never
      // here: a dApp send and a Safe send that names a site among them.
      if (CHROME_REFUSED_KINDS.has(kind) || isPageKind(kind, payload)) {
        return { success: false, error: PAGE_KIND_REFUSED, code: NOT_CONFIRMED };
      }
      // The wallet's own Safe send (freedom-core design 0016, SAFE-3):
      // prepared by the core first, so its approval shows the SafeTx its
      // token binds (safe/core-sends.js). Never the legacy form.
      if (kind === CONFIRM_KINDS.SAFE_SEND) {
        return await confirmCoreSafeSend(event?.sender, accountIndex, payload);
      }
      // A Safe executor's token is the core's, minted at `safe.execute` and
      // `safe.deploy` (design 0016, C1: under the hello's `safe3` the core
      // mints none on `approval.issue`), and its fee is confirmed by the ask
      // main holds (`feeAskId`): never minted here.
      if (kind === CONFIRM_KINDS.EXECUTOR_SEND) {
        return { success: false, error: EXECUTOR_FEE_ON_CORE, code: NOT_CONFIRMED };
      }
      // A sign-in (#1152): main's own message for the card's challenge and
      // account, only for the window hosting the tab that asked.
      if (kind === CONFIRM_KINDS.SIGN_IN) {
        payload = require('../siwe-auth/intercept').signInApprovalRequest(event?.sender, payload, accountIndex);
      }
      if (kind === CONFIRM_KINDS.X402_PAYMENT && !guestHostedBy(event?.sender, payload?.webContentsId)) {
        return { success: false, error: 'This payment is not on a tab of this window' };
      }
      // An auto-pay cap's edit is the identity core's decision (X402-2),
      // never a token of main's: refused, with nothing asked or minted.
      if (kind === CONFIRM_KINDS.X402_CAP_UPDATE) {
        return { success: false, error: require('../x402/ipc').CAP_EDIT_REFUSED, code: NOT_CONFIRMED };
      }
      const index =
        kind === CONFIRM_KINDS.WALLET_SEND || kind === CONFIRM_KINDS.X402_PAYMENT
          ? getActiveWalletIndex()
          : kind === CONFIRM_KINDS.INTENT_REPLACE
            ? await intentAccount(payload?.intentId)
            : accountIndex;
      // A phone account's send: the phone picks its fee, so the core's fee
      // check at minting skips it, as main's does.
      const phone = kind === CONFIRM_KINDS.WALLET_SEND && phoneSigner(index);
      // A Ledger account's send: its device step can be cancelled from the
      // send screen (`cancellableSend`). Said with the token, from main's
      // account for this send: the window's own idea of the active account
      // can be out of date when another window switched it.
      const sendCancels = kind === CONFIRM_KINDS.WALLET_SEND && getWalletRecord(index)?.type === WALLET_TYPES.LEDGER;
      const confirmed = (token, expiresAt) => ({ success: true, token, expiresAt, ...(sendCancels ? { cancellable: true } : {}) });
      // With the approvals document on (design 0011, APS-3), the wallet's own
      // kinds are minted only on the user's approval in the window's
      // approvals document, which shows main's view of exactly the request
      // the token binds, checked first, and asks again for a fee above the
      // threshold itself: the chrome's acknowledgement counts for nothing.
      // An x402 payment too (APS-5), as main's record of its detection has
      // it, not as the chrome's card says.
      const walletApprovals = require('../approvals/wallet-approvals');
      const approvals = walletApprovals.PROMPT_KINDS[kind] ? walletApprovals.getWalletApprovals() : null;
      if (approvals) {
        if (kind === CONFIRM_KINDS.X402_PAYMENT) {
          payload = require('../x402/ipc').paymentApprovalRequest(event?.sender, payload);
        }
        bindingFor(kind, index, payload);
        // Minted on the approval, before the panel's decision is answered.
        const outcome = await approvals.confirm(
          {
            sender: event?.sender,
            kind,
            index,
            payload,
            feeChecked: FEE_CHECKED_KINDS.has(kind) && !phoneSigner(index),
          },
          ({ feeAcknowledged } = {}) => issueConfirmation(kind, index, payload, { feeAcknowledged, phone })
        );
        if (!outcome.approved) return { success: false, error: outcome.error, code: outcome.code };
        return confirmed(outcome.token, outcome.expiresAt);
      }
      if (FEE_CHECKED_KINDS.has(kind) && !phoneSigner(index)) {
        const verdict = await checkAtApproval(payload, {
          acknowledged: options?.feeAcknowledged === true,
        });
        if (verdict.askAgain) {
          const error = feeCheckError(FEE_CHECK_ASK_AGAIN, verdict);
          return { success: false, error: error.message, code: error.code, feeCheck: verdict };
        }
      }
      // Typed data, whose token binds the core's digest, is a page kind,
      // refused above: the core mints it on its own prompt's approval
      // (`eip1193.request`). The core runs its own fee check at minting, on
      // the evidence main's check read.
      const { token, expiresAt } = await issueConfirmation(kind, index, payload, {
        feeAcknowledged: options?.feeAcknowledged === true,
        phone,
      });
      return confirmed(token, expiresAt);
    } catch (err) {
      if (err?.code === FEE_CHECK_ASK_AGAIN) {
        return { success: false, error: err.message, code: err.code, feeCheck: err.feeCheck };
      }
      return { success: false, error: err.message, ...(err?.code === NOT_CONFIRMED ? { code: NOT_CONFIRMED } : {}) };
    }
  });

  handle('wallet:send-transaction', async (event, params, context, authorization) => {
    const walletIndex = getActiveWalletIndex();
    const cancel = cancellableSend(event, walletIndex);
    try {
      return await handleSendTransaction(walletIndex, params, context, authorization, cancel);
    } finally {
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
  // itself (freedom-core design 0016, SAFE-3): the fee is shown on the card,
  // whose confirmation returns the ask's ID, `options.feeAskId`, which main
  // checks against the ask it holds for this Safe and this window
  // (`sender`), then asked in this window's approvals document while it is
  // on (safe/core-accounts.js). A token of the chrome's
  // (`options.feeConfirmation`) is burnt unused.
  handle('wallet:activate-safe', async (event, index, options) => {
    try {
      const { activateSafe } = require('./safe/core-accounts');
      const result = await activateSafe(index, {
        feeAskId: typeof options?.feeAskId === 'string' ? options.feeAskId : null,
        sender: event?.sender ?? null,
        feeConfirmation: options?.feeConfirmation,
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
      return { success: false, error: err.message, code, ...sent, ...feeAsk(err), ...coreFeeAsk(err) };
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

  // Safe sends — the signing board's granular API, the core's
  // (safe/core-sends.js): prepare and propose (+ the vault owners' silent
  // signatures), sign one owner per user action, execute as its own
  // idempotent step, render from state. Half-signed transactions are the
  // core's (safe-pending.json); signature failures never destroy them.
  // A Safe owner's phone step the chrome starts (freedom-core design 0012,
  // "The phone panel (PHN-3)", tier 1's "One per window"): at most one open
  // per window, across its Safes and both calls; another is refused
  // REMOTE_BUSY at once, before anything is opened or any Safe held. A step
  // the approvals document's board starts doesn't pass here.
  const chromeStep = (ownerIndex, fn) => {
    const owner = ownerIndex ?? undefined;
    if (owner === undefined || !require('./safe/phone-owners').isPhoneOwner(owner)) return fn();
    const { requestWindowId } = require('../windows/request-window');
    return require('./remote/bridge').withChromeSafeStep(requestWindowId(), fn);
  };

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
      return { success: false, error: err.message, code, ...feeAsk(err) };
    }
  };

  handle(
    'wallet:safe-send',
    safeStateHandler(async (safeIndex, tx, display, chainId, authorization) => {
      // Proposing the SafeTx is the confirmation point: the core signs with
      // the vault owners, and every later board step (safe-sign,
      // safe-execute) only acts on this SafeTx. There is no auto-approve
      // for Safe sends.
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

  // Each step of the chrome's board names the SafeTx it shows (`safeTxHash`,
  // from its state), its sweep included: required, so that a step never acts
  // on one that replaced it (the core refuses another, SAFE_DISCARDED). No
  // owner is confirmed again with a token: its proposal authorized them, and
  // a token presented here is burnt and refused.
  handle(
    'wallet:safe-sign',
    safeStateHandler(async (safeIndex, ownerIndex, authorization, shownHash) => {
      const { signSafePending } = require('./safe/safe-transactions');
      if (authorization?.confirmation) {
        discardConfirmation(authorization.confirmation);
        throw notAuthorized('this transaction needs no new confirmation');
      }
      return chromeStep(ownerIndex, () =>
        signSafePending(safeIndex, ownerIndex ?? undefined, { safeTxHash: shownSafeTx(shownHash) })
      );
    })
  );

  // The SafeTx the board shows (required, before anything is asked),
  // executed by the core's prepared send; the executor's fee confirmed by
  // the ask main showed this chrome, asked in the window's approvals
  // document when it is on (safe/core-sends.js).
  handle('wallet:safe-execute', (event, safeIndex, options) =>
    safeStateHandler((index, given) => {
      const { executeChromeSafeSend } = require('./safe/safe-transactions');
      return executeChromeSafeSend({
        sender: event?.sender,
        safeIndex: index,
        safeTxHash: shownSafeTx(given?.safeTxHash),
        feeConfirmation: given?.feeConfirmation ?? null,
        approvals: require('../approvals/wallet-approvals').getWalletApprovals(),
      });
    })(event, safeIndex, options)
  );

  handle(
    'wallet:safe-state',
    safeStateHandler((safeIndex) => {
      const { getSafeSendState } = require('./safe/safe-transactions');
      return getSafeSendState(safeIndex);
    })
  );

  handle(
    'wallet:safe-cancel-pending',
    safeStateHandler(async (safeIndex, safeTxHash) => {
      const { cancelSafeSend } = require('./safe/safe-transactions');
      await cancelSafeSend(safeIndex, { safeTxHash: shownSafeTx(safeTxHash) });
    })
  );

  // The wallet's own Safe board in the window's approvals document (design
  // 0011, APS-3b): main runs it, for the Safe's pending SafeTx, and answers
  // with how it ended (executed, parked, discarded…), for the chrome's
  // summary. Only with the document on; the chrome's own board otherwise.
  handle('wallet:safe-board', async (event, safeIndex) => {
    try {
      const boards = require('../approvals/safe-boards').getSafeBoards();
      if (!boards) return { success: false, error: 'The approvals document is off' };
      const { BrowserWindow } = require('electron');
      const win = BrowserWindow.fromWebContents(event?.sender);
      const windowId = win && !win.isDestroyed() && win.webContents === event?.sender ? win.id : null;
      const outcome = await boards.openWalletBoard(windowId, safeIndex);
      if (outcome?.error) return { success: false, error: outcome.error.message || 'The board could not open' };
      return { success: true, outcome };
    } catch (err) {
      return { success: false, error: err.message };
    }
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

  // SafeMessage sessions — dApp message signing via EIP-1271, the core's
  // (safe/core-messages.js). Same granular board API as sends. A page's Safe
  // message is main's (page/page-devices.js): main opens its session on the
  // user's decision or the site's rule, and completes it once the board has
  // collected its owners' signatures. Each session is bound to its
  // requesting page and guarded by main's per-session token that every call
  // here must present.
  handle(
    'wallet:safe-message-sign',
    safeStateHandler((safeIndex, ownerIndex, token) => {
      const { sign } = require('./safe/core-messages');
      return chromeStep(ownerIndex, () => sign(safeIndex, ownerIndex, token));
    })
  );

  handle(
    'wallet:safe-message-state',
    safeStateHandler((safeIndex, token) => {
      const { state } = require('./safe/core-messages');
      return state(safeIndex, token);
    })
  );

  handle(
    'wallet:safe-message-cancel',
    safeStateHandler(async (safeIndex, token) => {
      const { cancel } = require('./safe/core-messages');
      await cancel(safeIndex, token);
    })
  );

  // Legacy endpoint-specific proxy retained for existing internal callers.
  handle('wallet:proxy-rpc', async (_event, { rpcUrl, method, params }) => {
    try {
      if (!isAllowedRpcUrl(rpcUrl)) {
        return { success: false, error: { code: -32603, message: 'RPC URL not in allowlist' } };
      }

      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method,
          params: params || [],
        }),
      });
      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON response (e.g. "GNOSIS_MAINNET not enabled")
        return { success: false, error: { code: -32603, message: text.slice(0, 200) } };
      }
      if (data.error) {
        return { success: false, error: data.error };
      }
      return { success: true, result: data.result };
    } catch (err) {
      return { success: false, error: { code: -32603, message: err.message } };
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

/**
 * Send Module
 *
 * Full send flow: input, chain/asset selectors, review, confirm.
 */

import { walletState, registerScreenHider, registerSendSessionEnder, takeSidebar, activeAccountKey, startNavigation, currentSidebarTurn, holdSidebar } from './wallet-state.js';
import {
  isSignatureInFlight,
  beginSignatureFlight,
  endSignatureFlight,
} from './signature-flight.js';
import { escapeHtml, accountType, walletRecord, bypassUnlockGateForDevice, renderSafeFeePayer, isSafeDeployed, safeSetupUnsettled, GNOSIS_CHAIN_ID } from './wallet-utils.js';
import { openSafeSigningBoard } from './safe-signing.js';
import { confirmSigning } from './signing-confirmation.js';
import { FeeConfirmation } from './fee-check.js';
import { refreshBalances, getTokensWithBalance, getChainsWithBalance, sortTokens, balancesKnown, onBalancesShown, onBalancesFailed, onRegistryLoaded, tokenByKey } from './balance-display.js';
import {
  getTrustStatusSentence,
  describeUnverifiedForward,
  describeUnverifiedReverse,
} from '../navigation-utils.js';
import { isPotentialEnsName } from '../origin-utils.js';
import { createTab } from '../tabs.js';
import { bindExplorerLink } from './explorer-link.js';
import {
  outcomeText,
  heldWarning,
  ACTIONS,
  RESULT_TITLES,
  PHONE_OUTCOME_UNKNOWN,
  PHONE_CHECK,
} from './intent-texts.js';
import { waitingPaymentBehind, describePayment } from './held-payments.js';
import { resendHeldPayment } from './intent-resend.js';

// DOM references
let sendScreen;
let sendBackBtn;
let sendInputView;
let sendReviewView;
let sendPendingView;
let sendPendingCancelBtn;
let sendSuccessView;
let sendErrorView;
let sendRecipientInput;
let sendRecipientError;
// Send chain selector
let sendChainSelector;
let sendChainBtn;
let sendChainLogo;
let sendChainName;
let sendChainDropdown;
let sendChainList;
// Send asset selector
let sendAssetSelector;
let sendAssetBtn;
let sendAssetLogo;
let sendAssetName;
let sendAssetDropdown;
let sendAssetList;
let sendAmountInput;
let sendMaxBtn;
let sendBalanceHint;
let sendAmountError;
let sendContinueBtn;
let sendGeneralError;
let sendReviewTo;
let sendReviewAmount;
let sendReviewNetwork;
let sendReviewFee;
let sendReviewTotal;
let sendEditBtn;
let sendConfirmBtn;
// The review's fee check at confirmation (freedom-core design 0005, A).
let sendFeeCheck = null;
// Confirm's state: the vault locked, or a send under way. With the fee
// check pending (design 0005, A), Confirm waits for its verdict too.
let sendLocked = false;
let sendConfirming = false;
const SEND_CONFIRM_LABEL = 'Confirm & Send';
let sendUnlockSection;
let sendTouchIdBtn;
let sendPasswordLink;
let sendPasswordSection;
let sendPasswordInput;
let sendPasswordSubmit;
let sendUnlockError;
let sendReviewError;
let sendExplorerLink;
let sendDoneBtn;
let sendErrorText;
let sendRetryBtn;
// The wallet home's line for a Send that didn't open from its own button or
// an ethereum: link (a Safe's state unreadable, Send blocked).
let sendOpenError;
let sendOpenErrorText;
// The held payment a failed send left (main's summary of its intent): Retry
// sends those same signed bytes again rather than signing a new payment.
let sendFailedIntent = null;
// A failed send's payment that main reports is no longer held (settled,
// voided, or unknown to it): Retry only closes the screen. A payment that
// has an intent is never composed afresh from here.
let sendPaymentClosed = false;
// Which opening of the screen this is: a retry's late result for an
// earlier one is main's record now, never this screen's.
let sendEpoch = 0;
// The latest Continue's preparation (handleSendContinue): an older one, or
// one whose screen another took, writes nothing once its awaits return.
let sendPrep = null;
// The latest openSend: an older one whose awaits return later opens nothing.
let sendOpening = 0;
// The selected asset's entry changed while a Confirm was under way
// (assetsReread): that review asks for no new approval (freedom-core #784).
let sendAssetChanged = false;
// The latest MAX estimate (handleSendMax): an older one, or one whose
// asset, amount or screen changed meanwhile, writes nothing.
let sendMaxRun = null;
// The review on screen (handleSendContinue), one per Continue: Edit, a new
// Continue or another screen retires it, and an unlock, a Touch ID prompt
// or a fee line still on its way for it writes nothing then. `unlocking`:
// an unlock of this review is under way, so a second press waits for it.
let sendReview = null;
// The account this screen was opened for (activeAccountKey at the handoff),
// and whether the active account has changed since, through a Confirm or a
// device flight included: a form or a review of one account is never
// carried on to another (#1599).
let sendAccount = null;
let sendAccountChanged = false;
// The same account as main is told it (`expectAccount`): its index and address.
let sendAccountRef = null;
// The Confirm under way (handleSendConfirm), Safe or not: it finishes what
// it started, and checks the account before asking for a new approval.
let sendConfirmLive = null;
// The result on screen (a failure, a receipt), with its own lifetime: a
// change of account leaves it up, and a resend of its held payment still
// shows that payment's outcome on it. Closing or reopening the screen, or
// going back to the form, retires it (#1599).
let sendResult = null;

/** Whether the account changed since this screen opened. */
function sendAccountMoved() {
  return sendAccountChanged || (sendAccount !== null && sendAccount !== activeAccountKey());
}

/**
 * End the Send session: another screen takes the sidebar (takeSidebar, a
 * hider), the screen closes or opens again, or the account changes, so
 * whatever an earlier Send still awaits (an opening's Safe state, a
 * Continue, MAX, an unlock, a fee or a board) writes nothing and opens
 * nothing, and the controls it held busy are free again (#1571).
 *
 * - A live device confirmation owns the screen until it is answered, and
 *   its flow paints its own result (signature-flight.js).
 * - `takeover`: another screen takes the sidebar, so this screen goes with
 *   its opener's callback, told it was handed off, as the hider does.
 * - `account`: the active account changed. The change is remembered, through
 *   a flight or a Confirm too, which finish what they started and ask for no
 *   new approval. An editable form or review for the account before closes;
 *   a result the user still has to read stays, and nothing on it goes back
 *   to that form (#1599).
 */
function endSendSession({ account = false, takeover = false } = {}) {
  if (account) sendAccountChanged = true;
  if (sendFlight) return;
  if (account && !takeover && sendConfirmLive) return;
  sendEpoch += 1;
  sendOpening += 1;
  abandonSendPrep();
  abandonSendMax();
  sendReview = null;
  // A Confirm still on its way belongs to this session: it no longer holds
  // back a later screen's account change (the Confirm checks its own epoch).
  sendConfirmLive = null;
  if (sendBackBtn) sendBackBtn.disabled = false;
  if (takeover) {
    // Its review's own reads (held warning, fee check) write nothing on the
    // hidden screen either (#1599).
    heldWarningRequest += 1;
    sendFeeCheck?.reset();
    retireSendScreen();
  } else if (account && sendScreen && !sendScreen.classList.contains('hidden')) {
    if (sendDraftShown()) closeSend();
    else settleResultForOtherAccount();
  }
}
registerSendSessionEnder(endSendSession);

/** Another screen has the sidebar: this one goes, and its opener hears it handed off. */
function retireSendScreen() {
  // Its result goes with it: a resend answering later paints nothing.
  sendResult = null;
  sendScreen?.classList.add('hidden');
  const onClose = sendCloseCallback;
  sendCloseCallback = null;
  onClose?.({ handedOff: true, back: false });
}

/** Whether the screen shows a form the user can still edit or confirm. */
function sendDraftShown() {
  return !sendInputView?.classList.contains('hidden') || !sendReviewView?.classList.contains('hidden');
}

/** A result shown after the account changed: Try Again closes, never reopens the form. */
function settleResultForOtherAccount() {
  if (sendFailedIntent || !sendRetryBtn) return;
  sendPaymentClosed = true;
  sendRetryBtn.textContent = ACTIONS.close;
}

// An edit to what Continue prepares (the recipient, the amount, MAX, the
// asset, the chain): the preparation on its way writes nothing, and
// Continue is ready again.
function abandonSendPrep() {
  if (!sendPrep) return;
  sendPrep = null;
  if (sendContinueBtn) {
    sendContinueBtn.disabled = false;
    sendContinueBtn.textContent = 'Continue';
  }
}

// An edit that replaces what MAX is working out (a typed amount, another
// asset or chain, Continue): MAX writes nothing, and its button is ready
// again at once rather than when its gas price answers.
function abandonSendMax() {
  if (!sendMaxRun) return;
  sendMaxRun = null;
  if (sendMaxBtn) {
    sendMaxBtn.textContent = 'MAX';
    sendMaxBtn.disabled = false;
  }
}

// Local state
let sendTxState = {
  selectedToken: null,
  recipient: '',
  // { name, trust } when `recipient` was resolved from ENS (or a reverse
  // lookup of a raw address succeeded), null otherwise. Bundled so that
  // clearing one half can't leak a stale other half.
  recipientResolution: null,
  amount: '',
  // { tokenKey, chainId, amount } while the amount field holds what MAX put
  // there for a native coin; null once the user types. Review recomputes such
  // an amount from the gas limit and fee the transaction is really sent with.
  maxIntent: null,
  gasLimit: null,
  maxFeePerGas: null,
  maxPriorityFeePerGas: null,
  gasPrice: null,
  estimatedFee: null,
  chainId: null,
};

// Token identifying *this* screen's in-flight signature while
// wallet:send-transaction is awaiting the device. Identity (not a boolean)
// so a late release from a superseded send cannot free a lock it no longer
// holds — see signature-flight.js.
let sendFlight = null;

// The opener's `onClose`, run once when this send screen closes (the publish
// setup returns to its pay step). Kept apart from sendTxState, which
// resetSendState clears mid-flow.
let sendCloseCallback = null;
// An opener's payment to the user's own Swarm node key (`ownKey`, #1571):
// `{ recipient, chainId }`. While the Send is still that payment (the
// native coin, on that chain, to that recipient), it goes out only if the
// recipient is still the identity's Bee wallet, read right before it signs.
// Not a veto on anything else: that key is the user's own.
let sendOwnKey = null;
// The opener's options, and which fields the user has changed since it
// opened: a form opened while the account's balances were still loading
// picks its chain, asset and amount again when they arrive, each only where
// untouched (#1599): a typed recipient keeps the asset coming.
let sendOpenOptions = null;
// The asset the opener named by its key (applySendOpenOptions).
let sendRequestedAsset = null;
const UNTOUCHED = Object.freeze({ recipient: false, amount: false, asset: false, chain: false });
let sendTouched = UNTOUCHED;
function touchSendField(field) {
  if (!sendTouched[field]) sendTouched = { ...sendTouched, [field]: true };
}
// Whether this screen opened for a Safe: its close lets the pending row
// re-read, whichever account is active by then.
let sendSafeScreen = false;

export function initSend() {
  sendScreen = document.getElementById('sidebar-send');
  sendBackBtn = document.getElementById('send-back');
  sendInputView = document.getElementById('send-input-view');
  sendReviewView = document.getElementById('send-review-view');
  sendPendingView = document.getElementById('send-pending-view');
  sendPendingCancelBtn = document.getElementById('send-pending-cancel');
  sendSuccessView = document.getElementById('send-success-view');
  sendErrorView = document.getElementById('send-error-view');
  sendRecipientInput = document.getElementById('send-recipient');
  sendRecipientError = document.getElementById('send-recipient-error');
  sendChainSelector = document.getElementById('send-chain-selector');
  sendChainBtn = document.getElementById('send-chain-btn');
  sendChainLogo = document.getElementById('send-chain-logo');
  sendChainName = document.getElementById('send-chain-name');
  sendChainDropdown = document.getElementById('send-chain-dropdown');
  sendChainList = document.getElementById('send-chain-list');
  sendAssetSelector = document.getElementById('send-asset-selector');
  sendAssetBtn = document.getElementById('send-asset-btn');
  sendAssetLogo = document.getElementById('send-asset-logo');
  sendAssetName = document.getElementById('send-asset-name');
  sendAssetDropdown = document.getElementById('send-asset-dropdown');
  sendAssetList = document.getElementById('send-asset-list');
  sendAmountInput = document.getElementById('send-amount');
  sendMaxBtn = document.getElementById('send-max-btn');
  sendBalanceHint = document.getElementById('send-balance-hint');
  sendAmountError = document.getElementById('send-amount-error');
  sendContinueBtn = document.getElementById('send-continue-btn');
  sendGeneralError = document.getElementById('send-general-error');
  sendReviewTo = document.getElementById('send-review-to');
  sendReviewAmount = document.getElementById('send-review-amount');
  sendReviewNetwork = document.getElementById('send-review-network');
  sendReviewFee = document.getElementById('send-review-fee-value');
  sendReviewTotal = document.getElementById('send-review-total');
  sendEditBtn = document.getElementById('send-edit-btn');
  sendConfirmBtn = document.getElementById('send-confirm-btn');
  sendFeeCheck = new FeeConfirmation({
    maxEl: document.getElementById('send-review-fee-max'),
    noteEl: document.getElementById('send-review-fee-note'),
    warningEl: document.getElementById('send-fee-warning'),
    warningTextEl: document.getElementById('send-fee-warning-text'),
  });
  sendUnlockSection = document.getElementById('send-unlock-section');
  sendTouchIdBtn = document.getElementById('send-touchid-btn');
  sendPasswordLink = document.getElementById('send-password-link');
  sendPasswordSection = document.getElementById('send-password-section');
  sendPasswordInput = document.getElementById('send-password-input');
  sendPasswordSubmit = document.getElementById('send-password-submit');
  sendUnlockError = document.getElementById('send-unlock-error');
  sendReviewError = document.getElementById('send-review-error');
  sendExplorerLink = document.getElementById('send-explorer-link');
  sendDoneBtn = document.getElementById('send-done-btn');
  sendErrorText = document.getElementById('send-error-text');
  sendRetryBtn = document.getElementById('send-retry-btn');
  sendOpenError = document.getElementById('wallet-send-error');
  sendOpenErrorText = document.getElementById('wallet-send-error-text');

  // Register screen hider
  registerScreenHider(() => {
    // An in-flight send signature owns the sidebar: the device prompt it
    // produced cannot be recalled, so hiding "Confirm on your Ledger" here
    // would leave the user answering another surface's screen while the
    // device still shows this transaction — and the broadcast would land
    // with no visible feedback. hideAllSubscreens() already refuses while
    // a signature is in flight; this is the second line of defence for a
    // direct hider call.
    if (sendFlight) return;
    // Another screen has the sidebar: a flow still awaiting (a Safe send's
    // approval, an opening, MAX) is no longer this screen's, and this Send
    // is over for whoever opened it. They hear so now, as handed off, rather
    // than leaving the callback armed for some later closeSend() to fire
    // into a screen the user has long left (the publish setup would reopen
    // uninvited).
    endSendSession({ takeover: true });
  });

  setupSendScreen();
  // The account's balances arriving: an untouched form opened before them
  // picks its chain, asset and amount with them.
  onBalancesShown(refreshUntouchedForm);
  onBalancesFailed?.(retryBalancesForForm);
  // The wallet's tokens read again: an asset whose entry changed is dropped.
  onRegistryLoaded?.(assetsReread);
}

/** Whether `entry`, the registry's entry for a selected asset, is still that asset, as reviewed (its symbol too). */
function sameAsset(token, entry) {
  return (
    Boolean(entry) &&
    entry.address === token.address &&
    entry.chainId === token.chainId &&
    entry.decimals === token.decimals &&
    entry.symbol === token.symbol
  );
}

/**
 * Whether the selected asset is no longer the one the wallet has under its
 * key (another address, chain or decimals, or none), or changed while a
 * Confirm was under way (`sendAssetChanged`). The form resolves its asset
 * by key at each step: a pick, Continue, each Confirm and the review a fee
 * re-prompt goes back to (freedom-core #784: the core's built-in list takes
 * a custom token's place).
 */
function selectedAssetStale() {
  const token = sendTxState.selectedToken;
  return Boolean(token) && (sendAssetChanged || !onFormChain(token) || !sameAsset(token, tokenByKey(token.key)));
}

/**
 * Whether `token` is on the form's chain (or the form names none yet): a
 * row or selection drawn for another chain is never this form's asset, as
 * an Ethereum USDC on a Gnosis send would be (freedom-core #784). Every
 * wallet token names its chain; main refuses one that names none.
 */
function onFormChain(token) {
  const formChain = sendTxState.chainId;
  return formChain === null || formChain === undefined || token?.chainId === undefined || token.chainId === formChain;
}

/**
 * The token an amount's atomic units were computed from, as main checks it
 * before it asks for or mints an approval (wallet-ipc.js; freedom-core
 * #784): its chain, contract and decimals, and the symbol the review showed.
 */
function assetOf(token) {
  return { chainId: token.chainId, address: token.address ?? null, decimals: token.decimals, symbol: token.symbol };
}

/**
 * The wallet's tokens were read again (balance-display.js): a selected
 * asset whose entry changed is dropped, with what Continue, MAX or a review
 * built on it, and a draft on screen closes, so the asset is picked and the
 * send reviewed afresh. A signature or a Confirm under way finishes what it
 * started, as for an account change; the change is remembered, and no new
 * approval is asked for that review (a fee re-prompt's included). An open
 * asset list closes: it shows the entries read before.
 */
function assetsReread() {
  closeSendAssetDropdown();
  if (!selectedAssetStale()) return;
  if (sendFlight || sendConfirmLive) {
    sendAssetChanged = true;
    return;
  }
  endSendSession();
  if (sendScreen && !sendScreen.classList.contains('hidden') && sendDraftShown()) closeSend();
  else sendTxState.selectedToken = null;
}

/** Say on the wallet home why Send didn't open, or nothing (null). */
function showSendOpenError(reason) {
  if (sendOpenErrorText) sendOpenErrorText.textContent = reason || '';
  sendOpenError?.classList.toggle('hidden', !reason);
}

/**
 * Send from the wallet's own entry points (its Send button, an ethereum:
 * link): an open that didn't happen says why on the wallet home. One another
 * screen superseded, or that went to a Safe's board, has nothing to say.
 */
async function openSendFromWallet(options = {}) {
  showSendOpenError(null);
  const result = await openSend(options);
  if (!result?.opened && !result?.superseded && !result?.board) showSendOpenError(result?.reason);
  return result;
}

function setupSendScreen() {
  const sendBtn = document.getElementById('wallet-send-btn');
  if (sendBtn) {
    // Arrow wrapper so the click Event isn't passed as `options`.
    sendBtn.addEventListener('click', () => void openSendFromWallet());
  }

  if (sendBackBtn) {
    sendBackBtn.addEventListener('click', () => closeSend({ back: true }));
  }

  if (sendChainBtn) {
    sendChainBtn.addEventListener('click', toggleSendChainDropdown);
  }

  if (sendAssetBtn) {
    sendAssetBtn.addEventListener('click', toggleSendAssetDropdown);
  }

  document.addEventListener('click', (e) => {
    if (sendChainSelector && !sendChainSelector.contains(e.target)) {
      closeSendChainDropdown();
    }
    if (sendAssetSelector && !sendAssetSelector.contains(e.target)) {
      closeSendAssetDropdown();
    }
  });

  if (sendRecipientInput) {
    sendRecipientInput.addEventListener('input', () => {
      touchSendField('recipient');
      clearSendError('recipient');
      // Edits invalidate any previously-resolved ENS address, and any
      // preparation (a name lookup, gas) still on its way.
      sendTxState.recipientResolution = null;
      abandonSendPrep();
    });
  }

  if (sendAmountInput) {
    sendAmountInput.addEventListener('input', () => {
      touchSendField('amount');
      // Typed: the user's figure now, not a MAX of the asset before.
      sendMaxFor = null;
      // A typed amount is the user's, never MAX's to recompute (#1608).
      sendTxState.maxIntent = null;
      clearSendError('amount');
      // A typed (or deleted) amount replaces the one a preparation on its
      // way has taken, and a MAX still being worked out: Review shows only
      // what a Continue took from the form as it is.
      abandonSendPrep();
      abandonSendMax();
    });
  }

  if (sendMaxBtn) {
    // MAX counts as the user's amount only once it is taken (handleSendMax).
    sendMaxBtn.addEventListener('click', () => handleSendMax());
  }

  if (sendContinueBtn) {
    sendContinueBtn.addEventListener('click', handleSendContinue);
  }

  if (sendEditBtn) {
    sendEditBtn.addEventListener('click', () => {
      // Another account since: this review's form is not that account's to edit.
      if (sendAccountMoved()) {
        closeSend();
        return;
      }
      showSendInputView();
    });
  }

  if (sendConfirmBtn) {
    sendConfirmBtn.addEventListener('click', handleSendConfirm);
  }

  if (sendTouchIdBtn) {
    sendTouchIdBtn.addEventListener('click', handleSendTouchIdUnlock);
  }
  if (sendPasswordSubmit) {
    sendPasswordSubmit.addEventListener('click', handleSendPasswordUnlock);
  }
  if (sendPasswordInput) {
    sendPasswordInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') handleSendPasswordUnlock();
    });
  }

  if (sendPasswordLink) {
    sendPasswordLink.addEventListener('click', () => {
      sendPasswordLink.classList.add('hidden');
      sendPasswordSection?.classList.remove('hidden');
      sendPasswordInput?.focus();
    });
  }

  if (sendDoneBtn) {
    sendDoneBtn.addEventListener('click', () => closeSend({ back: true }));
  }

  bindExplorerLink(sendExplorerLink, () => sendExplorerLink.href, createTab);

  if (sendRetryBtn) {
    sendRetryBtn.addEventListener('click', handleSendRetry);
  }

  if (sendPendingCancelBtn) {
    sendPendingCancelBtn.addEventListener('click', handleSendCancel);
  }
}

/** The active account's record when it is a Safe, else null. */
function activeSafeWallet() {
  const wallet = walletRecord();
  return wallet?.type === 'safe' ? wallet : null;
}

/** Whether the active account can send at all (Safes need activation). */
function sendBlockedReason() {
  const safe = activeSafeWallet();
  if (safe && !isSafeDeployed(safe)) {
    return 'Activate this account on Gnosis before sending';
  }
  // The core's word on the Safe: its setup changed, or a read unverified.
  return (safe && safeSetupUnsettled(safe)) || null;
}

/**
 * Send owns its button; the active-account refresh (safe-status.js)
 * calls this whenever the account changes.
 */
export function updateSendAvailability() {
  const sendBtn = document.getElementById('wallet-send-btn');
  if (!sendBtn) return;
  const reason = sendBlockedReason();
  sendBtn.disabled = Boolean(reason);
  sendBtn.title = reason || '';
}

/**
 * Open the Send screen, pre-filled from `options` (recipient, chainId,
 * tokenKey/tokenSymbol, amount). `options.onClose` runs once when the screen
 * closes again (closeSend). Resolves `{ opened: true }`, or `{ opened: false,
 * reason }` when Send is not available, so a programmatic opener can say why
 * instead of the click doing nothing; with `superseded` when another screen
 * or account took over while it opened, `board` when a Safe's waiting
 * transaction's board opened in the approvals panel instead, and `failed`
 * when that Safe's state couldn't be read (a rejected read resolves so too,
 * rather than throwing) or its board couldn't open.
 */
export async function openSend(options = {}) {
  if (!walletState.fullAddresses.wallet) {
    console.error('[WalletUI] No wallet address available');
    return { opened: false, reason: 'The wallet address is not available yet.' };
  }
  // The account shown was removed and main's isn't read back yet: no Send
  // from it (wallet-selector.js, #1599).
  if (walletState.accountPending) {
    return { opened: false, reason: 'Freedom is reading your accounts again. Try again once your account shows.' };
  }
  // Guards the programmatic openers (x402 top-up links etc.) — the
  // Send button itself is disabled via updateSendAvailability.
  const blockedReason = sendBlockedReason();
  if (blockedReason) {
    console.warn('[WalletUI] Send is not available:', blockedReason);
    return { opened: false, reason: blockedReason };
  }

  // This opening and its account, taken before its first await: a newer
  // open, a close, another screen taking the sidebar or another account
  // while it waits leaves it opening nothing (no form reset, no old board).
  const opening = ++sendOpening;
  const epoch = sendEpoch;
  const account = activeAccountKey();
  // Its sidebar turn too: a newer request (a list, a page's card claiming
  // the sidebar), a dismissal or a screen taken meanwhile supersedes it.
  const turn = startNavigation();
  const superseded = () =>
    opening !== sendOpening || epoch !== sendEpoch || account !== activeAccountKey() || turn !== currentSidebarTurn();

  // One pending SafeTx per Safe: while one is waiting for signatures,
  // Send routes to its board instead of starting a second one.
  const safe = activeSafeWallet();
  if (safe) {
    let pending;
    // Held while it reads, before anything shows: a payment a signature held
    // back waits for it, as for any screen that has taken the sidebar
    // (#1599).
    const releaseRead = holdSidebar();
    try {
      pending = await window.wallet.safeState(safe.index);
    } catch (err) {
      pending = { success: false, error: err?.message };
    } finally {
      releaseRead();
    }
    if (superseded()) return { opened: false, superseded: true, reason: 'Another screen opened meanwhile.' };
    // Only a read that succeeded says no transaction waits: a failed one,
    // answered (main's own { success: false }) or thrown, opens nothing, and
    // the opener hears why (#1599).
    if (!pending?.success) {
      console.error("[WalletUI] Couldn't read the Safe's waiting transaction:", pending?.error);
      return {
        opened: false,
        failed: true,
        reason: "Couldn't check whether this Safe has a transaction waiting for signatures. Try again.",
      };
    }
    if (pending.state) {
      // Its board instead, once main says it opened: one that couldn't is
      // a failure the opener hears, not a board to stay away from (#1599).
      const board = await openSafeSigningBoard(safe.index);
      if (board?.opened) {
        return {
          opened: false,
          board: true,
          reason:
            'This Safe already has a transaction waiting for signatures. Finish or discard it first.',
        };
      }
      if (superseded()) return { opened: false, superseded: true, reason: 'Another screen opened meanwhile.' };
      return {
        opened: false,
        failed: true,
        reason:
          "This Safe has a transaction waiting for signatures, and its board couldn't open. Try again.",
      };
    }
  }

  // The send screen takes over the sidebar directly (it predates
  // hideAllSubscreens), so it needs its own check: while a device
  // confirmation is live the screen that started it owns the sidebar and
  // nothing may paint over it — see signature-flight.js. Entry points are
  // page-reachable (an `ethereum:` tip link routes here via openSendFlow),
  // so this is not merely belt-and-braces.
  if (isSignatureInFlight()) {
    console.warn('[WalletUI] Send screen not opened: a signature is already in flight');
    return { opened: false, reason: 'Another signature is waiting for confirmation.' };
  }

  // The handoff: this Send takes the sidebar, as every screen does. An
  // earlier Send still up goes with its opener's callback.
  if (!takeSidebar()) return { opened: false, reason: 'Another signature is waiting for confirmation.' };
  resetSendState();
  sendAccount = account;
  sendAccountRef = { index: walletState.activeWalletIndex, address: walletState.fullAddresses.wallet };
  sendSafeScreen = Boolean(safe);
  sendOpenOptions = options;
  sendTouched = UNTOUCHED;
  applySendOpenOptions(options);
  // The balances are read afresh below, known or not, wherever the sidebar
  // is (the Wallet tab's own reads wait for it to show), so the form doesn't
  // say "Loading…" for the whole visit (#1599).
  sendBalanceRetries = 0;
  sendCloseCallback = typeof options.onClose === 'function' ? options.onClose : null;
  sendOwnKey =
    options.ownKey === true && typeof options.recipient === 'string' && Number.isInteger(options.chainId)
      ? { recipient: options.recipient.toLowerCase(), chainId: options.chainId }
      : null;
  // A new screen: Back and MAX are its own, whatever an earlier flow left.
  if (sendBackBtn) sendBackBtn.disabled = false;
  sendMaxRun = null;
  if (sendMaxBtn) {
    sendMaxBtn.textContent = 'MAX';
    sendMaxBtn.disabled = false;
  }

  sendScreen?.classList.remove('hidden');
  showSendOpenError(null);

  showSendInputView();
  // Focus goes to this screen's form, if it is still the one up.
  const screen = sendEpoch;
  // Balances in hand can predate the last payment (#1585), and so can main's
  // cache when the window has none yet: always read afresh (Codex on #1648).
  void refreshAvailableBalance(screen);
  setTimeout(() => {
    if (screen !== sendEpoch) return;
    if (options.recipient) {
      sendAmountInput?.focus();
    } else {
      sendRecipientInput?.focus();
    }
  }, 100);
  return { opened: true };
}

/**
 * Close the Send screen. The opener's `onClose` learns how: `back`, the
 * user's own way out of this screen (Back, Done, Close), the one close after
 * which an opener may show its screen again; `handedOff`, a close whose
 * sidebar another screen takes over at once (a Safe send moving to its
 * signing board). Neither is a tab the user picked or a closed sidebar
 * (the coordinator's closeAllSubscreens), or another account.
 */
export function closeSend({ handedOff = false, back = false } = {}) {
  // Same ownership rule as the screen hider, on the other teardown path:
  // Back, a sidebar close and the coordinator's closeAllSubscreens() all
  // land here. Resetting state under a live device prompt would strand the
  // broadcast with no UI to report into.
  if (sendFlight) {
    console.warn('[WalletUI] Send screen not closed: a signature is in flight on this transaction');
    return;
  }
  // Another account since this screen opened: its opener doesn't come
  // back to a flow of the account before.
  const moved = sendAccountMoved();
  const wasSafe = sendSafeScreen;
  sendScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  resetSendState();
  if (wasSafe) {
    // A safe send may have left (or consumed) a half-signed transaction —
    // let the status card re-evaluate without a module cycle. The screen's
    // Safe, whichever account is active now.
    window.dispatchEvent(new CustomEvent('wallet:send-closed'));
  }
  const onClose = sendCloseCallback;
  sendCloseCallback = null;
  sendOwnKey = null;
  onClose?.({ handedOff, back: back && !handedOff && !moved });
}

/** The opener's own-key payment, if the reviewed transfer `form` is still it. */
function ownKeyOf(form) {
  const own = sendOwnKey;
  const native = form.token?.address === null || form.token?.address === undefined;
  if (!own || !native) return null;
  return String(form.recipient || '').toLowerCase() === own.recipient && form.chainId === own.chainId ? own : null;
}

/** Refuses unless `own.recipient` is still the identity's Bee wallet (ownKeyOf). */
async function checkOwnKey(own) {
  if (!own) return;
  let wallet;
  try {
    wallet = (await window.identity?.getStatus())?.addresses?.beeWallet ?? null;
  } catch {
    wallet = null;
  }
  if (typeof wallet !== 'string' || wallet.toLowerCase() !== own.recipient) {
    throw new Error("This payment no longer goes to your own Swarm node wallet, so nothing was sent.");
  }
}

function resetSendState() {
  sendAssetChanged = false;
  sendFailedIntent = null;
  sendPaymentClosed = false;
  sendResult = null;
  endSendSession();
  sendAccount = null;
  sendAccountRef = null;
  sendAccountChanged = false;
  sendSafeScreen = false;
  sendOpenOptions = null;
  sendRequestedAsset = null;
  sendMaxFor = null;
  sendTxState = {
    selectedToken: null,
    recipient: '',
    recipientResolution: null,
    amount: '',
    maxIntent: null,
    gasLimit: null,
    maxFeePerGas: null,
    maxPriorityFeePerGas: null,
    gasPrice: null,
    estimatedFee: null,
    chainId: null,
  };

  if (sendRecipientInput) sendRecipientInput.value = '';
  if (sendAmountInput) sendAmountInput.value = '';
  if (sendPasswordInput) sendPasswordInput.value = '';
  // No account's figure stays beside a form that has no asset yet.
  if (sendBalanceHint) sendBalanceHint.textContent = '';

  closeSendChainDropdown();
  closeSendAssetDropdown();

  if (sendChainName) sendChainName.textContent = 'Select';
  if (sendChainLogo) sendChainLogo.src = '';
  if (sendAssetName) sendAssetName.textContent = 'Select';
  if (sendAssetLogo) sendAssetLogo.src = '';

  clearSendError('recipient');
  clearSendError('amount');
  clearSendError('general');
  clearSendError('review');
  clearSendError('unlock');

  if (sendContinueBtn) {
    sendContinueBtn.disabled = false;
    sendContinueBtn.textContent = 'Continue';
  }
}

function showSendInputView() {
  // Back on the form (Edit, Try Again, a new screen): the review is over,
  // and nothing still on its way for it writes, its fee check and held
  // payment warning included (#1599). No result is up either.
  sendReview = null;
  sendResult = null;
  heldWarningRequest += 1;
  sendFeeCheck?.reset();
  sendInputView?.classList.remove('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.add('hidden');
  sendErrorView?.classList.add('hidden');
}

function showSendReviewView() {
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.remove('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.add('hidden');
  sendErrorView?.classList.add('hidden');
}

function showSendPendingView() {
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.remove('hidden');
  sendSuccessView?.classList.add('hidden');
  sendErrorView?.classList.add('hidden');

  // Device accounts wait on a confirmation elsewhere, not the network.
  const pendingCopy = {
    ledger: {
      title: 'Confirm on your Ledger',
      text: 'Review the transaction on your Ledger and approve it there.',
    },
    remote: {
      title: 'Confirm on your phone',
      text: 'Scan the QR code with your phone and approve the transaction there.',
    },
  }[accountType(walletState.activeWalletIndex)] || {
    title: 'Sending Transaction',
    text: 'Please wait while your transaction is being processed…',
  };
  const title = sendPendingView?.querySelector('.send-pending-title');
  const text = sendPendingView?.querySelector('.send-pending-text');
  if (title) title.textContent = pendingCopy.title;
  if (text) text.textContent = pendingCopy.text;
  showSendPendingCancel(ledgerSendCancels());
}

/** The pending view's Cancel, shown (and ready) or hidden. */
function showSendPendingCancel(shown) {
  if (!sendPendingCancelBtn) return;
  sendPendingCancelBtn.classList.toggle('hidden', !shown);
  sendPendingCancelBtn.disabled = false;
  sendPendingCancelBtn.textContent = 'Cancel';
}

/**
 * Whether the send in flight can be cancelled from here: a Ledger's, whose
 * request the identity core drives (freedom-core design 0016, deviation
 * `cancel`).
 */
function ledgerSendCancels() {
  return accountType(walletState.activeWalletIndex) === 'ledger';
}

/**
 * The pending view's Cancel: main cancels the Ledger's request at once and
 * lets go of the device. The send's own answer then ends the flight, with
 * main's text for it (wallet/ledger/errors.js), and the send's nonce is
 * released. If the device answered first, the send goes on as answered.
 */
async function handleSendCancel() {
  if (!sendFlight || !sendPendingCancelBtn || sendPendingCancelBtn.disabled) return;
  // This send's flight: a refusal that comes back once a later send waits
  // leaves that send's Cancel be.
  const flight = sendFlight;
  sendPendingCancelBtn.disabled = true;
  sendPendingCancelBtn.textContent = 'Cancelling…';
  let result = null;
  try {
    result = await window.wallet.cancelSend();
  } catch (err) {
    console.error('[WalletUI] The cancel did not reach main:', err);
  }
  if (!result?.success && sendFlight === flight && sendPendingCancelBtn) {
    sendPendingCancelBtn.disabled = false;
    sendPendingCancelBtn.textContent = 'Cancel';
  }
}

// The success view's line under its title, as index.html has it.
const SENT_TEXT = 'Your transaction has been broadcast to the network.';
// The user's Cancel while the Ledger waited (main's code; its text is
// main's, wallet/ledger/errors.js): nothing was sent.
const LEDGER_CANCELLED = 'LEDGER_CANCELLED';
// The active account changed after the review (#1599): Confirm asks for no
// approval for another account, and the screen offers only Close.
const ACCOUNT_CHANGED = 'ACCOUNT_CHANGED';
// The selected asset's entry changed after the review (freedom-core #784).
const ASSET_CHANGED = 'ASSET_CHANGED';
const ASSET_CHANGED_TEXT =
  "This asset's details changed after the payment was reviewed, so nothing was sent. Open Send again to review it with the details the wallet has now.";
const ACCOUNT_CHANGED_TEXT =
  'The account changed after this payment was reviewed, so nothing was sent. Open Send again to pay from the account selected now.';

/** The reviewed asset's entry changed: nothing more is asked for it. */
function assetChangedError() {
  return Object.assign(new Error(ASSET_CHANGED_TEXT), { code: ASSET_CHANGED });
}

/** The review's account is no longer the active one: nothing more is asked for it. */
function accountChangedError() {
  return Object.assign(new Error(ACCOUNT_CHANGED_TEXT), { failure: { code: ACCOUNT_CHANGED, closed: true } });
}

/**
 * @param {string} [explorerUrl]
 * @param {string} [outcome] - an intent's: `sent` or `uncertain`
 * @param {string} [phoneCheck] - a phone account's payment: `verified`;
 *   `unverified`, sent from the phone but its transaction not seen yet, so
 *   not compared with the one confirmed; `unknown`, which can't be checked
 *   (design 0012, "Unverified payments"). Neither of the last two is shown
 *   as sent and done.
 */
function showSendSuccessView(explorerUrl, outcome, phoneCheck) {
  sendResult = {};
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.remove('hidden');
  sendErrorView?.classList.add('hidden');

  // An uncertain send may have gone out: it is no failure, only unconfirmed.
  const phone = phoneCheck === 'unverified' || phoneCheck === 'unknown' ? PHONE_CHECK[phoneCheck] : null;
  const title = sendSuccessView?.querySelector('.send-success-title');
  if (title) {
    title.textContent = phone
      ? phone.title
      : outcome === 'uncertain'
        ? RESULT_TITLES.uncertain
        : RESULT_TITLES.sent;
  }
  const text = sendSuccessView?.querySelector('.send-success-text');
  if (text) text.textContent = phone ? phone.note : SENT_TEXT;

  if (sendExplorerLink) {
    sendExplorerLink.href = explorerUrl || '#';
    sendExplorerLink.classList.toggle('hidden', !explorerUrl);
  }
}

/**
 * A Safe transaction proposed and saved whose signing board didn't open:
 * no failure of the proposal. Done closes; the transaction waits under
 * Unfinished transactions (#1599).
 */
function showSafeSavedView(error) {
  showSendSuccessView(null);
  const title = sendSuccessView?.querySelector('.send-success-title');
  if (title) title.textContent = 'Transaction saved';
  const text = sendSuccessView?.querySelector('.send-success-text');
  if (text) {
    text.textContent = `${SAFE_SAVED_TEXT}${error ? ` (${error})` : ''}`;
  }
}

const SAFE_SAVED_TEXT =
  "Its signatures weren't asked for yet. Open it from Unfinished transactions on the wallet home to collect them.";

/**
 * @param {string} message - the error's text
 * @param {{ outcome?: string, reasonClass?: string, intentId?: string,
 *   intent?: object|null, closed?: boolean, code?: string }} [failure] what
 *   main reported of the payment. A held intent: Retry sends it again. An
 *   intent named but no longer held, or unknown to main (`closed`): Retry
 *   closes the screen. So does a phone's payment whose outcome is unknown:
 *   trying again would ask the phone to pay a second time. Only a failure
 *   with no payment at all goes back to the form.
 */
function showSendErrorView(message, failure = {}) {
  sendResult = {};
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.add('hidden');
  sendErrorView?.classList.remove('hidden');

  const unknown = failure.code === PHONE_OUTCOME_UNKNOWN;
  const title = sendErrorView?.querySelector('.send-error-title');
  if (title) {
    title.textContent = unknown
      ? RESULT_TITLES.unknown
      : failure.code === LEDGER_CANCELLED || failure.code === ACCOUNT_CHANGED || failure.code === ASSET_CHANGED
        ? RESULT_TITLES.notSent
      : failure.outcome === 'rejected'
        ? RESULT_TITLES.refused
        : failure.outcome === 'not_sent'
          ? RESULT_TITLES.notSent
          : RESULT_TITLES.failed;
  }
  if (sendErrorText) {
    sendErrorText.textContent =
      outcomeText(failure.outcome, failure.reasonClass) || message || 'An error occurred';
  }
  const named = Boolean(failure.intent?.intentId ?? failure.intentId);
  sendFailedIntent = failure.intent?.state === 'held' ? failure.intent : null;
  // Another account since this screen opened: its form is not that
  // account's to try again from (#1599).
  sendPaymentClosed = !sendFailedIntent && (named || Boolean(failure.closed) || unknown || sendAccountMoved());
  if (sendRetryBtn) {
    sendRetryBtn.textContent = sendFailedIntent
      ? ACTIONS.sendAgain
      : sendPaymentClosed
        ? ACTIONS.close
        : 'Try Again';
    sendRetryBtn.disabled = false;
  }
}

/** The fields of a failed IPC reply that describe its payment. */
function failureOf(result) {
  return {
    outcome: result.outcome,
    reasonClass: result.reasonClass,
    intentId: result.intentId,
    intent: result.intent,
    code: result.code,
  };
}

/**
 * Retry after a failed send. A send that left a held payment sends those
 * same signed bytes again, at the same nonce: nothing is signed, so no
 * device or vault is asked, and the user's press is the confirmation.
 * Whatever that resend's reply, the payment stays the one offered, until
 * main reports it is no longer held; then Retry closes the screen. Only a
 * failure that left no payment goes back to the form.
 */
async function handleSendRetry() {
  if (sendPaymentClosed || (!sendFailedIntent && sendAccountMoved())) {
    closeSend({ back: true });
    return;
  }
  const intent = sendFailedIntent;
  if (!intent) {
    showSendInputView();
    return;
  }
  // This result: still the one up when the resend answers (an account
  // change leaves it up), or the answer is main's record, not this screen's.
  const shown = sendResult;
  if (sendRetryBtn) {
    sendRetryBtn.disabled = true;
    sendRetryBtn.textContent = ACTIONS.sendingAgain;
  }
  let resent;
  try {
    resent = await resendHeldPayment(intent);
  } catch (err) {
    console.error('[WalletUI] Sending the payment again failed:', err);
    if (shown === sendResult) showSendErrorView(err.message, { intent });
    return;
  }
  // The screen was closed or opened for another payment meanwhile: the
  // result is in main's record, and not this screen's to show.
  if (shown !== sendResult) return;
  const { result } = resent;
  if (!result.success) {
    showSendErrorView(result.error, {
      ...failureOf(result),
      intent: resent.intent,
      closed: resent.closed,
    });
    return;
  }
  sendFailedIntent = null;
  showSendSuccessView(result.explorerUrl, result.outcome);
  // As after a first send (#1585): refreshed once mined, when the reply
  // names the transaction.
  if (result.hash) void refreshBalancesOnceMined(result.hash, intent.chainId ?? sendTxState.chainId);
  else setTimeout(() => refreshBalances(), 3000);
}

// ============================================
// Send Chain Selector
// ============================================

function toggleSendChainDropdown() {
  if (!sendChainSelector || !sendChainDropdown) return;

  const isOpen = sendChainSelector.classList.contains('open');
  closeSendAssetDropdown();

  if (isOpen) {
    closeSendChainDropdown();
  } else {
    sendChainSelector.classList.add('open');
    sendChainDropdown.classList.remove('hidden');
    renderSendChainList();
  }
}

function closeSendChainDropdown() {
  if (sendChainSelector) sendChainSelector.classList.remove('open');
  if (sendChainDropdown) sendChainDropdown.classList.add('hidden');
}

/**
 * The chains this account can compose a send on. A Safe lives on exactly one
 * chain, and the calldata composed for it is only meaningful there — offering
 * the rest lets the user review a send labelled "Ethereum" that the executor
 * can only ever run on Gnosis.
 */
function sendChainCandidates() {
  const chains = getChainsWithBalance();
  if (!activeSafeWallet()) return chains;
  return chains.filter((chain) => chain.chainId === GNOSIS_CHAIN_ID);
}

function populateSendChainSelector() {
  if (activeSafeWallet()) {
    selectSendChain(GNOSIS_CHAIN_ID);
    return;
  }

  // Carry over the chain the user has active on the main wallet view, even
  // if it has no balance yet — their intent beats "pick the top chain with
  // funds". selectedChainId is null only in the "All chains" view.
  const selected = walletState.selectedChainId;
  if (selected !== null && walletState.registeredChains[selected]) {
    selectSendChain(selected);
    return;
  }

  const chainsWithBalance = getChainsWithBalance();
  if (chainsWithBalance.length > 0) {
    selectSendChain(chainsWithBalance[0].chainId);
    return;
  }

  // The account's balances not read yet are no funds yet either.
  const loading = !balancesKnown();
  if (sendChainName) sendChainName.textContent = loading ? 'Loading…' : 'No funds';
  if (sendAssetName) sendAssetName.textContent = loading ? 'Loading…' : 'No assets';
  if (sendBalanceHint) sendBalanceHint.textContent = '';
}

/**
 * An `ethereum:` link's send. Its amount is in the chain's own coin, so it
 * names that coin by key and goes on no other asset (a token chosen first,
 * say); on a chain whose coin isn't on this account, none is filled in
 * (#1571). A Safe keeps its own chain: a link for that chain fills its
 * coin's amount there, and a link for another one (the default, chain 1,
 * included) fills none and says why, since its amount is another network's
 * coin and its recipient may be another contract there (#1599).
 */
export function openLinkSend({ recipient, chainId, amount } = {}) {
  if (activeSafeWallet()) {
    if (Number.isInteger(chainId) && chainId !== GNOSIS_CHAIN_ID) {
      // Said with or without an amount: the address may be another
      // contract on Gnosis than the one the link meant (#1599).
      return openSendFromWallet({ recipient, linkChainMismatch: chainId, linkHadAmount: Boolean(amount) });
    }
    // A link for the Safe's own chain is for its coin, with or without a
    // value: an amount typed while the balances load goes on nothing else
    // unless the user picks it (#1599).
    return openSendFromWallet({ recipient, amount, tokenKey: `${GNOSIS_CHAIN_ID}:native` });
  }
  const chain = Number.isInteger(chainId) ? chainId : null;
  return openSendFromWallet({ recipient, chainId, amount, ...(chain !== null ? { tokenKey: `${chain}:native` } : amount ? { nativeAmount: true } : {}) });
}

function applySendOpenOptions(options = {}) {
  // A programmatic opener (an `ethereum:` tip link, an x402 top-up) may not
  // know the account is a Safe; its chain hint never outranks the Safe's own.
  if (options.chainId && !activeSafeWallet()) {
    selectSendChain(options.chainId);
  } else {
    populateSendChainSelector();
  }

  // A link's amount on the chain chosen here: that chain's own coin.
  if (options.nativeAmount && sendTxState.chainId) options = { ...options, tokenKey: `${sendTxState.chainId}:native` };
  const assetNamed = Boolean(options.tokenKey || options.tokenSymbol);
  // The asset the opener asked for, by its key: an amount, the opener's or
  // one the user types, reaches review only on it, or on one the user
  // picked (#1599).
  sendRequestedAsset = options.tokenKey ? { key: options.tokenKey, symbol: options.tokenSymbol || null } : null;
  const preferredToken = assetNamed ? resolvePreferredSendToken(options) : null;
  if (preferredToken) {
    selectSendAsset(preferredToken);
  }
  // An amount goes only on the asset named by its key: a symbol match (a
  // custom token also called xDAI) is no such asset.
  const amountAsset = options.tokenKey ? preferredToken?.key === options.tokenKey : Boolean(preferredToken);

  if (options.recipient && sendRecipientInput) {
    sendRecipientInput.value = options.recipient;
    sendTxState.recipient = options.recipient;
  }

  // A link for another chain than the Safe's own: its amount stays out.
  if (Number.isInteger(options.linkChainMismatch)) {
    const asked = walletState.registeredChains[options.linkChainMismatch]?.name || `chain ${options.linkChainMismatch}`;
    showSendError(
      'amount',
      options.linkHadAmount
        ? `This link asks for a payment on ${asked}. This Safe pays on Gnosis Chain only, so no amount was filled in.`
        : `This link is for ${asked}. This Safe pays on Gnosis Chain only: check the recipient is meant for Gnosis Chain.`
    );
  }

  // An amount is in the asset it was named in. With that asset not on this
  // account (none of it here, #1571), none is filled in, and the screen says
  // why, rather than the figure going to another asset. While the account's
  // balances are still loading nothing is known yet: the amount waits for
  // them (refreshUntouchedForm). An amount the user typed meanwhile is
  // told the same (#1599).
  if (options.amount && sendAmountInput) {
    if (!assetNamed || amountAsset) {
      sendAmountInput.value = options.amount;
      sendTxState.amount = options.amount;
    } else if (balancesKnown()) {
      const named = options.tokenSymbol || 'The asset asked for';
      showSendError('amount', `${named} isn't available on this account, so no amount was filled in.`);
    }
  } else if (assetNamed && !amountAsset && balancesKnown() && sendAmountInput?.value) {
    showSendError('amount', requestedAssetMissingText());
  }
}

/** Whether the opener's asset isn't the one selected, and the user didn't pick it (#1599). */
function requestedAssetMissing() {
  if (!sendRequestedAsset || sendTouched.asset) return false;
  return sendTxState.selectedToken?.key !== sendRequestedAsset.key;
}

function requestedAssetMissingText() {
  const named = sendRequestedAsset?.symbol || 'The asset asked for';
  return `${named} isn't available on this account. Pick the asset to send.`;
}

/**
 * The account's balances arrived. The selected asset's figure follows them;
 * a form opened before they did, and untouched since, picks its chain, asset
 * and amount again from its opener's options, as it would have with them.
 */
// A read of the balances that failed while a form waits on them: read
// again a few times, saying so, rather than "Loading…" for the whole visit
// (the Wallet tab's own reads wait for it to show, #1599).
const BALANCE_RETRY_MS = 4000;
const BALANCE_RETRIES = 3;
let sendBalanceRetries = 0;
function retryBalancesForForm() {
  if (!sendScreen || sendScreen.classList.contains('hidden') || balancesKnown()) return;
  const screen = sendEpoch;
  if (sendBalanceRetries >= BALANCE_RETRIES) {
    if (sendBalanceHint) sendBalanceHint.textContent = "Your balances couldn't be read. Close Send and open it again to try once more.";
    return;
  }
  sendBalanceRetries += 1;
  if (sendBalanceHint) sendBalanceHint.textContent = "Your balances couldn't be read yet. Trying again…";
  setTimeout(() => {
    if (screen === sendEpoch && !balancesKnown()) void refreshBalances(true);
  }, BALANCE_RETRY_MS);
}

function refreshUntouchedForm() {
  updateSendBalanceHint();
  // An asset or chain the user picked is theirs, and an opener's amount is
  // in the opener's asset: nothing more comes from the options then.
  if (!sendOpenOptions || sendTouched.asset || sendTouched.chain || sendPrep) return;
  if (!sendScreen || sendScreen.classList.contains('hidden') || sendInputView?.classList.contains('hidden')) return;
  // No asset yet, or one chosen in place of the asked-for asset before it
  // was known (a cached list): picked again now (#1599).
  const needsAsset = !sendTxState.selectedToken || requestedAssetMissing();
  const needsAmount = Boolean(sendOpenOptions.amount) && !sendTouched.amount && !sendAmountInput?.value;
  if (!needsAsset && !needsAmount) return;
  if (!sendTouched.amount) clearSendError('amount');
  const { recipient, amount, ...rest } = sendOpenOptions;
  applySendOpenOptions({
    ...rest,
    ...(sendTouched.recipient ? {} : { recipient }),
    ...(sendTouched.amount ? {} : { amount }),
  });
}

function resolvePreferredSendToken(options = {}) {
  // The chain selected for this form (a Safe's own, whatever the opener
  // named), then the opener's.
  const candidateTokens = sortTokens(getTokensWithBalance(sendTxState.chainId || options.chainId));

  // An asset named by its key is that asset: another one with its symbol
  // (a custom token also called xDAI) is never taken in its place (#1599).
  if (options.tokenKey) {
    return candidateTokens.find((token) => token.key === options.tokenKey) || null;
  }

  if (options.tokenSymbol) {
    return candidateTokens.find((token) => token.symbol === options.tokenSymbol) || null;
  }

  return null;
}

function renderSendChainList() {
  if (!sendChainList) return;

  sendChainList.innerHTML = '';

  const chainsWithBalance = sendChainCandidates();

  if (chainsWithBalance.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'send-selector-empty';
    emptyEl.textContent = 'No chains with balance';
    sendChainList.appendChild(emptyEl);
    return;
  }

  for (const chain of chainsWithBalance) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'send-selector-item';
    if (chain.chainId === sendTxState.chainId) {
      item.classList.add('active');
    }

    const logoHtml = chain.logo
      ? `<img class="send-selector-item-logo" src="assets/chains/${chain.logo}" alt="${chain.name}">`
      : '';

    item.innerHTML = `
      <div class="send-selector-item-info">
        ${logoHtml}
        <span class="send-selector-item-name">${escapeHtml(chain.name)}</span>
      </div>
      ${chain.chainId === sendTxState.chainId ? `
        <svg class="send-selector-item-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
      ` : ''}
    `;

    item.addEventListener('click', () => pickSendChain(chain.chainId));
    sendChainList.appendChild(item);
  }
}

// The user's pick in the chain list. The chain already selected changes
// nothing: a preparation or MAX on its way for it goes on.
function pickSendChain(chainId) {
  if (chainId === sendTxState.chainId) {
    closeSendChainDropdown();
    return;
  }
  // A network picked is not an asset picked (#1599): the form is the
  // user's now (the opener's chain and asset no longer come back), and the
  // amount, in the currency before, goes rather than land on whichever
  // asset comes first on the new network.
  touchSendField('chain');
  sendRequestedAsset = null;
  if (sendAmountInput?.value) {
    sendAmountInput.value = '';
    sendTxState.amount = '';
    showSendError('amount', 'The network changed: enter the amount again, in the asset shown.');
  }
  selectSendChain(chainId);
}

function selectSendChain(chainId) {
  closeSendChainDropdown();
  // Another chain: a preparation or a MAX for the one before writes nothing.
  abandonSendPrep();
  abandonSendMax();

  sendTxState.chainId = chainId;

  const chain = walletState.registeredChains[chainId];
  if (chain) {
    if (sendChainName) sendChainName.textContent = chain.name;
    if (sendChainLogo && chain.logo) {
      sendChainLogo.src = `assets/chains/${chain.logo}`;
    } else if (sendChainLogo) {
      sendChainLogo.src = '';
    }
  }

  populateSendAssetSelector(chainId);
  updateSendContinueButton();
}

// ============================================
// Send Asset Selector
// ============================================

function toggleSendAssetDropdown() {
  if (!sendAssetSelector || !sendAssetDropdown) return;

  const isOpen = sendAssetSelector.classList.contains('open');
  closeSendChainDropdown();

  if (isOpen) {
    closeSendAssetDropdown();
  } else {
    sendAssetSelector.classList.add('open');
    sendAssetDropdown.classList.remove('hidden');
    renderSendAssetList();
  }
}

function closeSendAssetDropdown() {
  if (sendAssetSelector) sendAssetSelector.classList.remove('open');
  if (sendAssetDropdown) sendAssetDropdown.classList.add('hidden');
}

function populateSendAssetSelector(chainId) {
  const tokensWithBalance = sortTokens(getTokensWithBalance(chainId));

  if (tokensWithBalance.length > 0) {
    selectSendAsset(tokensWithBalance[0]);
  } else {
    sendTxState.selectedToken = null;
    if (sendAssetName) sendAssetName.textContent = balancesKnown() ? 'No assets' : 'Loading…';
    if (sendAssetLogo) sendAssetLogo.src = '';
    updateSendBalanceHint();
  }
}

function renderSendAssetList() {
  if (!sendAssetList) return;

  sendAssetList.innerHTML = '';

  const tokensWithBalance = sortTokens(getTokensWithBalance(sendTxState.chainId));

  if (tokensWithBalance.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'send-selector-empty';
    emptyEl.textContent = 'No assets with balance';
    sendAssetList.appendChild(emptyEl);
    return;
  }

  for (const token of tokensWithBalance) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'send-selector-item';
    if (sendTxState.selectedToken?.key === token.key) {
      item.classList.add('active');
    }

    const logoHtml = token.logo && token.builtin
      ? `<img class="send-selector-item-logo" src="assets/tokens/${token.logo}" alt="${token.symbol}">`
      : '';

    const balance = walletState.currentBalances[token.key];
    const balanceText = balance ? formatBalanceDisplay(balance.formatted) : '--';

    item.innerHTML = `
      <div class="send-selector-item-info">
        ${logoHtml}
        <span class="send-selector-item-name">${escapeHtml(token.symbol)}</span>
      </div>
      <span class="send-selector-item-balance">${balanceText}</span>
      ${sendTxState.selectedToken?.key === token.key ? `
        <svg class="send-selector-item-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
      ` : ''}
    `;

    item.addEventListener('click', () => pickSendAsset(token));
    sendAssetList.appendChild(item);
  }
}

// The user's pick in the asset list. The asset already selected changes
// nothing: a preparation or MAX on its way for it goes on.
function pickSendAsset(row) {
  // The row's asset as the wallet has it now. A row for an asset it no
  // longer has (a list drawn before a reload), or one on another chain than
  // the form's, is no pick at all: nothing is marked as the user's
  // (freedom-core #784).
  const token = tokenByKey(row?.key);
  if (!token || !onFormChain(token)) {
    closeSendAssetDropdown();
    return;
  }
  // Picked by hand: the user's asset now, whatever the opener named.
  const missing = requestedAssetMissing();
  touchSendField('asset');
  if (token.key === sendTxState.selectedToken?.key) {
    // The same asset changes nothing on its way; picking it is still the
    // user's choice of it over the one asked for (#1599).
    if (missing) clearSendError('amount');
    closeSendAssetDropdown();
    return;
  }
  selectSendAsset(token);
}

function selectSendAsset(picked) {
  closeSendAssetDropdown();
  // The asset as the wallet has it under its key now, not as a list drawn
  // before a reload showed it (freedom-core #784); none, no pick.
  const token = tokenByKey(picked?.key);
  if (!token || !onFormChain(token)) return;
  sendAssetChanged = false;
  // Another asset: a preparation or a MAX for the one before writes nothing.
  abandonSendPrep();
  abandonSendMax();
  if (sendMaxFor !== null && sendMaxFor !== token.key && sendAmountInput) {
    sendAmountInput.value = '';
    sendTxState.amount = '';
  }
  sendMaxFor = null;

  // MAX's amount belongs to the asset it was taken from.
  if (sendTxState.selectedToken?.key !== token?.key) sendTxState.maxIntent = null;
  sendTxState.selectedToken = token;

  if (sendAssetName) sendAssetName.textContent = token.symbol;
  if (sendAssetLogo && token.logo && token.builtin) {
    sendAssetLogo.src = `assets/tokens/${token.logo}`;
  } else if (sendAssetLogo) {
    sendAssetLogo.src = '';
  }

  updateSendBalanceHint();
  updateSendContinueButton();
}

/**
 * Read the balances afresh for the screen just opened. Those in hand can
 * predate the last payment: the Wallet tab refreshes them only while it is
 * on screen, and main answers from a 30-second cache, so a Send opened from
 * elsewhere (a storage top-up) said "Available" with money already spent
 * (#1585).
 */
async function refreshAvailableBalance(screen = sendEpoch) {
  await refreshBalances(true);
  // Only for the screen it was read for, if it is still up.
  if (screen !== sendEpoch || !sendScreen || sendScreen.classList.contains('hidden')) return;
  updateSendBalanceHint();
}

/**
 * Refresh the balances once a sent transaction is mined. A fixed delay could
 * read them before it was, and that reading would then be cached as fresh.
 */
async function refreshBalancesOnceMined(hash, chainId) {
  try {
    await window.wallet.waitForTransaction(hash, chainId);
  } catch (err) {
    console.warn('[WalletUI] Could not follow the transaction:', err?.message || err);
  }
  await refreshBalances(true);
}

function updateSendBalanceHint() {
  if (!sendBalanceHint) return;
  // No asset: no figure, rather than the last asset's (or account's).
  if (!sendTxState.selectedToken) {
    sendBalanceHint.textContent = '';
    return;
  }

  const tokenKey = sendTxState.selectedToken.key;
  const balance = walletState.currentBalances[tokenKey];

  if (balance && balance.formatted) {
    const displayBalance = formatBalanceDisplay(balance.formatted);
    sendBalanceHint.textContent = `Available: ${displayBalance} ${sendTxState.selectedToken.symbol}`;
  } else {
    sendBalanceHint.textContent = `Available: -- ${sendTxState.selectedToken.symbol}`;
  }
}

function formatBalanceDisplay(formatted) {
  const num = parseFloat(formatted);
  if (isNaN(num)) return '0';
  if (num === 0) return '0';
  if (num < 0.000001) return '<0.000001';
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 6,
  });
}

async function handleSendMax() {
  if (!sendAmountInput || !sendTxState.selectedToken) return;
  // The opener asked for another asset than the one selected in its place:
  // no maximum of that one until the user picks it (#1599).
  if (requestedAssetMissing()) {
    showSendError('amount', requestedAssetMissingText());
    return;
  }

  const tokenKey = sendTxState.selectedToken.key;
  const balance = walletState.currentBalances[tokenKey];

  if (balance && balance.formatted) {
    // Taken: the amount is the user's from now on. A MAX refused above, or
    // with no balance to take it from, leaves an opener's amount to come
    // and its notice to clear when the asked-for asset arrives (#1599).
    touchSendField('amount');
    // MAX edits the amount, so it ends a preparation on its way, as typing
    // does: Review shows only what a Continue took from the form.
    abandonSendPrep();
    // The amount on the form keeps its own MAX intent until this MAX
    // replaces the amount: a Continue while this one still works out its
    // figure reviews that amount, fixed as a MAX (Codex on #1648).
    // Tokens pay no gas from their own balance, and a Safe's execution fee is
    // paid by the executor account, not by the Safe: both send it all, at
    // once, so nothing waits.
    if (sendTxState.selectedToken.address !== null || activeSafeWallet()) {
      sendTxState.maxIntent = null;
      abandonSendMax();
      sendAmountInput.value = balance.formatted;
      sendMaxFor = tokenKey;
      clearSendError('amount');
      updateSendContinueButton();
      return;
    }

    // This MAX, for this screen and asset: superseded by another MAX, a
    // typed amount, another asset, a Continue or another screen, it writes
    // nothing.
    const run = {};
    sendMaxRun = run;
    const epoch = sendEpoch;
    const token = sendTxState.selectedToken;
    const chainId = sendTxState.chainId;
    const current = () =>
      sendMaxRun === run && epoch === sendEpoch && sendTxState.selectedToken === token && sendTxState.chainId === chainId;

    // Native coin: this fills in an estimate. The final amount is fixed on
    // Continue (see applyMaxIntent), once the real gas limit and fee are
    // known (#1608).
    const balanceWei = BigInt(balance.raw || '0');
    let maxWei;
    try {
      if (sendMaxBtn) {
        sendMaxBtn.textContent = '…';
        sendMaxBtn.disabled = true;
      }

      const gasPrices = await window.wallet.getGasPrice(chainId);
      if (!current()) return;
      // Main's own failure answer names no price: the fallback below, not a
      // gas cost of zero.
      if (gasPrices?.success === false) throw new Error(gasPrices.error || 'No gas price');
      const feePerGas = BigInt(gasPrices.maxFeePerGas || gasPrices.gasPrice || '0');
      // A plain transfer, with the same 20% buffer estimateGas adds.
      maxWei = maxNativeSendWei(balanceWei, (PLAIN_TRANSFER_GAS * 120n) / 100n, feePerGas);
    } catch (err) {
      if (!current()) return;
      console.error('[WalletUI] Failed to estimate gas for MAX:', err);
      maxWei = maxNativeSendWei(balanceWei, 0n, 0n, MAX_FALLBACK_RESERVE_WEI);
    } finally {
      if (sendMaxBtn && current()) {
        sendMaxBtn.textContent = 'MAX';
        sendMaxBtn.disabled = false;
      }
    }
    if (!current()) return;
    sendMaxRun = null;
    // With the decimals Confirm parses it with: a native currency's are
    // always 18 (freedom-browser #1665).
    const amount = formatWeiToDecimal(maxWei, token.decimals);
    sendAmountInput.value = amount;
    sendMaxFor = tokenKey;
    sendTxState.maxIntent = { tokenKey, chainId, amount };

    clearSendError('amount');
    updateSendContinueButton();
  }
}

const PLAIN_TRANSFER_GAS = 21000n;
// Kept back when no gas price can be read; Continue replaces it anyway.
const MAX_FALLBACK_RESERVE_WEI = 100_000_000_000_000n; // 0.0001

/** Balance minus gasLimit x fee per gas minus any extra fee, floored at 0. */
function maxNativeSendWei(balanceWei, gasLimit, feePerGas, extraFeeWei = 0n) {
  const reserve = gasLimit * feePerGas + extraFeeWei;
  return balanceWei > reserve ? balanceWei - reserve : 0n;
}

// The asset a MAX amount on the form was worked out for (null: the amount
// isn't a MAX). Another asset selected, by the user or as balances arrive,
// takes that amount with it: a maximum of one asset is never another's
// (#1599).
let sendMaxFor = null;

export function formatWeiToDecimal(wei, decimals = 18) {
  if (wei === 0n) return '0';

  const weiStr = wei.toString().padStart(decimals + 1, '0');
  const integerPart = weiStr.slice(0, -decimals) || '0';
  const fractionalPart = weiStr.slice(-decimals);

  const trimmed = fractionalPart.replace(/0+$/, '');

  if (trimmed === '') {
    return integerPart;
  }

  return `${integerPart}.${trimmed}`;
}

// Supported Ethereum names (.eth/.box ENS, .wei WNS, .gwei GNS) are resolved on mainnet;
// resolution decides whether the name actually has an addr record.
function classifyRecipient() {
  const recipient = sendRecipientInput?.value?.trim() || '';

  if (!recipient) {
    showSendError('recipient', 'Recipient address is required');
    return { ok: false };
  }

  if (isValidEthereumAddress(recipient)) {
    return { ok: true, type: 'address', value: recipient };
  }

  if (isEnsLikeName(recipient)) {
    return { ok: true, type: 'ens', value: recipient };
  }

  showSendError('recipient', 'Invalid Ethereum address or supported Ethereum name');
  return { ok: false };
}

function isValidEthereumAddress(address) {
  return /^0x[a-fA-F0-9]{40}$/.test(address);
}

function isEnsLikeName(value) {
  return isPotentialEnsName(value);
}

function validateAmount() {
  const amount = sendAmountInput?.value?.trim() || '';

  // Without a selected asset there is nothing to send. (Vault-account
  // sends fail this later in gas estimation, but the Safe path skips
  // that — enforce it where the validation belongs.)
  if (!sendTxState.selectedToken) {
    showSendError('amount', 'Select an asset to send');
    return false;
  }

  // The opener named an asset this account doesn't hold: whatever was
  // selected in its place (the chain's first asset) gets no amount unless
  // the user picked it (#1599).
  if (requestedAssetMissing()) {
    showSendError('amount', requestedAssetMissingText());
    return false;
  }

  if (!amount) {
    showSendError('amount', 'Amount is required');
    return false;
  }

  const numAmount = parseFloat(amount);
  if (isNaN(numAmount) || numAmount <= 0) {
    showSendError('amount', 'Please enter a valid amount');
    return false;
  }

  if (sendTxState.selectedToken) {
    const tokenKey = sendTxState.selectedToken.key;
    const balance = walletState.currentBalances[tokenKey];
    if (balance && parseFloat(balance.formatted) < numAmount) {
      showSendError('amount', 'Insufficient balance');
      return false;
    }
  }

  sendTxState.amount = amount;
  return true;
}

function updateSendContinueButton() {
  // No-op: validation happens when Continue is clicked
}

function showSendError(field, message) {
  if (field === 'recipient' && sendRecipientError) {
    sendRecipientError.textContent = message;
    sendRecipientError.classList.remove('hidden');
    sendRecipientInput?.classList.add('error');
  } else if (field === 'amount' && sendAmountError) {
    sendAmountError.textContent = message;
    sendAmountError.classList.remove('hidden');
    sendAmountInput?.classList.add('error');
  } else if (field === 'general' && sendGeneralError) {
    sendGeneralError.textContent = message;
    sendGeneralError.classList.remove('hidden');
  } else if (field === 'review' && sendReviewError) {
    sendReviewError.textContent = message;
    sendReviewError.classList.remove('hidden');
  } else if (field === 'unlock' && sendUnlockError) {
    sendUnlockError.textContent = message;
    sendUnlockError.classList.remove('hidden');
  }
}

function clearSendError(field) {
  if (field === 'recipient') {
    sendRecipientError?.classList.add('hidden');
    sendRecipientInput?.classList.remove('error');
  } else if (field === 'amount') {
    sendAmountError?.classList.add('hidden');
    sendAmountInput?.classList.remove('error');
  } else if (field === 'general') {
    sendGeneralError?.classList.add('hidden');
  } else if (field === 'review') {
    sendReviewError?.classList.add('hidden');
  } else if (field === 'unlock') {
    sendUnlockError?.classList.add('hidden');
  }
}

async function handleSendContinue() {
  // The asset as the wallet has it now: a review is of its current entry.
  if (selectedAssetStale()) {
    const current = tokenByKey(sendTxState.selectedToken.key);
    if (!current || !onFormChain(current)) {
      sendTxState.selectedToken = null;
      if (sendAssetName) sendAssetName.textContent = 'Choose an asset';
      updateSendBalanceHint();
      updateSendContinueButton();
      return;
    }
    selectSendAsset(current);
  }
  // Continue takes the amount on the form as it is: a MAX still being
  // worked out is dropped, so its figure can't replace the one this
  // preparation reviews (#1571).
  abandonSendMax();
  const recipientClass = classifyRecipient();
  if (!recipientClass.ok || !validateAmount()) {
    return;
  }
  // Read MAX's intent together with the amount it belongs to, before any
  // await: typing during name resolution clears it, and applyMaxIntent then
  // refuses the stale amount instead of reviewing it unfixed.
  const maxIntent = liveMaxIntent();

  if (sendContinueBtn) {
    sendContinueBtn.disabled = true;
    sendContinueBtn.textContent = 'Loading…';
  }

  // This preparation's screen: once another Continue starts or another Send
  // (or screen) takes this one, what it read writes nothing, here or in the
  // name, gas and unlock helpers, and its cleanup leaves the newer screen be.
  const prep = { epoch: sendEpoch };
  sendPrep = prep;
  const stale = () => sendPrep !== prep || prep.epoch !== sendEpoch;
  const resolutionChainId = sendTxState.chainId;
  // A previous review's primary name belongs to its resolution chain.
  // Recompute it on every Continue, including after Edit + network change.
  sendTxState.recipientResolution = null;
  try {
    let reverseLookup = Promise.resolve(null);
    if (recipientClass.type === 'ens') {
      if (sendContinueBtn) sendContinueBtn.textContent = 'Resolving name…';
      const resolved = await resolveRecipientEns(recipientClass.value, stale);
      if (stale()) return;
      if (resolutionChainId !== sendTxState.chainId) {
        showSendError('recipient', 'Network changed. Resolve the recipient again.');
        return;
      }
      if (!resolved) return; // error already surfaced on the recipient field
      sendTxState.recipient = resolved.address;
      sendTxState.recipientResolution = {
        name: resolved.name,
        trust: resolved.trust,
        note: resolved.note,
      };
    } else {
      sendTxState.recipient = recipientClass.value;
      // Best-effort reverse lookup so the review screen can show the
      // recipient's primary Ethereum name alongside the address when one is
      // verifiably set. Fire in parallel with gas estimation so it
      // doesn't add latency to the Continue → Review transition; a
      // failure here doesn't block the send. Pin it to the chain Continue
      // was pressed on rather than letting it re-read the live selection.
      reverseLookup = lookupPrimaryNameForAddress(recipientClass.value, resolutionChainId);
    }

    if (sendContinueBtn) sendContinueBtn.textContent = 'Loading…';
    // Safe sends: the executor pays the (execTransaction) fee, quoted
    // after signatures exist — there is no meaningful estimate here.
    const gasEstimate = activeSafeWallet() ? Promise.resolve() : estimateTransactionGas(stale, maxIntent);
    const [, reverseResult] = await Promise.all([gasEstimate, reverseLookup]);
    if (stale()) return;
    if (resolutionChainId !== sendTxState.chainId) {
      showSendError('general', 'Network changed. Prepare the transaction again.');
      return;
    }
    const autoUnlock = await configureSendUnlockUI(stale);
    if (stale()) return;
    // The network selector remains editable throughout gas and unlock
    // preparation. Check again after the last await so a name's old-chain
    // address cannot reach review under the newly selected network.
    if (resolutionChainId !== sendTxState.chainId) {
      showSendError('general', 'Network changed. Prepare the transaction again.');
      return;
    }
    // Adopt a primary name only after the complete review has passed its
    // network checks, together with its gas estimate and recipient address.
    if (
      reverseResult &&
      !sendTxState.recipientResolution &&
      resolutionChainId === sendTxState.chainId
    ) {
      sendTxState.recipientResolution = reverseResult;
    }
    // This review: its own, until Edit, a new Continue or another screen.
    const review = { unlocking: false };
    sendReview = review;
    populateSendReview(review);
    showSendReviewView();
    if (autoUnlock) {
      setTimeout(() => {
        // Still this review, still locked (an unlock by hand within the
        // 100 ms needs no prompt).
        if (review === sendReview && sendLocked && !sendReviewView?.classList.contains('hidden')) {
          handleSendTouchIdUnlock();
        }
      }, 100);
    }
  } catch (err) {
    if (stale()) return;
    console.error('[WalletUI] Failed to prepare transaction:', err);
    showSendError('general', err.message || 'Failed to estimate gas');
  } finally {
    if (sendContinueBtn && !stale()) {
      sendContinueBtn.disabled = false;
      sendContinueBtn.textContent = 'Continue';
    }
  }
}

// Ask main for the primary Ethereum name set for an address. Returns one of:
//   { name, trust, note }                    forward-verified primary name;
//                                            `note` says which reverse record
//                                            it came from off chain 1, or null
//   { warning: 'unverified', claimedName, cause }
//                                            primary claim isn't verified; `cause`
//                                            is 'unnormalized' or null
//   null                                     no reverse record / hard error
// Never throws — the review flow isn't blocked by a reverse-lookup failure.
async function lookupPrimaryNameForAddress(address, chainId = sendTxState.chainId || 1) {
  const api = window.electronAPI;
  if (!api?.resolveEnsReverse) return null;
  try {
    const result = await api.resolveEnsReverse(address, chainId);
    if (result?.success && result.name) {
      return {
        name: result.name,
        trust: result.trust || null,
        note: reverseRecordNote(result.record, chainId),
      };
    }
    if (result?.reason === 'UNVERIFIED') {
      return {
        warning: 'unverified',
        claimedName: result.claimedName || null,
        cause: result.unverifiedCause || null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Which of a name's records its address came from off chain 1, as the
// identity core names it (cored 0.40.0, freedom-core design 0004, "Address
// on any EVM chain"): the chain's own, else the default for EVM chains, else
// its Ethereum address. A quiet note says so for the last two; it blocks
// nothing.
const RECORD_NOTES = Object.freeze({
  ethereum: (name) => `Using ${name}'s Ethereum address`,
  default: (name) => `Using ${name}'s default address for EVM chains`,
});

/** The review's note for the record a name's address came from, or null. */
function recordNote(name, record, chainId) {
  if (chainId === 1 || !Object.hasOwn(RECORD_NOTES, record)) return null;
  return RECORD_NOTES[record](name);
}

// Which reverse record an address's primary name came from off chain 1, as
// the identity core names it (cored 0.43.0, freedom-core design 0004,
// "Reverse on any EVM chain"): the chain's own, else the default for EVM
// chains, else the Ethereum one. Every one is read on Ethereum, and the
// name is shown only once it resolves back to the address on this chain. A
// quiet note says so for the last two; it blocks nothing.
const REVERSE_RECORD_NOTES = Object.freeze({
  default: 'Primary name set for all EVM chains',
  ethereum: 'Primary name set on Ethereum',
});

/** The review's note for the reverse record a primary name came from, or null. */
function reverseRecordNote(record, chainId) {
  if (chainId === 1 || !Object.hasOwn(REVERSE_RECORD_NOTES, record)) return null;
  return REVERSE_RECORD_NOTES[record];
}

async function resolveRecipientEns(name, isStale = () => false) {
  const api = window.electronAPI;
  if (!api?.resolveEnsAddress) {
    showSendError('recipient', 'Name resolution unavailable');
    return null;
  }

  const chainId = sendTxState.chainId || 1;
  let result;
  try {
    result = await api.resolveEnsAddress(name, chainId);
  } catch (err) {
    if (isStale()) return null;
    showSendError('recipient', err.message || 'Name resolution failed');
    return null;
  }
  // Another screen's now: nothing of it is written.
  if (isStale()) return null;

  // A conflict (the public RPCs answered differently) carries no `error` of
  // its own, so it says what happened here. Like every failure, it stops
  // before gas, review and signing.
  if (!result?.success || !result.address) {
    const message =
      result?.reason === 'CONFLICT'
        ? `The public RPCs gave different answers for ${name}, so Freedom won't send to it.`
        : result?.reason === 'NO_ADDRESS'
          ? `No address set for ${name}`
          : result?.error || 'Name resolution failed';
    showSendError('recipient', message);
    return null;
  }

  const resolvedName = result.name || name;
  return {
    name: resolvedName,
    address: result.address,
    trust: result.trust || null,
    note: recordNote(resolvedName, result.record, chainId),
  };
}


/**
 * @param {Function} isStale whether this preparation has been abandoned.
 * @param {object|null} maxIntent MAX's intent as read when Continue was
 *   pressed (see handleSendContinue), not re-read here after its awaits.
 */
async function estimateTransactionGas(isStale = () => false, maxIntent = null) {
  const token = sendTxState.selectedToken;
  if (!token) throw new Error('No token selected');
  // The asset was switched after Continue was pressed (while a name
  // resolved): MAX's native amount must not be applied to another asset.
  if (maxIntent && (token.key !== maxIntent.tokenKey || token.address !== null)) {
    throw new Error('The asset changed. Press Continue again.');
  }

  const from = walletState.fullAddresses.wallet;
  const to = sendTxState.recipient;
  const chainId = sendTxState.chainId;

  const amountResult = await window.wallet.parseAmount(sendTxState.amount, token.decimals);
  if (!amountResult.success) {
    throw new Error(amountResult.error || 'Failed to parse amount');
  }
  const amountWei = amountResult.value;

  let estimateParams = { from, chainId };

  if (token.address === null) {
    estimateParams.to = to;
    estimateParams.value = amountWei;
    if (maxIntent) estimateParams.includeL1Fee = true;
  } else {
    const dataResult = await window.wallet.buildErc20Data(to, amountWei);
    if (!dataResult.success) {
      throw new Error(dataResult.error || 'Failed to build transfer data');
    }
    estimateParams.to = token.address;
    estimateParams.value = '0';
    estimateParams.data = dataResult.data;
  }

  const gasResult = await window.wallet.estimateGas(estimateParams);
  if (isStale()) return;
  if (!gasResult.success) {
    throw new Error(gasResult.error || 'Gas estimation failed');
  }
  sendTxState.gasLimit = gasResult.gasLimit;

  const priceResult = await window.wallet.getGasPrice(chainId);
  if (isStale()) return;
  if (!priceResult.success) {
    throw new Error(priceResult.error || 'Failed to get gas price');
  }

  if (priceResult.type === 'eip1559') {
    sendTxState.maxFeePerGas = priceResult.maxFeePerGas;
    sendTxState.maxPriorityFeePerGas = priceResult.maxPriorityFeePerGas;
    sendTxState.gasPrice = null;
  } else {
    sendTxState.gasPrice = priceResult.gasPrice;
    sendTxState.maxFeePerGas = null;
    sendTxState.maxPriorityFeePerGas = null;
  }

  if (maxIntent) {
    await applyMaxIntent(maxIntent, token, estimateParams, BigInt(gasResult.l1Fee || '0'), isStale);
    if (isStale()) return;
  }

  const effectiveGasPrice = BigInt(priceResult.effectiveGasPrice || priceResult.gasPrice || '0');
  const gasLimit = BigInt(sendTxState.gasLimit);
  const estimatedFeeWei = effectiveGasPrice * gasLimit;
  sendTxState.estimatedFee = estimatedFeeWei.toString();
}

/** The MAX intent, if the amount about to be reviewed is still MAX's. */
function liveMaxIntent() {
  const intent = sendTxState.maxIntent;
  const token = sendTxState.selectedToken;
  if (!intent || !token || token.address !== null || activeSafeWallet()) return null;
  if (
    intent.tokenKey !== token.key ||
    intent.chainId !== sendTxState.chainId ||
    intent.amount !== sendTxState.amount
  ) {
    return null;
  }
  return intent;
}

/**
 * Fix a native MAX amount from the gas limit and fee this transaction is
 * signed with: balance - gasLimit x (maxFeePerGas or gasPrice) - the
 * OP-stack L1 data and operator fee, so the sum never exceeds the balance
 * (#1608). The result replaces
 * the amount the review shows and Confirm sends, and the amount field.
 */
async function applyMaxIntent(intent, token, estimateParams, l1FeeWei, isStale = () => false) {
  // The asset the estimate was made for; a switch since then is refused
  // below, never answered with this asset's balance under another's name.
  if (token.key !== intent.tokenKey || token.address !== null) {
    throw new Error('The asset changed. Press Continue again.');
  }
  const balance = walletState.currentBalances[token.key];
  if (!balance?.raw) throw new Error('Balance unavailable. Try again.');
  const balanceWei = BigInt(balance.raw);
  const feePerGas = BigInt(sendTxState.maxFeePerGas || sendTxState.gasPrice || '0');
  if (feePerGas <= 0n) throw new Error('Failed to get gas price');

  let gasLimit = BigInt(sendTxState.gasLimit);
  let maxWei = maxNativeSendWei(balanceWei, gasLimit, feePerGas, l1FeeWei);
  if (maxWei > 0n && maxWei.toString() !== String(estimateParams.value)) {
    // Estimated for a different value: ask again for the one that is sent
    // (a contract recipient can use more gas for it) and keep the larger.
    const again = await window.wallet.estimateGas({ ...estimateParams, value: maxWei.toString() });
    // An abandoned preparation (the user typed, changed asset or network,
    // or pressed MAX again) writes nothing.
    if (isStale()) return;
    if (!again.success) throw new Error(again.error || 'Gas estimation failed');
    if (BigInt(again.gasLimit) > gasLimit) {
      gasLimit = BigInt(again.gasLimit);
      sendTxState.gasLimit = again.gasLimit;
    }
    // An OP-stack operator fee grows with the gas limit.
    const againL1FeeWei = BigInt(again.l1Fee || '0');
    if (againL1FeeWei > l1FeeWei) l1FeeWei = againL1FeeWei;
    maxWei = maxNativeSendWei(balanceWei, gasLimit, feePerGas, l1FeeWei);
  }
  if (maxWei <= 0n) {
    throw new Error(`Not enough ${token.symbol || 'balance'} to pay the network fee`);
  }
  // A network change is refused by handleSendContinue after this returns.
  if (sendTxState.chainId !== intent.chainId) return;
  // The user changed asset, or typed, while this was estimated.
  if (sendTxState.selectedToken !== token) {
    throw new Error('The asset changed. Press Continue again.');
  }
  if (sendTxState.maxIntent !== intent) {
    throw new Error('The amount changed. Press Continue again.');
  }

  const amount = formatWeiToDecimal(maxWei, token.decimals);
  sendTxState.amount = amount;
  intent.amount = amount;
  if (sendAmountInput) sendAmountInput.value = amount;
}

function populateSendReview(review) {
  const token = sendTxState.selectedToken;
  const current = () => review === sendReview;
  const chain = walletState.registeredChains[sendTxState.chainId];

  if (sendReviewTo) {
    if (sendTxState.recipientResolution) {
      renderRecipientReview(sendReviewTo, sendTxState.recipient, sendTxState.recipientResolution);
    } else {
      sendReviewTo.textContent = sendTxState.recipient;
    }
  }

  if (sendReviewAmount) {
    sendReviewAmount.textContent = `${sendTxState.amount} ${token?.symbol || ''}`;
  }

  if (sendReviewNetwork) {
    sendReviewNetwork.textContent = chain?.name || `Chain ${sendTxState.chainId}`;
  }

  showHeldWarning().catch((err) => console.warn('[Send] Held payments unavailable:', err));

  // A new review: no send of it is under way yet.
  sendConfirming = false;
  const safe = activeSafeWallet();
  if (safe) {
    // The executor EOA pays the execution fee, quoted after signing.
    sendFeeCheck?.reset();
    renderSendConfirmLabel();
    syncSendConfirm();
    renderSafeFeePayer(sendReviewFee, safe.index, current);
    if (sendReviewTotal) sendReviewTotal.textContent = `${sendTxState.amount} ${token?.symbol || ''}`;
    return;
  }

  // The fee check (design 0005, A): the most this payment can cost, and how
  // its fee compares with today's network fee. Confirm waits until it is
  // shown. A phone picks and pays its own fee: there is none here to check.
  if (sendPaysOwnFee()) {
    sendFeeCheck?.reset();
  } else {
    sendFeeCheck
      ?.load(sendFeeFields(), chain?.nativeSymbol || 'ETH')
      .then(() => {
        if (!current()) return;
        renderSendConfirmLabel();
        syncSendConfirm();
      })
      .catch((err) => console.warn('[Send] Fee check unavailable:', err));
  }
  renderSendConfirmLabel();
  syncSendConfirm();

  if (sendReviewFee && sendTxState.estimatedFee) {
    const feeInNative = parseFloat(sendTxState.estimatedFee) / 1e18;
    const nativeSymbol = chain?.nativeSymbol || 'ETH';
    sendReviewFee.textContent = `~${feeInNative.toFixed(6)} ${nativeSymbol}`;
  }

  if (sendReviewTotal) {
    if (token?.address === null) {
      const amount = parseFloat(sendTxState.amount);
      const fee = parseFloat(sendTxState.estimatedFee) / 1e18;
      sendReviewTotal.textContent = `${(amount + fee).toFixed(6)} ${token?.symbol || ''}`;
    } else {
      sendReviewTotal.textContent = `${sendTxState.amount} ${token?.symbol || ''}`;
    }
  }
}

/** The review's gas limit and fees, as they will be signed. */
function sendFeeFields() {
  const fields = { chainId: sendTxState.chainId, gasLimit: sendTxState.gasLimit };
  if (sendTxState.maxFeePerGas) {
    fields.maxFeePerGas = sendTxState.maxFeePerGas;
    fields.maxPriorityFeePerGas = sendTxState.maxPriorityFeePerGas;
  } else {
    fields.gasPrice = sendTxState.gasPrice;
  }
  return fields;
}

/** Whether the active account's payment has no fee to check here: a phone
 * picks and pays its own. */
function sendPaysOwnFee() {
  return accountType(walletState.activeWalletIndex) === 'remote';
}

/** Confirm's state: disabled while the vault is locked, a send is under
 * way, or the fee check's verdict is pending. */
function syncSendConfirm() {
  if (!sendConfirmBtn) return;
  sendConfirmBtn.disabled = sendLocked || sendConfirming || Boolean(sendFeeCheck?.pending());
}

/** The vault's state for the review, and Confirm's with it. */
function setSendLocked(locked) {
  sendLocked = locked;
  syncSendConfirm();
}

function renderSendConfirmLabel() {
  if (sendConfirmBtn) sendConfirmBtn.textContent = SEND_CONFIRM_LABEL;
}

// Each review asks afresh; an answer for an earlier one is dropped.
let heldWarningRequest = 0;

/**
 * Warn on the review when this payment would wait behind one of the
 * account's earlier payments on this chain that hasn't gone through (D11):
 * a held payment's nonce comes first, so nothing after it can be mined
 * until it is.
 */
async function showHeldWarning() {
  const warning = document.getElementById('send-held-warning');
  const text = document.getElementById('send-held-warning-text');
  const request = ++heldWarningRequest;
  warning?.classList.add('hidden');
  const held = await waitingPaymentBehind(sendTxState.chainId, walletState.fullAddresses.wallet);
  if (!held || request !== heldWarningRequest || !warning || !text) return;
  text.textContent = heldWarning(describePayment(held), held.nonce);
  warning.classList.remove('hidden');
}

function renderRecipientReview(container, address, resolution) {
  if (resolution.warning === 'unverified') {
    renderRecipientUnverified(container, address, resolution.claimedName, resolution.cause);
    return;
  }

  const { name, trust } = resolution;
  const nameSpan = document.createElement('span');
  nameSpan.className = 'send-review-name';
  nameSpan.textContent = name;
  const children = [nameSpan];

  const badge = buildRecipientVerifiedBadge(trust);
  if (badge) children.push(badge);
  if (trust?.level === 'unverified' || isColibriNameTrust(trust)) {
    children.push(buildRecipientWarning(describeUnverifiedForward(name)));
  }

  const addressSpan = document.createElement('span');
  addressSpan.className = 'send-review-recipient-address';
  addressSpan.textContent = ` (${address})`;
  children.push(addressSpan);

  // Which record the address (a typed name) or the primary name (a typed
  // address) came from, when it isn't the chain's own.
  if (resolution.note) {
    const note = document.createElement('span');
    note.className = 'send-review-note';
    note.textContent = resolution.note;
    children.push(note);
  }

  container.replaceChildren(...children);
}

// Render path for the rare case where the recipient address has a primary
// Ethereum name set, but that name doesn't forward-resolve back to the address.
// The claim is untrusted, so we don't display it as text — only as a
// tooltip on the warning glyph, so a phisher can't slip a misleading
// name onto the review screen.
function renderRecipientUnverified(container, address, claimedName, cause = null) {
  // Address inherits monospace + 11px from the parent .send-review-address
  // class on #send-review-to — no per-span styling needed for the bare case.
  container.replaceChildren(
    document.createTextNode(address),
    buildRecipientWarning(describeUnverifiedReverse(claimedName, cause)),
  );
}

function buildRecipientWarning(detail) {
  const warn = document.createElement('span');
  warn.className = 'send-review-warning';
  warn.textContent = '⚠';
  warn.title = detail;
  warn.setAttribute('aria-label', detail);
  return warn;
}

// Colibri verifies no name (#1076): it runs a lookup's call on contract code
// from a public RPC, unchecked against the proven code hash. Main no longer
// asks it, and a recipient name that still claims its proof is unverified
// here, so a forged address can never carry the checkmark.
function isColibriNameTrust(trust) {
  return trust?.method === 'colibri';
}

// Verified checkmark for the recipient cell when trust is verifiable.
// Tooltip copy is sourced from the address-bar popover's status table
// so the two surfaces can't drift.
function buildRecipientVerifiedBadge(trust) {
  if (!trust || isColibriNameTrust(trust)) return null;
  if (trust.level !== 'verified' && trust.level !== 'user-configured') return null;

  const title = getTrustStatusSentence(trust.level, trust);
  if (!title) return null;

  const badge = document.createElement('span');
  badge.className = 'send-review-verified';
  badge.textContent = '✓';
  badge.title = title;
  badge.setAttribute('aria-label', title);
  return badge;
}

async function configureSendUnlockUI(isStale = () => false) {
  // A new review's unlock starts empty: no password typed for, or error
  // left by, a review before it.
  if (sendPasswordInput) sendPasswordInput.value = '';
  clearSendError('unlock');
  try {
    if (bypassUnlockGateForDevice(walletState.activeWalletIndex, sendUnlockSection, sendConfirmBtn)) {
      setSendLocked(false);
      return;
    }

    const status = await window.identity.getStatus();
    if (isStale()) return false;

    if (status.isUnlocked) {
      sendUnlockSection?.classList.add('hidden');
      setSendLocked(false);
      return;
    }

    sendUnlockSection?.classList.remove('hidden');
    setSendLocked(true);

    const canUseTouchId = await window.quickUnlock.canUseTouchId();
    const touchIdEnabled = await window.quickUnlock.isEnabled();

    const vaultMeta = await window.identity.getVaultMeta();
    if (isStale()) return false;
    const userKnowsPassword = vaultMeta?.userKnowsPassword ?? true;

    const hasTouchId = canUseTouchId && touchIdEnabled;

    if (sendTouchIdBtn) {
      sendTouchIdBtn.classList.toggle('hidden', !hasTouchId);
    }

    if (hasTouchId && userKnowsPassword) {
      sendPasswordLink?.classList.remove('hidden');
      sendPasswordSection?.classList.add('hidden');
    } else if (userKnowsPassword) {
      sendPasswordLink?.classList.add('hidden');
      sendPasswordSection?.classList.remove('hidden');
    } else {
      sendPasswordLink?.classList.add('hidden');
      sendPasswordSection?.classList.add('hidden');
    }

    return hasTouchId;
  } catch (err) {
    if (isStale()) return false;
    console.error('[WalletUI] Failed to configure send unlock UI:', err);
    // The vault's state unknown: locked until an unlock says otherwise,
    // whatever an earlier review left.
    sendUnlockSection?.classList.remove('hidden');
    setSendLocked(true);
    sendTouchIdBtn?.classList.add('hidden');
    sendPasswordLink?.classList.add('hidden');
    sendPasswordSection?.classList.remove('hidden');
  }
}

// An unlock belongs to the review it was asked on: Edit, a new Continue or
// another screen retires that review, and its answer, success or failure,
// writes nothing on the next one. One attempt per review at a time: Enter
// and the button pressed together ask once.
async function handleSendTouchIdUnlock() {
  const review = sendReview;
  if (!review || review.unlocking) return;
  review.unlocking = true;
  try {
    const result = await window.quickUnlock.unlock();
    // Another review's, or another screen's, now: its lock display is its own.
    if (review !== sendReview) return;
    if (!result.success) {
      throw new Error(result.error || 'Touch ID cancelled');
    }

    sendUnlockSection?.classList.add('hidden');
    setSendLocked(false);
  } catch (err) {
    if (review !== sendReview) return;
    console.error('[WalletUI] Send Touch ID unlock failed:', err);
    if (err.message !== 'Touch ID cancelled') {
      showSendError('unlock', err.message || 'Touch ID failed');
    }
  } finally {
    review.unlocking = false;
  }
}

async function handleSendPasswordUnlock() {
  const review = sendReview;
  if (!review || review.unlocking) return;
  const password = sendPasswordInput?.value;
  if (!password) {
    showSendError('unlock', 'Please enter your password');
    return;
  }

  review.unlocking = true;
  try {
    const result = await window.identity.unlock(password);
    if (review !== sendReview) return;
    if (!result.success) {
      throw new Error(result.error || 'Incorrect password');
    }

    sendUnlockSection?.classList.add('hidden');
    setSendLocked(false);
    clearSendError('unlock');
  } catch (err) {
    if (review !== sendReview) return;
    console.error('[WalletUI] Send password unlock failed:', err);
    showSendError('unlock', err.message || 'Failed to unlock');
  } finally {
    review.unlocking = false;
  }
}


async function handleSendConfirm() {
  // Only the review on screen confirms: one retired in place (Edit, another
  // screen) does nothing, whatever its button still shows.
  if (!sendReview || sendReviewView?.classList.contains('hidden')) return;
  // Reviewed while another account was active: nothing is asked for this one.
  if (sendAccountMoved()) {
    showSendErrorView(ACCOUNT_CHANGED_TEXT, { code: ACCOUNT_CHANGED, closed: true });
    return;
  }
  // Reviewed with an asset entry the wallet no longer has: nothing is asked.
  if (selectedAssetStale()) {
    showSendErrorView(ASSET_CHANGED_TEXT, { code: ASSET_CHANGED, closed: true });
    return;
  }
  const safe = activeSafeWallet();
  // Nothing is confirmed before the fee check's verdict is shown; a fee far
  // above today's network fee is confirmed twice in the approvals panel
  // (design 0005, A; design 0011, APS-4).
  if (!safe && !sendPaysOwnFee() && sendFeeCheck && !sendFeeCheck.proceed()) {
    renderSendConfirmLabel();
    return;
  }
  sendConfirming = true;
  syncSendConfirm();

  showSendPendingView();

  // Claim the sidebar for the whole flight: wallet:send-transaction puts a
  // prompt on the device that the renderer cannot recall, so no other
  // approval surface may repaint over "Confirm on your Ledger" or tear it
  // down. Back is the other way out of this screen and must go too — see
  // signature-flight.js.
  // Safe sends hand off to their own signing board, whose open path needs
  // to replace this screen; it therefore does not take the device-flight
  // lock here.
  const flight = safe ? null : {};
  sendFlight = flight;
  if (flight) beginSignatureFlight(flight);
  if (sendBackBtn) sendBackBtn.disabled = true;
  // This Confirm, Safe or not: an account change meanwhile is remembered and
  // checked before any approval is asked for, and otherwise lets it finish.
  const live = {};
  sendConfirmLive = live;

  // The transfer as reviewed and this screen's generation, taken together
  // now: a Safe send holds no flight lock, so another Send (or another
  // screen) can take the screen while it awaits, and nothing after an await
  // may read the form then on screen. A screen taken ends this flow there.
  const epoch = sendEpoch;
  const superseded = () => epoch !== sendEpoch;
  const form = Object.freeze({
    account: sendAccountRef,
    token: sendTxState.selectedToken,
    amount: sendTxState.amount,
    recipient: sendTxState.recipient,
    recipientName: sendTxState.recipientResolution?.name || null,
    chainId: sendTxState.chainId,
    gasLimit: sendTxState.gasLimit,
    maxFeePerGas: sendTxState.maxFeePerGas,
    maxPriorityFeePerGas: sendTxState.maxPriorityFeePerGas,
    gasPrice: sendTxState.gasPrice,
  });
  // An opener's payment to the user's own node key, as reviewed.
  const own = ownKeyOf(form);
  // Whether the asset the amount's units are computed with (form.token, its
  // decimals) is no longer the wallet's entry under its key, or changed
  // while this Confirm was under way. Checked last before each approval,
  // with no await between the check and the approval asked for: the units
  // that approval covers are those of the entry the wallet has then
  // (freedom-core #784). An approval already asked for runs its course.
  const assetMoved = () =>
    sendAssetChanged ||
    (form.token?.chainId !== undefined && form.token.chainId !== form.chainId) ||
    !sameAsset(form.token, tokenByKey(form.token?.key));

  try {
    const token = form.token;

    const amountResult = await window.wallet.parseAmount(form.amount, token.decimals);
    if (superseded()) return;
    if (!amountResult.success) {
      throw new Error(amountResult.error || 'Failed to parse amount');
    }

    let txParams = {
      chainId: form.chainId,
      gasLimit: form.gasLimit,
    };

    if (form.maxFeePerGas) {
      txParams.maxFeePerGas = form.maxFeePerGas;
      txParams.maxPriorityFeePerGas = form.maxPriorityFeePerGas;
    } else {
      txParams.gasPrice = form.gasPrice;
    }

    if (token.address === null) {
      txParams.to = form.recipient;
      txParams.value = amountResult.value;
    } else {
      const dataResult = await window.wallet.buildErc20Data(form.recipient, amountResult.value);
      if (superseded()) return;
      if (!dataResult.success) {
        throw new Error(dataResult.error || 'Failed to build transfer data');
      }
      txParams.to = token.address;
      txParams.value = '0';
      txParams.data = dataResult.data;
    }

    // History captures the *user-visible* counterparty + amount: the real
    // recipient (not the ERC-20 contract address) and the atomic amount
    // (not txParams.value which is 0 for token transfers).
    const display = {
      asset: token.address,
      toAddress: form.recipient,
      amount: amountResult.value,
    };

    if (safe) {
      // Safe path: create the SafeTx (main silently adds the free vault
      // signatures) and hand over to the signing board — collecting the
      // remaining signatures is the user's task, at their pace.
      const safeTx = { to: txParams.to, value: txParams.value, data: txParams.data };
      // No approval for a review of an account that is no longer active,
      // nor for units of an asset entry that changed meanwhile.
      if (sendAccountMoved()) throw accountChangedError();
      if (assetMoved()) throw assetChangedError();
      // The token the amount's units were computed from goes with it: main
      // asks and mints only while that is the wallet's (freedom-core #784).
      const signing = await confirmSigning('safe-send', safe.index, { tx: safeTx, chainId: form.chainId }, {
        asset: assetOf(token),
      });
      if (superseded()) return;
      // A payment to the user's own node key: still that key.
      await checkOwnKey(own);
      if (superseded()) return;
      const created = await window.wallet.safeSend(
        safe.index,
        safeTx,
        {
          ...display,
          recipientName: form.recipientName,
          symbol: token.symbol,
          decimals: token.decimals,
          formattedAmount: form.amount,
        },
        // The chain the user actually composed on — main refuses anything
        // the Safe does not live on rather than rebasing the calldata.
        form.chainId,
        signing
      );
      if (superseded()) {
        // A proposal made after this screen was taken: the pending row reads
        // it again all the same.
        if (created?.success) window.dispatchEvent(new CustomEvent('wallet:send-closed'));
        return;
      }
      if (!created.success) {
        throw new Error(created.error || 'Failed to create the transaction');
      }
      // The board takes over once main says it opened. One that didn't
      // leaves the proposal saved all the same: the screen says so, and
      // where to pick it up (#1599).
      const board = await openSafeSigningBoard(safe.index);
      if (superseded()) return;
      if (board?.opened) {
        closeSend({ handedOff: true });
        return;
      }
      showSafeSavedView(board?.error);
      window.dispatchEvent(new CustomEvent('wallet:send-closed'));
      return;
    }

    // Main asks for approval for its active account: never for a review
    // made while another one was active (#1599). An approval already asked
    // for runs its course, and its payment's outcome is shown.
    if (sendAccountMoved()) throw accountChangedError();
    // Nor for units of an asset entry that changed since (the amount's parse
    // and the transfer's encoding were awaited): checked last.
    if (assetMoved()) throw assetChangedError();
    // The user pressed Confirm on the review of exactly these fields, on
    // this account: main asks for nothing if its own active account is
    // another by now (another window switched it), answering
    // ACCOUNT_CHANGED (#1599).
    const { confirmation, cancellable } = await confirmSigning('wallet-send', null, txParams, {
      expectAccount: form.account,
      // The token the amount's units were computed from: main asks and
      // mints only while that is the wallet's (freedom-core #784).
      asset: assetOf(token),
    });
    // A payment to the user's own node key: still that key, read last.
    await checkOwnKey(own);
    // Approved: a Ledger's device step comes next, on this screen, with its
    // Cancel. Main says whether this send's account is a Ledger's, as it
    // signs with it, whatever this window last heard of the active account
    // (another window can switch it). Main also holds the window's panel
    // while the device waits (approvals-document.js `holdForDeviceWait`),
    // so no other prompt covers this screen meanwhile.
    showSendPendingCancel(cancellable === true);
    const result = await window.wallet.sendTransaction(txParams, display, { confirmation });

    if (!result.success) {
      throw Object.assign(new Error(result.error || 'Transaction failed'), {
        failure: failureOf(result),
      });
    }
    if (result.recorded === false) {
      console.warn('[WalletUI] Transaction broadcast but payment history did not record:', result.recordError);
    }

    console.log('[WalletUI] Transaction sent:', result.hash);
    showSendSuccessView(result.explorerUrl, result.outcome, result.phoneCheck);

    // What was paid, so a listener can tell its own payment from another.
    window.dispatchEvent(
      new CustomEvent('wallet:tx-success', {
        detail: {
          hash: result.hash,
          chainId: form.chainId,
          asset: token.address,
          to: form.recipient,
          value: amountResult.value,
        },
      })
    );
    void refreshBalancesOnceMined(result.hash, form.chainId);
  } catch (err) {
    // Another screen has it now: its views are not this flow's.
    if (superseded()) return;
    // The asset's entry changed before the approval: nothing was asked.
    if (err?.code === ASSET_CHANGED) {
      showSendErrorView(ASSET_CHANGED_TEXT, { code: ASSET_CHANGED, closed: true });
      return;
    }
    // Main's account was another than this review's: nothing was asked.
    // The draft is over, and this window reads main's account again.
    if (err?.code === ACCOUNT_CHANGED) {
      sendAccountChanged = true;
      showSendErrorView(ACCOUNT_CHANGED_TEXT, { code: ACCOUNT_CHANGED, closed: true });
      window.dispatchEvent(new CustomEvent('wallet:records-changed'));
      return;
    }
    // The fee is above the threshold at the press: nothing was signed, and
    // the review shows main's verdict for the next press.
    if (sendFeeCheck?.askAgain(err)) {
      // Not back to a review of an account that is no longer active.
      if (sendAccountMoved()) {
        showSendErrorView(ACCOUNT_CHANGED_TEXT, { code: ACCOUNT_CHANGED, closed: true });
        return;
      }
      // Nor to one of an asset entry that changed meanwhile.
      if (selectedAssetStale()) {
        showSendErrorView(ASSET_CHANGED_TEXT, { code: ASSET_CHANGED, closed: true });
        return;
      }
      showSendReviewView();
      renderSendConfirmLabel();
      sendConfirming = false;
      syncSendConfirm();
      return;
    }
    console.error('[WalletUI] Transaction failed:', err);
    showSendErrorView(err.message || 'Transaction failed', err.failure);
  } finally {
    // The device prompt is answered (or the send never reached it), so the
    // sidebar is free again. Guarded on identity so a superseded flight
    // cannot release a lock a later send holds.
    if (flight && sendFlight === flight) sendFlight = null;
    if (flight) endSignatureFlight(flight);
    if (sendConfirmLive === live) sendConfirmLive = null;
    // Back of a screen this flow still owns: a newer one set up its own.
    if (sendBackBtn && !superseded()) sendBackBtn.disabled = false;
  }
}

export const __test__ = {
  recordNote,
  reverseRecordNote,
  lookupPrimaryNameForAddress,
  showSendSuccessView,
  renderRecipientReview,
  isEnsLikeName,
  showSendErrorView,
  showHeldWarning,
};

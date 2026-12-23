/**
 * Send Module
 *
 * Full send flow: input, chain/asset selectors, review, confirm.
 */

import { walletState, registerScreenHider } from './wallet-state.js';
import {
  isSignatureInFlight,
  beginSignatureFlight,
  endSignatureFlight,
} from './signature-flight.js';
import { escapeHtml, accountType, walletRecord, bypassUnlockGateForDevice, renderSafeFeePayer, isSafeDeployed, GNOSIS_CHAIN_ID } from './wallet-utils.js';
import { openSafeSigningBoard } from './safe-signing.js';
import { confirmSigning } from './signing-confirmation.js';
import { refreshBalances, getTokensWithBalance, getChainsWithBalance, sortTokens } from './balance-display.js';
import {
  getTrustStatusSentence,
  describeUnverifiedForward,
  describeUnverifiedReverse,
} from '../navigation-utils.js';
import { isPotentialEnsName } from '../origin-utils.js';
import { createTab } from '../tabs.js';
import { bindExplorerLink } from './explorer-link.js';

// DOM references
let sendScreen;
let sendBackBtn;
let sendInputView;
let sendReviewView;
let sendPendingView;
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

export function initSend() {
  sendScreen = document.getElementById('sidebar-send');
  sendBackBtn = document.getElementById('send-back');
  sendInputView = document.getElementById('send-input-view');
  sendReviewView = document.getElementById('send-review-view');
  sendPendingView = document.getElementById('send-pending-view');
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
    sendScreen?.classList.add('hidden');
    // Another screen took the sidebar: this Send is over for whoever opened
    // it. Tell them so now, as handed off, rather than leaving the callback
    // armed for some later closeSend() to fire into a screen the user has
    // long left (the publish setup would reopen uninvited).
    const onClose = sendCloseCallback;
    sendCloseCallback = null;
    onClose?.({ handedOff: true });
  });

  setupSendScreen();
}

function setupSendScreen() {
  const sendBtn = document.getElementById('wallet-send-btn');
  if (sendBtn) {
    // Arrow wrapper so the click Event isn't passed as `options`.
    sendBtn.addEventListener('click', () => openSend());
  }

  if (sendBackBtn) {
    sendBackBtn.addEventListener('click', () => closeSend());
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
      clearSendError('recipient');
      // Edits invalidate any previously-resolved ENS address.
      sendTxState.recipientResolution = null;
    });
  }

  if (sendAmountInput) {
    sendAmountInput.addEventListener('input', () => {
      // A typed amount is the user's, never MAX's to recompute.
      sendTxState.maxIntent = null;
      clearSendError('amount');
    });
  }

  if (sendMaxBtn) {
    sendMaxBtn.addEventListener('click', handleSendMax);
  }

  if (sendContinueBtn) {
    sendContinueBtn.addEventListener('click', handleSendContinue);
  }

  if (sendEditBtn) {
    sendEditBtn.addEventListener('click', showSendInputView);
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
    sendDoneBtn.addEventListener('click', () => closeSend());
  }

  bindExplorerLink(sendExplorerLink, () => sendExplorerLink.href, createTab);

  if (sendRetryBtn) {
    sendRetryBtn.addEventListener('click', showSendInputView);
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
  return null;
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
 * closes again. Resolves `{ opened: true }`, or `{ opened: false, reason }`
 * when Send is not available, so a programmatic opener can say why instead
 * of the click doing nothing.
 */
export async function openSend(options = {}) {
  if (!walletState.fullAddresses.wallet) {
    console.error('[WalletUI] No wallet address available');
    return { opened: false, reason: 'The wallet address is not available yet.' };
  }
  // Guards the programmatic openers (x402 top-up links etc.) — the
  // Send button itself is disabled via updateSendAvailability.
  const blockedReason = sendBlockedReason();
  if (blockedReason) {
    console.warn('[WalletUI] Send is not available:', blockedReason);
    return { opened: false, reason: blockedReason };
  }

  // One pending SafeTx per Safe: while one is waiting for signatures,
  // Send routes to its board instead of starting a second one.
  const safe = activeSafeWallet();
  if (safe) {
    const pending = await window.wallet.safeState(safe.index);
    if (pending.success && pending.state) {
      openSafeSigningBoard(safe.index);
      return {
        opened: false,
        reason:
          'This Safe already has a transaction waiting for signatures. Finish or discard it first.',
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

  resetSendState();
  applySendOpenOptions(options);
  sendCloseCallback = typeof options.onClose === 'function' ? options.onClose : null;

  walletState.identityView?.classList.add('hidden');
  sendScreen?.classList.remove('hidden');

  showSendInputView();
  void refreshAvailableBalance();
  setTimeout(() => {
    if (options.recipient) {
      sendAmountInput?.focus();
    } else {
      sendRecipientInput?.focus();
    }
  }, 100);
  return { opened: true };
}

/**
 * Close the Send screen. `handedOff` marks a close whose sidebar another
 * screen takes over at once (a Safe send moving to its signing board): the
 * opener's `onClose` learns this, so it does not paint its own screen back
 * over the new one.
 */
export function closeSend({ handedOff = false } = {}) {
  // Same ownership rule as the screen hider, on the other teardown path:
  // Back, a sidebar close and the coordinator's closeAllSubscreens() all
  // land here. Resetting state under a live device prompt would strand the
  // broadcast with no UI to report into.
  if (sendFlight) {
    console.warn('[WalletUI] Send screen not closed: a signature is in flight on this transaction');
    return;
  }
  sendScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  resetSendState();
  if (activeSafeWallet()) {
    // A safe send may have left (or consumed) a half-signed transaction —
    // let the status card re-evaluate without a module cycle.
    window.dispatchEvent(new CustomEvent('wallet:send-closed'));
  }
  const onClose = sendCloseCallback;
  sendCloseCallback = null;
  onClose?.({ handedOff });
}

function resetSendState() {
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
}

function showSendSuccessView(explorerUrl) {
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.remove('hidden');
  sendErrorView?.classList.add('hidden');

  if (sendExplorerLink) {
    sendExplorerLink.href = explorerUrl || '#';
    sendExplorerLink.classList.toggle('hidden', !explorerUrl);
  }
}

function showSendErrorView(message) {
  sendInputView?.classList.add('hidden');
  sendReviewView?.classList.add('hidden');
  sendPendingView?.classList.add('hidden');
  sendSuccessView?.classList.add('hidden');
  sendErrorView?.classList.remove('hidden');

  if (sendErrorText) {
    sendErrorText.textContent = message || 'An error occurred';
  }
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

  if (sendChainName) sendChainName.textContent = 'No funds';
  if (sendAssetName) sendAssetName.textContent = 'No assets';
}

function applySendOpenOptions(options = {}) {
  // A programmatic opener (an `ethereum:` tip link, an x402 top-up) may not
  // know the account is a Safe; its chain hint never outranks the Safe's own.
  if (options.chainId && !activeSafeWallet()) {
    selectSendChain(options.chainId);
  } else {
    populateSendChainSelector();
  }

  if (options.tokenKey || options.tokenSymbol) {
    const preferredToken = resolvePreferredSendToken(options);
    if (preferredToken) {
      selectSendAsset(preferredToken);
    }
  }

  if (options.recipient && sendRecipientInput) {
    sendRecipientInput.value = options.recipient;
    sendTxState.recipient = options.recipient;
  }

  if (options.amount && sendAmountInput) {
    sendAmountInput.value = options.amount;
    sendTxState.amount = options.amount;
  }
}

function resolvePreferredSendToken(options = {}) {
  const candidateTokens = sortTokens(getTokensWithBalance(options.chainId || sendTxState.chainId));

  if (options.tokenKey) {
    const byKey = candidateTokens.find((token) => token.key === options.tokenKey);
    if (byKey) return byKey;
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

    item.addEventListener('click', () => selectSendChain(chain.chainId));
    sendChainList.appendChild(item);
  }
}

function selectSendChain(chainId) {
  closeSendChainDropdown();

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
    if (sendAssetName) sendAssetName.textContent = 'No assets';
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

    item.addEventListener('click', () => selectSendAsset(token));
    sendAssetList.appendChild(item);
  }
}

function selectSendAsset(token) {
  closeSendAssetDropdown();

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
async function refreshAvailableBalance() {
  await refreshBalances(true);
  if (!sendScreen || sendScreen.classList.contains('hidden')) return;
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
  if (!sendBalanceHint || !sendTxState.selectedToken) return;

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

  const token = sendTxState.selectedToken;
  const balance = walletState.currentBalances[token.key];
  if (!balance || !balance.formatted) return;

  sendTxState.maxIntent = null;
  // Tokens pay no gas from their own balance, and a Safe's execution fee is
  // paid by the executor account, not by the Safe: both send it all.
  if (token.address !== null || activeSafeWallet()) {
    sendAmountInput.value = balance.formatted;
    clearSendError('amount');
    updateSendContinueButton();
    return;
  }

  // Native coin: this fills in an estimate. The final amount is fixed on
  // Continue (see applyMaxIntent), once the real gas limit and fee are known.
  const chainId = sendTxState.chainId;
  const balanceWei = BigInt(balance.raw || '0');
  const before = sendAmountInput.value;
  let maxWei;
  try {
    if (sendMaxBtn) {
      sendMaxBtn.textContent = '…';
      sendMaxBtn.disabled = true;
    }
    const gasPrices = await window.wallet.getGasPrice(chainId);
    if (!gasPrices?.success) throw new Error(gasPrices?.error || 'Failed to get gas price');
    const feePerGas = BigInt(gasPrices.maxFeePerGas || gasPrices.gasPrice || '0');
    // A plain transfer, with the same 20% buffer estimateGas adds.
    maxWei = maxNativeSendWei(balanceWei, (PLAIN_TRANSFER_GAS * 120n) / 100n, feePerGas);
  } catch (err) {
    console.error('[WalletUI] Failed to estimate gas for MAX:', err);
    maxWei = maxNativeSendWei(balanceWei, 0n, 0n, MAX_FALLBACK_RESERVE_WEI);
  } finally {
    if (sendMaxBtn) {
      sendMaxBtn.textContent = 'MAX';
      sendMaxBtn.disabled = false;
    }
  }

  // The user typed, or switched asset or network, while the price was read.
  if (
    sendAmountInput.value !== before ||
    sendTxState.selectedToken !== token ||
    sendTxState.chainId !== chainId
  ) {
    return;
  }
  const amount = formatWeiToDecimal(maxWei, token.decimals || 18);
  sendAmountInput.value = amount;
  sendTxState.maxIntent = { tokenKey: token.key, chainId, amount };
  clearSendError('amount');
  updateSendContinueButton();
}

const PLAIN_TRANSFER_GAS = 21000n;
// Kept back when no gas price can be read; Continue replaces it anyway.
const MAX_FALLBACK_RESERVE_WEI = 100_000_000_000_000n; // 0.0001

/** Balance minus gasLimit x fee per gas minus any extra fee, floored at 0. */
function maxNativeSendWei(balanceWei, gasLimit, feePerGas, extraFeeWei = 0n) {
  const reserve = gasLimit * feePerGas + extraFeeWei;
  return balanceWei > reserve ? balanceWei - reserve : 0n;
}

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

  const resolutionChainId = sendTxState.chainId;
  // A previous review's primary name belongs to its resolution chain.
  // Recompute it on every Continue, including after Edit + network change.
  sendTxState.recipientResolution = null;
  try {
    let reverseLookup = Promise.resolve(null);
    if (recipientClass.type === 'ens') {
      if (sendContinueBtn) sendContinueBtn.textContent = 'Resolving name…';
      const resolved = await resolveRecipientEns(recipientClass.value);
      if (resolutionChainId !== sendTxState.chainId) {
        showSendError('recipient', 'Network changed. Resolve the recipient again.');
        return;
      }
      if (!resolved) return; // error already surfaced on the recipient field
      sendTxState.recipient = resolved.address;
      sendTxState.recipientResolution = { name: resolved.name, trust: resolved.trust };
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
    const gasEstimate = activeSafeWallet() ? Promise.resolve() : estimateTransactionGas(maxIntent);
    const [, reverseResult] = await Promise.all([gasEstimate, reverseLookup]);
    if (resolutionChainId !== sendTxState.chainId) {
      showSendError('general', 'Network changed. Prepare the transaction again.');
      return;
    }
    const autoUnlock = await configureSendUnlockUI();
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
    populateSendReview();
    showSendReviewView();
    if (autoUnlock) {
      const reviewedState = sendTxState;
      setTimeout(() => {
        if (sendTxState === reviewedState && !sendReviewView?.classList.contains('hidden')) {
          handleSendTouchIdUnlock();
        }
      }, 100);
    }
  } catch (err) {
    console.error('[WalletUI] Failed to prepare transaction:', err);
    showSendError('general', err.message || 'Failed to estimate gas');
  } finally {
    if (sendContinueBtn) {
      sendContinueBtn.disabled = false;
      sendContinueBtn.textContent = 'Continue';
    }
  }
}

// Ask main for the primary Ethereum name set for an address. Returns one of:
//   { name, trust }                          forward-verified primary name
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
      return { name: result.name, trust: result.trust || null };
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

async function resolveRecipientEns(name) {
  const api = window.electronAPI;
  if (!api?.resolveEnsAddress) {
    showSendError('recipient', 'Name resolution unavailable');
    return null;
  }

  let result;
  try {
    result = await api.resolveEnsAddress(name, sendTxState.chainId || 1);
  } catch (err) {
    showSendError('recipient', err.message || 'Name resolution failed');
    return null;
  }

  if (!result?.success || !result.address) {
    const message =
      result?.reason === 'NO_ADDRESS'
        ? `No address set for ${name}`
        : result?.error || 'Name resolution failed';
    showSendError('recipient', message);
    return null;
  }

  return {
    name: result.name || name,
    address: result.address,
    trust: result.trust || null,
  };
}


/**
 * @param {object|null} maxIntent MAX's intent as read when Continue was
 *   pressed (see handleSendContinue), not re-read here after its awaits.
 */
async function estimateTransactionGas(maxIntent) {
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
  if (!gasResult.success) {
    throw new Error(gasResult.error || 'Gas estimation failed');
  }
  sendTxState.gasLimit = gasResult.gasLimit;

  const priceResult = await window.wallet.getGasPrice(chainId);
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
    await applyMaxIntent(maxIntent, token, estimateParams, BigInt(gasResult.l1Fee || '0'));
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
async function applyMaxIntent(intent, token, estimateParams, l1FeeWei) {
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

  const amount = formatWeiToDecimal(maxWei, token.decimals || 18);
  sendTxState.amount = amount;
  intent.amount = amount;
  if (sendAmountInput) sendAmountInput.value = amount;
}

function populateSendReview() {
  const token = sendTxState.selectedToken;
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

  const safe = activeSafeWallet();
  if (safe) {
    // The executor EOA pays the execution fee, quoted after signing.
    renderSafeFeePayer(sendReviewFee, safe.index);
    if (sendReviewTotal) sendReviewTotal.textContent = `${sendTxState.amount} ${token?.symbol || ''}`;
    return;
  }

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

async function configureSendUnlockUI() {
  try {
    if (bypassUnlockGateForDevice(walletState.activeWalletIndex, sendUnlockSection, sendConfirmBtn)) {
      return;
    }

    const status = await window.identity.getStatus();

    if (status.isUnlocked) {
      sendUnlockSection?.classList.add('hidden');
      if (sendConfirmBtn) sendConfirmBtn.disabled = false;
      return;
    }

    sendUnlockSection?.classList.remove('hidden');
    if (sendConfirmBtn) sendConfirmBtn.disabled = true;

    const canUseTouchId = await window.quickUnlock.canUseTouchId();
    const touchIdEnabled = await window.quickUnlock.isEnabled();

    const vaultMeta = await window.identity.getVaultMeta();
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
    console.error('[WalletUI] Failed to configure send unlock UI:', err);
    sendTouchIdBtn?.classList.add('hidden');
    sendPasswordLink?.classList.add('hidden');
    sendPasswordSection?.classList.remove('hidden');
  }
}

async function handleSendTouchIdUnlock() {
  try {
    const result = await window.quickUnlock.unlock();
    if (!result.success) {
      throw new Error(result.error || 'Touch ID cancelled');
    }

    sendUnlockSection?.classList.add('hidden');
    if (sendConfirmBtn) sendConfirmBtn.disabled = false;
  } catch (err) {
    console.error('[WalletUI] Send Touch ID unlock failed:', err);
    if (err.message !== 'Touch ID cancelled') {
      showSendError('unlock', err.message || 'Touch ID failed');
    }
  }
}

async function handleSendPasswordUnlock() {
  const password = sendPasswordInput?.value;
  if (!password) {
    showSendError('unlock', 'Please enter your password');
    return;
  }

  try {
    const result = await window.identity.unlock(password);
    if (!result.success) {
      throw new Error(result.error || 'Incorrect password');
    }

    sendUnlockSection?.classList.add('hidden');
    if (sendConfirmBtn) sendConfirmBtn.disabled = false;
    clearSendError('unlock');
  } catch (err) {
    console.error('[WalletUI] Send password unlock failed:', err);
    showSendError('unlock', err.message || 'Failed to unlock');
  }
}

async function handleSendConfirm() {
  if (sendConfirmBtn) sendConfirmBtn.disabled = true;

  showSendPendingView();
  const safe = activeSafeWallet();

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

  try {
    const token = sendTxState.selectedToken;

    const amountResult = await window.wallet.parseAmount(sendTxState.amount, token.decimals);
    if (!amountResult.success) {
      throw new Error(amountResult.error || 'Failed to parse amount');
    }

    let txParams = {
      chainId: sendTxState.chainId,
      gasLimit: sendTxState.gasLimit,
    };

    if (sendTxState.maxFeePerGas) {
      txParams.maxFeePerGas = sendTxState.maxFeePerGas;
      txParams.maxPriorityFeePerGas = sendTxState.maxPriorityFeePerGas;
    } else {
      txParams.gasPrice = sendTxState.gasPrice;
    }

    if (token.address === null) {
      txParams.to = sendTxState.recipient;
      txParams.value = amountResult.value;
    } else {
      const dataResult = await window.wallet.buildErc20Data(sendTxState.recipient, amountResult.value);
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
      toAddress: sendTxState.recipient,
      amount: amountResult.value,
    };

    if (safe) {
      // Safe path: create the SafeTx (main silently adds the free vault
      // signatures) and hand over to the signing board — collecting the
      // remaining signatures is the user's task, at their pace.
      const safeTx = { to: txParams.to, value: txParams.value, data: txParams.data };
      const created = await window.wallet.safeSend(
        safe.index,
        safeTx,
        {
          ...display,
          recipientName: sendTxState.recipientResolution?.name || null,
          symbol: token.symbol,
          decimals: token.decimals,
          formattedAmount: sendTxState.amount,
        },
        // The chain the user actually composed on — main refuses anything
        // the Safe does not live on rather than rebasing the calldata.
        sendTxState.chainId,
        await confirmSigning('safe-send', safe.index, { tx: safeTx, chainId: sendTxState.chainId })
      );
      if (!created.success) {
        throw new Error(created.error || 'Failed to create the transaction');
      }
      closeSend({ handedOff: true });
      await openSafeSigningBoard(safe.index, created.state);
      return;
    }

    // The user pressed Confirm on the review of exactly these fields.
    const result = await window.wallet.sendTransaction(
      txParams,
      display,
      await confirmSigning('wallet-send', null, txParams)
    );

    if (!result.success) {
      throw new Error(result.error || 'Transaction failed');
    }
    if (result.recorded === false) {
      console.warn('[WalletUI] Transaction broadcast but payment history did not record:', result.recordError);
    }

    console.log('[WalletUI] Transaction sent:', result.hash);
    showSendSuccessView(result.explorerUrl);

    // What was paid, so a listener can tell its own payment from another.
    window.dispatchEvent(
      new CustomEvent('wallet:tx-success', {
        detail: {
          hash: result.hash,
          chainId: sendTxState.chainId,
          asset: token.address,
          to: sendTxState.recipient,
          value: amountResult.value,
        },
      })
    );
    void refreshBalancesOnceMined(result.hash, sendTxState.chainId);
  } catch (err) {
    console.error('[WalletUI] Transaction failed:', err);
    showSendErrorView(err.message || 'Transaction failed');
  } finally {
    // The device prompt is answered (or the send never reached it), so the
    // sidebar is free again. Guarded on identity so a superseded flight
    // cannot release a lock a later send holds.
    if (flight && sendFlight === flight) sendFlight = null;
    if (flight) endSignatureFlight(flight);
    if (sendBackBtn) sendBackBtn.disabled = false;
  }
}

export const __test__ = {
  lookupPrimaryNameForAddress,
  renderRecipientReview,
  isEnsLikeName,
};

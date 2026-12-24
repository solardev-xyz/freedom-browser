/**
 * dApp Transaction Approval Module
 *
 * Transaction approval screen for dApp-initiated transactions.
 */

import { walletState, registerScreenHider, hideAllSubscreens } from './wallet-state.js';
import {
  assertNoSignatureInFlight,
  isSignatureInFlight,
  signatureInFlightError,
  beginSignatureFlight,
  endSignatureFlight,
} from './signature-flight.js';
import { open as openSidebarPanel } from '../sidebar.js';
import {
  bypassUnlockGateForDevice,
  bypassUnlockGateForSafe,
  signingButtonLabel,
  isSafeAccount,
  renderSafeFeePayer,
  truncateAddress,
} from './wallet-utils.js';
import { openSafeSigningBoard, isSafeSigningBoardOpen } from './safe-signing.js';
import { confirmSigning } from './signing-confirmation.js';
import { parseOnchainAppUrl } from '../url-utils.js';
import {
  registerDappPrompt,
  assertNoDappPromptShowing,
  isDappPromptShowing,
  requestPendingError,
  promptReplacedError,
} from './dapp-prompt-guard.js';

// DOM references
let dappTxScreen;
let dappTxBackBtn;
let dappTxSite;
let dappTxTo;
let dappTxValue;
let dappTxData;
let dappTxDataRow;
let dappTxNetwork;
let dappTxFee;
let dappTxWarning;
let dappTxUnlock;
let dappTxTouchIdBtn;
let dappTxPasswordLink;
let dappTxPasswordSection;
let dappTxPasswordInput;
let dappTxPasswordSubmit;
let dappTxError;
let dappTxRejectBtn;
let dappTxApproveBtn;
let dappTxAutoApproveRow;
let dappTxAutoApproveCheckbox;

// Local state. `dappTxPending.signing` is true while the signature and
// broadcast are in flight: a hardware signature is a device prompt we
// cannot recall, so there is no cancellation path once it starts —
// rejecting behind it would settle the dApp promise with 4001 while the
// transaction still broadcasts.
let dappTxPending = null;

const ERC20_TRANSFER_SELECTOR = '0xa9059cbb';

/**
 * The chain a contract-hosted app's origin is pinned to, or null for any
 * other page. A second line of defence behind the provider's resolved chain:
 * it is derived from the document actually making the request, so it cannot
 * go stale the way a stored grant can.
 */
function pinnedOnchainAppChainId(webview) {
  try {
    return parseOnchainAppUrl(webview?.getURL?.())?.chainId || null;
  } catch {
    return null;
  }
}

export function initDappTx() {
  dappTxScreen = document.getElementById('sidebar-dapp-tx');
  dappTxBackBtn = document.getElementById('dapp-tx-back');
  dappTxSite = document.getElementById('dapp-tx-site');
  dappTxTo = document.getElementById('dapp-tx-to');
  dappTxValue = document.getElementById('dapp-tx-value');

  dappTxData = document.getElementById('dapp-tx-data');
  dappTxDataRow = document.getElementById('dapp-tx-data-row');
  dappTxNetwork = document.getElementById('dapp-tx-network');
  dappTxFee = document.getElementById('dapp-tx-fee');
  dappTxWarning = document.getElementById('dapp-tx-warning');
  dappTxUnlock = document.getElementById('dapp-tx-unlock');
  dappTxTouchIdBtn = document.getElementById('dapp-tx-touchid-btn');
  dappTxPasswordLink = document.getElementById('dapp-tx-password-link');
  dappTxPasswordSection = document.getElementById('dapp-tx-password-section');
  dappTxPasswordInput = document.getElementById('dapp-tx-password-input');
  dappTxPasswordSubmit = document.getElementById('dapp-tx-password-submit');
  dappTxError = document.getElementById('dapp-tx-error');
  dappTxRejectBtn = document.getElementById('dapp-tx-reject');
  dappTxApproveBtn = document.getElementById('dapp-tx-approve');
  dappTxAutoApproveRow = document.getElementById('dapp-tx-auto-approve-row');
  dappTxAutoApproveCheckbox = document.getElementById('dapp-tx-auto-approve');

  // Register screen hider
  // Another screen taking the sidebar ends a transaction on screen; see
  // dapp-sign.js (#1622). One being signed or sent carries on.
  registerScreenHider(() => {
    if (dappTxPending && !dappTxPending.signing && isDappTxScreenShowing()) {
      dappTxPending.reject?.(promptReplacedError());
      resetDappTxForm();
    }
    dappTxScreen?.classList.add('hidden');
  });
  // Showing an undecided transaction: newcomers wait (dapp-prompt-guard.js).
  registerDappPrompt(
    () => dappTxPending !== null && Boolean(dappTxScreen) && !dappTxScreen.classList.contains('hidden')
  );

  setupDappTxScreen();
}

function setupDappTxScreen() {
  if (dappTxBackBtn) {
    dappTxBackBtn.addEventListener('click', () => {
      if (dappTxPending?.signing) return;
      rejectDappTx();
      closeDappTx();
    });
  }

  if (dappTxRejectBtn) {
    dappTxRejectBtn.addEventListener('click', () => {
      if (dappTxPending?.signing) return;
      rejectDappTx();
      closeDappTx();
    });
  }

  if (dappTxApproveBtn) {
    dappTxApproveBtn.addEventListener('click', approveDappTx);
  }

  if (dappTxTouchIdBtn) {
    dappTxTouchIdBtn.addEventListener('click', handleDappTxTouchIdUnlock);
  }

  if (dappTxPasswordSubmit) {
    dappTxPasswordSubmit.addEventListener('click', handleDappTxPasswordUnlock);
  }

  if (dappTxPasswordInput) {
    dappTxPasswordInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') handleDappTxPasswordUnlock();
    });
  }

  if (dappTxPasswordLink) {
    dappTxPasswordLink.addEventListener('click', () => {
      dappTxPasswordLink.classList.add('hidden');
      dappTxPasswordSection?.classList.remove('hidden');
      dappTxPasswordInput?.focus();
    });
  }
}

/**
 * Show dApp transaction approval screen
 *
 * The sidebar is a single shared surface, and an in-flight signature owns
 * it: the device prompt it produced cannot be recalled, so a later request
 * must not repaint the screen, reset `dappTxPending` and re-enable
 * Reject/Back/Confirm underneath it — the user would then be cancelling
 * (or confirming) request B while the device is still showing request A.
 * The lock is global (see signature-flight.js), so this refuses the
 * newcomer whichever surface is holding the device: a sibling transaction,
 * a dapp-sign request, or an x402 payment. The dApp can retry once the
 * device is done.
 *
 * `requestChainId` is the chain the provider already resolved for this
 * request: the chain the page sees (dapp-provider.js, pageChainId), which is
 * a contract-hosted app's pinned chain, else the chain the document was last
 * told, never the stored grant's. It is not the wallet's selection as it
 * stands now: re-deriving it here would let a chain switch the page hasn't
 * been told about, or one landing while this prompt is open, quote, sign,
 * broadcast and record the transaction on a chain the app never asked for
 * (and file its auto-approve rule under a chain the next request never
 * checks). The fallbacks below only serve a caller that passes none.
 */
export async function showDappTxApproval(webview, permissionKey, txParams, requestChainId = null) {
  assertNoSignatureInFlight();
  assertNoDappPromptShowing();

  const permission = await window.dappPermissions.getPermission(permissionKey);
  if (!permission) {
    throw Object.assign(new Error('Unauthorized - not connected'), { code: 4100 });
  }

  // Never the grant's saved chain, which the wallet's chain selector
  // doesn't update (see dapp-provider.js, pageChainId).
  const chainId = requestChainId
    || pinnedOnchainAppChainId(webview)
    || walletState.selectedChainId;
  const selector = extractSelector(txParams.data);

  return new Promise((resolve, reject) => {
    // Re-checked after the awaits above: the screen must still be free at
    // the moment we take it over.
    assertNoSignatureInFlight();
    assertNoDappPromptShowing();
    const request = { permissionKey, walletIndex: permission.walletIndex, txParams, resolve, reject, webview, chainId, selector };
    // A request still being prepared (never shown) gives way, and is
    // answered now rather than left waiting. One that is signing (a Safe
    // ceremony on its board) carries on with its own reference.
    const previous = dappTxPending;
    dappTxPending = request;
    if (previous && !previous.signing) previous.reject({ code: 4001, message: 'Replaced by a newer request' });

    if (dappTxSite) {
      dappTxSite.textContent = permissionKey;
    }

    // Show auto-approve checkbox only for contract calls (has function selector)
    if (dappTxAutoApproveCheckbox) dappTxAutoApproveCheckbox.checked = false;
    setDappTxCancelEnabled(true);
    // A Safe request parked on its board leaves its "Signing…" label and
    // error behind; this request starts clean.
    if (dappTxApproveBtn) dappTxApproveBtn.textContent = 'Confirm';
    hideDappTxError();
    if (dappTxAutoApproveRow) {
      dappTxAutoApproveRow.classList.toggle('hidden', !selector);
    }

    Promise.all([
      populateDappTxDetails(request),
      checkDappTxUnlockStatus(request),
    ]).then(() => {
      // Replaced while it was being prepared: it was answered then, and its
      // details must never be shown under another request.
      if (dappTxPending !== request) return;
      // Another surface may have started a device signature while we were
      // estimating fees / checking vault status (the user could still
      // click Pay on an x402 card, say). It owns the sidebar now — refuse
      // rather than paint over a live confirmation.
      if (isSignatureInFlight()) {
        if (dappTxPending === request) dappTxPending = null;
        reject(signatureInFlightError());
        return;
      }
      // Another prompt was shown meanwhile: it keeps the screen.
      if (isDappPromptShowing()) {
        dappTxPending = null;
        reject(requestPendingError());
        return;
      }
      hideAllSubscreens();
      walletState.identityView?.classList.add('hidden');
      dappTxScreen?.classList.remove('hidden');

      openSidebarPanel();
    }).catch((err) => {
      // Preparing failed (a malformed value, say): answer the dApp rather
      // than leaving it waiting on a screen that never appeared.
      if (dappTxPending === request) dappTxPending = null;
      reject(err);
    });
  });
}

// Paints and quotes `request` only while it is still the pending one: each
// await is a point where it may have been answered and replaced.
async function populateDappTxDetails(request) {
  const { txParams, chainId } = request;
  const chainsResult = await window.networks.getChains();
  if (dappTxPending !== request) return;
  const chains = chainsResult.success ? chainsResult.chains : {};
  const chain = chains[chainId];

  if (dappTxTo) {
    const to = txParams.to || '';
    dappTxTo.textContent = to ? `${to.slice(0, 10)}…${to.slice(-8)}` : 'Contract Creation';
    dappTxTo.title = to;
  }

  if (dappTxValue) {
    const value = txParams.value ? BigInt(txParams.value) : 0n;
    const ethValue = Number(value) / 1e18;
    const symbol = chain?.nativeSymbol || 'ETH';
    dappTxValue.textContent = `${ethValue.toFixed(6)} ${symbol}`;
  }

  if (dappTxData) {
    const data = txParams.data || '';
    if (data && data !== '0x') {
      dappTxData.textContent = `${data.slice(0, 20)}…`;
      dappTxData.title = data;
      dappTxDataRow?.classList.remove('hidden');
      dappTxWarning?.classList.remove('hidden');
    } else {
      dappTxData.textContent = 'No data';
      dappTxDataRow?.classList.remove('hidden');
      dappTxWarning?.classList.add('hidden');
    }
  }

  if (dappTxNetwork) {
    dappTxNetwork.textContent = chain?.name || `Chain ${chainId}`;
  }

  if (dappTxFee && isSafeAccount(request.walletIndex)) {
    // The executor EOA pays the execution fee, quoted after signing.
    renderSafeFeePayer(dappTxFee, request.walletIndex);
    return;
  }

  if (dappTxFee) {
    try {
      const walletsResult = await window.wallet.getDerivedWallets();
      if (dappTxPending !== request) return;
      const wallets = walletsResult.success ? walletsResult.wallets : [];
      const wallet = wallets.find(w => w.index === request.walletIndex);

      if (wallet) {
        const gasResult = await window.wallet.estimateGas({
          from: wallet.address,
          to: txParams.to,
          value: txParams.value || '0',
          data: txParams.data,
          chainId,
        });

        const priceResult = await window.wallet.getGasPrice(chainId);
        if (dappTxPending !== request) return;

        if (gasResult.success && priceResult.success) {
          const gasLimit = BigInt(gasResult.gasLimit);
          const gasPrice = BigInt(priceResult.effectiveGasPrice);
          const fee = gasLimit * gasPrice;
          const feeEth = Number(fee) / 1e18;
          const symbol = chain?.nativeSymbol || 'ETH';
          dappTxFee.textContent = `~${feeEth.toFixed(6)} ${symbol}`;

          request.gasLimit = gasResult.gasLimit;
          request.gasPrice = priceResult;
          request.chainId = chainId;
        } else {
          dappTxFee.textContent = 'Unable to estimate';
        }
      }
    } catch (err) {
      console.error('[WalletUI] Gas estimation failed:', err);
      if (dappTxPending === request) dappTxFee.textContent = 'Unable to estimate';
    }
  }
}

// Writes the unlock UI only while `request` is still the pending one.
async function checkDappTxUnlockStatus(request) {
  try {
    if (
      bypassUnlockGateForDevice(request?.walletIndex, dappTxUnlock, dappTxApproveBtn) ||
      bypassUnlockGateForSafe(request?.walletIndex, dappTxUnlock, dappTxApproveBtn)
    ) {
      return;
    }

    const status = await window.identity.getStatus();
    if (dappTxPending !== request) return;

    if (status.isUnlocked) {
      dappTxUnlock?.classList.add('hidden');
      if (dappTxApproveBtn) dappTxApproveBtn.disabled = false;
      return;
    }

    dappTxUnlock?.classList.remove('hidden');
    if (dappTxApproveBtn) dappTxApproveBtn.disabled = true;

    const canUseTouchId = await window.quickUnlock.canUseTouchId();
    if (dappTxPending !== request) return;
    const touchIdEnabled = await window.quickUnlock.isEnabled();
    if (dappTxPending !== request) return;
    const hasTouchId = canUseTouchId && touchIdEnabled;

    const vaultMeta = await window.identity.getVaultMeta();
    if (dappTxPending !== request) return;
    const userKnowsPassword = vaultMeta?.userKnowsPassword ?? true;

    if (dappTxTouchIdBtn) {
      dappTxTouchIdBtn.classList.toggle('hidden', !hasTouchId);
    }

    if (hasTouchId && userKnowsPassword) {
      dappTxPasswordLink?.classList.remove('hidden');
      dappTxPasswordSection?.classList.add('hidden');
    } else if (userKnowsPassword) {
      dappTxPasswordLink?.classList.add('hidden');
      dappTxPasswordSection?.classList.remove('hidden');
    } else {
      dappTxPasswordLink?.classList.add('hidden');
      dappTxPasswordSection?.classList.add('hidden');
    }
  } catch (err) {
    console.error('[WalletUI] Failed to check vault status:', err);
    // A replaced request's failure paints nothing on its successor.
    if (dappTxPending !== request) return;
    dappTxUnlock?.classList.remove('hidden');
    dappTxTouchIdBtn?.classList.add('hidden');
    dappTxPasswordLink?.classList.add('hidden');
    dappTxPasswordSection?.classList.remove('hidden');
  }
}

async function handleDappTxTouchIdUnlock() {
  try {
    const result = await window.quickUnlock.unlock();
    if (!result.success) {
      throw new Error(result.error || 'Touch ID failed');
    }

    dappTxUnlock?.classList.add('hidden');
    if (dappTxApproveBtn) dappTxApproveBtn.disabled = false;
    hideDappTxError();
  } catch (err) {
    console.error('[WalletUI] dApp tx Touch ID unlock failed:', err);
    if (err.message !== 'Touch ID cancelled') {
      showDappTxError(err.message || 'Touch ID failed');
    }
  }
}

async function handleDappTxPasswordUnlock() {
  const password = dappTxPasswordInput?.value;
  if (!password) return;

  try {
    const result = await window.identity.unlock(password);
    if (!result.success) {
      throw new Error(result.error || 'Incorrect password');
    }

    dappTxUnlock?.classList.add('hidden');
    if (dappTxApproveBtn) dappTxApproveBtn.disabled = false;
    if (dappTxPasswordInput) dappTxPasswordInput.value = '';
    hideDappTxError();
  } catch (err) {
    console.error('[WalletUI] dApp tx password unlock failed:', err);
    showDappTxError(err.message || 'Failed to unlock');
  }
}

async function approveDappTx() {
  if (!dappTxPending || dappTxPending.signing) return;

  const request = dappTxPending;
  const { permissionKey, walletIndex, txParams, resolve, gasLimit, gasPrice, chainId, selector } = request;
  // Snapshot the auto-approve intent now: the checkbox is shared DOM that
  // a later request can repopulate while this send is still in flight.
  const autoApprove = Boolean(dappTxAutoApproveCheckbox?.checked);
  const safeAccount = isSafeAccount(walletIndex);

  try {
    request.signing = true;
    // Claim the sidebar for the whole flight: no other approval surface
    // may repaint over or tear down a live device confirmation.
    if (!safeAccount) beginSignatureFlight(request);
    if (dappTxApproveBtn) {
      dappTxApproveBtn.disabled = true;
      dappTxApproveBtn.textContent = signingButtonLabel(walletIndex);
    }
    setDappTxCancelEnabled(false);

    if (safeAccount) {
      const hash = await sendViaSafeAccount(walletIndex, txParams, permissionKey, chainId);
      console.log('[WalletUI] dApp Safe transaction executed:', hash);
      resolve(hash);
      // The parked board lets a newer request take the screen meanwhile:
      // close only this request's own.
      if (dappTxPending === request) closeDappTx();
      return;
    }

    const tx = {
      to: txParams.to,
      value: txParams.value || '0',
      data: txParams.data,
      gasLimit: gasLimit || txParams.gas,
      chainId,
    };

    if (gasPrice) {
      if (gasPrice.type === 'eip1559') {
        tx.maxFeePerGas = gasPrice.maxFeePerGas;
        tx.maxPriorityFeePerGas = gasPrice.maxPriorityFeePerGas;
      } else {
        tx.gasPrice = gasPrice.gasPrice;
      }
    }

    // The user pressed Confirm on exactly this transaction: main signs it
    // once against this token. "Always allow" rides along and is recorded
    // by main from the confirmed transaction itself (security audit O-7).
    const authorization = await confirmSigning('dapp-send', walletIndex, tx);
    if (autoApprove && permissionKey && selector && txParams.to) {
      authorization.rememberAutoApprove = permissionKey;
    }
    const result = await window.wallet.dappSendTransaction(
      tx,
      walletIndex,
      buildDappTxContext(permissionKey, txParams),
      authorization
    );

    if (!result.success) {
      throw new Error(result.error || 'Transaction failed');
    }
    if (result.recorded === false) {
      console.warn('[WalletUI] dApp transaction broadcast but payment history did not record:', result.recordError);
    }

    if (result.autoApproveAdded) {
      console.log('[WalletUI] Transaction auto-approve added:', txParams.to, selector, 'chain', chainId);
    }

    console.log('[WalletUI] dApp transaction sent:', result.hash);
    resolve(result.hash);
    // Only tear down the screen if it is still showing *this* request.
    if (dappTxPending === request) {
      closeDappTx();
    }
  } catch (err) {
    if (err?.code === 4001) {
      // The user discarded the Safe transaction — that IS the rejection.
      // Answer this request, not whichever one holds the screen now.
      request.reject({ code: 4001, message: 'User rejected the request' });
      if (dappTxPending === request) closeDappTx();
      return;
    }
    console.error('[WalletUI] dApp transaction failed:', err);
    // A newer request took the screen while the Safe board was parked: this
    // one is no longer on screen to retry, so answer it with the failure.
    if (dappTxPending !== request) {
      request.reject(err);
      return;
    }
    showDappTxError(err.message || 'Transaction failed');
    if (dappTxApproveBtn) {
      dappTxApproveBtn.disabled = false;
      dappTxApproveBtn.textContent = 'Confirm';
    }
    setDappTxCancelEnabled(true);
    // The signing board may have replaced this screen — bring the
    // approval back so the error is actually visible.
    if (safeAccount) {
      walletState.identityView?.classList.add('hidden');
      dappTxScreen?.classList.remove('hidden');
    }
  } finally {
    request.signing = false;
    endSignatureFlight(request);
  }
}

/**
 * Enable/disable the two ways out of the approval screen (Reject, Back).
 * Both are disabled while a signature is in flight.
 */
function setDappTxCancelEnabled(enabled) {
  if (dappTxRejectBtn) dappTxRejectBtn.disabled = !enabled;
  if (dappTxBackBtn) dappTxBackBtn.disabled = !enabled;
}

/**
 * Route a dApp transaction through the Safe signing board: start the
 * pending SafeTx (free vault signatures collected silently), open the
 * board for the rest, and resolve with the execution hash once the
 * threshold is met and the executor broadcast lands. The user parking
 * the board keeps the dApp waiting (its transaction is still pending);
 * discarding rejects with EIP-1193 code 4001.
 */
async function sendViaSafeAccount(walletIndex, txParams, site, chainId) {
  const value = txParams.value ? BigInt(txParams.value).toString() : '0';
  const safeTx = { to: txParams.to, value, data: txParams.data || '0x' };
  const started = await window.wallet.safeSend(
    walletIndex,
    safeTx,
    buildSafeDappDisplay(txParams, value, site),
    // The app's chain, resolved by the provider — main refuses a chain the
    // Safe does not live on rather than executing the calldata elsewhere.
    chainId,
    await confirmSigning('safe-send', walletIndex, { tx: safeTx, chainId })
  );
  if (!started.success) {
    throw new Error(started.error || 'Transaction failed');
  }

  const execution = awaitSafeExecution(walletIndex, started.state.safeTxHash);
  openSafeSigningBoard(walletIndex, started.state);
  return execution;
}

/** Resolve with the exec-tx hash / reject 4001 on discard, by board events. */
function awaitSafeExecution(safeIndex, safeTxHash) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.removeEventListener('wallet:safe-executed', onExecuted);
      window.removeEventListener('wallet:safe-discarded', onDiscarded);
    };
    const onExecuted = (event) => {
      if (event.detail?.safeTxHash !== safeTxHash) return;
      cleanup();
      resolve(event.detail.hash);
    };
    const onDiscarded = (event) => {
      if (event.detail?.safeIndex !== safeIndex) return;
      cleanup();
      reject({ code: 4001, message: 'User rejected the request' });
    };
    window.addEventListener('wallet:safe-executed', onExecuted);
    window.addEventListener('wallet:safe-discarded', onDiscarded);
  });
}

/**
 * Presentation facts for the signing board / pending row. Native
 * transfers reuse the board's own amount/recipient formatting; token
 * transfers and arbitrary calldata carry a pre-composed `label` line.
 * The raw to/asset/amount still feed the payment-history row, and
 * `site` makes the board say who asked ("— requested by <site>").
 */
function buildSafeDappDisplay(txParams, value, site) {
  const decoded = decodeErc20Transfer(txParams.data);
  if (decoded) {
    return {
      site,
      asset: String(txParams.to).toLowerCase(),
      toAddress: decoded.toAddress,
      amount: decoded.amount,
      // unknown token decimals/symbol — don't pretend to format them
      label: `sending tokens to ${truncateAddress(decoded.toAddress)}`,
    };
  }
  if (!txParams.data || txParams.data === '0x') {
    return { site, asset: null, toAddress: txParams.to, amount: value };
  }
  return {
    site,
    asset: null,
    toAddress: txParams.to,
    amount: value,
    label: `a contract call to ${truncateAddress(txParams.to)}`,
  };
}

function rejectDappTx() {
  if (dappTxPending?.reject) {
    dappTxPending.reject({ code: 4001, message: 'User rejected the request' });
  }
}

/**
 * Withdraw the prompt when the document that asked for it is gone; see
 * dismissDappSign (#1622). A transaction already being signed or sent is
 * not recalled.
 */
export function dismissDappTx(webview) {
  if (!webview || !dappTxPending || dappTxPending.webview !== webview) return;
  if (dappTxPending.signing) return;
  rejectDappTx();
  if (isDappTxScreenShowing()) closeDappTx();
  else dappTxPending = null;
}

function isDappTxScreenShowing() {
  return Boolean(dappTxScreen) && !dappTxScreen.classList.contains('hidden');
}

function closeDappTx() {
  dappTxScreen?.classList.add('hidden');
  // A Safe flow may still be showing the signing board (in-flow, not a
  // modal) — restoring the identity view under it would double-render.
  if (!isSafeSigningBoardOpen()) {
    walletState.identityView?.classList.remove('hidden');
  }
  resetDappTxForm();
}

// See resetDappSignForm in dapp-sign.js.
function resetDappTxForm() {
  dappTxPending = null;
  hideDappTxError();
  if (dappTxPasswordInput) dappTxPasswordInput.value = '';
  if (dappTxAutoApproveCheckbox) dappTxAutoApproveCheckbox.checked = false;
  if (dappTxApproveBtn) {
    dappTxApproveBtn.disabled = false;
    dappTxApproveBtn.textContent = 'Confirm';
  }
  setDappTxCancelEnabled(true);
}

function showDappTxError(message) {
  if (dappTxError) {
    dappTxError.textContent = message;
    dappTxError.classList.remove('hidden');
  }
}

function hideDappTxError() {
  dappTxError?.classList.add('hidden');
}

/**
 * Extract the 4-byte function selector from transaction data.
 * Returns null for plain ETH transfers (no data or data < 4 bytes).
 * @param {string} data - Hex-encoded transaction data (0x prefixed)
 * @returns {string|null} e.g. "0xabcd1234" or null
 */
export function extractSelector(data) {
  if (!data || typeof data !== 'string') return null;
  const hex = data.startsWith('0x') ? data.slice(2) : data;
  if (hex.length < 8) return null;
  return '0x' + hex.slice(0, 8).toLowerCase();
}

export function decodeErc20Transfer(data) {
  if (!data || typeof data !== 'string') return null;
  const hex = data.toLowerCase();
  if (!hex.startsWith(ERC20_TRANSFER_SELECTOR) || hex.length < 138) return null;
  const recipientSlot = hex.slice(10, 74);
  const amountSlot = hex.slice(74, 138);
  if (!/^[0-9a-f]{64}$/.test(recipientSlot) || !/^[0-9a-f]{64}$/.test(amountSlot)) {
    return null;
  }
  return {
    toAddress: `0x${recipientSlot.slice(24)}`,
    amount: BigInt(`0x${amountSlot}`).toString(10),
  };
}

export function buildDappTxContext(origin, txParams = {}) {
  const decoded = decodeErc20Transfer(txParams.data);
  if (!decoded || !txParams.to) {
    return { origin };
  }
  return {
    origin,
    asset: String(txParams.to).toLowerCase(),
    toAddress: decoded.toAddress,
    amount: decoded.amount,
    metadata: { erc20Method: 'transfer' },
  };
}

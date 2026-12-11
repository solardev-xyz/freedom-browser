/**
 * Safe account status card — the blocking states of a Safe account as
 * first-class UI (research doc Part B, decision 2), shown under the
 * Send/Receive actions when the active account is a Safe:
 *   - ready:        activation fee quote + who pays + Activate button
 *   - needs-funds:  blocking "fund <executor> with ≥ X xDAI" card
 *   - no-executor:  none of the owners is a browser account that can pay
 *   - error:        the status check failed (no verified answer, RPC down…),
 *                   with a Try again button that runs it again
 *   - owner check:  a Ledger owner no device has matched yet (#1065), shown
 *                   above any of the above, deployed or not
 * (Pending SafeTxs live in the wallet-wide "unfinished transactions"
 * row — see safe-pending-list.js.) A deployed Safe with checked owners
 * shows no card. The Send button's
 * availability is owned by send.js; this module just triggers the
 * re-evaluation whenever the active account changes.
 *
 * Main's status is the identity core's (freedom-core design 0016, SAFE-3)
 * and carries `setup`, what the core's reads show of the Safe. Only a
 * deployed Safe whose setup is unchanged, every read verified, is taken as
 * active (marked in the snapshot, no card). Any other setup (changed, or a
 * read unverified, the code's included) leaves it unmarked, and the card
 * says why, with Try again. A Safe already marked is still checked, since
 * its owners can change elsewhere: only an unchanged setup keeps its card
 * away and Send available; anything else (a failed check too) shows why,
 * with Try again, and blocks Send (wallet-utils.js `setSafeSetupUnsettled`)
 * until a check finds it unchanged. The core judges the activation's fee
 * itself:
 * the approvals document asks it, or, with the document off, main's answer
 * carries the ID of the ask main holds (`feeAskId`), which the card's
 * confirmation returns, with no token; a fee above the threshold is
 * pressed twice (`feeAskAgain`).
 */

import { walletState } from './wallet-state.js';
import {
  escapeHtml,
  truncateAddress,
  formatRawTokenBalance,
  walletRecord,
  isSafeDeployed,
  setSafeSetupUnsettled,
  showInlineError,
} from './wallet-utils.js';
import { updateSendAvailability } from './send.js';
import { showVaultUnlock } from './vault-unlock.js';
import {
  FEE_CHECK,
  FEE_CHECK_NEEDS_CONFIRMATION,
  confirmOfferedFee,
  describeFeeCheck,
} from './fee-check.js';

/** The core's activation check that no verified source confirmed (design
 * 0016, Chain reads: `isDeployedOnChain`'s text). */
const ACTIVATION_UNVERIFIED =
  "Freedom couldn't verify on Gnosis whether this account is activated. " +
  'Try again, or add an RPC provider in Settings.';

/** The core's `safe_unverified` and `safe_changed` texts (design 0016). */
const SETUP_UNVERIFIED =
  "Freedom couldn't verify this account on Gnosis, so it won't sign. " +
  'Try again, or add an RPC provider in Settings.';
const SETUP_CHANGED = "This account was changed outside Freedom, so Freedom can't sign for it.";

/**
 * Why a Safe the core reports deployed isn't taken as active (design 0016,
 * API, `setup`): only an unchanged setup, every read verified, is. Null for
 * that, and for a Safe not deployed (its activation card shows instead).
 * For a Safe already `marked` deployed, anything but deployed with an
 * unchanged setup is unsettled. A status without `setup` is unsettled.
 */
function unsettledSetup(status, { marked = false } = {}) {
  if (!marked && status?.deployed !== true) return null;
  const setup = status?.setup;
  if (status?.deployed === true && setup?.state === 'unchanged') return null;
  if (setup?.state === 'changed') return SETUP_CHANGED;
  if (setup?.state === 'unverified' && setup.read === 'code') return ACTIVATION_UNVERIFIED;
  return SETUP_UNVERIFIED;
}

let card;
let refreshToken = 0;
let ownerWarning = '';

// Safes (by wallet index) whose activation was sent this session but that
// no verified source has confirmed yet (activateSafe's SAFE_UNVERIFIED
// carrying the deployment's hash). Until a status check reports the Safe
// deployed, its card offers a re-check, never Activate or a request for
// funds: an unverified "not deployed" read here is likely a lagging
// endpoint. Renderer-session only.
const sentUnverified = new Map(); // index -> message

const SAFE_UNVERIFIED = 'SAFE_UNVERIFIED';

/**
 * The Safe's Ledger owners no device has shown to hold their address
 * (#1065): records added before main read the address back from the
 * device, or ones the Ledger last connected didn't hold. New Safes refuse
 * them as owners; a Safe created before that still lists them.
 *
 * @returns {Array<Object>} the owner records, unchecked or mismatched
 */
export function uncheckedLedgerOwners(wallet, records = walletState.derivedWallets || []) {
  if (wallet?.type !== 'safe' || !Array.isArray(wallet.owners)) return [];
  return wallet.owners
    .map((ownerIndex) => records.find((record) => record.index === ownerIndex))
    .filter(
      (owner) => owner?.type === 'ledger' && owner.addressCheck && owner.addressCheck !== 'matched'
    );
}

/** The warning for those owners, or '' when there are none. */
export function ownerWarningHtml(owners) {
  if (!owners.length) return '';
  const named = owners
    .map(
      (owner) =>
        `"${escapeHtml(owner.name)}" (${
          owner.addressCheck === 'mismatched'
            ? 'not on the Ledger last connected'
            : 'not checked on its Ledger yet'
        })`
    )
    .join(', ');
  const one = owners.length === 1;
  return `
    <div class="safe-status-text safe-status-owner-warning">
      <strong>Check ${one ? 'this owner' : 'these owners'} before adding funds.</strong>
      No Ledger has confirmed ${one ? 'the address of' : 'the addresses of'} ${named}, so this
      account may not be under your control. Connect the Ledger that holds
      ${one ? 'it' : 'them'} and open Connect Hardware Wallet.
    </div>
  `;
}
// The status check in flight, if any: Try again starts no second one.
let statusCheck = null;

/**
 * Re-evaluate the card for the active account. Called whenever the
 * active account changes (wallet-selector) and after activation.
 */
export async function refreshSafeStatusCard() {
  await checkSafeStatus((marked) => {
    // A Safe marked deployed keeps no card while its setup is read again.
    if (marked) hideUnlessWarning();
    else render(`<div class="safe-status-text">Checking account status…</div>`);
  });
}

/**
 * The status check behind refreshSafeStatusCard and Try again.
 * `showChecking(marked)` paints the card while getSafeStatus runs
 * (`marked`: a Safe the snapshot says is deployed, read again).
 */
async function checkSafeStatus(showChecking) {
  card = document.getElementById('safe-status-card');
  if (!card) return;

  // Before any early return: a check still in flight for the account
  // shown before must not paint over this one's card.
  const token = ++refreshToken;
  updateSendAvailability();

  const wallet = walletRecord();
  if (wallet?.type !== 'safe') {
    card.classList.add('hidden');
    return;
  }

  ownerWarning = ownerWarningHtml(uncheckedLedgerOwners(wallet));

  // A Safe marked deployed has its setup read again all the same: an owner
  // change made elsewhere, or a read unverified, keeps the core from signing.
  const marked = isSafeDeployed(wallet);
  showChecking(marked);

  const check = window.wallet.getSafeStatus(wallet.index);
  statusCheck = check;
  let statusResult;
  try {
    statusResult = await check;
  } finally {
    if (statusCheck === check) statusCheck = null;
  }
  if (token !== refreshToken) return; // superseded by an account switch
  // A marked Safe the check didn't settle blocks Send as well.
  const unsettledMarked = (reason) => {
    if (!marked) return;
    setSafeSetupUnsettled(wallet.index, reason || SETUP_UNVERIFIED);
    updateSendAvailability();
  };
  if (!statusResult.success) {
    unsettledMarked(statusResult.error);
    if (statusResult.code === SAFE_UNVERIFIED && sentUnverified.has(wallet.index)) {
      renderSentUnverified(wallet.index);
    } else {
      renderStatusError(statusResult.error);
    }
    return;
  }
  const unsettled = unsettledSetup(statusResult.status, { marked });
  if (unsettled) {
    unsettledMarked(unsettled);
    renderStatusError(unsettled);
    return;
  }
  // Settled deployed (for a marked Safe, the only answer that gets here).
  if (statusResult.status.deployed) {
    setSafeSetupUnsettled(wallet.index, null);
    if (marked) updateSendAvailability();
  }

  // Main owns deployment truth (it self-heals the stored record from
  // chain state) — sync the renderer's record snapshot so capability
  // gates like the Send button don't act on a stale copy.
  if (statusResult.status.deployed && !wallet.deployed?.[statusResult.status.chainId]) {
    wallet.deployed = { ...wallet.deployed, [statusResult.status.chainId]: true };
    updateSendAvailability();
  }

  renderStatus(statusResult.status, wallet.index);
}

/**
 * A failed status check (#1112): its error, and Try again. Main's copy
 * for an unverified answer tells the user to try again.
 */
function renderStatusError(message) {
  render(`
    <div class="safe-status-text">${escapeHtml(message)}</div>
    <button type="button" class="safe-status-btn" id="safe-status-retry">Try again</button>
    <div class="unlock-error hidden" id="safe-status-error"></div>
  `);
  document.getElementById('safe-status-retry')?.addEventListener('click', retryStatusCheck);
}

/** Activation sent, not yet verified: a re-check, and no Activate. */
function renderSentUnverified(index) {
  render(`
    <div class="safe-status-text">${escapeHtml(sentUnverified.get(index))}</div>
    <button type="button" class="safe-status-btn" id="safe-status-retry">Check again</button>
    <div class="unlock-error hidden" id="safe-status-error"></div>
  `);
  document.getElementById('safe-status-retry')?.addEventListener('click', retryStatusCheck);
}

function retryStatusCheck() {
  if (statusCheck) return; // a check is already running
  return checkSafeStatus(() => {
    const button = document.getElementById('safe-status-retry');
    if (button) {
      button.disabled = true;
      button.textContent = 'Checking…';
    }
  });
}

function renderStatus(status, index) {
  if (status.deployed) {
    sentUnverified.delete(index);
    hideUnlessWarning();
    return;
  }

  // An activation already sent outranks every "not deployed" state below:
  // a lagging read can quote a redeploy the executor (having just paid
  // gas) can no longer cover, and asking for funds then would be wrong.
  if (sentUnverified.has(index)) {
    renderSentUnverified(index);
    return;
  }

  if (status.executorIndex === null) {
    render(`
      <div class="safe-status-text">
        This account can receive funds, but none of its owners is a
        browser account that could pay the activation fee.
      </div>
      <div class="unlock-error hidden" id="safe-status-error"></div>
    `);
    return;
  }

  const executorName =
    walletState.derivedWallets.find((wallet) => wallet.index === status.executorIndex)?.name ||
    'an owner account';

  if (status.needsFunds) {
    render(`
      <div class="safe-status-text">
        <strong>Receive-only.</strong> To activate on Gnosis, fund
        <code>${escapeHtml(truncateAddress(status.executorAddress))}</code>
        (${escapeHtml(executorName)}) with at least
        <strong>${formatRawTokenBalance(status.estimatedCost)} xDAI</strong>.
      </div>
      <button type="button" class="safe-status-btn" id="safe-status-refresh">I've added funds</button>
      <div class="unlock-error hidden" id="safe-status-error"></div>
    `);
    document
      .getElementById('safe-status-refresh')
      ?.addEventListener('click', refreshSafeStatusCard);
    return;
  }

  render(`
    <div class="safe-status-text">
      <strong>Receive-only until activated.</strong> One-time activation
      on Gnosis costs ≈ ${formatRawTokenBalance(status.estimatedCost)} xDAI,
      paid by ${escapeHtml(executorName)}.
    </div>
    <button type="button" class="safe-status-btn primary" id="safe-status-activate">Activate</button>
    <div class="unlock-error hidden" id="safe-status-error"></div>
  `);
  document
    .getElementById('safe-status-activate')
    ?.addEventListener('click', () => handleActivate());
}

/**
 * The executor's activation fee, stopped by the fee check (design 0005,
 * A): shown, and signed only once the user confirms it.
 */
function renderFeeAsk(walletIndex, ask) {
  const lines = describeFeeCheck(ask.feeCheck, 'xDAI');
  // The core's fee above the threshold, pressed once: asked again.
  if (ask.askAgain) lines.push(FEE_CHECK.askAgain.replace(/\.$/, ''));
  const confirm = ask.askAgain ? FEE_CHECK.sendAnyway : FEE_CHECK.confirmActivate;
  render(`
    <div class="safe-status-text">
      <strong>${escapeHtml(FEE_CHECK.confirmFee)}.</strong>
      ${lines.map((line) => `${escapeHtml(line)}.`).join(' ')}
    </div>
    <button type="button" class="safe-status-btn primary" id="safe-status-confirm-fee">${escapeHtml(confirm)}</button>
    <button type="button" class="safe-status-btn" id="safe-status-cancel-fee">Cancel</button>
    <div class="unlock-error hidden" id="safe-status-error"></div>
  `);
  document
    .getElementById('safe-status-confirm-fee')
    ?.addEventListener('click', () => confirmActivationFee(walletIndex, ask));
  document
    .getElementById('safe-status-cancel-fee')
    ?.addEventListener('click', () => refreshSafeStatusCard());
}

async function confirmActivationFee(walletIndex, ask) {
  // Another account since the fee was shown: its card is shown instead.
  if (walletRecord()?.index !== walletIndex) return refreshSafeStatusCard();
  const button = document.getElementById('safe-status-confirm-fee');
  if (button) {
    button.disabled = true;
    button.textContent = 'Activating…';
  }
  // The core's fee: the ID of the ask main holds goes back, and main checks
  // it before the core sends the transaction it offered.
  let confirmed;
  try {
    confirmed = await confirmOfferedFee(ask);
  } catch (err) {
    await refreshSafeStatusCard();
    showInlineError(document.getElementById('safe-status-error'), err?.message);
    return;
  }
  return handleActivate(confirmed);
}

/**
 * `options`: `{ feeAskId }`, the ask whose fee the card confirmed
 * (confirmActivationFee).
 */
async function handleActivate(options) {
  const wallet = walletRecord();
  if (!wallet) return;

  const button = document.getElementById('safe-status-activate');
  if (button) {
    button.disabled = true;
    button.textContent = 'Activating…';
  }

  const result = await (options
    ? window.wallet.activateSafe(wallet.index, options)
    : window.wallet.activateSafe(wallet.index));

  // The core's fee, with the approvals document off: the card confirms it,
  // nothing signed yet.
  if (
    !result.success &&
    result.code === FEE_CHECK_NEEDS_CONFIRMATION &&
    typeof result.feeAskId === 'string'
  ) {
    renderFeeAsk(wallet.index, {
      feeCheck: result.feeCheck,
      feeAskId: result.feeAskId,
      askAgain: result.feeAskAgain === true,
    });
    return;
  }

  // Deployment is signed by the executor's vault key: a locked vault is
  // a step in the flow, not a failure — walk the user through the
  // standard unlock and retry.
  if (!result.success && result.code === 'VAULT_LOCKED') {
    try {
      await showVaultUnlock('Activate your multi-owner account');
      return handleActivate();
    } catch {
      // user cancelled — fall through to the re-rendered card
    }
  }

  // Sent but unverified: remember it, so neither this card nor a later
  // refresh offers Activate again, and show the activation's own message
  // rather than whatever the next status read says.
  if (!result.success && result.code === SAFE_UNVERIFIED && result.hash) {
    console.error('[SafeStatus] Activation unverified:', result.error);
    sentUnverified.set(wallet.index, result.error);
    if (walletRecord()?.index === wallet.index) {
      refreshToken++; // drop any in-flight status read for this card
      card = document.getElementById('safe-status-card');
      if (card) renderSentUnverified(wallet.index);
    }
    return;
  }

  await refreshSafeStatusCard(); // re-render first, then surface errors on it
  // Every card state of a not-deployed Safe has the error slot. An account
  // switch meanwhile shows another account's card: this error isn't its.
  if (!result.success && result.code !== 'VAULT_LOCKED' && walletRecord()?.index === wallet.index) {
    console.error('[SafeStatus] Activation failed:', result.error);
    // NEEDS_FUNDS that re-rendered as the fund card already says it; any
    // other error (RPC down, a reverted send …), or NEEDS_FUNDS landing on
    // a card that doesn't ask for funds, must be said out loud.
    const fundCardShown = Boolean(document.getElementById('safe-status-refresh'));
    if (!(result.code === 'SAFE_NEEDS_FUNDS' && fundCardShown)) {
      showInlineError(document.getElementById('safe-status-error'), result.error);
    }
  }
}

function render(html) {
  card.innerHTML = ownerWarning + html;
  card.classList.remove('hidden');
}

/** A Safe with nothing to activate still shows the owner warning. */
function hideUnlessWarning() {
  if (ownerWarning) {
    render('');
  } else {
    card.classList.add('hidden');
  }
}

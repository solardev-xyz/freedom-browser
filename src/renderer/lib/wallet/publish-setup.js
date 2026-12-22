/**
 * Publish Setup Module
 *
 * The sidebar screen that takes a profile from "cannot publish" to "can
 * publish" in one payment: pick a storage plan, send the quoted xDAI to the
 * Swarm node (from the Freedom wallet, or from any wallet by QR), and the node
 * swaps it, buys the storage and funds its chequebook. Extensions and deposit
 * top-ups started from the storage screen run through the same pay step.
 *
 * The state lives in the main process (src/main/swarm/publish-setup-service.js):
 * readiness, the armed operation and its quotes. This module renders it and
 * forwards the user's choices, so closing the screen drops nothing; the
 * purchase goes through as soon as the payment arrives.
 */

import { walletState, registerScreenHider } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { openSend } from './send.js';
import { generateThemedQr } from './receive.js';
import { openStampManager } from './stamp-manager.js';
import { GNOSIS_CHAIN_ID, XDAI_TOKEN_KEY } from './funding-actions.js';
import { swapHeld, describeOpenPayments } from './swap-check.js';
import { managedOutside, MANAGED_OUTSIDE_STORAGE } from './managed-node.js';
import {
  buildFundUrl,
  buildPaymentUri,
  describeDone,
  describeExecuting,
  describeOperationTarget,
  describeOperationTitle,
  describePlan,
  describeSize,
} from './swarm-readiness.js';
import { createTab, openOrFocusInternalPage } from '../tabs.js';
import { isVisible as isSidebarVisible } from '../sidebar.js';

// DOM references
let screen;
let titleEl;
let backBtn;
let originNote;
let originText;
let errorNote;
let sendsNote;
let sendsText;
let historyBtn;
let nodeView;
let nodeText;
let nodeActionBtn;
let viewStorageBtn;
let plansView;
let plansWarning;
let plansWarningText;
let planList;
let plansError;
let customForm;
let customSize;
let customDays;
let customDaysError;
let customChoice;
let customLabel;
let customDesc;
let customError;
let readyView;
let readyText;
let manageBtn;
let buyMoreBtn;
let payView;
let payLabel;
let payAmount;
let payBalance;
let payDeposit;
let payDepositText;
let payWalletBtn;
let payWalletError;
let payQr;
let payAddress;
let payCopyBtn;
let fundLinkBtn;
let payStatus;
let payCancelBtn;
let executingView;
let executingTitle;
let executingText;
let executingCancelBtn;
let doneView;
let doneText;
let doneManageBtn;
let doneCloseBtn;
let failedView;
let failedUncertain;
let failedUncertainText;
let failedText;
let failedRetryBtn;
let failedCancelBtn;

let isOpen = false;
let setupState = null;
// The user asked for the plan list although the node can already publish.
let showPlans = false;
let plans = null;
let plansLoading = false;
let plansRequestId = 0;
// When the plan prices were last fetched; a failed fetch is retried on a
// later render once this is PLANS_RETRY_MS old.
let plansLoadedAt = 0;
const PLANS_RETRY_MS = 10_000;
// The custom size and duration (#1257): the price of the last choice priced
// (`{ depth, days, quote, error }`), whether one is on its way, and which
// request is current. A typed number of days is priced once typing pauses.
let customQuote = null;
let customLoading = false;
let customRequestId = 0;
let customTimer = null;
// The depths the size picker was last filled with.
let customSizesKey = null;
const CUSTOM_QUOTE_DELAY_MS = 400;
const CUSTOM_DEFAULT_DEPTH = 20;
const CUSTOM_DEFAULT_DAYS = '30';
// Why the last purchase, extension or top-up could not start (arm refused),
// shown above whichever view is up until the user does something else.
let startError = null;
// The id of a finished (done/failed) operation this screen has shown. Leaving
// the screen dismisses it, so a later visit starts from readiness instead of
// a stale result.
let shownFinishedOpId = null;
// The site whose publish request brought the user here, and the provider's
// 4900 reason for refusing it.
let requestOrigin = null;
let requestReason = null;
// The finished (done/failed) operation this window has left. The main process
// keeps it while another window still shows it, so this window hides it
// itself rather than open on it again.
let dismissedOpId = null;
// The payment the Send screen we opened for the pay step was prefilled with
// ({ to, wei }), while that screen is up.
let renderedQrUri = null;

export function initPublishSetup() {
  screen = document.getElementById('sidebar-publish-setup');
  titleEl = document.getElementById('publish-setup-title');
  backBtn = document.getElementById('publish-setup-back');
  originNote = document.getElementById('publish-setup-origin');
  originText = document.getElementById('publish-setup-origin-text');
  errorNote = document.getElementById('publish-setup-error');
  sendsNote = document.getElementById('publish-setup-sends');
  sendsText = document.getElementById('publish-setup-sends-text');
  historyBtn = document.getElementById('publish-setup-history');
  historyBtn?.addEventListener('click', () => openOrFocusInternalPage('payments'));
  nodeView = document.getElementById('publish-setup-node');
  nodeText = document.getElementById('publish-setup-node-text');
  nodeActionBtn = document.getElementById('publish-setup-node-action');
  viewStorageBtn = document.getElementById('publish-setup-view-storage');
  plansView = document.getElementById('publish-setup-plans');
  plansWarning = document.getElementById('publish-setup-plans-warning');
  plansWarningText = document.getElementById('publish-setup-plans-warning-text');
  planList = document.getElementById('publish-plan-list');
  plansError = document.getElementById('publish-plans-error');
  customForm = document.getElementById('publish-custom');
  customSize = document.getElementById('publish-custom-size');
  customDays = document.getElementById('publish-custom-days');
  customDaysError = document.getElementById('publish-custom-days-error');
  customChoice = document.getElementById('publish-custom-choice');
  customLabel = document.getElementById('publish-custom-label');
  customDesc = document.getElementById('publish-custom-desc');
  customError = document.getElementById('publish-custom-error');
  readyView = document.getElementById('publish-setup-ready');
  readyText = document.getElementById('publish-setup-ready-text');
  manageBtn = document.getElementById('publish-setup-manage');
  buyMoreBtn = document.getElementById('publish-setup-buy-more');
  payView = document.getElementById('publish-setup-pay');
  payLabel = document.getElementById('publish-pay-label');
  payAmount = document.getElementById('publish-pay-amount');
  payBalance = document.getElementById('publish-pay-balance');
  payDeposit = document.getElementById('publish-pay-deposit');
  payDepositText = document.getElementById('publish-pay-deposit-text');
  payWalletBtn = document.getElementById('publish-pay-wallet');
  payWalletError = document.getElementById('publish-pay-wallet-error');
  payQr = document.getElementById('publish-pay-qr');
  payAddress = document.getElementById('publish-pay-address');
  payCopyBtn = document.getElementById('publish-pay-copy');
  fundLinkBtn = document.getElementById('publish-pay-fund-link');
  payStatus = document.getElementById('publish-pay-status');
  payCancelBtn = document.getElementById('publish-pay-cancel');
  executingView = document.getElementById('publish-setup-executing');
  executingTitle = document.getElementById('publish-executing-title');
  executingText = document.getElementById('publish-executing-text');
  executingCancelBtn = document.getElementById('publish-executing-cancel');
  doneView = document.getElementById('publish-setup-done');
  doneText = document.getElementById('publish-done-text');
  doneManageBtn = document.getElementById('publish-done-manage');
  doneCloseBtn = document.getElementById('publish-done-close');
  failedView = document.getElementById('publish-setup-failed');
  failedUncertain = document.getElementById('publish-failed-uncertain');
  failedUncertainText = document.getElementById('publish-failed-uncertain-text');
  failedText = document.getElementById('publish-failed-text');
  failedRetryBtn = document.getElementById('publish-failed-retry');
  failedCancelBtn = document.getElementById('publish-failed-cancel');

  registerScreenHider(() => closePublishSetup());

  backBtn?.addEventListener('click', () => closePublishSetup());
  manageBtn?.addEventListener('click', () => openStorage());
  viewStorageBtn?.addEventListener('click', () => openStorage());
  buyMoreBtn?.addEventListener('click', () => {
    showPlans = true;
    startError = null;
    render();
  });
  customForm?.addEventListener('toggle', () => {
    if (customForm.open) scheduleCustomQuote(0);
  });
  customSize?.addEventListener('change', () => scheduleCustomQuote(0));
  customDays?.addEventListener('input', () => scheduleCustomQuote(CUSTOM_QUOTE_DELAY_MS));
  customChoice?.addEventListener('click', () => {
    const choice = readCustomChoice();
    if (!isPricedChoice(choice)) return;
    armOperation({ kind: 'buy', depth: choice.depth, days: choice.days });
  });
  payWalletBtn?.addEventListener('click', () => payFromWallet());
  payCopyBtn?.addEventListener('click', () => copyPaymentAddress());
  fundLinkBtn?.addEventListener('click', () => openFundLink());
  payCancelBtn?.addEventListener('click', () => cancelOperation());
  // While the approvals panel asks, from any window: by the operation's id,
  // so a newer purchase armed meanwhile is never the one cancelled.
  executingCancelBtn?.addEventListener('click', () => cancelOperation(visibleOperation(setupState)?.id ?? null));
  doneManageBtn?.addEventListener('click', () => {
    void dismissOperation();
    openStorage();
  });
  doneCloseBtn?.addEventListener('click', () => {
    void dismissOperation();
    closePublishSetup();
  });
  // A failure that may still have landed on chain puts checking the storage
  // first: retrying at once could pay for a second batch.
  failedRetryBtn?.addEventListener('click', () => {
    // A swap that may still be pending is checked on the node wallet's
    // balances, on the Nodes card under this screen, opened to them. Main
    // keeps the swap (payments): the deposit and Storage screens list it,
    // whatever happens to this result.
    // The click does what the button says: the action decided when it was
    // drawn (a hold can end between the two).
    if (failedPrimary === 'wallet') {
      closePublishSetup();
      void import('./node-status.js').then((module) => module.revealSwarmWallet());
      return;
    }
    if (failedPrimary === 'check') {
      // A top-up is checked on the chequebook's deposit; a purchase or an
      // extension on the batch list.
      const deposit = setupState?.operation?.request?.kind === 'deposit';
      void dismissOperation();
      if (deposit) {
        // One screen at a time: this one closes before the deposit opens.
        closePublishSetup();
        void import('./chequebook-deposit.js').then((module) => module.openChequebookDeposit());
      } else {
        openStorage();
      }
    } else {
      retryOperation();
    }
  });
  failedCancelBtn?.addEventListener('click', () => {
    // Beside a check first, the second button tries again (as drawn); after
    // an open payment stopped it, with the user's word that they checked.
    const op = setupState?.operation;
    if (reviewing) retryOperation({ acknowledged: blockedIds });
    else if (checkFirst(op)) retryOperation();
    else cancelOperation();
  });
  nodeActionBtn?.addEventListener('click', () => restartNode());

  window.publishSetup?.onState((state) => {
    setupState = state;
    if (isOpen) {
      render();
      void refreshSends();
    }
  });

  // A payment's row changed in History (a send, its receipt, a phone's
  // check, a Send again, a Safe's execution): the purchase's list follows.
  window.addEventListener('payments:tx-recorded', () => {
    if (isOpen) void refreshSends();
  });
}

// ============================================
// The purchase's payments, from History
// ============================================

// The Sends the pay step filled in carry the purchase's tag into History
// (send.js `purpose`), which follows each like any other payment: a phone's
// check, a Send again, a Safe's execution. Setup follows none itself; it
// lists what History says of them (#1571).
let sends = { tag: null, list: [] };
let sendsRead = 0;

const SEND_STATUS_TEXT = {
  pending: 'waiting for confirmation',
  unverified: 'waiting for confirmation',
  confirmed: 'confirmed',
  settled: 'confirmed',
  failed: 'failed on Gnosis Chain, so it sent nothing',
  dropped: 'never sent: another transaction took its place',
  'wrong-transaction': 'not this payment: your phone sent another transaction',
};
// Not settled either way: another payment could pay twice.
const UNSETTLED_SENDS = new Set(['pending', 'unverified', 'unknown', 'unconfirmed', 'taken', 'no-receipt']);

/** Read the purchase on screen's payments from History. */
async function refreshSends() {
  const tag = visibleOperation(setupState)?.tag ?? null;
  const read = ++sendsRead;
  if (!tag) {
    sends = { tag: null, list: [] };
    renderSends();
    return;
  }
  let answer;
  try {
    answer = await window.payments?.getRecent({ chainId: GNOSIS_CHAIN_ID, limit: 200 });
  } catch {
    answer = null;
  }
  if (read !== sendsRead) return;
  const rows = answer?.success && Array.isArray(answer.payments) ? answer.payments : [];
  sends = {
    tag,
    list: rows
      .filter((row) => row?.metadata?.swarmPurchase === tag && typeof row.txHash === 'string')
      .map((row) => ({ hash: row.txHash, status: row.status }))
      .reverse(),
  };
  renderSends();
}

/** What History says of the purchase on screen's payments, or ''. */
export function describeSends(list, { short = false } = {}) {
  if (!list.length) return '';
  const each = list.map((send) => `${send.hash.slice(0, 10)}…${send.hash.slice(-4)}, ${SEND_STATUS_TEXT[send.status] || "couldn't be confirmed"}`);
  const head = list.length === 1 ? 'The payment you sent for this purchase' : 'Payments you sent for this purchase';
  const warn = short && list.some((send) => UNSETTLED_SENDS.has(send.status)) ? ' Check these in History before sending again.' : '';
  return `${head}: ${each.join('; ')}.${warn}`;
}

function renderSends() {
  const op = visibleOperation(setupState);
  const list = op?.tag && sends.tag === op.tag ? sends.list : [];
  // Asking for xDAI again: what was sent already, and to check it first.
  const short = Boolean(payableQuote(op));
  const text = describeSends(list, { short });
  if (sendsText) sendsText.textContent = text;
  show(sendsNote, Boolean(text) && isOpen);
}

/**
 * Open the setup screen. `origin` names a site whose publish request failed
 * for a setup reason (the swarm provider routes it here) and `reason` is that
 * refusal's 4900 reason; `error` says why a purchase the opener tried to start
 * was refused (the storage and deposit screens arm before they hand over).
 * `plans` opens on the plan list even when the node can already publish: the
 * storage screen's Buy button, whose user has chosen to buy, would otherwise
 * land on "Ready to publish" and its own way back to that screen.
 */
export async function openPublishSetup({
  origin = null,
  error = null,
  reason = null,
  plans: openOnPlans = false,
} = {}) {
  if (refuseSubscreenWhileInFlight('Publish setup screen')) return;

  walletState.identityView?.classList.add('hidden');
  screen?.classList.remove('hidden');
  isOpen = true;
  requestOrigin = typeof origin === 'string' && origin ? origin : null;
  requestReason = requestOrigin && typeof reason === 'string' ? reason : null;
  showPlans = openOnPlans === true;
  plans = null;
  plansLoadedAt = 0;
  resetCustom();
  renderedQrUri = null;
  startError = typeof error === 'string' && error ? error : null;
  shownFinishedOpId = null;
  show(payWalletError, false);
  void window.publishSetup?.watch('publish-setup', true);

  render();
  try {
    setupState = (await window.publishSetup?.getState()) || setupState;
  } catch (err) {
    console.error('[PublishSetup] Failed to read setup state:', err);
  }
  if (isOpen) {
    render();
    await refreshSends();
  }
}

/**
 * An uncertain result whose swap main still holds for the node's wallet: it
 * is checked on the node wallet's balances. Past the hold it is checked like
 * any other uncertain result.
 */
// What the failed view's primary button does, as last drawn: 'retry',
// 'check' (the deposit or the storage) or 'wallet'.
let failedPrimary = null;
// The open payments a blocked result listed, as drawn: its "I checked,
// continue anyway" acknowledges these ids.
let blockedIds = [];
// Payments a refused retry named (main's arm answer `open`), by id, for the
// operation on screen: the result enters review with them, listed beside
// its own (each as main's payments show it now, so one confirmed or past
// its day since leaves), and acknowledged with them on the next click.
let refusedOpen = { opId: null, ids: [] };
// Whether the result on screen is in review (open payments listed, "I
// checked, continue anyway"), as drawn: the click does what was drawn.
let reviewing = false;

// A failure to check before trying again: its own outcome is unknown, or an
// open payment the user didn't say they checked stopped it (#1571).
function checkFirst(op) {
  return op?.uncertain === true || op?.blocked === true;
}

function walletCheck(state) {
  const op = state?.operation;
  return op?.phase === 'failed' && checkFirst(op) && op.check === 'wallet' && swapHeld(state);
}

export function closePublishSetup() {
  if (isOpen) void window.publishSetup?.watch('publish-setup', false);
  // A result the user has seen is over once they leave it: dismiss it, or
  // the next visit (Buy More Storage, a site's request) opens on it. Only for
  // this window: main keeps it while another window's screen shows it.
  const op = visibleOperation(setupState);
  if (
    isOpen &&
    op &&
    op.id === shownFinishedOpId &&
    (op.phase === 'done' || op.phase === 'failed')
  ) {
    void dismissOperation();
  }
  shownFinishedOpId = null;
  startError = null;
  clearTimeout(customTimer);
  customRequestId++;
  isOpen = false;
  requestOrigin = null;
  requestReason = null;
  screen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
}

// ============================================
// Rendering
// ============================================

function show(el, visible) {
  el?.classList.toggle('hidden', !visible);
}

// The operation this window shows: a finished one it has left is gone here
// even while main still holds it for another window.
function visibleOperation(state) {
  const op = state?.operation;
  if (!op) return null;
  if (op.id === dismissedOpId && (op.phase === 'done' || op.phase === 'failed')) return null;
  return op;
}

// A site's write found no batch with room for it while the node can publish:
// the storage exists, it is just too small or full for that upload.
function isRoomShortfall(state) {
  return (
    Boolean(requestOrigin) &&
    requestReason === 'no-usable-stamps' &&
    state?.readiness?.key === 'ready' &&
    !visibleOperation(state)
  );
}

function currentView(state) {
  const op = visibleOperation(state);
  if (op) {
    // Asking the approvals panel (main's): nothing to pay here; Cancel withdraws the ask.
    if (op.phase === 'approving' || op.phase === 'executing' || op.phase === 'confirming')
      return 'executing';
    if (op.phase === 'done') return 'done';
    if (op.phase === 'failed') return 'failed';
    return 'pay';
  }
  const key = state?.readiness?.key;
  if (!state || key === 'checking') return 'node';
  if (!state.canBuy) return 'node';
  // Storage that exists but is still reaching the network needs no purchase.
  if ((key === 'ready' || key === 'storage-pending') && !showPlans) return 'ready';
  // "Buy More Storage" from either. On a node without Ant's `propagating`
  // flag, a batch still "reaching the network" can be one the peers never
  // accept, so a new plan stays one click away.
  if (key === 'ready' || key === 'storage-pending' || key === 'needs-storage') return 'plans';
  return 'node';
}

/**
 * A refused Try Again is over once what it was refused on is: the failed
 * result it was refused for is gone or changed (verified done since, say),
 * or each payment it named is confirmed or past its day. The refusal goes
 * before any view is drawn, so it never stands above a result it no longer
 * speaks for.
 */
function clearSpentRefusal(state, op) {
  if (refusedOpen.opId === null) return;
  const sameResult = op?.id === refusedOpen.opId && op.phase === 'failed';
  if (sameResult && (refusedOpen.ids.length === 0 || refusedNow(state).length > 0)) return;
  refusedOpen = { opId: null, ids: [] };
  startError = null;
}

function render() {
  if (!isOpen) return;
  const state = setupState;
  clearSpentRefusal(state, visibleOperation(state));
  const view = currentView(state);
  const op = visibleOperation(state);
  const roomShortfall = isRoomShortfall(state);

  if (titleEl) titleEl.textContent = describeOperationTitle(op);

  if ((view === 'done' || view === 'failed') && op?.id != null) shownFinishedOpId = op.id;

  show(originNote, Boolean(requestOrigin) && view !== 'done');
  renderSends();
  show(errorNote, Boolean(startError));
  if (errorNote) errorNote.textContent = startError || '';
  if (originText && requestOrigin) {
    originText.textContent = roomShortfall
      ? `${requestOrigin} tried to publish more than your storage has room for.`
      : `${requestOrigin} wants to publish on Swarm. Set up publishing to let it.`;
  }

  show(nodeView, view === 'node');
  show(plansView, view === 'plans');
  show(readyView, view === 'ready');
  show(payView, view === 'pay');
  show(executingView, view === 'executing');
  show(doneView, view === 'done');
  show(failedView, view === 'failed');

  if (view === 'node') renderNode(state);
  if (view === 'plans') renderPlans();
  // Ant's search for storage this wallet already owns stopped finishing
  // (a scan that keeps failing): the plans show, with why to look first.
  const stalled = view === 'plans' && state.readiness?.scanStalled === true;
  show(plansWarning, stalled);
  if (plansWarningText) plansWarningText.textContent = stalled ? state.readiness.message : '';
  if (view === 'ready' && readyText) {
    readyText.textContent = roomShortfall
      ? 'None of your storage batches has room for that upload. Make one bigger under Manage Storage, or buy more storage.'
      : state.readiness.message;
  }
  if (view === 'pay') renderPay(state, op);
  if (view === 'executing') {
    const copy = describeExecuting(op);
    if (executingTitle) executingTitle.textContent = copy.title;
    if (executingText) executingText.textContent = copy.text;
  }
  // One sidebar (#1561): in the window that chose it, the panel covers this
  // screen and its own Reject cancels the purchase. Cancel serves where the
  // panel isn't over it: another window, a lost panel, a sidebar out of view.
  show(executingCancelBtn, view === 'executing' && op?.phase === 'approving');
  if (view === 'done' && doneText) doneText.textContent = describeDone(op);
  if (view === 'failed') {
    // In review: stopped by open payments (main's live list), or a Try Again
    // main refused on some (those of them still open now). Each listed, and
    // "I checked, continue anyway" acknowledges exactly the ids drawn.
    const refused = refusedOpen.opId === op.id ? refusedNow(state) : [];
    const blockedBy = mergePayments(op.blocked === true && Array.isArray(op.open) ? op.open : [], refused);
    reviewing = blockedBy.length > 0;
    blockedIds = blockedBy.map((payment) => payment.id);
    const uncertain = checkFirst(op) || reviewing;
    const message = op.error || 'The purchase failed.';
    const listed = describeOpenPayments(blockedBy);
    show(failedUncertain, uncertain);
    show(failedText, !uncertain);
    if (failedUncertainText) failedUncertainText.textContent = listed ? `${message} ${listed}` : message;
    if (failedText) failedText.textContent = message;
    if (failedRetryBtn) {
      // The label and the click go by the same decision (failedPrimary).
      failedPrimary = !uncertain ? 'retry' : walletCheck(state) ? 'wallet' : 'check';
      failedRetryBtn.textContent = !uncertain
        ? 'Try Again'
        : failedPrimary === 'wallet'
          ? 'Check Node Wallet'
          : op.request?.kind === 'deposit'
            ? 'Check Deposit'
            : 'Check Storage';
    }
    if (failedCancelBtn) {
      failedCancelBtn.textContent = reviewing ? 'I checked, continue anyway' : uncertain ? 'Try Again' : 'Cancel';
    }
  }
}

function renderNode(state) {
  if (!state) {
    if (nodeText) nodeText.textContent = 'Checking the Swarm node…';
    show(nodeActionBtn, false);
    show(viewStorageBtn, false);
    return;
  }
  const readiness = state.readiness || {};
  let message = readiness.message || 'Checking the Swarm node…';
  // Its storage stays one click away, to look at: nothing is bought there.
  show(viewStorageBtn, managedOutside(state) && state.node?.status === 'running');
  if (managedOutside(state)) {
    message = MANAGED_OUTSIDE_STORAGE;
  } else if (state.account?.storage === 'missing' && readiness.key !== 'ready') {
    message = 'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant.';
  } else if (state.account?.storage === 'no-chain') {
    message =
      'The Swarm node has no Gnosis Chain connection for transactions, so it cannot buy storage.';
  }
  if (state.restart?.inProgress) message = 'Restarting the Swarm node…';
  else if (state.restart?.error) message = `${message} Restart failed: ${state.restart.error}`;
  if (nodeText) nodeText.textContent = message;

  const key = readiness.key;
  const offerRestart =
    state.canRestart &&
    !state.restart?.inProgress &&
    (key === 'stopped' || key === 'error' || key === 'unreachable' || readiness.slow === true);
  show(nodeActionBtn, offerRestart);
  if (nodeActionBtn) nodeActionBtn.textContent = key === 'stopped' ? 'Start Node' : 'Restart Node';
}

function renderPlans() {
  const failed = Boolean(plans?.some((p) => p.error));
  const stale = failed && Date.now() - plansLoadedAt >= PLANS_RETRY_MS;
  if ((!plans || stale) && !plansLoading) void loadPlans();
  if (!planList) return;

  const byId = new Map((plans || []).map((p) => [p.id, p]));
  const list = setupState?.plans || [];
  planList.innerHTML = '';
  list.forEach((plan) => {
    const quoted = byId.get(plan.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stamp-preset-btn';
    btn.disabled = !quoted?.quote;

    const label = document.createElement('span');
    label.className = 'stamp-preset-label';
    if (quoted?.quote) label.textContent = `${plan.title} · ${quoted.quote.price.display} xDAI`;
    else label.textContent = plansLoading || !plans ? `${plan.title} · …` : plan.title;

    const desc = document.createElement('span');
    desc.className = 'stamp-preset-desc';
    desc.textContent = describePlan(plan);

    btn.append(label, desc);
    btn.addEventListener('click', () => armOperation({ kind: 'buy', planId: plan.id }));
    planList.appendChild(btn);
  });

  const firstError = (plans || []).find((p) => p.error)?.error;
  const errorText = plansLoading ? '' : firstError || '';
  show(plansError, Boolean(errorText));
  if (plansError) plansError.textContent = errorText;
  renderCustom();
}

// ============================================
// Custom size and duration (#1257)
// ============================================

// What the custom fields say now: `depth` is null until the size picker
// holds one of the sizes main offers (it is empty before a state with
// sizes arrives), `days` is null while the field is empty or not a whole
// number of days in range, and `error` says why once the user has typed
// something.
function readCustomChoice() {
  const maxDays = setupState?.maxDays || 3650;
  const picked = Number(customSize?.value);
  const depth = (setupState?.sizes || []).some((size) => size.depth === picked) ? picked : null;
  const text = customDays?.value.trim() || '';
  const days = /^\d+$/.test(text) ? Number(text) : null;
  if (days === null || days < 1 || days > maxDays) {
    return {
      depth,
      days: null,
      error: text ? `Enter a whole number of days from 1 to ${maxDays}.` : null,
    };
  }
  return { depth, days, error: null };
}

function isCompleteChoice(choice) {
  return Boolean(choice.depth && choice.days);
}

function isPricedChoice(choice) {
  return Boolean(
    isCompleteChoice(choice) &&
    customQuote?.quote &&
    customQuote.depth === choice.depth &&
    customQuote.days === choice.days
  );
}

function resetCustom() {
  clearTimeout(customTimer);
  customRequestId++;
  customQuote = null;
  customLoading = false;
  if (customForm) customForm.open = false;
  if (customDays) customDays.value = CUSTOM_DEFAULT_DAYS;
  if (customSize && customSizesKey !== null) customSize.value = String(CUSTOM_DEFAULT_DEPTH);
}

// A changed field drops the price shown for the old choice and, once the
// choice is complete, asks for the new one after `delay`.
function scheduleCustomQuote(delay) {
  requestCustomQuote(readCustomChoice(), delay);
  render();
}

function requestCustomQuote(choice, delay) {
  clearTimeout(customTimer);
  customRequestId++;
  customQuote = null;
  customLoading = isCompleteChoice(choice);
  if (customLoading) customTimer = setTimeout(() => loadCustomQuote(choice), delay);
}

// Whether a render should ask for a price no field edit asked for: the
// details are open on a complete choice with no price for it, because the
// sizes arrived after they were opened, or because the last price failed
// and is PLANS_RETRY_MS old (the node may have finished starting since),
// the same retry the plan list gets.
function customQuoteDue(choice) {
  if (!customForm?.open || customLoading || !isCompleteChoice(choice)) return false;
  if (!customQuote || customQuote.depth !== choice.depth || customQuote.days !== choice.days) {
    return true;
  }
  return Boolean(customQuote.error) && Date.now() - customQuote.at >= PLANS_RETRY_MS;
}

async function loadCustomQuote(choice) {
  const requestId = ++customRequestId;
  let priced;
  try {
    const result = await window.publishSetup?.quote({
      kind: 'buy',
      depth: choice.depth,
      days: choice.days,
    });
    priced = {
      quote: result?.quote || null,
      error: result?.quote ? null : result?.error || 'Could not get a price from the Swarm node.',
    };
  } catch (err) {
    priced = { quote: null, error: err.message || 'Could not get a price from the Swarm node.' };
  }
  if (requestId !== customRequestId) return;
  customQuote = { depth: choice.depth, days: choice.days, at: Date.now(), ...priced };
  customLoading = false;
  render();
}

function fillCustomSizes() {
  const sizes = setupState?.sizes || [];
  const key = sizes.map((size) => size.depth).join(',');
  if (!customSize || key === customSizesKey) return;
  // An empty picker (no sizes yet) held no choice of the user's to keep.
  const selected = customSizesKey ? customSize.value : String(CUSTOM_DEFAULT_DEPTH);
  customSize.innerHTML = '';
  sizes.forEach((size) => {
    const option = document.createElement('option');
    option.value = String(size.depth);
    option.textContent = describeSize(size);
    customSize.appendChild(option);
  });
  customSizesKey = key;
  if (sizes.some((size) => String(size.depth) === selected)) customSize.value = selected;
}

function renderCustom() {
  fillCustomSizes();
  const choice = readCustomChoice();
  if (customQuoteDue(choice)) requestCustomQuote(choice, 0);
  const size = (setupState?.sizes || []).find((s) => s.depth === choice.depth);
  const priced = isPricedChoice(choice) ? customQuote : null;

  if (customDaysError) {
    customDaysError.textContent = choice.error || '';
    show(customDaysError, Boolean(choice.error));
  }
  customDays?.classList.toggle('error', Boolean(choice.error));

  if (customLabel) {
    if (priced) customLabel.textContent = `Custom · ${priced.quote.price.display} xDAI`;
    else customLabel.textContent = customLoading ? 'Custom · …' : 'Custom';
  }
  if (customDesc) {
    customDesc.textContent =
      size && choice.days ? describePlan({ usableBytes: size.usableBytes, days: choice.days }) : '';
  }
  if (customChoice) customChoice.disabled = !priced;

  const error = !customLoading && customQuote?.error ? customQuote.error : '';
  show(customError, Boolean(error));
  if (customError) customError.textContent = error;
}

async function loadPlans() {
  const requestId = ++plansRequestId;
  plansLoading = true;
  try {
    const result = await window.publishSetup?.getPlans();
    if (requestId !== plansRequestId) return;
    plans = result?.plans || [];
  } catch (err) {
    if (requestId !== plansRequestId) return;
    plans = [{ error: err.message || 'Could not get prices from the Swarm node.' }];
  } finally {
    if (requestId === plansRequestId) {
      plansLoading = false;
      plansLoadedAt = Date.now();
    }
  }
  render();
}

/**
 * Whether the node wallet is waiting for xDAI now: only then is there a
 * payment to make. While main gets a new price (`quoting`, also right after
 * an approval), the last quote's figure may already be paid or stale, so no
 * payment is offered for it.
 */
// Only while Freedom's own node runs (#1571): stopped, starting or another
// node's, nothing on screen says to pay it, whatever the last pushed
// operation still holds.
function ownNodeUp(state) {
  return state?.node?.registryMode === 'bundled' && (state.node.status === 'running' || state.node.status === 'error');
}

function payableQuote(op, state = setupState) {
  const quote = op?.quote;
  if (!ownNodeUp(state)) return null;
  if (op?.phase !== 'awaiting-funds' || !quote || quote.sufficientFunds !== false) return null;
  try {
    return BigInt(quote.xdaiToSendWei) > 0n ? quote : null;
  } catch {
    return null;
  }
}

function renderPay(state, op) {
  const quote = payableQuote(op);
  if (payLabel) payLabel.textContent = describeOperationTarget(op, state);
  if (payAmount) payAmount.textContent = quote ? `${quote.send.display} xDAI` : 'Getting a price…';
  if (payBalance) {
    payBalance.textContent = quote?.walletXdai ? `Your node holds ${quote.walletXdai} xDAI` : '';
  }

  show(payDeposit, Boolean(quote?.depositXbzz) && op.request.kind !== 'deposit');
  if (payDepositText && quote?.depositXbzz) {
    payDepositText.textContent = `Includes a one-time ${quote.depositXbzz} xBZZ chequebook deposit, which pays other nodes for your uploads' bandwidth. It stays yours until it is spent.`;
  }

  if (payWalletBtn) payWalletBtn.disabled = !quote;
  if (payAddress) payAddress.textContent = quote?.walletAddress || '';
  if (payCopyBtn) payCopyBtn.disabled = !quote;
  if (fundLinkBtn) fundLinkBtn.disabled = !quote;

  const uri = quote ? buildPaymentUri(quote.walletAddress, quote.send.wei) : null;
  if (uri !== renderedQrUri) {
    renderedQrUri = uri;
    if (payQr) payQr.removeAttribute('src');
    if (uri) {
      generateThemedQr(uri).then((dataUrl) => {
        if (dataUrl && payQr && renderedQrUri === uri) {
          payQr.src = dataUrl;
          payQr.alt = `Payment request: ${quote.send.display} xDAI to ${quote.walletAddress}`;
        }
      });
    }
  }

  if (payStatus) payStatus.textContent = describePayStatus(op);
}

function describePayStatus(op) {
  if (op.notice) return op.notice;
  if (!payableQuote(op)) return 'Getting a price from your Swarm node…';
  return 'Waiting for payment… Your node starts as soon as it arrives.';
}

// ============================================
// Actions
// ============================================

async function armOperation(request) {
  startError = null;
  show(payWalletError, false);
  const result = await window.publishSetup?.arm(request);
  if (result && !result.ok) {
    // Shown above whatever view is up: a refused Try Again leaves the
    // failed view in place, where the plan list's own error is hidden. The
    // payments it was refused on join the list the next "I checked"
    // acknowledges.
    startError = result.error || 'Could not start the purchase.';
    const shown = visibleOperation(setupState);
    refusedOpen =
      result.blocked === true && Array.isArray(result.open) && shown
        ? { opId: shown.id, ids: result.open.map((payment) => payment.id).filter((id) => typeof id === 'string') }
        : { opId: null, ids: [] };
    render();
    return;
  }
  if (result?.state) setupState = result.state;
  render();
}

async function cancelOperation(opId = null) {
  startError = null;
  const result = await window.publishSetup?.cancel(opId);
  if (result?.state) setupState = result.state;
  render();
}

// Dismiss the finished operation on screen, and only that one: hidden here at
// once, dropped in main once no other window's screen shows it.
async function dismissOperation() {
  const id = visibleOperation(setupState)?.id;
  if (id == null) return;
  dismissedOpId = id;
  const result = await window.publishSetup?.dismiss(id);
  if (result?.state) setupState = result.state;
}

/** The payments a refused Try Again named that main still lists as open. */
function refusedNow(state) {
  const ids = new Set(refusedOpen.ids);
  return (Array.isArray(state?.payments?.open) ? state.payments.open : []).filter((payment) => ids.has(payment.id));
}

/** Payments by id, each once, oldest first. */
function mergePayments(...lists) {
  const byId = new Map();
  for (const payment of lists.flat()) if (payment && typeof payment.id === 'string') byId.set(payment.id, payment);
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

// Try Again repeats the operation on screen; `acknowledged`: the user says
// they checked the open payments that stopped it.
function retryOperation({ acknowledged = null } = {}) {
  const op = setupState?.operation;
  if (op?.request) void armOperation(acknowledged ? { ...op.request, acknowledged } : { ...op.request });
}

async function restartNode() {
  if (nodeActionBtn) nodeActionBtn.disabled = true;
  try {
    await window.publishSetup?.restartNode();
  } finally {
    if (nodeActionBtn) nodeActionBtn.disabled = false;
  }
}

/**
 * Pay from the Freedom wallet: a plain xDAI transfer to the node, reviewed
 * and signed like any other Send, so the vault, a Ledger, a Safe or a phone
 * can each sign it.
 */
async function payFromWallet() {
  const quote = payableQuote(setupState?.operation);
  if (!quote) return;
  show(payWalletError, false);

  closePublishSetup();
  const result = await openSend({
    recipient: quote.walletAddress,
    chainId: GNOSIS_CHAIN_ID,
    tokenKey: XDAI_TOKEN_KEY,
    tokenSymbol: 'xDAI',
    amount: quote.send.display,
    onClose: returnFromSend,
    // Recorded with the payment in History, so this purchase lists it.
    purpose: setupState.operation.tag,
  });
  if (!result?.opened) {
    // A Safe with a transaction already waiting opens its signing board
    // instead; that board explains itself and keeps the sidebar.
    if (!isWalletHomeShown()) return;
    await openPublishSetup();
    if (payWalletError) {
      payWalletError.textContent = result?.reason || 'The Send screen could not open.';
      show(payWalletError, true);
    }
  }
}

function returnFromSend({ handedOff = false } = {}) {
  // A Safe send hands the sidebar to its signing board: stay away.
  if (handedOff) return;
  // A sidebar close also closes Send; only come back while the user is here
  // and no other screen has taken the sidebar meanwhile.
  setTimeout(() => {
    if (isSidebarVisible() && isWalletHomeShown() && visibleOperation(setupState)) {
      void openPublishSetup();
    }
  }, 0);
}

// The wallet home is what a closed sub-screen leaves behind; any other
// screen up hides it.
function isWalletHomeShown() {
  return !walletState.identityView?.classList.contains('hidden');
}

async function copyPaymentAddress() {
  // Only a figure that is still to pay (payableQuote).
  const address = payableQuote(setupState?.operation)?.walletAddress;
  if (!address) return;
  try {
    await window.electronAPI?.copyText?.(address);
    const label = payCopyBtn?.querySelector('span');
    payCopyBtn?.classList.add('copied');
    if (label) label.textContent = 'Copied!';
    setTimeout(() => {
      payCopyBtn?.classList.remove('copied');
      if (label) label.textContent = 'Copy Address';
    }, 2000);
  } catch (err) {
    console.error('[PublishSetup] Copy address failed:', err);
  }
}

function openFundLink() {
  const quote = payableQuote(setupState?.operation);
  if (!quote) return;
  createTab(buildFundUrl(quote.walletAddress, quote.send.display));
}

function openStorage() {
  closePublishSetup();
  openStampManager();
}

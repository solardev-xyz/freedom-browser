/**
 * Publish Setup Module
 *
 * The sidebar screen that takes a profile from "cannot publish" to "can
 * publish" in one payment: pick a storage plan, send the quoted xDAI to the
 * Swarm node (from the Freedom wallet, or from any wallet by QR), then, once
 * the node's wallet covers it, approve the latest price in the approvals
 * panel, and the node swaps it, buys the storage and funds its chequebook.
 * Extensions and deposit top-ups started from the storage screen run through
 * the same pay step.
 *
 * The state lives in the main process (src/main/swarm/publish-setup-service.js):
 * readiness, the armed operation and its quotes. This module renders it and
 * forwards the user's choices, so closing the screen drops nothing; once the
 * payment arrives, main asks for the approval on a fresh price.
 */

import { walletState, registerScreenHider, takeSidebar } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { openSend } from './send.js';
import { generateThemedQr } from './receive.js';
import { openStampManager } from './stamp-manager.js';
import { GNOSIS_CHAIN_ID, XDAI_TOKEN_KEY } from './funding-actions.js';
import { describeOpenPayments, describeTransactions } from './swap-check.js';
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
let payInstructions;
let historyBtn;
let unlockGroup;
let unlockTouchIdBtn;
// The unlock in the pay view belongs to one operation on one visit: Back,
// Cancel or another operation ends it, and a late answer then does nothing.
let unlockRun = 0;
let unlockOpId = null;
// Whether the locked pay view is on screen now: entering it checks Touch
// ID's availability afresh; leaving it ends any unlock still on its way.
let unlockEntered = false;
// The operation the pay view drew: what its Cancel cancels.
let drawnPayOpId = null;
let unlockPassword;
let unlockBtn;
let unlockError;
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
let payAmountLabel;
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
// Which opening of the screen this is: a reason written after an await
// goes only on the visit it was meant for.
let setupVisit = 0;
// The screen's scrolling body, and the view it last showed: a new view
// starts at its top (#1585).
let contentEl;
let renderedView = null;
let setupState = null;
// The user asked for the plan list although the node can already publish.
let showPlans = false;
// Whether the plans were chosen while the node listed storage with room
// (main's `roomListed`). Chosen without, they give way to the ready view once a
// batch with room appears (a site's batch found meanwhile, Codex round 31):
// the plans were advice for an inventory that has changed.
let plansWhileRoom = false;
let plans = null;
let plansLoading = false;
let plansRequestId = 0;
// The node (run and URL, main's `node.read`) the prices on screen are of.
let plansNodeRead = null;
// Each opening of the screen: an answer (a price list, a refusal) from an
// earlier one changes nothing on this one.
let visit = 0;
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
// The payment request the QR on screen was drawn for (or is being drawn for).
let renderedQrUri = null;

export function initPublishSetup() {
  screen = document.getElementById('sidebar-publish-setup');
  contentEl = screen?.querySelector('.subscreen-content');
  titleEl = document.getElementById('publish-setup-title');
  backBtn = document.getElementById('publish-setup-back');
  originNote = document.getElementById('publish-setup-origin');
  originText = document.getElementById('publish-setup-origin-text');
  errorNote = document.getElementById('publish-setup-error');
  payInstructions = document.getElementById('publish-pay-instructions');
  historyBtn = document.getElementById('publish-pay-history');
  historyBtn?.addEventListener('click', () => openOrFocusInternalPage('payments'));
  unlockGroup = document.getElementById('publish-pay-unlock');
  unlockPassword = document.getElementById('publish-pay-unlock-password');
  unlockBtn = document.getElementById('publish-pay-unlock-btn');
  unlockError = document.getElementById('publish-pay-unlock-error');
  unlockTouchIdBtn = document.getElementById('publish-pay-unlock-touchid');
  unlockBtn?.addEventListener('click', () => void unlockForPayment('password'));
  unlockTouchIdBtn?.addEventListener('click', () => void unlockForPayment('touchid'));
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
  payAmountLabel = document.getElementById('publish-pay-amount-label');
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
    plansWhileRoom = setupState?.readiness?.roomListed === true;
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
  payCancelBtn?.addEventListener('click', () => {
    endPaymentUnlock();
    // The purchase this view drew, not whichever another window put up since.
    void cancelOperation(drawnPayOpId);
  });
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
  // Three outcomes (#1571): Try Again only on a failure that sent nothing.
  // Any other puts Check Deposit first, whose payment list shows each payment
  // and whether it landed, and offers a new purchase, a request of its own.
  failedRetryBtn?.addEventListener('click', () => {
    // The click does what the button says: the action decided when it was
    // drawn (an outcome can change between the two).
    if (failedPrimary === 'check') {
      void dismissOperation();
      // One screen at a time: this one closes before the deposit opens.
      closePublishSetup();
      void import('./chequebook-deposit.js').then((module) => module.openChequebookDeposit());
    } else {
      againOperation();
    }
  });
  failedCancelBtn?.addEventListener('click', () => {
    // After an open payment stopped it, with the user's word that they
    // checked; after a payment that may have gone out, a new purchase; a
    // plain failure's Cancel leaves the result, by its id (a newer purchase
    // another window put up stays). As drawn.
    if (failedSecondary === 'acknowledge') againOperation({ acknowledged: blockedIds });
    else if (failedSecondary === 'new') againOperation();
    else if (failedSecondary === 'close') {
      // A cancellation's result: left, as on the done view.
      void dismissOperation();
      closePublishSetup();
    } else void dismissOperation();
  });
  nodeActionBtn?.addEventListener('click', () => restartNode());

  window.publishSetup?.onState((state) => {
    statePushes += 1;
    setupState = state;
    // Main's own state, pushed while this visit is open: as fresh as a read.
    if (isOpen && state) visitRead = visit;
    if (isOpen) render();
  });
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
  // A start the opener's screen had refused on open payments: their ids,
  // listed live here (never the refusal's prose) until none still applies.
  open = null,
  // The result a refusal speaks of (main's `operation`: its id and phase):
  // the refusal stands only while that result shows as it was.
  about = null,
} = {}) {
  if (refuseSubscreenWhileInFlight('Publish setup screen')) return;

  if (!takeSidebar()) return;
  setupVisit += 1;
  screen?.classList.remove('hidden');
  isOpen = true;
  requestOrigin = typeof origin === 'string' && origin ? origin : null;
  requestReason = requestOrigin && typeof reason === 'string' ? reason : null;
  showPlans = openOnPlans === true;
  // Plans asked for while main's last word listed no room give way once
  // room appears (render); a caller that asks before any word (Storage asks
  // for plans only with room listed) keeps them.
  plansWhileRoom = setupState?.readiness ? setupState.readiness.roomListed === true : true;
  visit += 1;
  plans = null;
  plansLoadedAt = 0;
  // A price list still on its way from an earlier visit is not this one's.
  plansLoading = false;
  plansRequestId += 1;
  resetCustom();
  renderedQrUri = null;
  // A refusal from an earlier visit goes first, so it can't clear this
  // visit's own error on the first render.
  refusedOpen = { opId: null, ids: [], phase: null, visit: 0, tied: false };
  startError = typeof error === 'string' && error ? error : null;
  const handedIds = Array.isArray(open) ? open.filter((id) => typeof id === 'string') : [];
  if (handedIds.length > 0) {
    refusedOpen = { opId: null, ids: handedIds, phase: null, visit, tied: true, byPayments: true };
    startError = null;
  } else if (startError && about && about.id != null) {
    // Tied at once to the result main named: one that already changed (a
    // rejection in the panel before this screen read main) drops it.
    refusedOpen = { opId: about.id, ids: [], phase: about.phase ?? null, visit, tied: true, named: true };
  }
  shownFinishedOpId = null;
  renderedView = null;
  show(payWalletError, false);
  void window.publishSetup?.watch('publish-setup', true);

  render();
  // This visit's read: written only on this visit, and only if main pushed
  // no newer state while it was read (#1599).
  const openedVisit = setupVisit;
  const pushes = statePushes;
  const opened = visit;
  let read = false;
  try {
    const fresh = await window.publishSetup?.getState();
    if (fresh) {
      read = true;
      if (openedVisit === setupVisit && pushes === statePushes) setupState = fresh;
    }
  } catch (err) {
    console.error('[PublishSetup] Failed to read setup state:', err);
  }
  if (opened !== visit || openedVisit !== setupVisit) return;
  // Main's state for this visit is in (a read that failed isn't: a refusal
  // handed over may clear only on main's own state, read or pushed since):
  // a plain one belongs to the result on screen, going when that changes.
  // A push while it read is main's own state too, and newer (#1599).
  if (read || pushes !== statePushes) visitRead = visit;
  if (startError && !refusedOpen.tied) {
    const shown = visibleOperation(setupState);
    refusedOpen = { opId: shown?.id ?? null, ids: [], phase: shown?.phase ?? null, visit, tied: true };
  }
  if (isOpen) render();
}

// Each state main pushed (onState): a read started before one is older.
let statePushes = 0;

// What the failed view's buttons do, as last drawn: the primary 'retry'
// (Try Again) or 'check' (Check Deposit); the second 'cancel', 'new' (Start
// a New Purchase), 'acknowledge' (I checked, continue anyway) or 'close' (a
// cancellation's result).
let failedPrimary = null;
let failedSecondary = null;
// The open payments a blocked result listed, as drawn: its "I checked,
// continue anyway" acknowledges these ids.
let blockedIds = [];
// Payments a refused retry named (main's arm answer `open`), by id, for the
// operation on screen: the result enters review with them, listed beside
// its own (each as main's payments show it now, so one confirmed or past
// its day since leaves), and acknowledged with them on the next click.
// A refused start: the result it was refused for (and the visit), so it
// never shows above another; `ids`: the payments a blocked refusal named.
let refusedOpen = { opId: null, ids: [], phase: null, visit: 0, tied: false };
// The visit main's state was last read for (openPublishSetup).
let visitRead = 0;
// The phases of a result that stays on screen until a viewer leaves it.
const FINISHED_PHASES = new Set(['done', 'failed', 'cancelled']);
// Whether the result on screen is in review (open payments listed, "I
// checked, continue anyway"), as drawn: the click does what was drawn.
let reviewing = false;

// Main's readiness actions that show the check view before any plan:
// storage that exists, a purchase that may have paid, a search that couldn't
// finish, and a list with nothing in it (Codex rounds 28 to 30).
const CHECK_FIRST_ACTIONS = new Set(['storage', 'unresolved', 'check-scan', 'none-listed']);
// Of those, the ones whose plans come past a warning.
const WARNED_ACTIONS = new Set(['unresolved', 'check-scan']);

// A failure to check before anything else: a payment of it may have gone
// out, or an open payment the user didn't say they checked stopped it
// (#1571). Missing outcome is never "nothing sent".
function checkFirst(op) {
  return op?.outcome !== 'nothing-sent' || op?.blocked === true;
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
    FINISHED_PHASES.has(op.phase)
  ) {
    void dismissOperation();
  }
  shownFinishedOpId = null;
  startError = null;
  clearTimeout(customTimer);
  customRequestId++;
  isOpen = false;
  // The visit ends here: its opening read, or its Copy confirmation,
  // writes nothing after (#1599).
  setupVisit += 1;
  resetPayCopy();
  requestOrigin = null;
  requestReason = null;
  // Nothing of a payment request, or of its unlock, stays behind on the
  // hidden screen.
  clearPaymentRequest();
  endPaymentUnlock();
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
  if (op.id === dismissedOpId && FINISHED_PHASES.has(op.phase)) return null;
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
    // A cancellation main keeps on screen (a payment of it may have gone
    // out) shows like a failure: its outcome, and where to check.
    if (op.phase === 'failed' || op.phase === 'cancelled') return 'failed';
    return 'pay';
  }
  const key = state?.readiness?.key;
  if (!state || key === 'checking') return 'node';
  if (!state.canBuy) return 'node';
  // Storage that exists needs no purchase: ready storage, a batch still
  // propagating, or one that exists but can't take uploads now (main's
  // readiness action, decided once: Codex round 28). Its message and
  // Manage Storage show, and Buy More Storage stays the explicit way to
  // plans (`showPlans`).
  // So does a purchase that may have paid for a batch the node doesn't list,
  // or a search that couldn't finish: a check first, the plans only as an
  // explicit choice, with the warning (Codex round 29).
  // And a list with nothing in it: what the node lists now, and that storage
  // a site bought for this wallet can still appear, before any plan; the
  // plans an explicit choice (Codex round 30).
  const exists = key === 'ready' || key === 'storage-pending' || (key === 'needs-storage' && CHECK_FIRST_ACTIONS.has(state.readiness.action));
  if (exists && !showPlans) return 'ready';
  if (key === 'ready' || key === 'storage-pending' || key === 'needs-storage') return 'plans';
  return 'node';
}

/**
 * A refused start is over once what it was refused on is: the result it
 * was refused for is gone or in another phase, or each payment it named is
 * confirmed, handed back or past its day. One handed over by another screen
 * (`byPayments`) goes with its payments or the visit. The refusal goes
 * before any view is drawn, so it never stands above what it no longer
 * speaks for.
 */
function clearSpentRefusal(state, op) {
  if (!refusedOpen.tied) return;
  if (refusedOpen.byPayments) {
    // Nothing read for this visit yet says the payments settled.
    if (!state?.payments || visitRead !== visit) return;
    if (refusedOpen.visit === visit && refusedNow(state).length > 0) return;
    refusedOpen = { opId: null, ids: [], phase: null, visit: 0, tied: false };
    return;
  }
  // One tied to the result main named waits for main's state for this
  // visit: a cached older result says nothing of it (Codex round 28).
  if (refusedOpen.named && visitRead !== visit) return;
  const sameResult = (op?.id ?? null) === refusedOpen.opId && (op?.phase ?? null) === refusedOpen.phase && refusedOpen.visit === visit;
  if (sameResult && (refusedOpen.ids.length === 0 || refusedNow(state).length > 0)) return;
  refusedOpen = { opId: null, ids: [], phase: null, visit: 0, tied: false };
  startError = null;
}

function render() {
  if (!isOpen) return;
  const state = setupState;
  clearSpentRefusal(state, visibleOperation(state));
  if (showPlans && !plansWhileRoom && state?.readiness?.roomListed === true && !visibleOperation(state)) showPlans = false;
  const view = currentView(state);
  const op = visibleOperation(state);
  const roomShortfall = isRoomShortfall(state);

  if (titleEl) titleEl.textContent = describeOperationTitle(op);

  if ((view === 'done' || view === 'failed') && op?.id != null) shownFinishedOpId = op.id;

  show(originNote, Boolean(requestOrigin) && view !== 'done');
  // A start refused on open payments says only what main lists now; on the
  // result it was refused for, the failed view lists them itself.
  const refusalText = refusedOpen.ids.length > 0
    ? (view === 'failed' && refusedOpen.opId === op?.id ? '' : describeRefusedPayments(refusedNow(state)))
    : startError || '';
  show(errorNote, Boolean(refusalText));
  if (errorNote) errorNote.textContent = refusalText;
  if (originText && requestOrigin) {
    // The core gives one reason for no storage and too little room: said as
    // that attempt's, never as a size (Codex round 29).
    originText.textContent = roomShortfall
      ? `${requestOrigin} couldn't publish: no suitable storage batch was available for that attempt.`
      : `${requestOrigin} wants to publish on Swarm. Set up publishing to let it.`;
  }

  show(nodeView, view === 'node');
  show(plansView, view === 'plans');
  show(readyView, view === 'ready');
  show(payView, view === 'pay');
  show(executingView, view === 'executing');
  show(doneView, view === 'done');
  show(failedView, view === 'failed');
  // A step reached from far down the previous one (the custom plan form is
  // at the bottom of the plan list) would otherwise open scrolled past its
  // own top, with the amount to pay out of sight. Only on a change of view:
  // render() runs on every state push, and the pay step's own updates must
  // leave the user where they are.
  if (view !== renderedView) {
    renderedView = view;
    if (contentEl) contentEl.scrollTop = 0;
  }

  if (view === 'node') renderNode(state);
  if (view === 'plans') renderPlans();
  // Ant's search for storage this wallet already owns stopped finishing
  // (a scan that keeps failing): the plans show, with why to look first.
  // A purchase that may have paid for a batch the node doesn't list warns
  // there the same way.
  // With no batch listed that has room, the caveat that a site's storage
  // can still appear stands beside the plans too (Codex round 31).
  const planWarning = view === 'plans' ? state?.readiness?.unresolvedPurchase || state?.readiness?.searchStalledMessage || state?.readiness?.siteStorageCaveat || null : null;
  show(plansWarning, Boolean(planWarning));
  if (plansWarningText) plansWarningText.textContent = planWarning || '';
  // Plans behind a check are an explicit choice, named plainly (round 35:
  // no "anyway", which would advise against it); otherwise Buy More.
  const action = state?.readiness?.action;
  if (buyMoreBtn) {
    buyMoreBtn.textContent = WARNED_ACTIONS.has(action) || action === 'none-listed' || state?.readiness?.siteStorageCaveat ? 'See Storage Plans' : 'Buy More Storage';
  }
  if (view === 'ready' && readyText) {
    readyText.textContent = roomShortfall
      ? 'Storage shows each batch and its room now.'
      : state.readiness.message;
  }
  if (view === 'pay') renderPay(state, op);
  else {
    // Off the pay view: nothing of a payment request, or of its unlock,
    // stays behind, hidden.
    clearPaymentRequest();
    if (unlockEntered) endPaymentUnlock();
    drawnPayOpId = null;
  }
  if (view === 'executing') {
    const copy = describeExecuting(op);
    if (executingTitle) executingTitle.textContent = copy.title;
    if (executingText) executingText.textContent = copy.text;
  }
  // One sidebar (#1561): in the window that chose it, the panel covers this
  // screen and its own Reject cancels the purchase. Cancel serves where the
  // panel isn't over it: another window, a lost panel, a sidebar out of view.
  show(executingCancelBtn, view === 'executing' && op?.phase === 'approving');
  // The result's own transactions, as main keeps them (each with its hash,
  // account and verified state), beside its words: never a pointer to a list
  // that changes with the account read now (Codex round 27).
  if (view === 'done' && doneText) doneText.textContent = [describeDone(op, state), describeTransactions(op)].filter(Boolean).join(' ');
  if (view === 'failed') {
    // In review: stopped by open payments (main's live list), or a Try Again
    // main refused on some (those of them still open now). Each listed, and
    // "I checked, continue anyway" acknowledges exactly the ids drawn.
    const refused = refusedOpen.opId === op.id ? refusedNow(state) : [];
    const blockedBy = mergePayments(op.blocked === true && Array.isArray(op.open) ? op.open : [], refused);
    reviewing = blockedBy.length > 0;
    blockedIds = blockedBy.map((payment) => payment.id);
    const uncertain = checkFirst(op) || reviewing;
    // Main's words, composed from the facts as read: the reason, and the
    // outcome's one sentence.
    const message = [op.error || 'The purchase failed.', describeTransactions(op)].filter(Boolean).join(' ');
    // Each with its account: Check Deposit reads the account now, which
    // can be another (Codex round 28).
    const listed = describeOpenPayments(blockedBy, Date.now(), { account: true });
    show(failedUncertain, uncertain);
    show(failedText, !uncertain);
    if (failedUncertainText) failedUncertainText.textContent = listed ? `${message} ${listed}` : message;
    if (failedText) failedText.textContent = message;
    // The labels and the clicks go by the same decisions.
    failedPrimary = uncertain || op.phase === 'cancelled' ? 'check' : 'retry';
    failedSecondary = op.phase === 'cancelled' ? 'close' : reviewing ? 'acknowledge' : op.outcome !== 'nothing-sent' ? 'new' : 'cancel';
    if (failedRetryBtn) failedRetryBtn.textContent = failedPrimary === 'retry' ? 'Try Again' : 'Check Deposit';
    if (failedCancelBtn) {
      failedCancelBtn.textContent = { acknowledge: 'I checked, continue anyway', new: 'Start a New Purchase', close: 'Close' }[failedSecondary] ?? 'Cancel';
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
    // Ant's own 501: it can't provide this operation (no chain connection,
    // no wallet key or no funding support: it doesn't say which).
    message = "Your Swarm node reports it can't provide what buying storage needs, so Freedom can't buy storage through it.";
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
  // Prices drawn for another node (another run or URL) are read again.
  const nodeRead = setupState?.node?.read ?? null;
  const otherNode = plans !== null && plansNodeRead !== nodeRead;
  const stale = otherNode || (failed && Date.now() - plansLoadedAt >= PLANS_RETRY_MS);
  if ((!plans || stale) && !plansLoading) void loadPlans();
  if (!planList) return;

  // While a new read is on its way, the prices of the last are not drawn
  // or offered (Codex round 26 on #1571).
  const byId = new Map((plansLoading ? [] : plans || []).map((p) => [p.id, p]));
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
    customQuote.days === choice.days &&
    customQuote.read === nodeReadNow()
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
  if (!customQuote || customQuote.depth !== choice.depth || customQuote.days !== choice.days || customQuote.read !== nodeReadNow()) {
    return true;
  }
  return Boolean(customQuote.error) && Date.now() - customQuote.at >= PLANS_RETRY_MS;
}

// The node read a price is of: one read for another node run or URL is not
// this node's price.
function nodeReadNow() {
  return setupState?.node?.read ?? null;
}

async function loadCustomQuote(choice) {
  const requestId = ++customRequestId;
  const read = nodeReadNow();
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
  customQuote = { depth: choice.depth, days: choice.days, read, at: Date.now(), ...priced };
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
  const readOf = setupState?.node?.read ?? null;
  try {
    const result = await window.publishSetup?.getPlans();
    if (requestId !== plansRequestId) return;
    plans = result?.plans || [];
    plansNodeRead = readOf;
  } catch (err) {
    if (requestId !== plansRequestId) return;
    plans = [{ error: err.message || 'Could not get prices from the Swarm node.' }];
    // A failure is of that node too: no new read until the retry interval.
    plansNodeRead = readOf;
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
  // Main's word first (`payable`: its own node, running, the vault's own key).
  if (op?.payable !== true || !ownNodeUp(state)) return null;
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
  // What the wallet lacks, rounded up to the cent, and said so (round 35);
  // its "Send to your Swarm node" label goes with the instructions (round 36).
  if (payAmount) payAmount.textContent = quote ? `${quote.send.display} xDAI, rounded up to the cent` : 'Getting a price…';
  show(payAmountLabel, Boolean(quote));
  // The node wallet's balance the figure was priced on (Codex round 38): a
  // payment already sent shows in the next figure once it arrives.
  if (payBalance) payBalance.textContent = describeNodeBalance(quote);
  // The ways to pay go together: only while there is a figure to pay.
  show(payInstructions, Boolean(quote));
  // Held back for a locked vault: unlock here, and it is asked for then.
  drawnPayOpId = op?.id ?? null;
  if ((op?.id ?? null) !== unlockOpId) {
    endPaymentUnlock();
    unlockOpId = op?.id ?? null;
  }
  const askUnlock = op?.withheld === 'locked';
  if (askUnlock && !unlockEntered) {
    // Entering the locked view: Touch ID's availability read afresh.
    unlockEntered = true;
    show(unlockTouchIdBtn, false);
    void offerTouchId();
  } else if (!askUnlock && unlockEntered) {
    // The locked view ended (an unlock elsewhere, another phase): so does
    // any unlock still on its way.
    endPaymentUnlock();
  }
  show(unlockGroup, askUnlock);

  show(payDeposit, Boolean(quote?.depositXbzz) && op.request.kind !== 'deposit');
  if (payDepositText && quote?.depositXbzz) {
    // What this price includes, never that it happens once (round 33).
    payDepositText.textContent = `Includes ${quote.depositXbzz} xBZZ for your node's chequebook deposit, which pays other nodes for your uploads' bandwidth. It stays yours until it is spent.`;
  }

  if (payWalletBtn) payWalletBtn.disabled = !quote;
  if (payCopyBtn) payCopyBtn.disabled = !quote;
  if (fundLinkBtn) fundLinkBtn.disabled = !quote;

  // The old request goes first; then the new one's address and QR.
  const uri = quote ? buildPaymentUri(quote.walletAddress, quote.send.wei) : null;
  if (uri !== renderedQrUri) clearPaymentRequest();
  if (payAddress) payAddress.textContent = quote?.walletAddress || '';
  // Another address to pay (a push in the same visit): a Copy confirmed, or
  // still on its way, for the one before goes (#1599).
  if ((quote?.walletAddress || '') !== payCopyAddress) {
    payCopyAddress = quote?.walletAddress || '';
    resetPayCopy();
  }
  if (uri && uri !== renderedQrUri) {
    renderedQrUri = uri;
    generateThemedQr(uri).then((dataUrl) => {
      // Still the request on screen (none cleared or replaced it meanwhile).
      if (dataUrl && payQr && renderedQrUri === uri) {
        payQr.src = dataUrl;
        payQr.alt = `Payment request: ${quote.send.display} xDAI to ${quote.walletAddress}`;
      }
    });
  }

  if (payStatus) payStatus.textContent = describePayStatus(op);
}

/**
 * The node wallet's balance beside a figure to pay to it, or '': the one
 * the figure was priced on, said as of that read, never a newer or older
 * account read beside it (Codex round 38).
 */
function describeNodeBalance(quote) {
  if (!quote || typeof quote.walletXdai !== 'string' || !quote.walletXdai) return '';
  return `Your node wallet held ${quote.walletXdai} xDAI when this figure was priced`;
}

/**
 * Unlock the wallet for a payment main held back because the vault was
 * locked and keeps no public address to check the node's against, by the
 * way the user picks: Touch ID (where it is set up) or the password, as
 * Send offers them. Main reads the address again then, and asks for the
 * payment at once, if the same operation is still on screen.
 */
async function unlockForPayment(method) {
  const run = unlockRun;
  const opId = visibleOperation(setupState)?.id ?? null;
  show(unlockError, false);
  let result;
  if (method === 'password' && !(unlockPassword?.value || '')) {
    if (unlockError) unlockError.textContent = 'Enter your wallet password.';
    show(unlockError, true);
    return;
  }
  if (unlockBtn) unlockBtn.disabled = true;
  if (unlockTouchIdBtn) unlockTouchIdBtn.disabled = true;
  try {
    result = method === 'touchid' ? await window.quickUnlock.unlock() : await window.identity?.unlock(unlockPassword.value);
  } catch (err) {
    result = { success: false, error: err?.message };
  }
  // Back, Cancel or another operation since: nothing of this stays.
  if (run !== unlockRun || !isOpen || (visibleOperation(setupState)?.id ?? null) !== opId) return;
  if (unlockBtn) unlockBtn.disabled = false;
  if (unlockTouchIdBtn) unlockTouchIdBtn.disabled = false;
  if (!result?.success) {
    if (method === 'touchid' && result?.error === 'Touch ID cancelled') return;
    if (unlockError) unlockError.textContent = result?.error || "Couldn't unlock the wallet.";
    show(unlockError, true);
    return;
  }
  if (unlockPassword) unlockPassword.value = '';
  // A fresh read: main checks the node's wallet against the unlocked one.
  await window.publishSetup?.watch('publish-setup', true, { fresh: true });
}

function describePayStatus(op) {
  if (op.notice) return op.notice;
  if (!payableQuote(op)) return 'Getting a price from your Swarm node…';
  return "This transfers xDAI to your node wallet. Once it's funded, review the latest price and approve the purchase.";
}

/**
 * Take the payment request off the screen: the QR image, its description,
 * and any QR still being drawn (renderedQrUri no longer names it).
 */
// Ends the pay view's unlock: its password and error go, and an unlock
// still on its way does nothing when it answers.
function endPaymentUnlock() {
  unlockRun += 1;
  unlockEntered = false;
  if (unlockPassword) unlockPassword.value = '';
  if (unlockBtn) unlockBtn.disabled = false;
  if (unlockTouchIdBtn) unlockTouchIdBtn.disabled = false;
  show(unlockError, false);
}

async function offerTouchId() {
  const run = unlockRun;
  let quick;
  try {
    quick = Boolean((await window.quickUnlock?.canUseTouchId()) && (await window.quickUnlock?.isEnabled()));
  } catch {
    quick = false;
  }
  if (run !== unlockRun) return;
  show(unlockTouchIdBtn, quick);
}

function clearPaymentRequest() {
  renderedQrUri = null;
  if (payQr) {
    payQr.removeAttribute('src');
    payQr.alt = 'Payment QR code';
  }
  if (payAddress) payAddress.textContent = '';
}

// ============================================
// Actions
// ============================================

async function armOperation(request) {
  startError = null;
  show(payWalletError, false);
  // What it was started from: a refusal belongs to that result and visit.
  const from = visibleOperation(setupState);
  const startedIn = visit;
  const result = await window.publishSetup?.arm(request);
  if (startedIn !== visit) return;
  if (result && !result.ok) {
    // An obsolete click (its result changed since it was drawn): the view
    // is drawn again from main's state, with no note of its own.
    if (result.stale === true) {
      try {
        setupState = (await window.publishSetup?.getState()) || setupState;
      } catch (err) {
        console.error('[PublishSetup] Failed to read setup state:', err);
      }
      if (startedIn === visit) render();
      return;
    }
    // Shown above whatever view is up while that result is: a refused start
    // leaves the failed view in place, where the plan list's own error is
    // hidden. A start refused on open payments keeps their ids, listed live
    // (main's prose isn't kept), and they join the list the next "I
    // checked" acknowledges.
    const ids = result.blocked === true && Array.isArray(result.open) ? result.open.map((payment) => payment.id).filter((id) => typeof id === 'string') : [];
    startError = ids.length > 0 ? null : result.error || 'Could not start the purchase.';
    refusedOpen = {
      opId: from?.id ?? null,
      phase: from?.phase ?? null,
      visit,
      tied: true,
      ids,
    };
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
  // Left here at once (a plain failure's Cancel stays on Setup): main may
  // keep the result for another window and push nothing.
  render();
  const result = await window.publishSetup?.dismiss(id);
  if (result?.state) setupState = result.state;
  render();
}

/** A start refused on open payments, in words: what main lists of them now. */
function describeRefusedPayments(payments) {
  return payments.length > 0 ? `Freedom didn't start it: another payment is waiting for confirmation. ${describeOpenPayments(payments, Date.now(), { account: true })}` : '';
}

/** The payments a refused start named that main still lists as open. */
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

// Try Again, or a new purchase of the same choice; `acknowledged`: the user
// says they checked the open payments that stopped it. A failure that sent
// nothing is tried again bound to the result on screen (`tryAgain`: main
// repeats its own request, only while that result is still the failed one
// shown and still sent nothing). Any other gets a new purchase, a request
// of its own, which goes through the open-payments block like any other.
function againOperation({ acknowledged = null } = {}) {
  const op = visibleOperation(setupState);
  if (!op?.request) return;
  const request = op.outcome === 'nothing-sent' ? { tryAgain: op.id } : { ...op.request };
  void armOperation(acknowledged ? { ...request, acknowledged } : request);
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

  // The operation this payment is for: Setup comes back to it, and says why
  // Send didn't open, only while it is still the one on screen.
  const opId = setupState?.operation?.id ?? null;
  closePublishSetup();
  const result = await openSend({
    recipient: quote.walletAddress,
    chainId: GNOSIS_CHAIN_ID,
    tokenKey: XDAI_TOKEN_KEY,
    tokenSymbol: 'xDAI',
    amount: quote.send.display,
    onClose: (how) => returnFromSend(how, opId),
    // Right before it signs, Send checks this is still the identity's own
    // node key.
    ownKey: true,
  });
  if (!result?.opened) {
    // Another screen opened while Send was opening: that screen has the
    // sidebar, and Setup stays closed.
    if (result?.superseded) return;
    // A Safe with a transaction already waiting opens its signing board in
    // the approvals panel instead, which explains itself: Setup stays
    // closed rather than reopening behind it, as for a Safe send's board.
    if (result?.board || !isWalletHomeShown()) return;
    const reopening = openPublishSetup();
    const visit = setupVisit;
    await reopening;
    // Another visit since, or another operation on screen: the reason is
    // this payment's, and goes nowhere else.
    if (!isOpen || visit !== setupVisit || (visibleOperation(setupState)?.id ?? null) !== opId) return;
    if (payWalletError) {
      payWalletError.textContent = result?.reason || 'The Send screen could not open.';
      show(payWalletError, true);
    }
  }
}

function returnFromSend({ back = false } = {}, opId = null) {
  // Only the user's own way out of Send (Back, Done, Close) comes back
  // here, and at once, while nothing else can come between. A tab the user
  // picked or a closed sidebar (closeAllSubscreens), another screen, a Safe
  // send's board or another account closed it otherwise: stay away. And
  // only to the operation this payment was for (#1599).
  if (!back) return;
  const op = visibleOperation(setupState);
  if (isSidebarVisible() && isWalletHomeShown() && op && op.id === opId) {
    void openPublishSetup();
  }
}

// The wallet home is what a closed sub-screen leaves behind; any other
// screen up hides it.
function isWalletHomeShown() {
  return !walletState.identityView?.classList.contains('hidden');
}

// Each Copy press, numbered: only the latest press, on its own visit,
// confirms, and its timer clears only its own confirmation (#1599).
let payCopyPress = 0;
let payCopyTimer = null;
// The address the pay step shows, which a Copy press confirms for.
let payCopyAddress = '';

function resetPayCopy() {
  payCopyPress += 1;
  clearTimeout(payCopyTimer);
  payCopyTimer = null;
  payCopyBtn?.classList.remove('copied');
  const label = payCopyBtn?.querySelector?.('span');
  if (label) label.textContent = 'Copy Address';
}

async function copyPaymentAddress() {
  // Only a figure that is still to pay (payableQuote).
  const address = payableQuote(setupState?.operation)?.walletAddress;
  if (!address) return;
  resetPayCopy();
  const press = payCopyPress;
  const visit = setupVisit;
  try {
    const result = await window.electronAPI?.copyText?.(address);
    if (result?.success === false) throw new Error(result.error || 'Copy failed');
    if (press !== payCopyPress || visit !== setupVisit) return;
    const label = payCopyBtn?.querySelector('span');
    payCopyBtn?.classList.add('copied');
    if (label) label.textContent = 'Copied!';
    payCopyTimer = setTimeout(() => {
      if (press !== payCopyPress) return;
      payCopyTimer = null;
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

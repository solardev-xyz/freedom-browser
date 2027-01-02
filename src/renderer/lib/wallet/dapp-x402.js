/**
 * x402 Payment Approval Module
 *
 * Two responsibilities, mirroring dapp-connect.js's split:
 *
 *   1. The "this page wants $X to load" sidebar sub-screen, triggered by
 *      the `x402:approval-needed` event from main when the webRequest
 *      detector sees a 402 the user hasn't pre-authorised. Same shape as
 *      dapp-tx.js / dapp-sign.js: hide all sub-screens, render the card,
 *      await Approve or Reject, IPC back to main.
 *
 *   2. The auto-pay connection banner at the top of the Wallet tab. When
 *      the current site has an active x402 cap, the banner shows it (with
 *      remaining headroom) and offers a × button to revoke everything for
 *      the origin, or a click to open the detail subscreen for fine
 *      adjustment. Mirrors dapp-connection-banner / swarm-connection-banner.
 *
 * Auto-pay (an active per-origin cap covers the charge) is handled
 * entirely in main — the approval card never fires for that case.
 */

import { walletState, registerScreenHider, hideAllSubscreens, takeSidebar, currentSidebarTurn, startNavigation, holdPromptClaim, showHomeIfUnowned, sidebarClaimPending } from './wallet-state.js';
import {
  isSignatureInFlight,
  beginSignatureFlight,
  endSignatureFlight,
  onSignatureFlightChange,
} from './signature-flight.js';
import { open as openSidebarPanel, isVisible as isSidebarVisible } from '../sidebar.js';
import {
  escapeHtml,
  formatRawTokenBalance,
  truncateAddress,
  validateSpendCap,
  X402_WINDOW_OPTIONS,
  isDeviceAccount,
  deviceLabel,
  signingButtonLabel,
} from './wallet-utils.js';
import { getPermissionKey } from '../origin-utils.js';
import { getActivePageUrl } from '../dapp-provider.js';
import { markHistoryTraversal } from '../history-traversal.js';
import { refreshBalances } from './balance-display.js';
import { showX402Permissions } from './permission-manage.js';
import { showVaultUnlock } from './vault-unlock.js';
import { confirmSigning } from './signing-confirmation.js';
import {
  normalizeX402BannerOrigin,
  selectedAcceptChanged,
  shouldShowChooserForSelection,
} from './dapp-x402-utils.js';

// Defaults from the WP0 consent decision. The interstitial offers
// these via the grant toggle; main signs+stores the cap if the toggle
// stays checked when the user clicks Pay.
const DEFAULT_GRANT_CAP_USDC = 10;
const DEFAULT_GRANT_WINDOW_SECONDS = 30 * 24 * 60 * 60;

// DOM references
let screen;
let backBtn;
let siteEl;
let amountEl;
let toEl;
let networkEl;
let urlEl;
let detailsEl;
let chooserEl;
let chooserOptionsEl;
let insufficientEl;
let insufficientListEl;
let insufficientFooterEl;
let insufficientRefreshBtn;
let warningEl;
let warningTextEl;
let warningReserveEl;
let unlockBlock;
let touchIdBtn;
let passwordLink;
let passwordSection;
let passwordInput;
let passwordSubmit;
let unlockError;
let errorEl;
let grantRow;
let grantToggle;
let ledgerNoteEl;
let grantCapInput;
let grantCapSymbol;
let grantCapError;
let grantCapErrorReserve;
let grantWindowSelect;
let rejectBtn;
let approveBtn;

// Approval state for the currently-displayed card. `null` when idle.
let pending = null;

let bannerEl;
let bannerInfoEl;
let bannerSiteEl;
let bannerRemainingEl;
let bannerDisconnectBtn;

// Origin key currently displayed in the banner; cleared when hidden.
let currentBannerKey = null;

export function initDappX402() {
  screen = document.getElementById('sidebar-x402-approval');
  backBtn = document.getElementById('x402-approval-back');
  siteEl = document.getElementById('x402-approval-site');
  amountEl = document.getElementById('x402-approval-amount');
  toEl = document.getElementById('x402-approval-to');
  networkEl = document.getElementById('x402-approval-network');
  urlEl = document.getElementById('x402-approval-url');
  detailsEl = document.getElementById('x402-approval-details');
  chooserEl = document.getElementById('x402-approval-chooser');
  chooserOptionsEl = document.getElementById('x402-approval-chooser-options');
  insufficientEl = document.getElementById('x402-approval-insufficient');
  insufficientListEl = document.getElementById('x402-approval-insufficient-list');
  insufficientFooterEl = document.getElementById('x402-approval-insufficient-footer');
  insufficientRefreshBtn = document.getElementById('x402-approval-insufficient-refresh');
  warningEl = document.getElementById('x402-approval-warning');
  warningTextEl = document.getElementById('x402-approval-warning-text');
  warningReserveEl = document.getElementById('x402-approval-warning-reserve');
  unlockBlock = document.getElementById('x402-approval-unlock');
  touchIdBtn = document.getElementById('x402-approval-touchid-btn');
  passwordLink = document.getElementById('x402-approval-password-link');
  passwordSection = document.getElementById('x402-approval-password-section');
  passwordInput = document.getElementById('x402-approval-password-input');
  passwordSubmit = document.getElementById('x402-approval-password-submit');
  unlockError = document.getElementById('x402-approval-unlock-error');
  errorEl = document.getElementById('x402-approval-error');
  grantRow = document.getElementById('x402-approval-grant-row');
  grantToggle = document.getElementById('x402-approval-grant-toggle');
  ledgerNoteEl = document.getElementById('x402-approval-ledger-note');
  grantCapInput = document.getElementById('x402-approval-grant-cap-input');
  grantCapSymbol = document.getElementById('x402-approval-grant-cap-symbol');
  grantCapError = document.getElementById('x402-approval-grant-cap-error');
  grantCapErrorReserve = document.getElementById('x402-approval-grant-cap-error-reserve');
  grantWindowSelect = document.getElementById('x402-approval-grant-window-select');
  rejectBtn = document.getElementById('x402-approval-reject');
  approveBtn = document.getElementById('x402-approval-approve');

  bannerEl = document.getElementById('x402-connection-banner');
  bannerInfoEl = document.getElementById('x402-connection-manage');
  bannerSiteEl = document.getElementById('x402-connection-site');
  bannerRemainingEl = document.getElementById('x402-connection-remaining');
  bannerDisconnectBtn = document.getElementById('x402-connection-disconnect');

  registerScreenHider(() => {
    // An in-flight payment signature owns the card: the device prompt it
    // produced cannot be recalled, so cancelling here would tear down the
    // detection in main (x402:cancel navigates the paywall away) while the
    // user is still confirming the very payment on the device.
    // hideAllSubscreens() already refuses to run while a signature is in
    // flight; this is the second line of defence for a direct hider call.
    if (pending?.signing) return;
    if (pending) {
      // Displaced (a screen took the sidebar, or a newer card, maybe on the
      // same tab): answered on its own detection, never by the tab, whose
      // newer detection a cancel would end and whose page it would step
      // back (#1599). The screen taking over keeps the sidebar.
      displace(pending);
    } else {
      screen?.classList.add('hidden');
      resetGrantEditor();
    }
    releaseCardClaim();
  });
  wireButtons();
  wireBanner();
  wireChooser();
  wireGrantEditor();
  // A signature ending (this card's, declined in the panel, failed or paid,
  // or another surface's): a request it kept off the sidebar meanwhile is
  // offered now, after the flight's own ending has run (#1599).
  onSignatureFlightChange((inFlight) => {
    // Each signature, counted as it starts: a card read that saw one come
    // and go is held back as if it had arrived then (#1599).
    if (inFlight) {
      flightEpoch += 1;
      return;
    }
    // The sidebar's turn as the signature ended: anything that takes it in
    // the same continuation (an unlock that signature goes on to ask for)
    // has it first (#1599).
    const since = currentSidebarTurn();
    queueMicrotask(() => offerNext({ since }));
  });

  // Subscribe to main's "approval needed" events. Returned disposer is
  // discarded — the renderer lives for the window's lifetime. Each is
  // numbered as it arrives: requests held back are offered by that order,
  // across tabs, never by when their reads answered (#1599).
  window.electronAPI?.onX402ApprovalNeeded?.((payload) => {
    showApproval({ ...payload, seq: ++arrivals }).catch((err) => {
      console.error('[x402] failed to show approval:', err);
    });
  });

  // A new token snapshot in main (token-registry.js, freedom-core #784):
  // an open card's figures and its allowance's cap were computed with the
  // tokens before. It is read again, and the allowance is typed afresh. A
  // card whose payment is being signed finishes: main asked for it only
  // while its token was the wallet's.
  window.addEventListener?.('tokens:changed', () => {
    const request = pending;
    if (!request || request.signing || request.ended) return;
    resetGrantEditor();
    rereadCard(request, { reason: 'tokens' }).catch((err) => {
      console.error('[x402] reading the card again after a token change failed:', err);
    });
  });

  // Subresource sign-after-approve completion. The IPC approve handler
  // returns `pending: true` for subresource — the card stays in
  // "Signing..." until this event arrives with success or error.
  window.electronAPI?.onX402ApprovalResult?.((payload) => {
    handleApprovalResult(payload);
  });

  // Vault-was-locked-during-auto-pay events. The cap was already granted,
  // so no permission card — just unlock and resume sign-flow via the
  // dedicated x402:resume-unlock IPC (NOT x402:approve — see
  // handleAutoPayUnlock for the source-separation rationale).
  window.electronAPI?.onX402UnlockNeeded?.(({ webContentsId, origin }) => {
    handleAutoPayUnlock(webContentsId, origin).catch((err) => {
      console.error('[x402] auto-pay unlock flow failed:', err);
    });
  });

  // Silent cap-covered auto-pay (video segments, lazy paragraphs, …)
  // doesn't round-trip through the renderer, so the banner's spend
  // counter would otherwise only refresh on navigation. Filter by
  // origin so multi-tab pays on other origins don't trigger a
  // full x402GetAllPermissions round-trip we'd just throw away.
  window.electronAPI?.onX402CapConsumed?.(({ origin } = {}) => {
    const key = normalizeX402BannerOrigin(origin);
    if (!isSidebarVisible() || key !== currentBannerKey) return;
    updateX402ConnectionBanner(key).catch((err) => {
      console.error('[x402] banner refresh after cap-consumed failed:', err);
    });
  });

  // Background balance refresh landed on a card that's currently open.
  // Recompute fundability per displayed entry and update the chooser
  // rows in place. Selection-pinning rule: never silently change the
  // user's pick. If their selected row flips from fundable to
  // unfundable mid-flow, the inline "Balance changed" error at Pay
  // click is the safety net; we don't auto-flip.
  window.electronAPI?.onX402BalancesUpdated?.(({ balances, webContentsId, address } = {}) => {
    if (!pending || pending.webContentsId !== webContentsId) return;
    // Only the card's own payer's balances (#1599): a card read for A takes
    // nothing read for B.
    if (!sameAccountAddress(pending.account?.address, address)) return;
    applyFreshBalances(balances || {});
  });

  // An x402 row, or `{ id: null }`: the whole history to read again (a
  // clear, or writes whose answers a restart of the identity core lost,
  // x402 payments' among them).
  window.addEventListener('payments:tx-recorded', (event) => {
    if (event.detail?.kind !== 'x402' && event.detail?.id !== null) return;
    refreshAfterX402Payment().catch((err) => {
      console.error('[x402] balance refresh after payment failed:', err);
    });
  });
}

async function handleAutoPayUnlock(webContentsId, origin) {
  try {
    await showVaultUnlock(origin);
  } catch {
    // User cancelled the unlock; nothing to do — the original 402 page
    // stays rendered, the user can retry by navigating again. Main's
    // resume token expires via TTL.
    return;
  }
  // Dedicated resume channel — NOT x402Approve. The resume token in main
  // is consent-source-specific (CAP from the original auto-pay) and must
  // not be consumed by a manual approval click on a different charge.
  const result = await window.electronAPI.x402ResumeUnlock({ webContentsId });
  if (!result?.success) {
    console.error('[x402] resume-after-unlock failed:', result?.error);
  }
}

// Populate cap input default + window options at init. The cap field is
// never rewritten behind the user's back: whatever it shows is what Pay
// stores, and while it holds something that is not a valid cap (with the
// toggle ticked) Pay stays disabled and the reason shows under the field.
function wireGrantEditor() {
  resetGrantEditor();
  if (grantWindowSelect) {
    grantWindowSelect.innerHTML = '';
    for (const opt of X402_WINDOW_OPTIONS) {
      const o = document.createElement('option');
      o.value = String(opt.seconds);
      o.textContent = opt.label;
      if (opt.seconds === DEFAULT_GRANT_WINDOW_SECONDS) o.selected = true;
      grantWindowSelect.appendChild(o);
    }
  }
  grantCapInput?.addEventListener('input', updatePayButton);
  grantToggle?.addEventListener('change', () => {
    updatePayButton();
    updateOverCapWarning();
  });
}

/** The token a card's entry computed its figures with, as main checks it
 * (wallet-ipc.js): its chain, contract, decimals and the symbol shown;
 * undefined without one. */
function cardAsset(entry) {
  const asset = entry?.asset;
  if (!asset || typeof asset.decimals !== 'number') return undefined;
  return { chainId: asset.chainId, address: asset.address ?? null, decimals: asset.decimals, symbol: asset.symbol };
}

function resetGrantEditor() {
  if (grantToggle) grantToggle.checked = false;
  if (grantCapInput) grantCapInput.value = String(DEFAULT_GRANT_CAP_USDC);
  if (grantWindowSelect) grantWindowSelect.value = String(DEFAULT_GRANT_WINDOW_SECONDS);
  showGrantCapError('');
}

// The grant the card would store if Pay were clicked now, read from the
// live inputs: `{ grant: undefined }` when auto-pay is not being granted,
// `{ grant: { capAmount, windowSeconds } }` for a valid cap, `{ error }`
// otherwise. The cap must be positive, have no more decimals than the
// selected asset, and cover the charge being approved (that payment is
// counted against it). `ticked` reads the inputs as if the box were ticked.
function readGrantFromInputs({ ticked = Boolean(grantToggle?.checked) } = {}) {
  if (!ticked || !pending) return { grant: undefined };
  const entry = pending.accepts?.[pending.selectedAcceptIndex];
  const decimals = entry?.asset?.decimals;
  if (typeof decimals !== 'number') return { grant: undefined };
  const accept = entry.accept || {};
  const charge = entry.tuple?.amount ?? accept.amount ?? accept.maxAmountRequired ?? null;
  const result = validateSpendCap(grantCapInput?.value, decimals, {
    minAtomic: typeof charge === 'string' && /^\d+$/.test(charge) ? charge : null,
    symbol: entry.asset.symbol,
  });
  if (result.error) return { error: result.error };
  const windowSeconds = Number(grantWindowSelect?.value) || DEFAULT_GRANT_WINDOW_SECONDS;
  return { grant: { capAmount: result.capAmount, windowSeconds } };
}

function showGrantCapError(message) {
  if (!grantCapError) return;
  grantCapError.textContent = message || '';
  grantCapError.classList.toggle('hidden', !message);
  grantCapInput?.setAttribute?.('aria-invalid', message ? 'true' : 'false');
}

// Unticked, the error ticking would show is laid out invisibly in the same
// place, so the tick that shows it does not push Pay down under the pointer
// (#1624). Ticked, the live error above holds the space itself.
function reserveGrantCapError() {
  if (!grantCapErrorReserve) return;
  const reserved = grantToggle?.checked ? '' : readGrantFromInputs({ ticked: true }).error || '';
  grantCapErrorReserve.textContent = reserved;
  grantCapErrorReserve.classList.toggle('hidden', !reserved);
}

// Single owner of Pay's enabled state on an open card: the selected
// entry must be payable (set by renderCard) and, with auto-pay ticked,
// the cap must be valid. A locked vault or an in-flight signature keeps
// it disabled regardless.
function updatePayButton() {
  const { error } = readGrantFromInputs();
  showGrantCapError(error);
  reserveGrantCapError();
  if (!pending || pending.signing) return;
  // A request main has ended stays unpayable whatever the editor says
  // (#1599; Codex on #1648): `approve` refuses it too. So does a card
  // being read again (`rereadCard`): its figures are about to change
  // (Codex on freedom-browser #1663, B6).
  // Nor while the card's latest unlock check is still out: Pay never comes
  // back without a current one (E2).
  if (pending.ended || pending.rereading || !unlockChecked(pending) || screen?.classList.contains('is-locked')) {
    approveBtn.disabled = true;
    return;
  }
  approveBtn.disabled = !pending.payable || !!error;
}

function wireChooser() {
  // One delegated `change` listener for all dynamically-rendered radio
  // rows. Survives across renderCard rebuilds; rebuilt rows just
  // re-target the same handler.
  chooserOptionsEl?.addEventListener('change', (event) => {
    if (!pending) return;
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.name !== 'x402-chooser') return;
    const index = Number(target.value);
    if (!Number.isInteger(index) || index < 0) return;
    if (pending.signing) {
      // Frozen: the selected accept is already on the device and cannot be
      // swapped. Repaint the rows so the radio snaps back to the payment
      // actually being confirmed — accepting the click would also
      // re-render the card and re-enable Pay under the live prompt.
      showChooser(pending.accepts || [], pending.selectedAcceptIndex);
      return;
    }
    if (pending.selectedAcceptIndex === index) return;
    pending.selectedAcceptIndex = index;
    renderCard();
  });
}

// The banner's site while it is still the visible tab's; otherwise none,
// and the banner is read again for the site in front: a banner left from a
// tab switched away from acts on nothing while the new site's read is on
// its way (#1599).
function bannerKeyInFront() {
  const key = currentBannerKey;
  if (!key) return null;
  if (key === getPermissionKey(getActivePageUrl())) return key;
  void updateX402ConnectionBanner();
  return null;
}

function wireBanner() {
  bannerInfoEl?.addEventListener('click', () => {
    const key = bannerKeyInFront();
    if (key) showX402Permissions(key);
  });
  bannerDisconnectBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const key = bannerKeyInFront();
    if (key) disconnectX402(key);
  });

  // Refresh on sidebar open + after navigations finish, same as the
  // dapp/swarm banners — otherwise the banner only updates on explicit
  // tab switches and misses initial-load and in-tab navigation cases.
  document.addEventListener('sidebar-opened', () => {
    updateX402ConnectionBanner();
  });
  document.addEventListener('navigation-completed', () => {
    if (isSidebarVisible()) {
      updateX402ConnectionBanner();
    }
  });
}

function wireButtons() {
  backBtn?.addEventListener('click', reject);
  rejectBtn?.addEventListener('click', reject);
  approveBtn?.addEventListener('click', approve);
  insufficientRefreshBtn?.addEventListener('click', refreshInsufficientBalances);

  touchIdBtn?.addEventListener('click', handleTouchIdUnlock);
  passwordSubmit?.addEventListener('click', handlePasswordUnlock);
  passwordInput?.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') handlePasswordUnlock();
  });
  passwordLink?.addEventListener('click', () => {
    passwordLink.classList.add('hidden');
    passwordSection?.classList.remove('hidden');
    passwordInput?.focus();
  });
}

// `successorOf`: the detection of a card whose payment its tab no longer
// holds as its own (its page left, or another 402 replacing it): the tab's
// own payment now is read (no detection named) and offered only if it is
// another one (#1599).
async function showApproval({ webContentsId, detectionId, url, resourceType, successorOf, seq = ++arrivals }) {
  // The sidebar is a single shared surface and an in-flight signature owns
  // it: the device prompt it produced cannot be recalled, so a second 402
  // must not overwrite `pending` and re-enable Pay/Reject/Back underneath
  // it — the user would be cancelling (or paying) the newcomer while the
  // device still shows the first payment, and the first payment's own
  // result would land on the wrong card. The lock is global (see
  // signature-flight.js), so a dapp-tx/dapp-sign confirmation blocks the
  // card too. Leave the detection with main; it is re-offered the next
  // time the page asks.
  if (isSignatureInFlight()) {
    console.warn('[x402] approval-needed held back: a signature is already in flight');
    noteMissed({ webContentsId, detectionId, url, resourceType, successorOf, seq });
    return;
  }

  // Re-fetch the canonical details via IPC so the sidebar trusts main's
  // view (asset allowlist, autoPay state, per-accept balances).
  // detectionId routes to the specific 402 we got the event for, immune
  // to a newer detection replacing detectedPayments[webContentsId] in
  // main.
  // This request's turn, taken before its first read: a newer one (another
  // card, a screen the user opened, a dismissal) overtakes it, checked
  // before any screen is hidden (#1599).
  // A successor's first read included: it takes its turn and the
  // reservation before it reads.
  const turn = startNavigation();
  // On its way, for whatever would answer its detection meanwhile: an
  // older read losing its turn to this one never refuses what this one
  // offers (`stillWanted`, #1599).
  const lookup = { seq, turn, detectionId: detectionId ?? null, webContentsId, epoch: flightEpoch };
  lookups.add(lookup);
  try {
    await lookUpAndShow(lookup, { webContentsId, detectionId, url, resourceType, successorOf, seq });
  } finally {
    lookups.delete(lookup);
    // Gone, however it ended (shown, refused, failed or thrown): a refusal
    // held while it might have named that request is decided now (#1599).
    settleDeclines();
  }
}

async function lookUpAndShow(lookup, { webContentsId, detectionId, url, resourceType, successorOf, seq }) {
  const { turn } = lookup;
  // Reserved from the start of its read: an older screen giving the home
  // back meanwhile, or a page's queued destination, doesn't take the
  // sidebar in between. Released on every way out (#1599).
  const reserve = holdPromptClaim();
  // A read that ends without a card, still on its turn: the home comes
  // back if nothing else has the sidebar. An older card displaced while
  // this one read left it to this one, and a page's queued destination
  // waits for the home (#1599).
  const ended = () => {
    reserve();
    if (turn === currentSidebarTurn()) showHomeIfUnowned();
  };
  const isSuccessor = successorOf !== undefined;
  // A held request whose own read fails is answered, not left waiting
  // unseen until it expires (#1599).
  const ownHeld = !isSuccessor && detectionId && resourceType && resourceType !== 'mainFrame';
  let details;
  try {
    details = await window.electronAPI.x402GetDetails({ webContentsId, detectionId });
  } catch (err) {
    ended();
    if (ownHeld) refuse({ webContentsId, detectionId, resourceType }, lookup);
    throw err;
  }
  if (!details?.success || (isSuccessor && (!details.detectionId || details.detectionId === successorOf))) {
    if (!isSuccessor) console.warn('[x402] approval-needed event for an unknown tab:', details?.error);
    ended();
    if (ownHeld) refuse({ webContentsId, detectionId, resourceType }, lookup);
    settleDeclines();
    return;
  }
  reserve();
  lookup.detectionId = details.detectionId ?? detectionId ?? null;
  const request = {
    webContentsId,
    detectionId: lookup.detectionId,
    url: details.url ?? url,
    resourceType: details.resourceType ?? resourceType,
    seq,
  };
  // A read it waited on now names its request: a refusal held for it is
  // decided (`refuse`).
  settleDeclines();
  if (turn !== currentSidebarTurn()) {
    // Answered only if nothing newer offers this same request.
    refuse(request, lookup);
    return;
  }

  // Re-checked after the await: the user may have hit Pay on the card
  // that is currently up (or confirmed on another surface) while the
  // details round-trip was in flight.
  if (isSignatureInFlight()) {
    console.warn('[x402] approval-needed held back: a signature is already in flight');
    noteMissed(request);
    return;
  }
  // A signature came and went while it read (a Send's Confirm, say), and
  // the screen it left (its result) has the sidebar: held back as if it had
  // come then, so that screen keeps it until it goes (#1599).
  if (lookup.epoch !== flightEpoch && sidebarHeldElsewhere()) {
    noteMissed(request);
    scheduleOfferRetry();
    return;
  }
  // The one arbiter: a newer request on screen, or held back, wins over this
  // one, which is answered as displaced instead of displacing it (#1599).
  if (newerThan(seq)) {
    refuse(request, lookup);
    queueMicrotask(() => offerNext());
    return;
  }

  hideAllSubscreens();
  // The card claims the sidebar now, before its unlock state is read: no
  // screen starts from the home meanwhile (#1599).
  if (!takeSidebar()) return;
  const claim = currentSidebarTurn();
  // Up for a link's busy check while it reads, before it shows; released
  // as soon as it shows, is displaced, or is hidden.
  releaseCardClaim();
  const release = holdPromptClaim();
  cardClaim = release;
  try {
    await showClaimedCard(claim, { webContentsId, detectionId, url, resourceType, details, seq });
  } finally {
    release();
    if (cardClaim === release) cardClaim = null;
  }
}

// Each approval event, numbered as it arrives (main's order).
let arrivals = 0;
// Each signature, numbered as it starts.
let flightEpoch = 0;
// Requests a read lost its turn on while a newer read of their tab hadn't
// named its request yet: answered once it has, unless it is the same one.
let pendingDeclines = [];
// The card reads on their way: { seq, turn, detectionId } each.
const lookups = new Set();

// Requests a signature kept off the sidebar (its own card's, or another
// surface's), each with its arrival number: none is left waiting unseen
// (#1599). Once the signature ends and the sidebar is free, one request is
// offered: the newest to arrive, on its own turn and by its own detection
// (one main no longer holds shows nothing), unless a read already on its
// way is newer still. Every other held one is answered by its id, as a
// newer card answers it.
let missed = [];
// A card's payment main no longer holds as its tab's (`handOver`): the
// tab's own payment is read for it when nothing held back or on its way
// covers it.
let successorWanted = null;
let offerRetry = null;
const OFFER_RETRY_MS = 500;

function noteMissed(request) {
  if (missed.some((entry) => entry.webContentsId === request.webContentsId && entry.detectionId === request.detectionId)) return;
  missed.push(request);
}

// Whether request `detectionId` is offered by something newer than read
// `by`: the card up now, one held back to be offered, or a later read.
function stillWanted(detectionId, by) {
  if (!detectionId) return false;
  if (pending?.detectionId === detectionId) return true;
  if (missed.some((entry) => entry.detectionId === detectionId)) return true;
  for (const other of lookups) {
    if (other !== by && other.turn > by.turn && other.detectionId === detectionId) return true;
  }
  return false;
}

// A later read of the same tab that hasn't named its request yet (the tab's
// own payment, read for a replaced card): it may be this very one.
const unresolvedFor = (request, by) =>
  [...lookups].some((other) => other !== by && other.turn > by.turn && other.detectionId === null && other.webContentsId === request.webContentsId);

/**
 * The one way a request is refused (#1599): a read that lost to something
 * newer (`by`), the queue's older requests, a card displaced, and the
 * user's Reject all come here.
 *
 * A read that lost refuses its request only if nothing newer offers that
 * same request, and not while a later read of its tab hasn't named its
 * request yet: decided once it has, or has gone (`settleDeclines`), so an
 * older reader never refuses what a newer one then offers. Once refused, a
 * request leaves the queue and any refusal still held for it: nothing
 * offers or refuses it again.
 */
function refuse(request, by = null) {
  if (by) {
    if (stillWanted(request.detectionId, by)) return;
    if (unresolvedFor(request, by)) {
      pendingDeclines.push({ request, by });
      return;
    }
  }
  if (request.detectionId) {
    missed = missed.filter((entry) => entry.detectionId !== request.detectionId);
    pendingDeclines = pendingDeclines.filter((held) => held.request.detectionId !== request.detectionId);
  }
  settleDisplaced(request);
}

function settleDeclines() {
  if (!pendingDeclines.length) return;
  const waiting = pendingDeclines;
  pendingDeclines = [];
  for (const { request, by } of waiting) refuse(request, by);
}

// Whether something newer than arrival `seq` has the card, or is held back
// to be offered: that one wins (#1599).
function newerThan(seq) {
  if (pending && Number.isFinite(pending.seq) && pending.seq > seq) return true;
  return missed.some((entry) => entry.seq > seq);
}

// Another screen or prompt has the sidebar (an unlock, a Send result, one
// still loading): a request held back waits for it (#1599). The card's own
// claims (its reads, the card itself) don't count.
function sidebarHeldElsewhere() {
  const ownClaim = cardClaim !== null || [...lookups].some((read) => read.turn === currentSidebarTurn());
  if (sidebarClaimPending() && !ownClaim) return true;
  for (const up of document.querySelectorAll?.('#sidebar .sidebar-subscreen:not(.hidden)') || []) {
    if (up !== screen) return true;
  }
  return false;
}

// Checked again a moment later, against the sidebar's turn now: a screen
// that takes the sidebar meanwhile, even one still reading before it shows
// (dApp Manage, say), holds it, and the request waits another moment
// (#1599).
function scheduleOfferRetry() {
  if (offerRetry) return;
  const since = currentSidebarTurn();
  offerRetry = setTimeout(() => {
    offerRetry = null;
    offerNext({ since });
  }, OFFER_RETRY_MS);
}

/**
 * Offer what a signature held back, once it has ended (`since`: the
 * sidebar's turn as it ended). One read wins: a read already on its way
 * when it is the newest, else the newest held-back request, else the
 * replaced card's tab's own payment (`successorWanted`). The rest are
 * answered by id. While another screen or prompt has the sidebar, or took
 * it as the signature ended, nothing is offered yet (#1599).
 */
function offerNext({ since } = {}) {
  if (isSignatureInFlight()) return;
  if (!missed.length && !successorWanted) return;
  const candidates = [...missed].sort((a, b) => a.seq - b.seq);
  const newest = candidates.at(-1) ?? null;
  const live = [...lookups].filter((read) => read.turn === currentSidebarTurn());
  const liveSeq = live.length ? Math.max(...live.map((read) => read.seq)) : -Infinity;
  const shownSeq = pending && Number.isFinite(pending.seq) ? pending.seq : -Infinity;
  const top = Math.max(liveSeq, shownSeq);
  if (top > -Infinity && (!newest || top > newest.seq)) {
    // The card on screen, or a read on its way, is newer than everything
    // held back: it stays, or wins; the held ones are older, and only they
    // are answered (#1599).
    missed = [];
    successorWanted = null;
    for (const entry of candidates) {
      const covered = pending?.detectionId === entry.detectionId || live.some((read) => read.detectionId && read.detectionId === entry.detectionId);
      if (!covered) refuse(entry);
    }
    return;
  }
  if ((since !== undefined && currentSidebarTurn() !== since) || sidebarHeldElsewhere()) {
    scheduleOfferRetry();
    return;
  }
  const successor = successorWanted;
  missed = [];
  successorWanted = null;
  if (newest) {
    for (const entry of candidates.slice(0, -1)) {
      if (entry.detectionId !== newest.detectionId) refuse(entry);
    }
    showApproval(newest).catch((err) => console.error('[x402] offering a request held back by a signature failed:', err));
    return;
  }
  showApproval({ webContentsId: successor.webContentsId, detectionId: null, url: null, resourceType: null, successorOf: successor.successorOf }).catch(
    (err) => console.error("[x402] offering the tab's newer payment failed:", err)
  );
}

// The claim of the card still reading before it shows (holdPromptClaim).
let cardClaim = null;
function releaseCardClaim() {
  const release = cardClaim;
  cardClaim = null;
  release?.();
}

const sameAccountAddress = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.length > 0 && a.toLowerCase() === b.toLowerCase();

/**
 * A card taken off the sidebar by something else (a screen, a newer card,
 * a lost turn): cleared, and answered on its own detection (settleDisplaced).
 * The sidebar is left to whoever has it; with nobody, the home comes back.
 */
function displace(card) {
  if (!card || pending !== card) return;
  closeAndReset({ restoreHome: false });
  refuse({ detectionId: card.detectionId, resourceType: card.resourceType });
  showHomeIfUnowned();
}

async function showClaimedCard(claim, { webContentsId, detectionId, url, resourceType, details, seq = null }) {
  resetGrantEditor();
  resetRefreshButton();

  const card = {
    webContentsId,
    // Its arrival: a request held back that arrived before it never takes
    // the sidebar from it (`newerThan`, #1599).
    seq,
    detectionId: details.detectionId ?? detectionId ?? null,
    // The detection's own kind, as main read it (a successor's is known only
    // from its read).
    resourceType: details.resourceType ?? resourceType ?? null,
    url: details.url ?? url,
    // Enriched per-accept rows from main: {accept, tuple, balanceKey,
    // asset, balance, fundable, autoPay}. Renderer treats `tuple` as
    // opaque — fundability recomputation uses balanceKey directly.
    accepts: details.accepts ?? [],
    selectedAcceptIndex: details.initialSelectionIndex ?? 0,
    // The payer main read the card for: Pay names it, and main asks for
    // nothing on another account (#1599). Null when it read none.
    account: details.account ?? null,
    signing: false,
  };
  pending = card;

  renderCard();
  // Written only while this is still the card, on its own turn.
  await checkUnlockState(() => pending === card && claim === currentSidebarTurn());

  if (pending !== card) return;
  // Another surface's signature began meanwhile (not this card's own Pay):
  // the detection stays with main and is offered again the next time the
  // page asks, as above.
  if (isSignatureInFlight() && !card.signing) {
    pending = null;
    return;
  }
  // Its turn lost meanwhile (a screen took the sidebar, a newer card came,
  // the account changed): displaced, as its screen hider would have done.
  if (claim !== currentSidebarTurn()) {
    displace(card);
    return;
  }
  // Shown first, then the claim goes: nothing waiting on it (a link, a
  // page's queued Setup) runs in between and opens under or over it.
  screen?.classList.remove('hidden');
  openSidebarPanel();
  releaseCardClaim();
}

/**
 * A request overtaken before it showed (a newer card, a screen the user
 * opened, a dismissal): answered on its own detection, the card on screen
 * left alone. A subresource's 402 is settled by its detection id, so the
 * page sees it refused. A page's own 402 (mainFrame) is left with main,
 * which offers it again the next time the page asks: its cancel is the
 * tab's, and could end a newer detection there.
 */
function settleDisplaced({ detectionId, resourceType }) {
  if (!detectionId || !resourceType || resourceType === 'mainFrame') return;
  Promise.resolve(window.electronAPI.x402Reject({ detectionId })).catch((err) =>
    console.error('[x402] displaced reject failed:', err)
  );
}

// Render the card from `pending.accepts` + `pending.selectedAcceptIndex`.
// Branches on the count of fundable entries (locked decisions §2 + §3):
// 0 → insufficient-funds state, Pay disabled
// 1 → single-entry detail rows when the selected entry is fundable
// 2+ → chooser dropdown + the selected entry's detail rows
//
// Pinned-selection rule: the user's `selectedAcceptIndex` is never
// silently moved by reactive balance updates. If their pick becomes
// unfundable mid-flow, the row stays selected, the chooser marks it as
// such, Pay is disabled, and an inline notice prompts a re-pick.
function renderCard() {
  paintCard();
  // A request main has ended (its wait ran out): no repaint gives it Pay
  // again (#1599).
  if (pending?.ended) showEnded(pending);
}

function paintCard() {
  const accepts = pending.accepts || [];
  const fundableCount = accepts.filter((e) => e.fundable).length;

  // A Ledger or phone account signs each payment on the device (the
  // identity core's device path, cored 0.19.0): auto-pay can skip this
  // dialog, never the device's confirmation, so the card says so.
  const confirmWhere = deviceLabel(cardAccountIndex(pending));
  ledgerNoteEl?.classList.toggle('hidden', !confirmWhere);
  if (ledgerNoteEl && confirmWhere) {
    ledgerNoteEl.textContent = `Auto-pay skips this dialog, but every payment still needs a confirmation on ${confirmWhere}.`;
  }

  let origin;
  try { origin = new URL(pending.url).origin; } catch { origin = pending.url; }
  siteEl.textContent = origin;
  urlEl.textContent = pending.url;
  urlEl.title = pending.url;

  if (accepts.length === 0) {
    // Unreachable per the zod schema (`accepts: …min(1)`); defensive.
    showInsufficientState([]);
    pending.payable = false;
    approveBtn.disabled = true;
    grantRow.classList.add('hidden');
    showError('This site requested payment but offered no payable assets.');
    return;
  }

  if (fundableCount === 0) {
    // Locked decision §3: disable Pay, list every requested asset
    // alongside the active wallet's current balance, no "Pay anyway"
    // escape hatch. Single-accept paywalls with insufficient balance
    // surface here too.
    showInsufficientState(accepts);
    pending.payable = false;
    approveBtn.disabled = true;
    grantRow.classList.add('hidden');
    hideError();
    return;
  }

  // 1+ fundable: render the selected entry's detail rows. Chooser appears
  // when there are multiple fundable rows, or when the pinned selection
  // has gone unfundable and the user needs a visible path to re-pick.
  pending.selectedAcceptIndex = clampSelectionIndex(accepts, pending.selectedAcceptIndex);
  const selectedIndex = pending.selectedAcceptIndex;
  const entry = accepts[selectedIndex];
  const selectedFundable = !!entry?.fundable;

  if (shouldShowChooserForSelection(fundableCount, selectedFundable)) {
    showChooser(accepts, selectedIndex);
  } else {
    hideChooser();
  }
  showDetailRows(entry);

  // Symbol suffix tracks the selected entry; cap + window inputs
  // keep whatever the user last typed across selection flips.
  if (entry?.asset && typeof entry.asset.decimals === 'number') {
    if (grantCapSymbol) grantCapSymbol.textContent = entry.asset.symbol;
    grantRow.classList.remove('hidden');
  } else {
    grantRow.classList.add('hidden');
  }

  // Selection state vs Pay button: only enable Pay when the selected
  // entry is fundable AND its asset is recognised. The user's pick is
  // pinned even if it becomes unfundable — we show the row as-selected
  // and surface the reason inline so they re-pick deliberately.
  if (!selectedFundable) {
    pending.payable = false;
    showError('Your selected option is no longer fundable — pick another or top up.');
  } else if (!entry.asset || typeof entry.asset.decimals !== 'number') {
    pending.payable = false;
    showError('This site asks for payment in an asset we don’t recognise.');
  } else {
    pending.payable = true;
    hideError();
  }
  // Re-validates the cap too: the selected asset (and so its decimals
  // and the charge the cap must cover) may just have changed.
  updatePayButton();

  // A live device prompt outranks every re-derived button state above:
  // the signature cannot be recalled, so nothing may hand the user a
  // second Pay (or a Reject/Back that tears the card down) underneath it.
  if (pending.signing) lockCardForFlight();

  updateOverCapWarning();
}

const OVER_CAP_REPLACES =
  'This charge is more than your remaining allowance for this site. Paying replaces that allowance with the spend cap below, starting now, and counts this charge against it.';
const OVER_CAP_COVERS_ONLY =
  'This charge is more than your remaining allowance for this site. Paying covers this charge only; your allowance stays as it is.';

// Over-cap warning for the SELECTED entry's autoPay state, worded for what
// Pay does with the Auto-pay box as it is now (the core's x402.authorize,
// freedom-core design 0012):
// unticked, this one charge is paid and the stored allowance (cap, amount
// spent, end date) is left as it is, since the charge does not fit in it;
// ticked, the allowance is replaced by the one set below, starting now, and
// this charge is counted against it.
function updateOverCapWarning() {
  if (!warningEl || !warningTextEl) return;
  const entry = pending?.accepts?.[pending.selectedAcceptIndex];
  if (entry?.autoPay?.kind !== 'over-cap') {
    warningEl.classList.add('hidden');
    return;
  }
  const grantOffered = !grantRow.classList.contains('hidden');
  const replacing = Boolean(grantToggle?.checked) && grantOffered;
  warningTextEl.textContent = replacing ? OVER_CAP_REPLACES : OVER_CAP_COVERS_ONLY;
  // The other wording, laid out invisibly under this one, so the callout is
  // as tall as the longer of the two and ticking the box moves nothing below
  // it (#1624). Without the box there is nothing to tick.
  if (warningReserveEl) {
    warningReserveEl.textContent = !grantOffered
      ? ''
      : replacing
        ? OVER_CAP_COVERS_ONLY
        : OVER_CAP_REPLACES;
  }
  warningEl.classList.remove('hidden');
}

function showDetailRows(entry) {
  detailsEl.classList.remove('hidden');
  insufficientEl.classList.add('hidden');

  const accept = entry.accept || {};
  const rawAmount = accept.amount ?? accept.maxAmountRequired ?? '';
  toEl.textContent = truncateAddress(accept.payTo || '');
  toEl.title = accept.payTo || '';
  // The chain's name ("Base"), as the chooser and the insufficient-funds
  // state already show it; the raw CAIP-2 id only when the chain is unknown.
  networkEl.textContent = networkLabel(entry);

  if (entry.asset && typeof entry.asset.decimals === 'number') {
    const pretty = formatRawTokenBalance(rawAmount, entry.asset.decimals);
    amountEl.textContent = `${pretty} ${entry.asset.symbol}`;
  } else {
    amountEl.textContent = `${rawAmount} of ${truncateAddress(accept.asset || '')}`;
  }
}

// Render the chooser dropdown for multi-fundable cases. Each row is a
// radio control over the SAME named group so the browser handles the
// "exactly one selected" semantics. A single delegated `change`
// listener on the container catches selection updates — listening on
// label `click` would double-fire because the browser also synthesizes
// a click on the wrapped <input> that bubbles back to the label.
//
// The selected row keeps its visual treatment even when it becomes
// unfundable (pinned-selection rule); the inline error below the card
// surfaces the reason.
function showChooser(accepts, selectedIndex) {
  chooserEl.classList.remove('hidden');
  chooserOptionsEl.innerHTML = '';

  accepts.forEach((entry, index) => {
    const row = document.createElement('label');
    const classes = ['x402-chooser-row'];
    if (!entry.fundable) classes.push('is-unfundable');
    if (index === selectedIndex) classes.push('is-selected');
    row.className = classes.join(' ');
    row.innerHTML = `
      <input type="radio" name="x402-chooser" value="${index}"${index === selectedIndex ? ' checked' : ''}${entry.fundable ? '' : ' disabled'}>
      <span class="x402-chooser-row-main">
        <span class="x402-chooser-row-amount">${escapeHtml(formatAmountLabel(entry))}</span>
        <span class="x402-chooser-row-network">on ${escapeHtml(networkLabel(entry))}</span>
      </span>
      <span class="x402-chooser-row-balance${entry.fundable ? '' : ' is-low'}">${escapeHtml(balanceLabel(entry))}</span>
    `;
    chooserOptionsEl.appendChild(row);
  });
}

function hideChooser() {
  chooserEl.classList.add('hidden');
  chooserOptionsEl.innerHTML = '';
}

// Render the "no fundable accepts" state. Replaces the detail rows;
// lists every accepted asset + the wallet's current balance. Footer
// copy differs by accept count — "at least one of these" reads wrong
// when there's only one option.
function showInsufficientState(accepts) {
  detailsEl.classList.add('hidden');
  hideChooser();
  insufficientEl.classList.remove('hidden');
  insufficientListEl.innerHTML = '';

  accepts.forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'x402-insufficient-item';
    li.innerHTML = `
      <span class="x402-insufficient-need">${escapeHtml(formatAmountLabel(entry))} on ${escapeHtml(networkLabel(entry))}</span>
      <span class="x402-insufficient-have">you have: ${escapeHtml(balanceLabel(entry))}</span>
    `;
    insufficientListEl.appendChild(li);
  });

  if (insufficientFooterEl) {
    insufficientFooterEl.textContent = accepts.length > 1
      ? 'Top up at least one of these to pay.'
      : 'Top up to pay.';
  }
}

// Recompute fundability for every displayed entry from a fresh-broadcast
// balances map. Selection is pinned (never silently moved); a flip to
// unfundable surfaces as a row treatment + inline notice instead.
// Skipped while a sign is in flight — repainting the button while it's
// stuck in "Signing…" would flicker the UI for no gain.
function applyFreshBalances(balances) {
  if (!pending?.accepts?.length || pending.signing) return;
  const prevAccepts = pending.accepts;
  const prevMode = computeMode(pending.accepts);
  const selectedIndex = pending.selectedAcceptIndex ?? 0;
  let changed = false;
  pending.accepts = pending.accepts.map((entry) => {
    if (!entry.tuple || !entry.balanceKey) return entry;
    const raw = balances?.[entry.balanceKey]?.raw ?? null;
    const fundable = !!(raw && safeBigInt(raw) >= safeBigInt(entry.tuple.amount));
    if (raw !== entry.balance || fundable !== entry.fundable) changed = true;
    return { ...entry, balance: raw, fundable };
  });
  if (!changed) return;
  if (computeMode(pending.accepts) !== prevMode ||
      selectedAcceptChanged(prevAccepts, pending.accepts, selectedIndex)) {
    renderCard();
  } else if (!chooserEl.classList.contains('hidden')) {
    showChooser(pending.accepts, pending.selectedAcceptIndex ?? 0);
  } else if (!insufficientEl.classList.contains('hidden')) {
    showInsufficientState(pending.accepts);
  }
}

function computeMode(accepts) {
  if (!accepts?.length) return 'empty';
  const f = accepts.filter((e) => e.fundable).length;
  if (f === 0) return 'insufficient';
  if (f === 1) return 'single';
  return 'chooser';
}

function clampSelectionIndex(accepts, currentIndex) {
  // Pinned-selection rule: never silently move the user's pick. Only
  // clamp out-of-bounds — if a stale initialSelectionIndex from main
  // pointed past the array, fall back to position 0 (any saner
  // recovery would override the user's intent on a reactive refresh).
  if (Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < accepts.length) {
    return currentIndex;
  }
  return 0;
}

function formatAmountLabel(entry) {
  const accept = entry.accept || {};
  const raw = accept.amount ?? accept.maxAmountRequired ?? '';
  if (entry.asset && typeof entry.asset.decimals === 'number') {
    return `${formatRawTokenBalance(raw, entry.asset.decimals)} ${entry.asset.symbol}`;
  }
  return `${raw} of ${truncateAddress(accept.asset || '')}`;
}

function networkLabel(entry) {
  // Prefer the registered chain name (e.g. "Base") when we recognise
  // the chainId; otherwise fall back to the raw CAIP-2 / V1 string.
  const chainId = entry.tuple?.chainId;
  if (chainId && walletState.registeredChains) {
    const chain = walletState.registeredChains[String(chainId)];
    if (chain?.name) return chain.name;
  }
  return String(entry.accept?.network || '—');
}

function balanceLabel(entry) {
  if (entry.balance == null) return '—';
  if (entry.asset && typeof entry.asset.decimals === 'number') {
    return `${formatRawTokenBalance(entry.balance, entry.asset.decimals)} ${entry.asset.symbol}`;
  }
  return entry.balance;
}

function safeBigInt(s) {
  try { return BigInt(s); } catch { return 0n; }
}

// Manual refresh on the insufficient-funds card. Disables the button +
// shows a "Refreshing…" label until main fetches fresh balances and
// broadcasts them via `x402:balances-updated`; the existing
// `onX402BalancesUpdated` handler then re-renders the card. If the
// fresh balances now make any entry fundable, `applyFreshBalances`
// detects the mode flip (insufficient → chooser/single) and triggers
// a full re-render.
async function refreshInsufficientBalances() {
  if (!pending || !insufficientRefreshBtn) return;
  // Guard against double-click while the previous IPC is in flight —
  // re-entering would race two clearBalanceCache + getAllBalances calls.
  if (insufficientRefreshBtn.disabled) return;
  const label = insufficientRefreshBtn.querySelector('.x402-insufficient-refresh-label');
  const originalLabel = label?.textContent ?? REFRESH_LABEL;
  insufficientRefreshBtn.disabled = true;
  if (label) label.textContent = 'Refreshing…';
  const card = pending;
  try {
    const result = await window.electronAPI.x402RefreshBalances({
      webContentsId: card.webContentsId,
    });
    if (!result?.success) {
      console.warn('[x402] refresh-balances failed:', result?.error);
    } else if (pending === card && result.address && !sameAccountAddress(card.account?.address, result.address)) {
      // The user's Refresh, with main on another account than the card's
      // (or the card read with none): the card is read again for it
      // (#1599). Balances main sends unasked stay filtered.
      await rereadCard(card, { reason: 'refresh' });
    }
  } catch (err) {
    console.error('[x402] refresh-balances threw:', err);
  } finally {
    // Freed only for the card it was pressed on: a newer card's button is
    // its own (#1599).
    if (pending === card) {
      if (insufficientRefreshBtn) insufficientRefreshBtn.disabled = false;
      if (label) label.textContent = originalLabel;
    }
  }
}

/**
 * One more unlock generation for `card`: every unlock check on it (the
 * first, a reread's, an unlock's, a failure's) and every reread takes
 * one, and only the latest check's answer is written (Codex on
 * freedom-browser #1663, C3 and D2). Returns the generation taken.
 */
function nextUnlockGeneration(card) {
  if (!card) return 0;
  card.unlockGeneration = (card.unlockGeneration ?? 0) + 1;
  return card.unlockGeneration;
}

/** Whether `card`'s latest unlock check has been written: Pay is off until it is (E2). */
const unlockChecked = (card) => (card?.unlockWritten ?? 0) === (card?.unlockGeneration ?? 0);

// `isCurrent`: whether what is read is still to be shown, on the card it
// was read for. Read first, written after (#1599): an answer for an older
// card or turn changes nothing of the card up now. Nor does one overtaken
// by a newer check or reread of the same card, or one answering while its
// payment is being signed: written only while it is the card's latest
// (`nextUnlockGeneration`). Resolves whether it was written.
async function checkUnlockState(isCurrent = () => true) {
  const card = pending;
  const generation = nextUnlockGeneration(card);
  const latest = () => !card || (pending === card && card.unlockGeneration === generation && !card.signing);
  // No Pay until this answer is written (`unlockChecked`).
  if (card && !card.signing) approveBtn.disabled = true;
  let state;
  try {
    // Device accounts sign payment authorizations on the device — no
    // vault key, no unlock gate (short-circuit skips the status IPC): the
    // identity core's device path uses no key of its own.
    if (
      isDeviceAccount(cardAccountIndex(pending)) ||
      (await window.identity.getStatus()).isUnlocked
    ) {
      state = { unlocked: true };
    } else {
      // Show Touch ID when available + enrolled, fall back to the password
      // link, and the section directly if the user doesn't yet have a
      // memorised password.
      const canUseTouchId = await window.quickUnlock.canUseTouchId();
      const touchIdEnabled = await window.quickUnlock.isEnabled();
      const vaultMeta = await window.identity.getVaultMeta();
      state = {
        unlocked: false,
        hasTouchId: canUseTouchId && touchIdEnabled,
        userKnowsPassword: vaultMeta?.userKnowsPassword ?? true,
      };
    }
  } catch (err) {
    console.error('[x402] failed to check vault status:', err);
    state = { failed: true };
  }
  if (!isCurrent() || !latest()) return false;
  if (card) card.unlockWritten = generation;

  if (state.unlocked) {
    // Either way: drop locked-mode collapse + re-derive Pay-button state
    // from fundability + asset-recognised. The locked branch below
    // force-disables Pay, so this is what restores the correct disabled
    // state — without it the Pay button stays stuck until a chooser
    // interaction re-triggers renderCard.
    screen?.classList.remove('is-locked');
    unlockBlock?.classList.add('hidden');
    if (pending) renderCard();
    return true;
  }
  if (state.failed) {
    // Treat status-check failure as locked — show the unlock UI in its
    // safest shape (password section, no Touch ID), and keep the card in
    // locked-collapse mode so the user isn't presented with the full
    // chooser/details/grant they can't act on yet.
    screen?.classList.add('is-locked');
    unlockBlock?.classList.remove('hidden');
    touchIdBtn?.classList.add('hidden');
    passwordLink?.classList.add('hidden');
    passwordSection?.classList.remove('hidden');
    return true;
  }

  // Collapse to just the site header + unlock block + Reject — the CSS
  // rules for `.is-locked` hide everything the user can't act on yet
  // (chooser, payment details, grant editor, Pay button).
  screen?.classList.add('is-locked');
  unlockBlock?.classList.remove('hidden');
  if (approveBtn) approveBtn.disabled = true;
  touchIdBtn?.classList.toggle('hidden', !state.hasTouchId);
  if (state.hasTouchId && state.userKnowsPassword) {
    passwordLink?.classList.remove('hidden');
    passwordSection?.classList.add('hidden');
  } else if (state.userKnowsPassword) {
    passwordLink?.classList.add('hidden');
    passwordSection?.classList.remove('hidden');
  } else {
    passwordLink?.classList.add('hidden');
    passwordSection?.classList.add('hidden');
  }
  return true;
}

// The unlocks answer for the card they were pressed on: a newer card's
// field, Pay or error is never theirs to change (#1599).
async function handleTouchIdUnlock() {
  const card = pending;
  const current = () => pending === card;
  try {
    const result = await window.quickUnlock.unlock();
    if (!result?.success) throw new Error(result?.error || 'Touch ID failed');
    if (!current()) return;
    hideUnlockError();
    await checkUnlockState(current);
    // Read with no account (the vault was locked): read again now, for
    // the account the unlock opened (#1599).
    if (current() && !card.account) await rereadCard(card, { reason: 'unlocked' });
  } catch (err) {
    if (current() && err?.message !== 'Touch ID cancelled') {
      showUnlockError(err?.message || 'Touch ID failed');
    }
  }
}

async function handlePasswordUnlock() {
  const password = passwordInput?.value;
  if (!password) return;
  const card = pending;
  const current = () => pending === card;
  try {
    const result = await window.identity.unlock(password);
    if (!result?.success) throw new Error(result?.error || 'Incorrect password');
    if (!current()) return;
    if (passwordInput) passwordInput.value = '';
    hideUnlockError();
    await checkUnlockState(current);
    if (current() && !card.account) await rereadCard(card, { reason: 'unlocked' });
  } catch (err) {
    if (current()) showUnlockError(err?.message || 'Failed to unlock');
  }
}

async function approve() {
  // Re-entrance guard, same shape as dapp-tx/dapp-sign: a second click
  // (the chooser's `change` handler re-renders the card, which re-enables
  // Pay) would start a second, concurrent device signature and let
  // whichever finishes first settle the other one's flight. Nor while the
  // card is read again: Pay is off until its answer is drawn (B6).
  if (!pending || pending.signing || pending.ended || pending.rereading || !unlockChecked(pending)) return;

  // Read the grant before anything else, from the same inputs the user
  // is looking at. An invalid cap refuses the click (Pay should already
  // be disabled); nothing on the card is rewritten on the way.
  const { grant, error: grantError } = readGrantFromInputs();
  if (grantError) {
    updatePayButton();
    return;
  }

  const request = pending;
  request.signing = true;
  // Claim the sidebar for the whole flight: no other approval surface may
  // repaint over the card or tear it down (which would cancel the
  // detection in main) while the device confirmation is live.
  beginSignatureFlight(request);
  lockCardForFlight();
  hideError();

  let result;
  try {
    // This click is the confirmation (O-7): main signs nothing for
    // x402:approve without a single-use token bound to this payment as
    // the card shows it — the tab and detection, the chosen entry, the
    // account and the allowance granted with it.
    const acceptIndex = request.selectedAcceptIndex ?? 0;
    const { confirmation } = await confirmSigning(
      'x402-payment',
      null,
      {
        webContentsId: request.webContentsId,
        detectionId: request.detectionId,
        url: request.url,
        acceptIndex,
        accept: request.accepts?.[acceptIndex]?.accept,
        grant: grant ?? null,
      },
      // The payer this card was read for (null when it read none): main
      // asks for nothing on another account (#1599). And the token its
      // figures and the allowance's cap were computed with: main asks only
      // while that is the wallet's (freedom-core #784).
      { expectAccount: request.account, asset: cardAsset(request.accepts?.[acceptIndex]) }
    );
    result = await window.electronAPI.x402Approve({
      webContentsId: request.webContentsId,
      detectionId: request.detectionId,
      grant,
      selectedAcceptIndex: acceptIndex,
      confirmation,
    });
  } catch (err) {
    if (err?.code === 'ACCOUNT_CHANGED') {
      settleFlight(request);
      await rereadCard(request, { reason: 'account' });
      return;
    }
    // The token changed since the card was read: nothing was asked. The
    // card is read again, its allowance typed afresh (freedom-core #784).
    if (err?.code === 'ASSET_CHANGED') {
      settleFlight(request);
      resetGrantEditor();
      await rereadCard(request, { reason: 'tokens' });
      return;
    }
    // Refused at the approvals panel as at Pay: the same handover (below).
    if (HANDOFF_CODES.has(err?.code) && pending === request) {
      handOver(request);
      return;
    }
    restoreCardWithError(request, err?.message || 'Payment approval failed.');
    return;
  }

  if (result?.success) {
    // Subresource path returns pending:true; card stays in "Signing..."
    // and handleApprovalResult finalises it. mainFrame path returns
    // success without pending — close immediately.
    if (result.pending) return;
    // The card this call belongs to may already be gone (the paying tab
    // died mid-signature and main sent `cancelled`, tearing it down) and
    // replaced by a newer request. Settle only our own flight then —
    // closing here would hide a live card that isn't ours.
    if (pending !== request) {
      settleFlight(request);
      return;
    }
    closeAndReset();
    updateX402ConnectionBanner().catch(() => {});
    return;
  }

  // The tab moved on to another page before or while the payment was
  // signed, or another 402 replaced this one before it was: nothing was
  // paid or loaded (main, #1599). This card is the old one; the tab's own
  // payment now, ignored while this card's signature was in flight, is
  // offered instead, and a held request is never left waiting unseen.
  if (HANDOFF_CODES.has(result?.code) && pending === request) {
    handOver(request);
    return;
  }
  restoreCardWithError(request, result?.error);
}

// Main's word that a card's payment is no longer its tab's to pay: its page
// was left, or another 402 replaced it before it was signed (x402/ipc.js,
// #1599). The card hands over to the tab's own payment now.
const HANDOFF_CODES = new Set(['X402_STALE_AUTO_PAY', 'X402_SUPERSEDED']);

function handOver(request) {
  // The tab's own payment now: a request held back while this card's
  // signature was asked (looked up by its own id, whatever main's tab slot
  // holds now), or one already being read, or else the tab's, read for it.
  // Offered once, through the one queue (`offerNext`), after this card
  // has gone (#1599).
  successorWanted = { webContentsId: request.webContentsId, successorOf: request.detectionId ?? null };
  settleFlight(request);
  closeAndReset();
  const since = currentSidebarTurn();
  queueMicrotask(() => offerNext({ since }));
}

// The card's controls while a device confirmation is live: no way in and
// no way out, because the prompt on the device cannot be recalled. Also
// re-applied by renderCard, which otherwise re-enables Pay underneath an
// in-flight signature (chooser flips, unlock re-checks, balance updates).
function lockCardForFlight() {
  approveBtn.disabled = true;
  rejectBtn.disabled = true;
  if (backBtn) backBtn.disabled = true;
  approveBtn.textContent = signingButtonLabel(cardAccountIndex(pending));
}

// Settle a request's claim on the sidebar. Identity-scoped: a stale
// continuation (its card already torn down and replaced) clears its own
// flag and releases only a lock it still holds — endSignatureFlight is a
// no-op for a token that no longer owns it.
function settleFlight(request) {
  if (!request) return;
  request.signing = false;
  endSignatureFlight(request);
}

// Restore the approval card to its clickable state and show an error.
// Used by both the synchronous mainFrame error path (in approve()) and
// the async subresource sign-after-approve failure (in
// handleApprovalResult). The locked-vault re-check is the non-obvious
// behaviour worth centralising — without it the unlock UI won't re-
// appear when the vault auto-locked between render and click.
// `request` is the card the failure belongs to: a continuation whose card
// was already torn down (cancelled paying tab) must not repaint — or
// unlock — the card that replaced it, nor release its signature lock.
function restoreCardWithError(request, error) {
  settleFlight(request);
  if (request && pending !== request) {
    console.warn('[x402] ignoring result for a card that is no longer shown:', error);
    return;
  }
  // Ended in main: no error after it gives Pay back (#1599).
  if (request?.ended) {
    showEnded(request);
    return;
  }
  approveBtn.textContent = 'Pay';
  rejectBtn.disabled = false;
  if (backBtn) backBtn.disabled = false;
  updatePayButton();
  showError(error || 'Payment failed.');
  // Read afresh when the vault may have locked, or when no unlock check is
  // current (one overtaken, or answering while a payment was signed):
  // Pay follows the vault's state now, never an older check's (E2). A
  // reread reads its own.
  if (/locked/i.test(error || '') || (!request?.rereading && !unlockChecked(request))) {
    checkUnlockState(() => pending === request);
  }
}

const EXPIRED_CODE = 'X402_EXPIRED';

// A card whose request main has ended (`EXPIRED_CODE`): its flight settled,
// the reason shown, and Pay off for good; Reject or Back closes it (#1599).
function endCard(request, error) {
  settleFlight(request);
  if (pending !== request) return;
  request.ended = error || 'This payment is no longer pending.';
  showEnded(request);
}

function showEnded(card) {
  approveBtn.textContent = 'Pay';
  approveBtn.disabled = true;
  rejectBtn.disabled = false;
  if (backBtn) backBtn.disabled = false;
  showError(card.ended);
}

// The account a card pays from: the one main read it for, else the
// window's (#1599).
const cardAccountIndex = (card) => (Number.isInteger(card?.account?.index) ? card.account.index : walletState.activeWalletIndex);

const sameAccept = (a, b) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

const REREAD_FAILED_TEXT = "The payment couldn't be read again. Try again in a moment.";

/**
 * Read the card again for main's account now (#1599): main refused Pay
 * because another account is active (`reason: 'account'`), the vault was
 * unlocked on a card read with none (`'unlocked'`), or Refresh found
 * another account (`'refresh'`). The offer chosen stays chosen while main
 * still lists it; an edited grant goes whenever the payer or the offer
 * changed, so no cap follows another token or chain. Nothing was asked or
 * paid; a second Pay is needed.
 */
async function rereadCard(request, { reason = 'account' } = {}) {
  // Each read numbered: Pay stays off until the latest one's answer is
  // drawn and its unlock state read, and an older one's answer, failure or
  // unlock state changes nothing, nor touches a signature begun since
  // (Codex on freedom-browser #1663, B6 and C3).
  const read = (request.rereads ?? 0) + 1;
  request.rereads = read;
  request.rereading = read;
  // An unlock check still out (the card's first, say) answers for the card
  // before this read: nothing of it is written now.
  nextUnlockGeneration(request);
  if (pending === request && !request.signing) approveBtn.disabled = true;
  // Another card now, or a newer read of this one: that one decides.
  const superseded = () => pending !== request || request.rereads !== read;
  // This read still decides the card, with no signature under way.
  const live = () => !superseded() && !request.signing;
  let details = null;
  try {
    details = await window.electronAPI.x402GetDetails({
      webContentsId: request.webContentsId,
      detectionId: request.detectionId,
    });
  } catch (err) {
    console.error('[x402] reading the card again failed:', err);
  }
  if (superseded()) return;
  // A signature under way owns the card: this read changes nothing of it.
  if (request.signing) {
    request.rereading = null;
    return;
  }
  if (!details?.success) {
    // Said, with Pay still off: the check this read overtook (the card's
    // first, say) is read afresh, and Pay follows it (E2).
    restoreCardWithError(request, REREAD_FAILED_TEXT);
    await checkUnlockState(live);
    if (superseded()) return;
    request.rereading = null;
    if (request.signing) return;
    if (unlockChecked(request)) updatePayButton();
    // An unlocked answer repaints the card, which clears its error: said
    // again while this read still owns the card, or its end instead (F1).
    if (request.ended) showEnded(request);
    else showError(REREAD_FAILED_TEXT);
    return;
  }
  const chosen = request.accepts?.[request.selectedAcceptIndex]?.accept;
  const accepts = details.accepts ?? [];
  const kept = chosen ? accepts.findIndex((entry) => sameAccept(entry.accept, chosen)) : -1;
  const payerChanged = !sameAccountAddress(request.account?.address, details.account?.address);
  request.accepts = accepts;
  request.selectedAcceptIndex = kept >= 0 ? kept : details.initialSelectionIndex ?? 0;
  request.account = details.account ?? null;
  if (payerChanged || kept < 0) resetGrantEditor();
  approveBtn.textContent = 'Pay';
  // Drawn with Pay still off (`rereading`): the vault may be locked now.
  renderCard();
  rejectBtn.disabled = false;
  if (backBtn) backBtn.disabled = false;
  await checkUnlockState(live);
  if (superseded()) return;
  request.rereading = null;
  if (request.signing) return;
  // Pay as the card now is (off while the vault is locked), once the
  // card's latest unlock check is written; a newer one still out sets it
  // when it answers.
  if (unlockChecked(request)) updatePayButton();
  // Ended while its unlock state was read (its wait expired): the reason
  // stays, never "Press Pay again" over it (#1599).
  if (request.ended) {
    showEnded(request);
    return;
  }
  const payer = request.account?.address ? truncateAddress(request.account.address) : null;
  if (reason === 'unlocked' && !payerChanged) return;
  if (payerChanged && payer) {
    showError(
      `${reason === 'account' ? 'The active account changed. ' : ''}This payment is now read for ${payer}${kept < 0 ? ', and its options changed: check the one selected' : ''}. Press Pay again to pay from it.`
    );
  } else if (kept < 0) {
    showError('The payment options changed: check the one selected, then press Pay again.');
  } else if (reason === 'account') {
    showError('The active account changed. Check the payment, then press Pay again.');
  } else if (reason === 'tokens') {
    showError("The wallet's token details changed. Check the payment and its allowance, then press Pay again.");
  }
}

// Finalises the subresource "Signing..." state when the detector's
// async sign completes. detectionId-match guards against a stale event
// for a previously-rendered card.
function handleApprovalResult({ detectionId, success, error, cancelled, code }) {
  if (!pending || pending.detectionId !== detectionId) return;
  // Its wait ran out in main: the request has ended, unpaid. The card says
  // so and offers no Pay; Reject or Back closes it (#1599).
  if (!success && code === EXPIRED_CODE) {
    endCard(pending, error);
    return;
  }
  // A held request decided after its page was left: it ends unpaid (main),
  // and the card hands over as a page's does (#1599).
  if (!success && HANDOFF_CODES.has(code)) {
    handOver(pending);
    return;
  }
  if (success) {
    closeAndReset();
    updateX402ConnectionBanner().catch(() => {});
    return;
  }
  if (cancelled) {
    // The request itself is gone (main sends this when the paying tab is
    // destroyed). There is nothing left to retry, so tear the card down —
    // which is also what releases the sidebar if the user had already
    // sent the authorization to the device.
    console.warn(`[x402] approval cancelled: ${error || 'request is gone'}`);
    closeAndReset();
    return;
  }
  restoreCardWithError(pending, error);
}

// `restoreHome`: false when another screen has the sidebar now, so the home
// stays hidden behind it.
async function reject({ restoreHome = true } = {}) {
  if (!pending) {
    closeAndReset({ restoreHome });
    return;
  }
  const id = pending.webContentsId;
  const detectionId = pending.detectionId;
  const cardPage = pending.url;
  const pendingResourceType = pending.resourceType;
  const isSubresource = pending.resourceType && pending.resourceType !== 'mainFrame';
  closeAndReset({ restoreHome });
  try {
    if (isSubresource && detectionId) {
      // Subresource flow: settle the pending approval Promise so the
      // detector returns null and the page sees the 402. No webview
      // navigation — the user is still on whatever page initiated the
      // subresource fetch. Through the one refusal (`refuse`), so nothing
      // offers it again (#1599).
      refuse({ detectionId, resourceType: pendingResourceType });
    } else {
      // mainFrame paywall page: clear the detection and step the webview
      // back (or to about:blank if there is no history). Named by its
      // detection: main ends it only while the tab's detection is still
      // this card's, and runs the Back only while the tab is still on the
      // page that asked (no newer 402, and no navigation started or
      // committed since), checked in the same step as the Back itself, so
      // nothing landing after its check is stepped back from (#1599).
      //
      // The Back is marked here first, through `markHistoryTraversal`: a
      // `goBack()` main issues is otherwise invisible to the renderer's
      // traversal count, and the gateway offer (#70) would take the
      // restored gateway page for a fresh visit and, with "Always open
      // without gateway" on, redirect it straight back off the page the
      // user asked to return to. A tab already on another page than the
      // card's has its detection cleared and is never stepped back.
      const webview = findWebviewByWebContentsId(id);
      if (webview && !samePage(webviewUrl(webview), cardPage)) {
        await window.electronAPI.x402Cancel({ webContentsId: id, detectionId, navigate: false });
      } else {
        if (webview?.canGoBack?.()) markHistoryTraversal(webview);
        await window.electronAPI.x402Cancel({ webContentsId: id, detectionId });
      }
    }
  } catch (err) {
    console.error('[x402] reject/cancel failed:', err);
  }
}

// Whether the tab is on the card's own page (a fragment aside): a tab that
// moved on is never stepped back (#1599).
function samePage(current, cardUrl) {
  if (!cardUrl || current === null) return true;
  const strip = (url) => String(url).split('#')[0];
  return strip(current) === strip(cardUrl);
}

function webviewUrl(webview) {
  try {
    return webview.getURL?.() ?? null;
  } catch {
    return null;
  }
}

// The guest `<webview>` for a paying tab, resolved off the DOM (like
// page-context-menu.js does) so this module needs no `tabs.js` import.
function findWebviewByWebContentsId(webContentsId) {
  for (const webview of document.querySelectorAll?.('webview') || []) {
    try {
      if (webview.getWebContentsId() === webContentsId) return webview;
    } catch {
      // Not attached yet — cannot be the tab that hit the 402.
    }
  }
  return null;
}

function closeAndReset({ restoreHome = true } = {}) {
  screen?.classList.add('hidden');
  if (restoreHome) walletState.identityView?.classList.remove('hidden');
  // The card is gone, so whatever signature it owned is settled — release
  // the sidebar (no-op unless this card holds the lock).
  endSignatureFlight(pending);
  pending = null;
  resetGrantEditor();
  approveBtn.textContent = 'Pay';
  approveBtn.disabled = false;
  rejectBtn.disabled = false;
  if (backBtn) backBtn.disabled = false;
  hideError();
  hideUnlockError();
  if (passwordInput) passwordInput.value = '';
  // The card's Refresh is its own: a newer card starts with it ready
  // (#1599).
  resetRefreshButton();
}

const REFRESH_LABEL = 'Refresh balances';
function resetRefreshButton() {
  if (!insufficientRefreshBtn) return;
  insufficientRefreshBtn.disabled = false;
  const label = insufficientRefreshBtn.querySelector?.('.x402-insufficient-refresh-label');
  if (label) label.textContent = REFRESH_LABEL;
}

async function refreshAfterX402Payment() {
  await refreshBalances(true);
  if (!pending?.webContentsId) return;
  const result = await window.electronAPI.x402RefreshBalances({
    webContentsId: pending.webContentsId,
  });
  if (!result?.success) {
    console.warn('[x402] open-card balance refresh failed:', result?.error);
  }
}

function showError(message) {
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
}

function hideError() {
  errorEl?.classList.add('hidden');
  if (errorEl) errorEl.textContent = '';
}

function showUnlockError(message) {
  if (!unlockError) return;
  unlockError.textContent = message;
  unlockError.classList.remove('hidden');
}

function hideUnlockError() {
  unlockError?.classList.add('hidden');
  if (unlockError) unlockError.textContent = '';
}

/**
 * Refresh the auto-pay banner for the visible tab's committed page. Shows
 * the banner iff there's at least one active cap for that origin. A
 * supplied `originKey` is only a refresh hint, ignored unless it is the
 * visible tab's own key — the banner never paints a site that is not on
 * screen (#764).
 */
// Each banner read, numbered: the banner's site, remaining summary and the
// key its Manage and Disconnect act on are written together, only by the
// latest read, and only while that site is still the page in front
// (#1599).
let bannerReads = 0;
// Sites whose Disconnect is still with main, with how many presses: their
// caps read as none while it runs, so the banner shows what it last knew of
// the site instead (#1599).
const revokingKeys = new Map();
// Sites whose Disconnect failed: their banner says so while their caps
// still stand (#1599).
const failedKeys = new Set();
// The last summary each site's banner showed from a read that could be
// made: what it shows while it can't tell, or while a Disconnect runs.
const knownSummaries = new Map();

const CHECK_FAILED_TEXT = "Couldn't check the allowances.";

function paintBanner(key, text) {
  if (bannerSiteEl) bannerSiteEl.textContent = key;
  if (bannerRemainingEl) bannerRemainingEl.textContent = text;
  currentBannerKey = key;
  bannerEl.classList.remove('hidden');
}

function hideBanner() {
  bannerEl.classList.add('hidden');
  currentBannerKey = null;
}

// The banner for `key` as last known: its summary (and why it may be
// stale), or none; never another site's buttons.
function paintKnown(key, note = null) {
  const summary = knownSummaries.get(key);
  if (!summary) {
    hideBanner();
    return;
  }
  const failed = failedKeys.has(key) ? DISCONNECT_FAILED_TEXT : null;
  paintBanner(key, [summary, failed ?? note].filter(Boolean).join('. '));
}

/**
 * The banner for the page in front, from a read of its site's caps that
 * says whether it could be made (`x402ReadPermissions`): main's mirror
 * drops a site's caps while a revoke runs or a read fails, which says
 * nothing of what the core holds. While the site's own Disconnect runs, or
 * while its caps can't be read, it shows what it last knew of that site,
 * never another site's buttons (#1599).
 */
export async function updateX402ConnectionBanner(originKey = null) {
  if (!bannerEl) return;

  const activeKey = getPermissionKey(getActivePageUrl());
  if (originKey && originKey !== activeKey) return;
  const key = activeKey;
  const read = ++bannerReads;
  const current = () => read === bannerReads && getPermissionKey(getActivePageUrl()) === key;

  if (!key) {
    hideBanner();
    return;
  }
  if (revokingKeys.get(key)) {
    paintKnown(key);
    return;
  }

  let answer = null;
  try {
    answer = await window.electronAPI.x402ReadPermissions?.(key);
  } catch (err) {
    console.error('[x402] failed to refresh banner:', err);
  }
  if (!current()) return;
  if (answer?.read !== true) {
    paintKnown(key, CHECK_FAILED_TEXT);
    return;
  }
  const forOrigin = answer.permissions || [];
  let summary = null;
  try {
    summary = forOrigin.length ? await formatRemainingSummary(forOrigin) : null;
  } catch (err) {
    console.error('[x402] failed to describe the allowances:', err);
  }
  if (!current()) return;
  if (forOrigin.length === 0) {
    knownSummaries.delete(key);
    failedKeys.delete(key);
    hideBanner();
    return;
  }
  summary ??= `${forOrigin.length} auto-pay allowance${forOrigin.length === 1 ? '' : 's'}`;
  knownSummaries.set(key, summary);
  paintBanner(key, failedKeys.has(key) ? `${summary}. ${DISCONNECT_FAILED_TEXT}` : summary);
}

// Render the per-origin remaining-cap summary. Single asset → sum and
// show "X SYMBOL left". Multi-asset → list each per-symbol remaining
// joined with " + " (typical multi-accept case is 2 caps, fits the
// banner width easily). Caps missing token-registry metadata
// (unrecognised asset) get a generic per-cap entry so the count is
// still surfaced even if we can't name the asset.
async function formatRemainingSummary(perms) {
  // tokens:get-token returns an `{success, token}` envelope — unwrap it.
  const enriched = await Promise.all(
    perms.map(async (p) => {
      const r = await window.tokens.getToken(`${p.chainId}:${p.asset}`);
      return { perm: p, asset: r?.token ?? null };
    })
  );

  // Aggregate remaining per symbol so two caps on the same asset
  // (different chains, same symbol — e.g. USDC on Base + USDC on
  // Ethereum) sum into one display entry rather than appearing twice.
  const bySymbol = new Map();
  for (const { perm, asset } of enriched) {
    let remaining = BigInt(perm.capAmount) - BigInt(perm.spentAmount);
    if (remaining < 0n) remaining = 0n;
    const symbol = asset?.symbol ?? `chain ${perm.chainId}`;
    const decimals = typeof asset?.decimals === 'number' ? asset.decimals : 0;
    const existing = bySymbol.get(symbol);
    if (existing) {
      existing.remaining += remaining;
    } else {
      bySymbol.set(symbol, { remaining, decimals });
    }
  }

  const parts = [];
  for (const [symbol, { remaining, decimals }] of bySymbol) {
    parts.push(`${formatRawTokenBalance(remaining.toString(), decimals)} ${symbol}`);
  }
  return `${parts.join(' + ')} left`;
}

/**
 * Revoke every auto-pay allowance of `originKey` (or the banner's site).
 * Resolves true only when main confirms it. Either way the banner is
 * painted again for the page in front: a confirmed Disconnect takes the
 * site's banner away; a refused or failed one leaves it, with its
 * Disconnect, saying so, since the allowances may still stand (#1599).
 */
export async function disconnectX402(originKey) {
  const key = originKey || currentBannerKey;
  if (!key) return false;
  let result = null;
  revokingKeys.set(key, (revokingKeys.get(key) || 0) + 1);
  try {
    result = await window.electronAPI.x402RevokeAllForOrigin({ origin: key });
  } catch (err) {
    console.error('[x402] revoke-all failed:', err);
  } finally {
    const left = (revokingKeys.get(key) || 1) - 1;
    if (left > 0) revokingKeys.set(key, left);
    else revokingKeys.delete(key);
  }
  const done = result?.success === true;
  if (done) {
    failedKeys.delete(key);
    knownSummaries.delete(key);
  } else {
    if (result) console.error('[x402] revoke-all refused:', result.error);
    failedKeys.add(key);
  }
  // A read for the site from before this answer is no longer the banner's.
  bannerReads += 1;
  if (done && key === currentBannerKey) hideBanner();
  else if (!done && key === currentBannerKey) paintKnown(key);
  // The page in front, whichever site it is, as it stands now.
  if (!revokingKeys.get(key)) updateX402ConnectionBanner().catch(() => {});
  return done;
}

const DISCONNECT_FAILED_TEXT = "Couldn't disconnect. Try again.";

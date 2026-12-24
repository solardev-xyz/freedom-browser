/**
 * Stamp Manager Module
 *
 * The sidebar "Storage" screen: the node's postage batches, each with extend
 * and grow options priced in xDAI, and a warning when the chequebook deposit
 * has run dry. Every purchase goes through the publish setup's pay step
 * (publish-setup.js), which the main-process setup service drives.
 *
 * A batch a site added with swarm_addBatch (#1406) is that site's to fund:
 * its card says so, links back to the site, and offers no Make Bigger. Keep
 * Longer stays, as a quiet "Pay to Keep Longer", for a user who wants to pay
 * on top. Every card warns when its batch is about to expire, has expired, or
 * is nearly full.
 *
 * Uploads move between batches (#1406, restamp-service.js): a card whose batch
 * expires within a week offers to move uploads it stamped that no batch
 * lasting longer was seen to cover onto one that does, and a card above the
 * list gathers the uploads on this device the node's records show no batch
 * paying for (or whose delivery to a live batch Freedom couldn't confirm). Main runs the move; this screen shows its progress.
 */

import { walletState, registerScreenHider, takeSidebar, currentSidebarTurn } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { openPublishSetup } from './publish-setup.js';
import { openPayments, paymentNotes, landedUnread, describeOpenPayments, describePaymentNotes, dismissibleNotes } from './swap-check.js';
import { managedOutside, MANAGED_OUTSIDE_STORAGE } from './managed-node.js';
import { formatDays, formatStorageSize } from './swarm-readiness.js';
import { createTab } from '../tabs.js';

const TTL_WARN_SECONDS = 7 * 86400; // 7 days
const TTL_CRITICAL_SECONDS = 86400; // 1 day
// The fullest collision bucket's share from which a card says the batch is
// nearly full: no chunk can be stamped once one bucket is (the SWIP's
// `fullness`), however little the batch holds overall.
const NEARLY_FULL = 0.75;
// What one stamp covers: a stamped chunk is 4096 bytes of storage.
const CHUNK_BYTES = 4096;
const SVG_NS = 'http://www.w3.org/2000/svg';
// A typed number of days for "Keep Longer" is priced once typing pauses.
const CUSTOM_DAYS_QUOTE_DELAY_MS = 400;
// How often a running move's progress is read.
const MOVE_POLL_MS = 1500;
// How long a finished move's result stays on the screen.
const MOVE_RESULT_MS = 10 * 60_000;
// Uploads a move form names before "and N more".
const LISTED_UPLOADS = 5;
// The most uploads one move takes (restamp-service.js's MAX_MOVE). More move
// in groups: the rest are offered again once a move is done (#1522).
const MAX_MOVE_UPLOADS = 1000;
// How many moves this window sent each upload in, by node wallet
// (`wallet|reference`): past the limit, a form takes those tried least
// first, so a group that keeps failing doesn't keep the rest from ever
// being tried (#1522). Kept to the uploads each wallet's last list had.
const moveAttempts = new Map();
const attemptKey = (wallet, reference) => `${wallet}|${reference}`;

// DOM references
let stampManagerScreen;
let stampManagerBackBtn;
let batchListContainer;
let emptyText;
let loadingStatus;
let loadingText;
let staleNotice;
let scanStatus;
let scanWarning;
let scanWarningText;
let unresolvedDismissBtn;
let recheckBtn;
let noRoomText;
let buyMoreBtn;
let depositWarning;
let depositTopUpBtn;
let openPaymentsText;
let managedOutsideText;
// The open payments the top-up button acknowledges (their ids, as drawn),
// or null; and the notes shown, which its Dismiss dismisses.
let acknowledging = null;
let shownNotes = [];
let notesText;
let dismissNotesBtn;
let moveStatusEl;
let unpaidContainer;
let uploadsError;

let isOpen = false;
let setupState = null;
// Batches in the list last rendered; null until this visit has a list to
// show (the cached one, or its own getStamps).
let batchCount = null;
let loadedKey = null;
let loadRequestId = 0;
// True while this visit's getStamps is in flight: the spinner line shows.
let refreshing = false;
// What the rendered cards show, so a refresh that brings the same list leaves
// them (and any open extension form) alone.
let renderedSignature = null;
// True while the cards on screen are the cache rather than this visit's
// getStamps: their actions are off, and once no refresh is running a line
// says the list may be out of date.
let listStale = false;
// True once this visit's own getStamps list is on screen.
let listFresh = false;
// When the list on screen was asked for: the no-room line dates what it says
// by it (Codex round 35).
let listReadAt = null;
// Whether the card actions (and an open extension form's presets) may start
// an operation.
let actionsLive = false;
// This visit's getStamps failed before the wallet was confirmed while a cached
// list exists: it may be this wallet's, so the screen neither draws it nor
// says "no storage yet" until a state names the wallet. 'waiting' keeps the
// loading line up; 'unknown' (getState failed) shows the stale line instead.
let failedBeforeWallet = null;
// Whether this visit has heard which node wallet is current (getState, or a
// state pushed while open). Until then the cache is not drawn: the wallet may
// have changed while the screen was closed and nothing pushed a state.
let walletConfirmed = false;
// This visit's getState settled without naming a state (it threw or answered
// nothing), so only a push can confirm the wallet now. A list that fails
// after that says it couldn't be checked rather than holding the spinner.
let stateUnanswered = false;
// Bumped on every open, so a getState from an earlier visit lands on nothing.
let openVisit = 0;
// The last non-empty list getStamps returned, when, and for which node
// wallet. A return visit shows it at once while the fresh list loads (#595).
// Profiles run in their own processes, so this never crosses one.
let cachedBatches = null;
// The node wallet the last state with an account named.
let knownWallet = null;
// The node's pinned uploads, each with the batches that stamped its chunks
// (restamp-service.js): null until this visit has read them, or when the node
// can't say (Bee, Ant before v0.5.81).
let pinnedUploads = null;
// The last move main had started when `pinnedUploads` was read: 0 for none,
// -1 when one was running then (the list may be out of date when it ends).
// A move sends it, and main refuses the move if another started since
// (#1522).
let uploadsMove = null;
// The latest read of the uploads with main's last move (readUploads).
let uploadsReadId = 0;
let uploadsRequestId = 0;
// The batches the cards on screen show, which the move offers read.
let shownBatches = [];
// Each open move form's check of its picked batch against the batches shown
// now: one that can no longer take new stamps leaves the picker (Codex
// round 27).
const openMoveChecks = new Set();
// Each card's place for its move offer, by batch ID.
const moveSlots = new Map();
// The move main runs, or ran last, as last read; and the poll that reads it.
let moveStatus = null;
let movePollTimer = null;
// The unpaid-uploads card has its move form open, so a reload leaves it.
let unpaidFormOpen = false;
// A list read again while a batch's countdown isn't confirmed (Codex round
// 32): a price read that recovers changes no count main keys a reload on,
// so "Not known yet" would stay until the screen is opened again.
const TTL_RECHECK_MS = 30_000;
let ttlRecheckTimer = null;
function scheduleTtlRecheck() {
  if (!isOpen || !shownBatches.some((b) => b.ttlKnown === false)) {
    clearTimeout(ttlRecheckTimer);
    ttlRecheckTimer = null;
    return;
  }
  // The deadline already set stands (round 34): redraws for other changes
  // never push it back, and a read that failed (a stale list) arms the next.
  if (ttlRecheckTimer) return;
  ttlRecheckTimer = setTimeout(() => {
    ttlRecheckTimer = null;
    if (isOpen && !refreshing) loadBatchList();
  }, TTL_RECHECK_MS);
}

export function initStampManager() {
  stampManagerScreen = document.getElementById('sidebar-stamp-manager');
  stampManagerBackBtn = document.getElementById('stamp-manager-back');
  batchListContainer = document.getElementById('stamp-batch-list');
  emptyText = document.getElementById('stamp-list-empty');
  loadingStatus = document.getElementById('stamp-list-loading');
  loadingText = document.getElementById('stamp-list-loading-text');
  staleNotice = document.getElementById('stamp-list-stale');
  scanStatus = document.getElementById('stamp-scan-status');
  scanWarning = document.getElementById('stamp-scan-warning');
  scanWarningText = document.getElementById('stamp-scan-warning-text');
  unresolvedDismissBtn = document.getElementById('stamp-unresolved-dismiss');
  recheckBtn = document.getElementById('stamp-list-recheck');
  noRoomText = document.getElementById('stamp-list-no-room');
  buyMoreBtn = document.getElementById('stamp-buy-another-btn');
  depositWarning = document.getElementById('stamp-deposit-warning');
  depositTopUpBtn = document.getElementById('stamp-deposit-topup');
  openPaymentsText = document.getElementById('stamp-open-payments');
  managedOutsideText = document.getElementById('stamp-managed-outside');
  notesText = document.getElementById('stamp-payment-notes');
  dismissNotesBtn = document.getElementById('stamp-dismiss-notes');
  dismissNotesBtn?.addEventListener('click', () => {
    for (const note of dismissibleNotes(shownNotes)) void window.publishSetup?.dismissPaymentNote?.(note.id);
  });
  moveStatusEl = document.getElementById('stamp-move-status');
  unpaidContainer = document.getElementById('stamp-unpaid-uploads');
  uploadsError = document.getElementById('stamp-uploads-error');

  registerScreenHider(() => closeStampManager());

  stampManagerBackBtn?.addEventListener('click', () => closeStampManager());
  // The user's word that they checked the purchase the warning names (main's
  // `unresolvedPurchaseId`, as drawn): main clears that one only (Codex
  // round 30).
  unresolvedDismissBtn?.addEventListener('click', () => {
    const id = unresolvedDismissBtn.dataset.purchase;
    if (id) void window.publishSetup?.dismissUnresolved?.(id);
  });
  // Reads the node again, main's state and this list both: storage a site
  // bought for this wallet can still appear (Codex round 30).
  recheckBtn?.addEventListener('click', () => {
    void window.publishSetup?.watch('storage', true, { fresh: true });
    loadBatchList();
  });
  buyMoreBtn?.addEventListener('click', () => {
    // Straight to the plans only while main lists storage with room; else
    // (no room, or not known yet, the list still loading) through the
    // setup's check, which says a site's storage can still appear first
    // (Codex round 31).
    const room = setupState?.readiness?.roomListed === true;
    closeStampManager();
    openPublishSetup(room ? { plans: true } : {});
  });
  // The top-up, armed here: beside open payments with the ids of those the
  // screen listed, which the user said they checked; the approval follows.
  depositTopUpBtn?.addEventListener('click', () => {
    // Beside open payments the button is the user's word that they checked:
    // main lets the top-up go ahead, and its approval names them.
    startOperation(acknowledging ? { kind: 'deposit', acknowledged: acknowledging } : { kind: 'deposit' });
  });

  window.publishSetup?.onState((state) => {
    const readBefore = setupState?.node?.read ?? null;
    const walletChanged = adoptState(state);
    if (!isOpen) return;
    // Prices an open form drew were of another node read (its run or URL):
    // read again, none offered meanwhile (Codex round 26 on #1571).
    if ((state?.node?.read ?? null) !== readBefore) {
      for (const form of batchListContainer?.querySelectorAll('.stamp-extend-form') || []) form.refreshPrices?.();
    }
    walletConfirmed = true;
    // Another wallet's cards must not stay up while its own list loads.
    if (walletChanged) clearBatchList();
    else showCachedList();
    // Whether Freedom can buy through this node (#1571) decides the cards'
    // Keep Longer and Make Bigger: a change redraws the cards drawn, the
    // list itself unchanged.
    // So does main's word on room, for a full card's advice (round 31): the
    // signature decides whether anything is drawn again.
    if (!walletChanged && renderedSignature !== null) {
      renderBatchList(shownBatches, { stale: !listFresh });
    }
    renderDepositWarning();
    renderScanStatus();
    if (walletChanged || stampsKey(state) !== loadedKey) loadBatchList();
  });
}

export async function openStampManager() {
  if (refuseSubscreenWhileInFlight('Stamp manager screen')) return;

  if (!takeSidebar()) return;
  stampManagerScreen?.classList.remove('hidden');
  isOpen = true;
  loadedKey = null;
  walletConfirmed = false;
  stateUnanswered = false;
  const visit = ++openVisit;
  clearBatchList();
  pinnedUploads = null;
  moveStatus = null;
  renderMoveStatus();
  void window.publishSetup?.watch('storage', true);
  void readMoveStatus();

  renderDepositWarning();
  renderScanStatus();
  loadBatchList();
  let walletChanged = false;
  let confirmed = false;
  try {
    const state = await window.publishSetup?.getState();
    confirmed = Boolean(state);
    walletChanged = adoptState(state || setupState);
  } catch {
    // The push subscription fills it in.
  }
  if (isOpen && visit === openVisit) {
    if (confirmed) walletConfirmed = true;
    else stateUnanswered = true;
    if (walletChanged) {
      clearBatchList();
      loadBatchList();
    } else {
      showCachedList();
      // A list drawn before main's state: its cards drawn again where main's
      // word changes them (a full card's advice on room, round 31).
      if (renderedSignature !== null && batchCount !== null) renderBatchList(shownBatches, { stale: !listFresh });
    }
    // No answer, and none may be pushed: a list that failed meanwhile stops
    // reading "loading" and says it couldn't be checked. (One that fails
    // later sees stateUnanswered in loadBatchList.)
    if (!confirmed && !walletConfirmed && failedBeforeWallet === 'waiting') {
      failedBeforeWallet = 'unknown';
      renderLoadingStatus();
    }
    renderDepositWarning();
    renderScanStatus();
  }
}

export function closeStampManager() {
  if (isOpen) void window.publishSetup?.watch('storage', false);
  isOpen = false;
  clearTimeout(movePollTimer);
  movePollTimer = null;
  clearTimeout(ttlRecheckTimer);
  ttlRecheckTimer = null;
  uploadsRequestId++;
  clearBatchList();
  stampManagerScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
}

function walletKey() {
  return setupState?.account?.walletAddress || null;
}

// Takes a publish-setup state; true when it names a different node wallet
// than the last one, which drops the cached list. A state with no account
// says nothing about which wallet it is.
function adoptState(state) {
  setupState = state;
  const wallet = walletKey();
  if (wallet === null) return false;
  const changed = knownWallet !== null && wallet !== knownWallet;
  knownWallet = wallet;
  if (changed) cachedBatches = null;
  // A list that landed before any state named the wallet is this one's.
  else if (cachedBatches?.wallet === null) cachedBatches.wallet = wallet;
  return changed;
}

// The wallet is known now, so its cached list can show, unless this visit's
// own list has already landed. A list that failed before the wallet was
// known gives way to the cache, or, with none for this wallet, to the empty
// state it held back.
function showCachedList() {
  if (!walletConfirmed || listFresh) return;
  const cached = cachedStampsForWallet();
  if (cached) renderBatchList(cached, { stale: true });
  else if (failedBeforeWallet && !refreshing) renderBatchList([], { stale: true });
}

// This wallet's cached list, its time remaining counted down by the time
// since it was fetched, so a days-old list doesn't show its old expiry.
// A batch whose time ran out since then is shown as not usable rather than
// with its old "Usable" badge. Nothing until this visit knows the wallet.
function cachedStampsForWallet() {
  const wallet = walletKey();
  if (!walletConfirmed || !wallet || cachedBatches?.wallet !== wallet) return null;
  const elapsed = Math.max(0, Math.floor((Date.now() - cachedBatches.fetchedAt) / 1000));
  return cachedBatches.stamps.map((batch) => {
    const ttlSeconds = Math.max(0, (batch.ttlSeconds || 0) - elapsed);
    const ranOut = batch.ttlSeconds > 0 && ttlSeconds === 0;
    return { ...batch, ttlSeconds, ...(ranOut ? { usable: false, pending: false } : {}) };
  });
}

// A finished purchase or a change in the node's batches reloads the list.
function stampsKey(state) {
  const op = state?.operation;
  return `${state?.stamps?.usable}/${state?.stamps?.total}/${op?.id}:${op?.phase}`;
}

function renderDepositWarning() {
  // A node Freedom doesn't run: no buying, extending or topping up here, and
  // why, in their place (#1571). Its storage and deposit are still shown.
  const outside = managedOutside(setupState);
  if (managedOutsideText) managedOutsideText.textContent = outside ? MANAGED_OUTSIDE_STORAGE : '';
  managedOutsideText?.classList.toggle('hidden', !outside);
  if (outside) buyMoreBtn?.classList.add('hidden');
  const chequebook = setupState?.account?.chequebook;
  // Payments that may still land (#1571): the balance can't tell whether
  // they went through, so nothing says "used up" and no plain top-up is
  // offered; they are listed, beside "I checked, top up anyway". Likewise
  // right after a landing, until a balance read since its receipt is shown.
  const open = openPayments(setupState);
  const landed = landedUnread(setupState);
  // A balance whose last read failed is last known: it says nothing now.
  const unread = setupState?.accountError === true || setupState?.account?.stale === true;
  const managed = Boolean(chequebook) && chequebook.managed !== false;
  // What of Freedom's may still land is listed whoever tops the book up (a
  // node's own configuration included); only a book Freedom tops up offers
  // "I checked, top up anyway".
  const evidence = open.length > 0 || Boolean(landed);
  const checkFirst = managed && evidence;
  const dry = managed && Boolean(chequebook.needsTopUp) && !evidence && !unread;
  depositWarning?.classList.toggle('hidden', !dry);
  if (openPaymentsText) {
    openPaymentsText.textContent = evidence
      ? [landed ? 'Freedom verified a top-up; it is reading the balance again.' : '', describeOpenPayments(open)].filter(Boolean).join(' ')
      : '';
  }
  openPaymentsText?.classList.toggle('hidden', !evidence);
  acknowledging = checkFirst ? open.map((payment) => payment.id) : null;
  // Payments never confirmed, past their day: noted, with Dismiss.
  shownNotes = paymentNotes(setupState);
  if (notesText) notesText.textContent = describePaymentNotes(shownNotes);
  notesText?.classList.toggle('hidden', shownNotes.length === 0);
  dismissNotesBtn?.classList.toggle('hidden', dismissibleNotes(shownNotes).length === 0);
  if (depositTopUpBtn) depositTopUpBtn.textContent = checkFirst ? 'I checked, top up anyway' : 'Top Up Deposit';
  depositTopUpBtn?.classList.toggle('hidden', !(dry || (checkFirst && !unread)) || !setupState?.canBuy);
}

// Ant's search for storage this wallet bought before (#510,
// /health.walletScan). While publish setup holds on it, the list may be
// missing batches the wallet owns, so the screen shows the search and its
// progress instead of "You have no storage yet". Readiness carries the
// message (publish-setup-service.js); this screen shows its `scanMessage`
// when set, since the setup screen's wording promises storage plans that
// never appear here.
// The search for this wallet's storage while it holds the plans, as main
// carries it on every readiness answer (`searchHold`): a loss of peers
// never hides it (Codex round 29).
function scanHold() {
  return setupState?.readiness?.searchHold ?? null;
}

function renderScanStatus() {
  const hold = scanHold();
  if (scanStatus) {
    scanStatus.textContent = hold?.message || '';
    scanStatus.classList.toggle('hidden', !hold);
  }
  // The search gave up (30 minutes without progress): the hold is released,
  // and the warning setup shows says why the list may be incomplete; no
  // "you have no storage" beside it (Codex round 28).
  // So does a purchase of this wallet that may have paid for a batch the
  // node doesn't list: said here as main words it, whatever else is ready.
  const readiness = setupState?.readiness;
  const stalled = !hold && readiness?.search === 'stalled';
  const warning = readiness?.unresolvedPurchase || (stalled ? readiness.searchStalledMessage : null);
  scanWarning?.classList.toggle('hidden', !warning);
  if (scanWarningText) scanWarningText.textContent = warning || '';
  // A purchase that may have paid: the user says when they checked it, by
  // its id as drawn (Codex round 30).
  const purchase = readiness?.unresolvedPurchase && typeof readiness.unresolvedPurchaseId === 'string' ? readiness.unresolvedPurchaseId : '';
  if (unresolvedDismissBtn) unresolvedDismissBtn.dataset.purchase = purchase;
  unresolvedDismissBtn?.classList.toggle('hidden', !purchase);
  renderEmptyText();
  // The uploads card's "no destination yet" follows the same search and
  // purchase facts, so it changes with them.
  renderUnpaidUploads();
}

function renderEmptyText() {
  // "You have no storage yet" only on a list read now that is empty and a
  // search for this wallet's storage that finished: never while /stamps
  // loads, after a read that failed (the stale notice says that), during
  // the search, or after it gave up (Codex round 28).
  // Positive evidence only (Codex round 29): a list this visit read, not
  // being read again, after main's state for this visit, both saying none,
  // and a search main reports finished, with no purchase that may have paid.
  const readiness = setupState?.readiness;
  const none =
    batchCount === 0 &&
    listFresh &&
    !refreshing &&
    walletConfirmed &&
    setupState?.stamps?.known === true &&
    setupState.stamps.total === 0 &&
    readiness?.search === 'done' &&
    !readiness?.unresolvedPurchase &&
    scanHold() === null;
  // What the node lists now, never "you have no storage": storage a site
  // bought for this wallet can still appear after the search reports done
  // (Codex round 30). Check Again reads it again.
  emptyText?.classList.toggle('hidden', !none);
  // The same when batches are listed but none has room (Codex round 31):
  // main's caveat, on the same evidence, the list read and agreeing, with
  // room as the cards count it (a propagating batch with room takes uploads
  // too), and dated by the list's read: a fact, never a verdict (round 35).
  const noRoom =
    batchCount > 0 &&
    listFresh &&
    !refreshing &&
    walletConfirmed &&
    Number.isSafeInteger(listReadAt) &&
    typeof readiness?.siteStorageCaveat === 'string' &&
    readiness?.roomListed !== true &&
    readiness?.search === 'done' &&
    !readiness?.unresolvedPurchase &&
    scanHold() === null &&
    !shownBatches.some((b) => hasUploadRoom(b));
  if (noRoomText && noRoom) {
    noRoomText.textContent = `When Freedom read your node's list at ${clockTime(listReadAt)}, none of the storage in it had room for new uploads. Storage a site bought for this wallet can still appear after a restore: the node looks for that after its own search, which can take several minutes, and this list updates on its own.`;
  }
  noRoomText?.classList.toggle('hidden', !noRoom);
  recheckBtn?.classList.toggle('hidden', !none && !noRoom);
}

// That storage a site bought for this wallet can still appear, said before
// any advice to get more while no batch listed has room (Codex round 31):
// the node looks for it only after its own search reports done.
const SITE_STORAGE_CAVEAT = 'Storage a site bought for this wallet can still appear after a restore.';

// A time of day, as the approvals card dates its facts.
function clockTime(at) {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// The cards, the count and the buy button's wording go together, so they are
// only ever set as one snapshot: this wallet's cached list, or this visit's
// getStamps. Clearing drops all three, so the empty text stays hidden until a
// visit knows the list is empty. The button stays (with the neutral "Buy
// Storage") so a slow or stuck /stamps never leaves the screen without a way
// to buy.
function clearBatchList() {
  if (batchListContainer) batchListContainer.innerHTML = '';
  moveSlots.clear();
  shownBatches = [];
  unpaidFormOpen = false;
  if (unpaidContainer) {
    unpaidContainer.innerHTML = '';
    unpaidContainer.classList.add('hidden');
  }
  renderUploadsError(null);
  // Another wallet's uploads, or its answer still on the way, never show
  // for this one.
  pinnedUploads = null;
  uploadsRequestId += 1;
  batchCount = null;
  renderedSignature = null;
  refreshing = false;
  listStale = false;
  listFresh = false;
  actionsLive = false;
  failedBeforeWallet = null;
  renderLoadingStatus();
  if (buyMoreBtn) buyMoreBtn.textContent = 'Buy Storage';
}

// The spinner line while /stamps loads: in place of the list on a first
// visit, over the cached cards on a return one.
function renderLoadingStatus() {
  const show = isOpen && (refreshing || failedBeforeWallet === 'waiting');
  loadingStatus?.classList.toggle('hidden', !show);
  if (loadingText) {
    // Any list on screen, even an empty one, is being checked; only a screen
    // with no list yet is loading it.
    loadingText.textContent = !show
      ? ''
      : batchCount === null
        ? 'Loading your storage…'
        : 'Checking for changes…';
  }
  // Cached cards left after a refresh that failed: they may be out of date
  // (a batch expired or topped up since), and their actions are off. With
  // no cards to show, the read failed and says so: never "no storage".
  const unreadEmpty = batchCount === 0 && !listFresh;
  staleNotice?.classList.toggle(
    'hidden',
    !(isOpen && !refreshing && (listStale || unreadEmpty || failedBeforeWallet === 'unknown'))
  );
  if (staleNotice) staleNotice.textContent = listStale ? STALE_LIST_TEXT : UNREAD_LIST_TEXT;
}

const STALE_LIST_TEXT =
  "Couldn't check your storage for changes, so this list may be out of date. Keep Longer and Make Bigger come back once it loads: open this screen again to retry.";
const UNREAD_LIST_TEXT =
  "Freedom couldn't read your storage list, so it can't say what this wallet owns. Open this screen again to retry.";

async function loadBatchList() {
  const requestId = ++loadRequestId;
  const askedAt = Date.now();
  loadedKey = stampsKey(setupState);
  refreshing = true;
  failedBeforeWallet = null;
  renderLoadingStatus();
  // A list being read again may be out of date: no "no storage yet" meanwhile.
  renderEmptyText();
  let stamps;
  try {
    const result = await window.swarmNode?.getStamps();
    if (!isOpen || requestId !== loadRequestId) return;
    if (result?.success) {
      stamps = result.stamps || [];
      // A wallet change starts a new request, so this list is the current
      // wallet's (or, before any state named one, the first wallet's).
      cachedBatches =
        stamps.length > 0 ? { wallet: knownWallet, stamps, fetchedAt: Date.now() } : null;
    }
  } catch {
    if (!isOpen || requestId !== loadRequestId) return;
  }
  // A failed refresh keeps this wallet's cached list rather than claiming
  // it has no storage; its cards stay without actions, as they may be stale.
  refreshing = false;
  if (stamps) {
    listReadAt = askedAt;
    renderBatchList(stamps);
    // What each batch keeps is read against this list, never a cached one.
    void readUploads();
    return;
  }
  const cached = cachedStampsForWallet();
  if (cached) return renderBatchList(cached, { stale: true });
  // A cached list nobody has matched to a wallet yet: drawing it could show
  // another wallet's cards, and drawing nothing would say "no storage yet"
  // for a wallet that has some. Wait for the wallet (showCachedList).
  // If getState has already settled without a state, nothing but a push will
  // confirm the wallet, so say the list couldn't be checked instead of
  // holding a spinner no hand-off will ever clear.
  if (!walletConfirmed && cachedBatches) {
    failedBeforeWallet = stateUnanswered ? 'unknown' : 'waiting';
    renderLoadingStatus();
    return;
  }
  renderBatchList([], { stale: true });
}

async function startOperation(request) {
  const turn = currentSidebarTurn();
  const result = await window.publishSetup?.arm(request);
  // A refusal (another purchase still running, say) is shown on the setup
  // screen, over the operation that is in the way; one on open payments as
  // their ids, which Setup lists live.
  const blocked = result && !result.ok && result.blocked === true && Array.isArray(result.open);
  const error = result && !result.ok && !blocked ? result.error || 'Could not start.' : null;
  // Only while this screen still has the sidebar: a screen that took it
  // meanwhile (a Send) keeps it, and Setup shows the operation when it is
  // opened next (#1599).
  if (!isOpen || turn !== currentSidebarTurn()) return;
  closeStampManager();
  // With the result a refusal speaks of, so Setup drops it once that changes.
  openPublishSetup({ error, open: blocked ? result.open.map((payment) => payment.id) : null, about: error ? (result.operation ?? null) : null });
}

// ============================================
// Batch list rendering
// ============================================

// What a card shows and acts on. Batches carry fields that drift on every
// /stamps call (expiresApprox, the exact ttlSeconds), so comparing whole
// batches would rebuild the cards on every refresh.
function cardSignature(batch) {
  const ttl = batch.ttlSeconds;
  const stored = storedBytes(batch);
  return [
    batch.batchId,
    batch.usable,
    batch.pending,
    batch.expired === true,
    batch.sizeBytes,
    stored === null ? batch.usagePercent : formatStoredSize(stored),
    batch.fullness >= NEARLY_FULL,
    // Whether it is full, and of which kind, from main's one reading
    // (stamp-service.js `full`, `takesNewStamps`): a batch that fills
    // between refreshes is drawn again (Codex round 27).
    isFull(batch),
    batch.isMutable === true,
    batch.takesNewStamps === true,
    batch.fundedBy || null,
    batch.relay || null,
    batch.depth,
    batch.ttlKnown === false,
    // A nearly full or full batch's facts follow main's word on room (rounds
    // 31, 35), and whether a batch propagates with room.
    batch.fullness >= NEARLY_FULL || isFull(batch) ? setupState?.readiness?.roomListed ?? null : null,
    batch.propagating === true,
    formatDuration(ttl),
    ttl > 0 && ttl < TTL_CRITICAL_SECONDS
      ? 'critical'
      : ttl > 0 && ttl < TTL_WARN_SECONDS
        ? 'warn'
        : '',
  ];
}

// A stale list (the cache, before or without a fresh /stamps) is drawn with
// its Keep Longer / Make Bigger buttons disabled: the batch may have expired
// or changed since. A fresh list with the same signature turns them on in
// place, so the cards (and any open form) stay.
function renderBatchList(stamps, { stale = false } = {}) {
  if (!batchListContainer) return;

  const signature = JSON.stringify([
    stamps.map(cardSignature),
    setupState?.canBuy,
    (setupState?.sizes || []).map((size) => size.depth),
  ]);
  batchCount = stamps.length;
  failedBeforeWallet = null;
  listStale = stale && stamps.length > 0;
  listFresh = !stale;
  renderLoadingStatus();
  shownBatches = stamps;
  renderEmptyText();
  for (const check of openMoveChecks) check();
  if (signature === renderedSignature) {
    renderUploads();
    setActionsLive(!stale);
    scheduleTtlRecheck();
    return;
  }
  renderedSignature = signature;

  batchListContainer.innerHTML = '';
  moveSlots.clear();
  if (buyMoreBtn) buyMoreBtn.textContent = stamps.length > 0 ? 'Buy More Storage' : 'Buy Storage';
  buyMoreBtn?.classList.toggle('hidden', setupState?.canBuy === false);

  stamps.forEach((batch) => batchListContainer.appendChild(createCard(batch)));
  renderUploads();
  setActionsLive(!stale);
  scheduleTtlRecheck();
}

function createCard(batch) {
  const card = document.createElement('div');
  card.className = 'stamp-batch-card';
  // Usable but full, of either kind: Freedom publishes nothing more with it
  // (main's `publishable`, the core's own batch choice: round 29).
  const fullBatch = batch.usable && batch.publishable === false;
  const status = fullBatch ? 'full' : batch.usable ? 'usable' : batch.pending ? 'pending' : 'unusable';
  if (status === 'unusable' || status === 'full') card.classList.add('unusable');

  const statusBadge = document.createElement('div');
  statusBadge.className = 'stamp-batch-status';
  statusBadge.dataset.status = status;
  statusBadge.textContent =
    status === 'unusable' && batch.expired === true
      ? 'Expired'
      : status === 'pending' && batch.propagating !== true
        // A node without Ant's flag can't tell a new batch from a rejected
        // one: said as not usable yet, never as being confirmed (round 28).
        ? 'Not usable yet'
        : { usable: 'Usable', full: 'Full', pending: 'Confirming', unusable: 'Not usable' }[status];
  card.appendChild(statusBadge);

  // Who added it (#1406): the site, as the core records it. None recorded
  // is no proof the node wallet paid (a batch found after a restore can be
  // a site's with no grant on this device, Codex round 31), and a site
  // recorded is the one that added it, not proof that it pays (round 32).
  const site = siteLabel(batch.fundedBy);
  card.appendChild(createRow('Added by', site || 'No site recorded on this device'));
  // Decimal, like the plans that sold it (#1257).
  card.appendChild(createRow('Size', formatStorageSize(batch.sizeBytes)));
  // What was stored with it, when the node counts its stamps
  // (freedom-hq/pinnow#17); otherwise how full its fullest bucket is.
  const stored = storedBytes(batch);
  card.appendChild(
    stored === null
      ? createRow('Used', `${batch.usagePercent}%`)
      : createRow('Stored', formatStoredSize(stored))
  );

  // Ant's placeholder lifetime is no time (main's `ttlKnown`, Codex round
  // 30): said as unknown. Main gives it no time left, so no move goes to it
  // (moveTargets).
  const ttlRow = createRow('Time remaining', batch.ttlKnown === false ? 'Not known yet' : formatDuration(batch.ttlSeconds));
  const ttlValueEl = ttlRow.querySelector('.stamp-batch-value');
  if (ttlValueEl && batch.ttlSeconds > 0) {
    if (batch.ttlSeconds < TTL_CRITICAL_SECONDS) {
      ttlValueEl.classList.add('ttl-critical');
    } else if (batch.ttlSeconds < TTL_WARN_SECONDS) {
      ttlValueEl.classList.add('ttl-warn');
    }
  }
  card.appendChild(ttlRow);
  const relay = relayLabel(batch.relay);
  if (relay) card.appendChild(createRow('Relay', relay));

  const canExtend = batch.usable && batch.batchId && setupState?.canBuy !== false;
  const warnings = batchWarnings(batch, site);
  if (warnings.length > 0) {
    const wrap = document.createElement('div');
    wrap.className = 'stamp-batch-warnings';
    warnings.forEach((text) => wrap.appendChild(warningCallout(text)));
    card.appendChild(wrap);
  }
  if (expiresSoon(batch)) {
    // Filled once the uploads are read (renderUploads).
    const slot = document.createElement('div');
    slot.className = 'stamp-batch-move';
    card.appendChild(slot);
    moveSlots.set(batchKey(batch.batchId), { slot, batch });
  }

  const idRow = document.createElement('div');
  idRow.className = 'stamp-batch-id';
  const shownId = typeof batch.batchId === 'string' && /^[0-9a-f]{64}$/i.test(batch.batchId) ? batch.batchId : null;
  idRow.textContent = shownId ? `${shownId.slice(0, 8)}…${shownId.slice(-8)}` : '--';
  idRow.title = shownId || '';
  card.appendChild(idRow);

  if (site) {
    // The site that added this storage, as the core records it: its card
    // links there, with no claim that the site pays or renews it (round 33).
    // A user who wants to add time themselves still can, from their node
    // wallet; growing it would change the batch the site added.
    const actions = document.createElement('div');
    actions.className = 'stamp-batch-actions';
    const manageBtn = document.createElement('button');
    manageBtn.type = 'button';
    manageBtn.className = 'stamp-batch-action-btn';
    // A link, not an operation: a stale list leaves it on (setActionsLive).
    manageBtn.dataset.link = 'true';
    // The site that added it, as the core records it: a link there, never a
    // claim that it pays or manages it (Codex round 32).
    manageBtn.textContent = `Open ${site}`;
    manageBtn.title = batch.fundedBy;
    manageBtn.addEventListener('click', () => createTab(batch.fundedBy));
    actions.appendChild(manageBtn);
    card.appendChild(actions);
    if (canExtend) {
      // Its own line: the sidebar is too narrow for both side by side.
      const own = document.createElement('div');
      own.className = 'stamp-batch-actions';
      const ownBtn = document.createElement('button');
      ownBtn.type = 'button';
      ownBtn.className = 'ui-button ui-button--ghost ui-button--sm stamp-batch-self-extend';
      ownBtn.textContent = 'Pay to Keep Longer';
      ownBtn.addEventListener('click', () => showExtensionForm(card, batch, 'duration'));
      own.appendChild(ownBtn);
      card.appendChild(own);
    }
  } else if (canExtend) {
    const actions = document.createElement('div');
    actions.className = 'stamp-batch-actions';

    const extendBtn = document.createElement('button');
    extendBtn.type = 'button';
    extendBtn.className = 'stamp-batch-action-btn';
    extendBtn.textContent = 'Keep Longer';
    extendBtn.addEventListener('click', () => showExtensionForm(card, batch, 'duration'));
    actions.appendChild(extendBtn);

    if (largerSizes(batch).length > 0) {
      const growBtn = document.createElement('button');
      growBtn.type = 'button';
      growBtn.className = 'stamp-batch-action-btn';
      growBtn.textContent = 'Make Bigger';
      growBtn.addEventListener('click', () => showExtensionForm(card, batch, 'size'));
      actions.appendChild(growBtn);
    }

    card.appendChild(actions);
  }
  return card;
}

// The origin that added a batch, as the card names it: the host
// of a web origin, any other origin (an ENS name, bzz://myapp.eth) as it is,
// and a content-hash origin (bzz://<64 hex>, ipfs://bafy…) by the ends of its
// hash, the way the card shows its batch ID: whole, it would run past the
// card in the Added by row, the Open button and the warnings. The button's
// tooltip keeps the full origin. Null when no site is recorded.
const HASH_HOST_MIN = 24;
function siteLabel(origin) {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.host;
    const host = url.host;
    if (host.length >= HASH_HOST_MIN && !host.includes('.')) {
      return `${url.protocol}//${host.slice(0, 8)}…${host.slice(-8)}`;
    }
  } catch {
    // A bare name (myapp.eth) is no URL.
  }
  return origin;
}

// A relay host as main checked it (stamp-service.js relayHost): shown only
// in that form, never a string as the node gave it (#1571).
function relayLabel(relay) {
  return typeof relay === 'string' && /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/.test(relay) ? relay : null;
}

/** Bytes stored with the batch, or null when the node doesn't count them. */
function storedBytes(batch) {
  return Number.isSafeInteger(batch.stampedChunks) && batch.stampedChunks >= 0
    ? batch.stampedChunks * CHUNK_BYTES
    : null;
}

// Same units as the card's Size row, so one card never spells kB two ways.
// Stored bytes are whole chunks (4096 each), so a non-empty batch is >= 4 kB.
function formatStoredSize(bytes) {
  // The node counts only the stamps it issued itself (Codex round 31).
  if (bytes === 0) return 'Nothing this node stamped';
  return formatStorageSize(bytes);
}

// What a card says of its batch, as observed (Codex round 35): its state
// (expired, coverage ending within TTL_WARN_SECONDS, #1406, nearly full or
// full), what the batches listed beside it show, and who added it. Facts
// only: never that the user needs to, or needn't, pay. Keep Longer, Make
// Bigger and Buy stay on the screen as its actions.
function batchWarnings(batch, site) {
  const addedBy = site ? ` ${site} added it.` : '';
  if (batch.expired === true) {
    return [`Expired, so what only this batch paid for is no longer kept on Swarm.${addedBy}`];
  }
  if (!batch.usable) return [];
  const warnings = [];
  const ttl = batch.ttlSeconds;
  if (ttl > 0 && ttl < TTL_WARN_SECONDS) {
    // When its own coverage ends, and what that means; never which uploads
    // rely on it alone: the node's counts can't prove that (a countdown not
    // confirmed, a move not delivered, a stamp walk that failed).
    warnings.push(`This batch's coverage ends in ${formatDuration(ttl)}. Uploads no other storage pays for stop being kept on Swarm then.${addedBy}`);
  }
  if (batch.fullness >= NEARLY_FULL || isFull(batch)) {
    // A mutable batch keeps taking uploads, each over an earlier stamp in a
    // full bucket (not necessarily the oldest upload): said the same before
    // and once it is full (Codex round 27).
    // Freedom publishes with neither kind once full (the core needs room):
    // a mutable one could only take uploads over earlier ones (round 29).
    // Full is this batch's state, never the inventory's (Codex round 31).
    const full = isFull(batch)
      ? batch.isMutable === true
        ? 'Full: Freedom publishes nothing more with this batch, as new uploads could overwrite earlier ones stored with it.'
        : 'Full: Freedom stores nothing more with this batch.'
      : batch.isMutable === true
        ? 'Nearly full: once it is, Freedom publishes nothing more with it.'
        : 'Nearly full: once it is, Freedom stores nothing more with it.';
    // What the batches listed beside it show (round 34): one that takes new
    // stamps, or one propagating with room, which the core's second pass
    // uploads with though no move goes to it yet.
    const others = shownBatches.filter((b) => b !== batch && b.batchId !== batch.batchId);
    const listedRoom = others.some((b) => takesNewStamps(b));
    const listedPropagating = !listedRoom && others.some((b) => hasUploadRoom(b));
    // Main's word on room too: where the two reads disagree, nothing said
    // of room either way (rounds 34, 35).
    const mainRoom = setupState?.readiness?.roomListed;
    const conflict = typeof mainRoom === 'boolean' && mainRoom !== (listedRoom || listedPropagating || hasUploadRoom(batch));
    let next = '';
    if (conflict) next = ' What your node lists is changing; this screen updates with it.';
    else if (listedRoom) next = ' Your other storage still has room.';
    else if (listedPropagating) next = ' Another batch your node lists is propagating, and takes uploads now.';
    // No batch listed has room, by both reads: a site's storage can still
    // appear (main's caveat, round 31), a fact.
    else if (isFull(batch) && mainRoom === false) next = ` ${SITE_STORAGE_CAVEAT}`;
    warnings.push(full + next + addedBy);
  }
  return warnings;
}

function warningCallout(text, kind = 'warning') {
  const callout = document.createElement('div');
  callout.className = `ui-callout ui-callout--${kind}`;
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('class', 'ui-callout__icon');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '2');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('aria-hidden', 'true');
  const paths =
    kind === 'success' ? ['M20 6 9 17l-5-5'] : ['M12 3l9 16H3z', 'M12 10v4', 'M12 17h.01'];
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    icon.appendChild(path);
  }
  const body = document.createElement('span');
  body.className = 'ui-callout__body';
  body.textContent = text;
  callout.append(icon, body);
  return callout;
}

// Covers an extension form opened while the list was live, too: a reload
// that then fails must not leave its presets able to start an operation.
function setActionsLive(live) {
  actionsLive = live;
  const operations = [
    ...(batchListContainer?.querySelectorAll('.stamp-batch-action-btn') || []),
    ...(batchListContainer?.querySelectorAll('.stamp-batch-self-extend') || []),
    ...(unpaidContainer?.querySelectorAll('.stamp-batch-action-btn') || []),
  ].filter((btn) => btn.dataset.link !== 'true');
  operations.forEach((btn) => {
    // A move offer's buttons also wait for a running move to finish.
    const moving = btn.dataset.move === 'true' && moveRunning();
    // A move form from an out-of-date list stays off (#1522).
    const stale = btn.dataset.stale === 'true';
    // A move form whose pick is no longer offered waits for a new pick.
    const unpicked = btn.dataset.unpicked === 'true';
    btn.disabled = !live || moving || stale || unpicked;
    btn.title = stale
      ? 'This list is out of date: cancel to see what is still offered.'
      : !live
        ? 'Available once your storage list is up to date.'
        : moving
          ? 'Available once the current move is done.'
          : '';
  });
  batchListContainer?.querySelectorAll('.stamp-extend-preset-btn').forEach((btn) => {
    btn.disabled = !live || btn.dataset.quoted !== 'true';
  });
}

// The sizes above this batch's depth (#1257): growing keeps its expiry date.
function largerSizes(batch) {
  if (!Number.isInteger(batch.depth)) return [];
  return (setupState?.sizes || []).filter((size) => size.depth > batch.depth);
}

function createRow(label, value) {
  const row = document.createElement('div');
  row.className = 'stamp-batch-row';
  const labelEl = document.createElement('span');
  labelEl.className = 'stamp-batch-label';
  labelEl.textContent = label;
  const valueEl = document.createElement('span');
  valueEl.className = 'stamp-batch-value';
  valueEl.textContent = value;
  row.appendChild(labelEl);
  row.appendChild(valueEl);
  return row;
}

// ============================================
// Moving uploads to another batch (#1406)
// ============================================

function batchKey(id) {
  return String(id || '')
    .trim()
    .replace(/^0x/i, '')
    .toLowerCase();
}

// A usable batch with under a week left: uploads it stamped may be moved.
function expiresSoon(batch) {
  return batch.usable === true && batch.ttlSeconds > 0 && batch.ttlSeconds < TTL_WARN_SECONDS;
}

function moveRunning() {
  return Boolean(moveStatus && !moveStatus.finishedAt);
}

function countUploads(n) {
  return `${n} upload${n === 1 ? '' : 's'}`;
}

function shortBatchId(id) {
  return id ? `${id.slice(0, 8)}…${id.slice(-8)}` : '--';
}

function uploadLabel(upload) {
  return upload.name || `${upload.reference.slice(0, 8)}…${upload.reference.slice(-8)}`;
}

// The uploads, and the last move main had started before they were read,
// which a move from them sends (`uploadsMove`, #1522).
// A later read, a finished move or an out-of-date list drops an earlier one,
// so its answer never replaces a newer one.
async function readUploads() {
  const readId = ++uploadsReadId;
  const before = walletKey();
  const seen = await lastMoveSeen(readId);
  // Another wallet since (a list read before any state named the wallet is
  // this one's, as the batch list is).
  if (!isOpen || readId !== uploadsReadId || (before !== null && walletKey() !== before)) return;
  const reading = loadUploads();
  const requestId = uploadsRequestId;
  await reading;
  if (requestId !== uploadsRequestId || readId !== uploadsReadId) return;
  uploadsMove = pinnedUploads ? seen : null;
  // The tries counted for uploads this wallet no longer has go.
  const wallet = walletKey();
  if (pinnedUploads && wallet !== null) {
    const listed = new Set(pinnedUploads.map((upload) => attemptKey(wallet, upload.reference)));
    for (const key of moveAttempts.keys()) {
      if (key.startsWith(`${wallet}|`) && !listed.has(key)) moveAttempts.delete(key);
    }
  }
}

// Main's last move: its number once it has ended, 0 for none, -1 while one
// runs or when the answer can't be read (a move from that list is then
// refused as out of date). A move running that this window didn't start
// shows here as its own does, and is followed until it ends. An answer
// older than what this window knows (a later move, or this one ended)
// changes nothing.
async function lastMoveSeen(readId) {
  let result;
  try {
    result = await window.swarmNode?.getMoveStatus?.();
  } catch {
    return -1;
  }
  if (!result?.success) return -1;
  const status = result.status || null;
  if (!status) return 0;
  const known = moveStatus;
  if (known && (known.id > status.id || (known.id === status.id && known.finishedAt))) {
    return known.finishedAt ? known.id : -1;
  }
  if (status.finishedAt) return status.id;
  if (isOpen && readId === uploadsReadId && !moveRunning()) {
    moveStatus = status;
    renderMoveStatus();
    setActionsLive(actionsLive);
    scheduleMovePoll();
  }
  return -1;
}

async function loadUploads() {
  const requestId = ++uploadsRequestId;
  let result;
  try {
    result = await window.swarmNode?.getPinnedUploads?.();
  } catch (err) {
    // No offers then; the cards show as they did, and the notice says why.
    result = { success: false, error: err?.message };
  }
  if (!isOpen || requestId !== uploadsRequestId) return;
  pinnedUploads =
    result?.success && result.supported !== false && Array.isArray(result.uploads)
      ? result.uploads
      : null;
  // A list that failed says so, rather than read as one with nothing to
  // move (#1520). An empty list, or a node without the stamp counts, is
  // quiet.
  renderUploadsError(
    result && !result.success ? result.error || 'Open this screen again to retry.' : null
  );
  renderUploads();
}

function renderUploadsError(message) {
  if (!uploadsError) return;
  uploadsError.textContent = message
    ? `Couldn't check which of your uploads need moving. ${message}`
    : '';
  uploadsError.classList.toggle('hidden', !message);
}

function renderUploads() {
  renderUnpaidUploads();
  for (const entry of moveSlots.values()) fillMoveOffer(entry);
  setActionsLive(actionsLive);
}

// The batch counts that can show an upload is kept. A move that failed part
// way, timed out or was cut off still leaves the chunks it stamped counted on
// its batch, though some never reached Swarm; main reports those batches as
// `undelivered` until a move to them succeeds, so they don't count here and
// the upload stays on offer.
function provenBatches(upload) {
  const undelivered = new Set(Array.isArray(upload.undelivered) ? upload.undelivered : []);
  return upload.batches.filter((b) => !undelivered.has(b.batchId));
}

// The move candidates for this batch: uploads it stamped that no batch
// outliving it was seen to stamp (and deliver) in full. A conservative
// candidate list for a move, not proof that nothing else keeps them (Codex
// rounds 33, 34): never shown as such.
function keptOnlyBy(batch) {
  if (!pinnedUploads) return [];
  const id = batchKey(batch.batchId);
  const lasts = new Map(
    shownBatches.map((b) => [batchKey(b.batchId), b.usable === true ? b.ttlSeconds || 0 : 0])
  );
  return pinnedUploads.filter(
    (upload) =>
      upload.batches.some((b) => b.batchId === id) &&
      !provenBatches(upload).some(
        (b) =>
          b.batchId !== id &&
          b.chunks >= upload.chunks &&
          (lasts.get(b.batchId) || 0) > batch.ttlSeconds
      )
  );
}

// Uploads on this device that none of the node's batches pays for in full:
// what expired batches kept. Once Ant restarts it forgets an expired batch's
// stamps (and drops the batch from the list), so their chunks read as stamped
// by none. Until then it lists the batch as expired and still counts what it
// stamped, which pays for nothing either. One published with a batch that is
// still listed is left out: the node has no record of those stamps (an older
// Ant issued them, say), and they are most likely still paid for.
//
// Ant counts a chunk stamped by two batches in both, so the live counts can't
// simply be summed: two live batches that stamped the same half would read as
// paying for all of it. An upload is paid for when one live batch covers it;
// or, failing that, when only live batches stamped it and between them they
// stamped every chunk (no chunk unstamped, so none is left over). With an
// expired or undelivered batch beside them the overlap can't be told, and
// the upload is listed: moving it again costs space, not the content.
function unpaidUploads() {
  if (!pinnedUploads || !listFresh) return [];
  const expired = new Set();
  const listed = new Set();
  for (const b of shownBatches) {
    (b.expired === true ? expired : listed).add(batchKey(b.batchId));
  }
  return pinnedUploads.filter((upload) => {
    if (!Number.isSafeInteger(upload.chunks)) return false;
    if (upload.publishedWith && listed.has(upload.publishedWith)) return false;
    if (upload.unstamped > 0) return true;
    const proven = provenBatches(upload);
    const live = proven.filter((b) => !expired.has(b.batchId));
    if (live.some((b) => b.chunks >= upload.chunks)) return false;
    if (live.length < upload.batches.length) return true;
    return live.reduce((n, b) => n + b.chunks, 0) < upload.chunks;
  });
}

// An upload a live batch your node lists stamped in full, whose delivery
// Freedom couldn't confirm (main marks the batch undelivered until a move to
// it succeeds): the batch, or null. Never "not paid for" (Codex round 34):
// what was stamped is known, whether the push completed isn't.
function unconfirmedBy(upload) {
  const undelivered = new Set(Array.isArray(upload.undelivered) ? upload.undelivered : []);
  if (undelivered.size === 0 || !Number.isSafeInteger(upload.chunks)) return null;
  const live = new Set(shownBatches.filter((b) => b.expired !== true && b.batchId).map((b) => batchKey(b.batchId)));
  return upload.batches.find((b) => undelivered.has(b.batchId) && live.has(b.batchId) && b.chunks >= upload.chunks) ?? null;
}

// No batch record at all and nothing in the publish history: an older Ant,
// or Bee, keeps no record this one can read, so a live batch may still pay
// for it. A failed move's mark changes nothing here (Codex round 35): it is
// evidence about that attempt only.
function noRecord(upload) {
  return !upload.publishedWith && upload.batches.length === 0;
}

// The one verdict the card gives (Codex round 35), only where it is
// positively established: stamps on record, every one from a batch the node
// lists as expired, and no chunk without a recorded stamp.
function expiredOnly(upload) {
  if (!Number.isSafeInteger(upload.chunks) || upload.unstamped !== 0 || upload.batches.length === 0) return false;
  const expired = new Set(shownBatches.filter((b) => b.expired === true && b.batchId).map((b) => batchKey(b.batchId)));
  return upload.batches.every((b) => expired.has(b.batchId));
}

// What the node records of an upload, as facts: which batches stamped it
// and how much (and which of those it lists as expired), the chunks with no
// recorded stamp, and a delivery not confirmed. Counts alone can't show
// which chunks two batches share, so nothing is concluded from them.
function uploadFacts(upload) {
  const by = unconfirmedBy(upload);
  if (by) return `stamped in full by ${shortBatchId(by.batchId)}, delivery not confirmed`;
  if (expiredOnly(upload)) return 'stamped only by batches your node lists as expired';
  const expired = new Set(shownBatches.filter((b) => b.expired === true && b.batchId).map((b) => batchKey(b.batchId)));
  const listed = new Set(shownBatches.filter((b) => b.batchId).map((b) => batchKey(b.batchId)));
  const undelivered = new Set(Array.isArray(upload.undelivered) ? upload.undelivered : []);
  const known = Number.isSafeInteger(upload.chunks);
  const facts = [];
  // Published with a batch the node no longer lists (Ant forgets an expired
  // batch's stamps once it restarts): said, never taken as expired.
  if (upload.publishedWith && upload.batches.length === 0 && !listed.has(upload.publishedWith)) {
    facts.push(`published with ${shortBatchId(upload.publishedWith)}, not listed now`);
  }
  facts.push(...upload.batches.map((b) => {
    const state = expired.has(b.batchId) ? ', expired' : listed.has(b.batchId) ? '' : ', not listed';
    const share = known ? `${Math.min(b.chunks, upload.chunks)} of ${upload.chunks} chunks` : `${b.chunks} chunks`;
    return `${shortBatchId(b.batchId)}${state}: ${share}${undelivered.has(b.batchId) ? ', delivery not confirmed' : ''}`;
  }));
  if (!known) facts.push('chunk count not known');
  else if (upload.unstamped > 0) facts.push(upload.unstamped === upload.chunks ? 'no stamp on record' : `${upload.unstamped} of ${upload.chunks} chunks with no stamp on record`);
  const tried = [...undelivered].filter((id) => !upload.batches.some((b) => b.batchId === id));
  if (tried.length > 0) facts.push(`a move to ${tried.map(shortBatchId).join(', ')} not confirmed`);
  return facts.join('; ');
}

// Whether a batch is full, can be published with, or can take new stamps:
// main's one answer each (swarm-service.js, carried on the batch by
// stamp-service.js), never worked out here (Codex round 28).
function isFull(batch) {
  return batch.full === true;
}
function takesNewStamps(batch) {
  return batch.takesNewStamps === true;
}
// Room for new uploads, as Ant and the core's second pass count it: a batch
// that takes new stamps, or one propagating with room. The cards and the
// no-room line say the same by this; a move goes only where
// takesNewStamps (moveTargets).
function hasUploadRoom(batch) {
  return takesNewStamps(batch) || (batch.propagating === true && !isFull(batch));
}

// Where uploads can move, longest-lasting first: a batch that can take new
// stamps without overwriting any (takesNewStamps), outliving the one they
// leave (`from`, if any). A full batch is left out: an immutable one takes
// no more, and a mutable one could overwrite.
function moveTargets(from = null) {
  const fromId = from ? batchKey(from.batchId) : null;
  return shownBatches
    .filter(
      (b) =>
        takesNewStamps(b) &&
        b.batchId &&
        batchKey(b.batchId) !== fromId &&
        b.ttlSeconds > (from ? from.ttlSeconds : 0)
    )
    .sort((a, b) => b.ttlSeconds - a.ttlSeconds);
}

function moveButton(text, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'stamp-batch-action-btn';
  btn.dataset.move = 'true';
  btn.textContent = text;
  btn.addEventListener('click', onClick);
  return btn;
}

// `statusOf`: each row's own status, when the uploads listed differ.
function uploadList(uploads, statusOf = null) {
  const list = document.createElement('div');
  list.className = 'stamp-move-uploads';
  uploads.slice(0, LISTED_UPLOADS).forEach((upload) => {
    const item = document.createElement('div');
    item.className = 'stamp-move-upload';
    item.textContent = statusOf ? `${uploadLabel(upload)} · ${statusOf(upload)}` : uploadLabel(upload);
    item.title = upload.reference;
    list.appendChild(item);
  });
  if (uploads.length > LISTED_UPLOADS) {
    const more = document.createElement('div');
    more.className = 'stamp-move-upload';
    more.textContent = `and ${uploads.length - LISTED_UPLOADS} more`;
    list.appendChild(more);
  }
  return list;
}

// An expiring card's offer: the move candidates its batch stamped (keptOnlyBy),
// and a way to move them to one that lasts longer. Nothing when there is no
// such batch: the card says when its coverage ends, and its own actions stay.
function fillMoveOffer({ slot, batch }) {
  if (slot.dataset.formOpen === 'true') return;
  slot.innerHTML = '';
  const uploads = keptOnlyBy(batch);
  const targets = moveTargets(batch);
  if (uploads.length === 0 || targets.length === 0) return;
  const text = document.createElement('div');
  text.className = 'stamp-extend-cost';
  text.textContent =
    uploads.length === 1
      // The move Freedom can offer, as observed: no claim that nothing else
      // keeps them (Codex round 34).
      ? 'Freedom can move one upload this batch stamped to a batch that lasts longer.'
      : `Freedom can move ${countUploads(uploads.length)} this batch stamped to a batch that lasts longer.`;
  const actions = document.createElement('div');
  actions.className = 'stamp-batch-actions';
  actions.appendChild(
    moveButton('Move Uploads', () =>
      showMoveForm(slot, uploads, () => moveTargets(batch), {
        listUploads: true,
        // Main checks again that the target outlasts it (round 32).
        from: batch,
        done: () => fillMoveOffer({ slot, batch }),
      })
    )
  );
  slot.append(text, actions);
}

// What the card says when no batch can take the uploads now, by the
// screen's own search and purchase facts (Codex round 30): facts only, never
// that the user needs to, or needn't, pay (round 35). Where main and this
// list disagree on room, nothing categorical (round 35).
function noDestination(them) {
  const readiness = setupState?.readiness;
  const live = shownBatches.filter((b) => b.expired !== true);
  const mainRoom = readiness?.roomListed;
  if (typeof mainRoom === 'boolean' && mainRoom !== live.some((b) => hasUploadRoom(b))) {
    return 'What your node lists is changing; this screen updates with it.';
  }
  const none = `No batch your node lists can take ${them} now.`;
  if (live.some((b) => b.usable !== true && (b.pending === true || b.propagating === true))) {
    // Usable is not yet room: said as "can take them" (round 31).
    return `${none} A batch your node lists isn't usable yet: once it can take ${them}, you can move ${them} there.`;
  }
  if (readiness?.unresolvedPurchase) return `${none} A storage purchase may have been paid: the warning above says more.`;
  // Finding storage is not yet room for these (round 32): said as "can take".
  if (scanHold()) return `${none} Your node is still looking for storage this wallet owns: once it lists some that can take ${them}, you can move ${them} there.`;
  if (readiness?.search === 'stalled') return `${none} Your node couldn't finish looking for storage this wallet owns: the warning above says more.`;
  if (live.some((b) => takesNewStamps(b) && b.ttlKnown === false)) {
    return `${none} Your node hasn't confirmed how long a batch it lists lasts: once it has, that batch may take ${them}.`;
  }
  // No batch listed has room, by both reads: a site's storage can still
  // appear (main's caveat, round 31), a fact.
  if (readiness?.search === 'done' && mainRoom === false) return `${none} ${SITE_STORAGE_CAVEAT}`;
  return none;
}

// The card above the list for uploads no batch is seen to pay for in full.
function renderUnpaidUploads() {
  if (!unpaidContainer || unpaidFormOpen) return;
  unpaidContainer.innerHTML = '';
  const uploads = unpaidUploads();
  unpaidContainer.classList.toggle('hidden', uploads.length === 0);
  if (uploads.length === 0) return;

  // Three kinds, each said as observed (Codex rounds 31 to 35): stamped only
  // by batches the node lists as expired (the one verdict, "not paid for");
  // stamped in full by a live batch with its delivery unconfirmed; and the
  // rest, whose coverage the node's records can't establish either way. Each
  // row says what the node records of it.
  const kindOf = (upload) => (unconfirmedBy(upload) ? 'unconfirmed' : expiredOnly(upload) ? 'expired' : 'unknown');
  const count = (kind) => uploads.filter((u) => kindOf(u) === kind).length;
  const expired = count('expired');
  const unconfirmed = count('unconfirmed');
  const unknown = count('unknown');
  const card = document.createElement('div');
  card.className = 'stamp-batch-card stamp-unpaid-card';
  const badge = document.createElement('div');
  badge.className = 'stamp-batch-status';
  badge.dataset.status = 'unusable';
  badge.textContent =
    expired === uploads.length ? 'Not paid for'
      : expired > 0 ? 'Some not paid for'
        : unconfirmed === uploads.length ? 'Delivery not confirmed'
          : 'Coverage not known';
  card.appendChild(badge);
  card.appendChild(createRow('Uploads on this device', String(uploads.length)));
  card.appendChild(uploadList(uploads, uploadFacts));

  const targets = moveTargets();
  const wrap = document.createElement('div');
  wrap.className = 'stamp-batch-warnings';
  const one = uploads.length === 1;
  const them = one ? 'it' : 'them';
  const these = one ? 'this' : 'these';
  const pronoun = (n) => (n === 1 ? 'it' : 'them');
  // Said as what the node's records show, never as a fact about Swarm.
  const sentences = [];
  if (expired > 0) {
    sentences.push(expired === uploads.length
      ? `Every stamp your node records for ${these} is from a batch it lists as expired, so no storage it lists pays for ${them}, and Swarm may drop ${them}.`
      : `For ${expired} of these, every stamp your node records is from a batch it lists as expired.`);
  }
  if (unconfirmed > 0) {
    const by = unconfirmedBy(uploads.find((u) => kindOf(u) === 'unconfirmed'));
    sentences.push(unconfirmed === uploads.length && one
      ? `Batch ${shortBatchId(by.batchId)} stamped all of it, but Freedom couldn't confirm its delivery.`
      : `${unconfirmed} of these ${unconfirmed === 1 ? 'was' : 'were'} stamped in full by a batch your node lists, but Freedom couldn't confirm ${unconfirmed === 1 ? 'its' : 'their'} delivery.`);
  }
  if (unknown > 0) {
    sentences.push(unknown === uploads.length
      ? `Your node's records can't show whether storage pays for ${these} in full.`
      : `For ${unknown} of these, your node's records can't show whether storage pays for ${pronoun(unknown)} in full.`);
  }
  const first = sentences.join(' ');
  wrap.appendChild(
    warningCallout(targets.length > 0 ? `${first} You can move ${them} to a batch.` : `${first} ${noDestination(them)}`)
  );
  card.appendChild(wrap);
  const unrecorded = uploads.filter(noRecord).length;
  if (unrecorded > 0) {
    // Not the publish history's, and stamped before this node kept records:
    // a batch the node still has may pay for them.
    const note = document.createElement('div');
    note.className = 'stamp-extend-cost';
    note.textContent = `${
      unrecorded === uploads.length
        ? one
          ? 'It is'
          : 'They are'
        : `${unrecorded} of ${uploads.length} ${unrecorded === 1 ? 'is' : 'are'}`
    } not in your publish history, so if an older Swarm node stored ${pronoun(unrecorded)}, a batch may still pay for ${pronoun(unrecorded)}.`;
    card.appendChild(note);
  }

  if (targets.length > 0) {
    const slot = document.createElement('div');
    slot.className = 'stamp-batch-move';
    const actions = document.createElement('div');
    actions.className = 'stamp-batch-actions';
    actions.appendChild(
      moveButton('Move to a Batch', () => {
        unpaidFormOpen = true;
        showMoveForm(slot, uploads, () => moveTargets(), {
          listUploads: false,
          done: () => {
            unpaidFormOpen = false;
            renderUnpaidUploads();
          },
        });
      })
    );
    slot.appendChild(actions);
    card.appendChild(slot);
  }
  unpaidContainer.appendChild(card);
}

function targetLabel(batch) {
  const site = siteLabel(batch.fundedBy);
  const left = `${formatDuration(batch.ttlSeconds)} left`;
  return [shortBatchId(batch.batchId), left, site].filter(Boolean).join(' · ');
}

// Pick the batch and start the move. `done` puts the slot back as it was.
// `targetsNow` gives the batches a move may go to now, by the offer's own
// rule (moveTargets): the picker is filled from it, and filled again from
// it on every list refresh.
function showMoveForm(slot, uploads, targetsNow, { listUploads, done, from = null }) {
  const targets = targetsNow();
  // The last move main had started when these uploads were read: the form
  // sends it with its own group, however the list changes while it is open.
  const seenMove = uploadsMove;
  slot.dataset.formOpen = 'true';
  slot.innerHTML = '';
  const form = document.createElement('div');
  form.className = 'stamp-extend-form';

  const heading = document.createElement('div');
  heading.className = 'stamp-extend-heading';
  const moving = groupToMove(uploads);
  heading.textContent =
    moving.length < uploads.length
      ? `Move ${moving.length} of ${countUploads(uploads.length)} to another batch`
      : `Move ${countUploads(uploads.length)} to another batch`;
  form.appendChild(heading);
  if (listUploads) form.appendChild(uploadList(moving));

  const field = document.createElement('label');
  field.className = 'ui-field ui-field--sm';
  const label = document.createElement('span');
  label.className = 'ui-field__label';
  label.textContent = 'Move to';
  const select = document.createElement('select');
  select.className = 'ui-field__control';
  // The batches offered, as the picker lists them now. A pick that is no
  // longer offered is never swapped for another: the picker asks again.
  let offered = targets;
  const fillTargets = (batches, picked) => {
    select.innerHTML = '';
    const ask = document.createElement('option');
    ask.value = '';
    ask.textContent = 'Pick a batch';
    if (!batches.some((batch) => batch.batchId === picked)) select.appendChild(ask);
    batches.forEach((batch) => {
      const option = document.createElement('option');
      option.value = batch.batchId;
      option.textContent = targetLabel(batch);
      select.appendChild(option);
    });
    select.value = batches.some((batch) => batch.batchId === picked) ? picked : '';
  };
  fillTargets(targets, targets[0].batchId);
  field.append(label, select);
  const target = document.createElement('div');
  target.className = 'stamp-move-target';
  target.appendChild(field);
  form.appendChild(target);

  const note = document.createElement('div');
  note.className = 'stamp-extend-cost';
  note.textContent =
    'Each is stamped with that batch and stored on Swarm again, at the same address. It takes space on that batch; there is nothing to pay.';
  if (moving.length < uploads.length) {
    const rest = uploads.length - moving.length;
    note.textContent += ` A move takes up to ${MAX_MOVE_UPLOADS} at a time; ${
      rest === 1 ? 'the other one is' : `the other ${rest} are`
    } offered again once this one is done.`;
  }
  form.appendChild(note);

  const errorEl = document.createElement('div');
  errorEl.className = 'stamp-extend-custom-error hidden';
  errorEl.setAttribute('role', 'alert');
  form.appendChild(errorEl);

  const actions = document.createElement('div');
  actions.className = 'stamp-batch-actions';
  // The picker against the batches shown now: a batch that can no longer
  // take new stamps (it filled, or went) leaves it; with none left, Move
  // goes off and Cancel shows what is still offered.
  const checkTargets = () => {
    if (!form.isConnected) {
      openMoveChecks.delete(checkTargets);
      return;
    }
    // The same rule as the offer, on the batches shown now: new labels and
    // lifetimes, newly eligible batches kept (Codex round 28).
    const before = select.value;
    offered = targetsNow();
    fillTargets(offered, before);
    if (offered.length === 0) {
      emptied = true;
      moveBtn.dataset.stale = 'true';
      moveBtn.disabled = true;
      errorEl.textContent = 'No batch shown can take these uploads now. Cancel shows what is still offered.';
      errorEl.classList.remove('hidden');
    } else if (emptied) {
      // Batches can take them again, on this same form: a pick asks again
      // (Codex round 29).
      emptied = false;
      delete moveBtn.dataset.stale;
      errorEl.textContent = 'Batches can take these uploads again. Pick one.';
      errorEl.classList.remove('hidden');
    } else if (before && select.value !== before) {
      errorEl.textContent = 'The batch you picked can no longer take new uploads. Pick one.';
      errorEl.classList.remove('hidden');
    }
    syncMove();
  };
  // Whether the picker had nothing to offer at its last check.
  let emptied = false;
  // Move goes only with a batch picked from what is offered now.
  const syncMove = () => {
    moveBtn.dataset.unpicked = select.value ? '' : 'true';
    if (moveBtn.dataset.stale !== 'true') moveBtn.disabled = !select.value || !actionsLive || moveRunning();
  };
  select.addEventListener('change', () => {
    if (select.value) errorEl.classList.add('hidden');
    syncMove();
  });
  openMoveChecks.add(checkTargets);
  const close = () => {
    openMoveChecks.delete(checkTargets);
    slot.dataset.formOpen = '';
    done();
    setActionsLive(actionsLive);
  };
  const moveBtn = moveButton('Move', async () => {
    // Nothing picked from what is offered now: never sent.
    if (offered.length === 0 || !offered.some((batch) => batch.batchId === select.value)) return;
    moveBtn.disabled = true;
    const refused = await requestMove(
      moving.map((upload) => upload.reference),
      select.value,
      seenMove,
      from?.batchId ?? null
    );
    if (!form.isConnected) return;
    if (refused) {
      errorEl.textContent = refused.error;
      errorEl.classList.remove('hidden');
      // Main found the batch can't take them on its fresh read: the list is
      // read again, and the picker with it (Codex round 28); meanwhile the
      // old pick is no pick, so Move stays off (round 29).
      if (refused.batchesChanged) {
        select.value = '';
        syncMove();
        if (isOpen) void loadBatchList();
        return;
      }
      // A form from an out-of-date list never sends again: Cancel shows
      // what is still offered.
      if (refused.stale) moveBtn.dataset.stale = 'true';
      moveBtn.disabled = refused.stale || !actionsLive || moveRunning();
      return;
    }
    close();
  });
  actions.appendChild(moveBtn);
  form.appendChild(actions);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'stamp-extend-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', close);
  form.appendChild(cancelBtn);

  slot.appendChild(form);
  setActionsLive(actionsLive);
}

// The uploads one move takes: all of them, or past the limit the ones tried
// least, in the list's order among equals.
function groupToMove(uploads) {
  if (uploads.length <= MAX_MOVE_UPLOADS) return uploads;
  const wallet = walletKey();
  const tries = (upload) => moveAttempts.get(attemptKey(wallet, upload.reference)) || 0;
  return [...uploads].sort((a, b) => tries(a) - tries(b)).slice(0, MAX_MOVE_UPLOADS);
}

// Asks main to start the move, with the last move main had started when
// the form's uploads were read (-1 when unknown, which main refuses);
// `{ error, stale }` to show, or null once it runs. A list main says is out
// of date is dropped at once, offers and all, and read again.
// `fromBatchId`: the batch the uploads leave, for an expiring card's offer:
// main checks on its fresh read that the target outlasts it.
async function requestMove(references, batchId, seenMove, fromBatchId = null) {
  const wallet = walletKey();
  let result;
  try {
    result = await window.swarmNode?.moveUploads(
      references,
      batchId,
      Number.isSafeInteger(seenMove) ? seenMove : -1,
      ...(fromBatchId ? [fromBatchId] : [])
    );
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  if (!result?.ok) {
    if (result?.stale && isOpen) {
      pinnedUploads = null;
      uploadsMove = null;
      uploadsRequestId += 1;
      uploadsReadId += 1;
      renderUploads();
      void readUploads();
    }
    return { error: result?.error || 'Could not start the move.', stale: result?.stale === true, batchesChanged: result?.batchesChanged === true };
  }
  for (const reference of references) {
    const key = attemptKey(wallet, reference);
    moveAttempts.set(key, (moveAttempts.get(key) || 0) + 1);
  }
  moveStatus = result.status || null;
  if (isOpen) {
    renderMoveStatus();
    scheduleMovePoll();
  }
  return null;
}

async function readMoveStatus() {
  let result = null;
  try {
    result = await window.swarmNode?.getMoveStatus?.();
  } catch {
    // Read again on the next poll, or the next visit.
  }
  if (!isOpen) return;
  const wasRunning = moveRunning();
  if (result?.success) moveStatus = result.status || null;
  renderMoveStatus();
  // The move offers wait while one runs.
  setActionsLive(actionsLive);
  if (moveRunning()) {
    scheduleMovePoll();
  } else if (wasRunning) {
    // Just finished, this move or (another window's) a later one: the
    // batches' stamp counts and what each keeps changed.
    // The uploads read before say nothing of what needs moving now, so no
    // offer or open form works from them, nor from a list read meanwhile,
    // until the list is read again: a form opened in between would send the
    // group just moved (#1522).
    pinnedUploads = null;
    uploadsMove = null;
    uploadsRequestId += 1;
    uploadsReadId += 1;
    closeMoveForms();
    renderUploads();
    loadBatchList();
  }
}

function closeMoveForms() {
  for (const { slot } of moveSlots.values()) slot.dataset.formOpen = '';
  unpaidFormOpen = false;
}

function scheduleMovePoll() {
  clearTimeout(movePollTimer);
  movePollTimer = setTimeout(() => {
    movePollTimer = null;
    void readMoveStatus();
  }, MOVE_POLL_MS);
}

// Above the list: a running move's progress, then for a while its result.
function renderMoveStatus() {
  if (!moveStatusEl) return;
  moveStatusEl.innerHTML = '';
  const status = moveStatus;
  const shown =
    isOpen && status && (!status.finishedAt || Date.now() - status.finishedAt < MOVE_RESULT_MS);
  moveStatusEl.classList.toggle('hidden', !shown);
  if (!shown) return;
  const total = status.items.length;
  const to = shortBatchId(status.batchId);

  if (!status.finishedAt) {
    const line = document.createElement('div');
    line.className = 'connect-ledger-status';
    const spinner = document.createElement('span');
    spinner.className = 'connect-ledger-status-spinner';
    const text = document.createElement('span');
    const finished = status.items.filter((i) => i.state === 'done' || i.state === 'failed').length;
    const p = status.progress;
    const chunks =
      p && p.split > 0 ? `${Math.min(p.sent, p.split)} of ${p.split} chunks stored again` : null;
    const which = total > 1 ? `${Math.min(finished + 1, total)} of ${total}` : null;
    text.textContent = `Moving ${countUploads(total)} to ${to}${
      which || chunks ? `: ${[which, chunks].filter(Boolean).join(', ')}` : ''
    }…`;
    line.append(spinner, text);
    moveStatusEl.appendChild(line);
    return;
  }

  const failed = status.items.filter((i) => i.state === 'failed');
  if (failed.length === 0) {
    moveStatusEl.appendChild(
      warningCallout(
        `Moved ${countUploads(total)} to ${to}. Swarm keeps ${
          total === 1 ? 'it' : 'them'
        } as long as that batch lasts.`,
        'success'
      )
    );
    return;
  }
  // The failed uploads by why: a move can fail one upload's PUT, then stop
  // the rest for another reason (its record not saved, #1521).
  const byReason = new Map();
  for (const item of failed) {
    const group = byReason.get(item.error) || [];
    group.push(item);
    byReason.set(item.error, group);
  }
  // Past a few reasons, the first and the last (the one that stopped the
  // move, if any) are named, and the others counted, so the stop stays in
  // sight.
  let groups = [...byReason];
  let others = '';
  if (groups.length > 3) {
    const middle = groups.slice(1, -1).reduce((n, [, items]) => n + items.length, 0);
    others = `${middle} more not moved, for other reasons.`;
    groups = [groups[0], groups.at(-1)];
  }
  const parts = groups.map(([reason, items]) => {
    const names = items
      .slice(0, LISTED_UPLOADS)
      .map((i) => uploadLabel(i))
      .join(', ');
    const more = items.length > LISTED_UPLOADS ? ` and ${items.length - LISTED_UPLOADS} more` : '';
    return `Not moved: ${names}${more}.${reason ? ` ${reason}` : ''}`;
  });
  if (others) parts.splice(1, 0, others);
  const notMoved = parts.join(' ');
  const moved = total - failed.length;
  moveStatusEl.appendChild(
    warningCallout(
      `${moved > 0 ? `Moved ${moved} of ${countUploads(total)} to ${to}. ` : ''}${notMoved}`
    )
  );
}

// ============================================
// Extension form (inline within batch card)
// ============================================

function showExtensionForm(card, batch, type) {
  card.querySelector('.stamp-extend-form')?.remove();

  const form = document.createElement('div');
  form.className = 'stamp-extend-form';

  const heading = document.createElement('div');
  heading.className = 'stamp-extend-heading';
  heading.textContent =
    type === 'duration' ? 'Keep your storage longer' : 'Make it bigger, same expiry date';
  form.appendChild(heading);

  const presetRow = document.createElement('div');
  presetRow.className = 'stamp-extend-presets';
  form.appendChild(presetRow);

  if (type === 'duration') form.appendChild(createCustomDaysRow(batch));

  const statusEl = document.createElement('div');
  statusEl.className = 'stamp-extend-cost';
  statusEl.textContent = 'Getting prices…';
  form.appendChild(statusEl);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'stamp-extend-cancel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', () => form.remove());
  form.appendChild(cancelBtn);

  card.appendChild(form);
  form.refreshPrices = () => {
    presetRow.innerHTML = '';
    statusEl.textContent = 'Getting prices…';
    for (const custom of form.querySelectorAll('.stamp-extend-custom')) custom.refreshPrices?.();
    void loadExtensionOptions(form, presetRow, statusEl, batch, type);
  };
  void loadExtensionOptions(form, presetRow, statusEl, batch, type);
}

async function loadExtensionOptions(form, presetRow, statusEl, batch, type) {
  // Only the latest read draws: an earlier one may be another node's.
  const read = (form.priceRead = (form.priceRead || 0) + 1);
  let options;
  try {
    options = await window.publishSetup?.getExtendOptions(batch.batchId, batch.depth);
  } catch (err) {
    options = { error: err.message };
  }
  if (!isOpen || !form.isConnected || form.priceRead !== read) return;

  const entries =
    type === 'duration'
      ? (options?.durations || []).map((option) => ({
          label: `+${formatDays(option.days)}`,
          option,
          request: { kind: 'extend', batchId: batch.batchId, days: option.days },
        }))
      : (options?.sizes || []).map((option) => ({
          label: `Up to ${formatStorageSize(option.usableBytes)}`,
          option,
          request: { kind: 'extend', batchId: batch.batchId, days: 0, depth: option.depth },
        }));

  entries.forEach(({ label, option, request }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stamp-extend-preset-btn';
    btn.textContent = option.quote ? `${label} · ${option.quote.price.display} xDAI` : label;
    btn.dataset.quoted = option.quote ? 'true' : '';
    btn.disabled = !option.quote || !actionsLive;
    btn.addEventListener('click', () => startOperation(request));
    presetRow.appendChild(btn);
  });

  const error = options?.error || entries.find((e) => e.option.error)?.option.error;
  const site = siteLabel(batch.fundedBy);
  statusEl.textContent =
    error ||
    (site
      // Who pays this time, and nothing of who paid before (round 33); in
      // what: xBZZ the wallet holds, xDAI swapped for any it lacks (round 34).
      ? `Your node wallet pays to extend the batch ${site} added: with xBZZ it holds, and xDAI swapped for any it lacks.`
      : 'Your node wallet pays, as for a new plan: with xBZZ it holds, and xDAI swapped for any it lacks.');
}

// "Keep Longer" by any number of days (#1257): a days field and a button
// that prices what was typed, then starts the extension like the presets.
function createCustomDaysRow(batch) {
  const maxDays = setupState?.maxDays || 3650;
  const wrap = document.createElement('div');
  wrap.className = 'stamp-extend-custom';

  const row = document.createElement('div');
  row.className = 'stamp-extend-custom-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'stamp-extend-days-input';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'Days';
  input.setAttribute('aria-label', 'Other number of days');
  const btn = document.createElement('button');
  btn.type = 'button';
  // A preset button to setActionsLive, so a stale list turns it off too.
  btn.className = 'stamp-extend-preset-btn stamp-extend-custom-btn';
  btn.textContent = 'Other number of days';
  btn.dataset.quoted = '';
  btn.disabled = true;
  row.append(input, btn);

  const errorEl = document.createElement('div');
  errorEl.className = 'stamp-extend-custom-error hidden';
  errorEl.setAttribute('role', 'alert');
  wrap.append(row, errorEl);

  let timer = null;
  let requestId = 0;
  let pricedDays = null;
  const showError = (message) => {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
    input.classList.toggle('error', Boolean(message));
  };
  const setButton = (label, quotedDays) => {
    pricedDays = quotedDays;
    btn.textContent = label;
    btn.dataset.quoted = quotedDays ? 'true' : '';
    btn.disabled = !quotedDays || !actionsLive;
  };

  const priceTyped = () => {
    clearTimeout(timer);
    requestId++;
    const text = input.value.trim();
    const days = /^\d+$/.test(text) ? Number(text) : null;
    if (days === null || days < 1 || days > maxDays) {
      setButton('Other number of days', null);
      showError(text ? `Enter a whole number of days from 1 to ${maxDays}.` : '');
      return;
    }
    showError('');
    setButton(`+${formatDays(days)} · …`, null);
    const id = requestId;
    timer = setTimeout(async () => {
      let result;
      try {
        result = await window.publishSetup?.quote({
          kind: 'extend',
          batchId: batch.batchId,
          days,
        });
      } catch (err) {
        result = { quote: null, error: err.message };
      }
      if (id !== requestId || !input.isConnected) return;
      if (result?.quote) {
        setButton(`+${formatDays(days)} · ${result.quote.price.display} xDAI`, days);
      } else {
        setButton(`+${formatDays(days)}`, null);
        showError(result?.error || 'Could not get a price from the Swarm node.');
      }
    }, CUSTOM_DAYS_QUOTE_DELAY_MS);
  };
  input.addEventListener('input', priceTyped);
  // Another node read: what was typed is priced again (Codex round 26).
  wrap.refreshPrices = priceTyped;
  btn.addEventListener('click', () => {
    if (!pricedDays) return;
    startOperation({ kind: 'extend', batchId: batch.batchId, days: pricedDays });
  });
  return wrap;
}

function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '--';
  const days = Math.floor(seconds / 86400);
  if (days > 0) return `${days} day${days === 1 ? '' : 's'}`;
  const hours = Math.floor(seconds / 3600);
  if (hours > 0) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const mins = Math.floor(seconds / 60);
  return `${mins} minute${mins === 1 ? '' : 's'}`;
}

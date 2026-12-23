/**
 * Publisher Identities Module
 *
 * Sidebar sub-screen listing origins and managing each origin's active Swarm
 * publisher identity.
 */

import { walletState, registerScreenHider, takeSidebar, currentSidebarTurn, startNavigation, showHomeIfUnowned, holdSidebar } from './wallet-state.js';
import { refuseSubscreenWhileInFlight, isSignatureInFlight } from './signature-flight.js';
import { escapeHtml } from './wallet-utils.js';
import { showVaultUnlock } from './vault-unlock.js';
import { showPublisherIdentityCreate, turnOffFeedAutoApprove, feedAutoApproveNote } from './publisher-identity-create.js';
import {
  BEE_WALLET_IDENTITY_ID,
  getActivePublisherIdentity,
  identityLabel,
  renderPublisherIdentitySelector,
} from './publisher-identity-selector.js';

let screen;
let backBtn;
let filterInput;
let listContainer;
let emptyMessage;
let listView;
let detailView;
let detailOrigin;
let detailSelector;
let detailNote;

let cachedEntries = [];
let activeDetailOrigin = null;
let activeDetailState = null;

export function initPublisherIdentities() {
  screen = document.getElementById('sidebar-publisher-identities');
  backBtn = document.getElementById('publisher-identities-back');
  filterInput = document.getElementById('publisher-identity-filter');
  listContainer = document.getElementById('publisher-identity-list');
  emptyMessage = document.getElementById('publisher-identity-empty');
  listView = document.getElementById('publisher-identity-list-view');
  detailView = document.getElementById('publisher-identity-detail');
  detailOrigin = document.getElementById('publisher-identity-detail-origin');
  detailSelector = document.getElementById('publisher-identity-selector');
  detailNote = document.getElementById('publisher-identity-detail-note');

  registerScreenHider(() => closePublisherIdentities());

  backBtn?.addEventListener('click', () => {
    // A dismissal: a detail (or its unlock) still on its way opens nothing
    // over the list, or over the home Back brings back (#1599).
    startNavigation();
    if (activeDetailOrigin) {
      showPublisherIdentityList();
    } else {
      closePublisherIdentities();
    }
  });

  filterInput?.addEventListener('input', () => {
    const query = filterInput.value.toLowerCase().trim();
    renderList(cachedEntries, query);
  });
}

export async function openPublisherIdentities() {
  if (refuseSubscreenWhileInFlight('Publisher identities screen')) return;
  // The list is read first: a newer request, a dismissal (a tab picked) or
  // a screen that took the sidebar meanwhile (a Send the user started, say)
  // wins, and this opens nothing (#1599).
  const turn = startNavigation();

  // Held while the list is read, before anything shows: a site payment a
  // signature held back waits for it (#1599).
  const releaseRead = holdSidebar();
  let entries;
  try {
    entries = await reloadEntries();
  } finally {
    releaseRead();
  }
  if (turn !== currentSidebarTurn()) return;
  // The list's cache only from the read that shows it (#1599).
  cachedEntries = entries;
  if (filterInput) filterInput.value = '';
  showPublisherIdentityList();

  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');
}

export function closePublisherIdentities() {
  screen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  resetDetailState();
}

function renderList(entries, query) {
  if (!listContainer) return;

  const filtered = query
    ? entries.filter((entry) => entry.origin.toLowerCase().includes(query))
    : entries;

  listContainer.innerHTML = '';

  if (filtered.length === 0) {
    emptyMessage?.classList.remove('hidden');
    if (emptyMessage) {
      emptyMessage.textContent = query ? 'No matching identities' : 'No publisher identities yet';
    }
    return;
  }

  emptyMessage?.classList.add('hidden');

  for (const entry of filtered) {
    const modeBadge = getModeBadge(entry.identityMode);

    const grantDot = entry.feedGranted
      ? '<span class="publisher-identity-grant-dot" title="Feed access active"></span>'
      : '';

    const feedLabel = entry.feedCount === 1 ? '1 feed' : `${entry.feedCount} feeds`;
    const identityCount = entry.identityCount || 1;
    const identityCountLabel = identityCount === 1 ? '1 identity' : `${identityCount} identities`;

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'publisher-identity-item';
    item.title = entry.origin;
    item.innerHTML = `<div class="publisher-identity-header">
      <span class="publisher-identity-origin">${escapeHtml(truncateOrigin(entry.origin))}</span>
      ${grantDot}
    </div>
    <div class="publisher-identity-meta">
      ${modeBadge}
      <span class="publisher-identity-feeds">${feedLabel}</span>
      <span class="publisher-identity-feeds">${identityCountLabel}</span>
    </div>`;
    item.addEventListener('click', () => openOriginIdentityDetail(entry.origin));
    listContainer.appendChild(item);
  }
}

function getModeBadge(identityMode) {
  if (identityMode === 'app-scoped') {
    return '<span class="publisher-identity-badge badge-app-scoped">App-scoped</span>';
  }
  if (identityMode === 'ethereum-wallet') {
    return '<span class="publisher-identity-badge badge-ethereum-wallet">Ethereum wallet</span>';
  }
  return '<span class="publisher-identity-badge badge-bee-wallet">Ant wallet</span>';
}

function showPublisherIdentityList() {
  resetDetailState();
  detailView?.classList.add('hidden');
  listView?.classList.remove('hidden');
  const query = filterInput?.value.toLowerCase().trim() || '';
  renderList(cachedEntries, query);
}

async function openOriginIdentityDetail(origin, note = '') {
  // After the unlock (its own prompt excepted), only if no screen took the
  // sidebar meanwhile.
  const turn = await ensurePublisherIdentityUnlocked(origin, startNavigation());
  if (turn === null || turn !== currentSidebarTurn()) return;

  activeDetailOrigin = origin;
  detailVisit += 1;
  listView?.classList.add('hidden');
  detailView?.classList.remove('hidden');
  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');
  if (detailOrigin) detailOrigin.textContent = origin;

  await refreshDetail(note);
}

// Each site detail shown, as one visit: one more each time a detail opens
// or the detail is left. What a detail reads or does is written only on
// the visit it started on (#1599).
let detailVisit = 0;
const detailVisitOf = (origin) => {
  const visit = detailVisit;
  return () => detailVisit === visit && activeDetailOrigin === origin;
};

// `isCurrent`: the caller's own check (a cancelled creation's), else the
// detail's visit. `note` null: the note a selection wrote on this visit
// stays, its feed outcome with it, while that identity is still the active
// one (a cancelled creation reads nothing new of the rule, #1599).
async function refreshDetail(note = '', isCurrent = null) {
  // The site this read is for: written only while its detail visit is
  // still the one up, never under another site's or a newer visit (#1599).
  const origin = activeDetailOrigin;
  if (!origin) return;
  const visit = detailVisitOf(origin);
  const current = isCurrent ? () => visit() && isCurrent() : visit;
  const state = await loadOrCreateIdentityState(origin, current);
  if (!current()) return;
  activeDetailState = state;
  if (note === null) {
    const kept = selectionNote.visit === detailVisit && selectionNote.identity && state?.activeIdentityId === selectionNote.identity;
    renderIdentityDetail(kept ? selectionNote.text : '');
    return;
  }
  renderIdentityDetail(note);
}

// The note the latest selection wrote on a detail visit, and the identity
// it names (#1599).
const selectionNote = { visit: null, identity: null, text: '' };

function noteSelection(state, text) {
  selectionNote.visit = detailVisit;
  selectionNote.identity = state?.activeIdentityId ?? null;
  selectionNote.text = text;
  renderIdentityDetail(text);
}

async function loadOrCreateIdentityState(origin, current = () => true) {
  let state = await window.swarmFeedStore.getOriginIdentities(origin);
  if (!state?.activeIdentityId) {
    state = await window.swarmFeedStore.createAppScopedIdentity(origin);
    const entries = await reloadEntries();
    if (current()) cachedEntries = entries;
  }
  return state;
}

function renderIdentityDetail(note) {
  renderPublisherIdentitySelector(detailSelector, activeDetailState, {
    onSelect: (identity) => activateIdentityForDetail(identity),
    onCreateAppScoped: () => createAppScopedIdentityForDetail(),
  });

  if (detailNote) {
    detailNote.textContent = note;
    detailNote.classList.toggle('hidden', !note);
  }
}

/**
 * Unlock the vault for `origin` if it is locked. Resolves the sidebar turn
 * to compare against afterwards: `turn` when no prompt was needed, the
 * unlock prompt's own when one was shown; null when it wasn't unlocked, or
 * another screen took the sidebar before the prompt would have.
 */
async function ensurePublisherIdentityUnlocked(origin, turn) {
  try {
    const status = await window.identity.getStatus();
    if (status.isUnlocked) return turn;
    if (turn !== currentSidebarTurn()) return null;
    const unlocking = showVaultUnlock(origin);
    const promptTurn = currentSidebarTurn();
    await unlocking;
    return promptTurn;
  } catch {
    return null;
  }
}

async function activateIdentityForDetail(identity) {
  // The site this activation is for, kept through its follow-ups: the
  // auto-approve turned off is its own, and the detail is written only
  // while it is still that site's (#1599).
  const origin = activeDetailOrigin;
  if (!origin || !identity) return;
  if (identity.id === activeDetailState?.activeIdentityId) return;
  const visit = detailVisitOf(origin);
  // The latest activation on this visit: an older one finishing after a
  // newer choice writes nothing of it (#1599).
  const activation = ++detailOps;
  const current = () => visit() && activation === detailOps;

  const state =
    identity.id === BEE_WALLET_IDENTITY_ID
      ? await window.swarmFeedStore.ensureAntWalletIdentity(origin, { activate: true })
      : await window.swarmFeedStore.activateFeedIdentity(origin, identity.id);
  if (current()) activeDetailState = state;

  // Read back as for a creation: said off only when it is (#1599).
  const rule = await turnOffFeedAutoApprove(origin);
  const entries = await reloadEntries();
  if (!current()) return;
  cachedEntries = entries;
  noteSelection(state, `${identityLabel(getActivePublisherIdentity(state))} is now active. ${feedAutoApproveNote(rule, IN_SWARM_PERMISSIONS)}`);
}

// Each change of a site's detail by an identity action, numbered: an
// activation, or a creation (activateIdentityForDetail,
// createAppScopedIdentityForDetail). Only the latest writes its list and
// note (#1599).
let detailOps = 0;

async function createAppScopedIdentityForDetail() {
  // The site this creation is for: the detail is written only while it is
  // still that site's visit (#1599). The site's feed auto-approve is turned
  // off by the creation itself (publisher-identity-create.js).
  const origin = activeDetailOrigin;
  if (!origin) return;
  const visit = detailVisit;
  screen?.classList.add('hidden');
  const creating = showPublisherIdentityCreate(origin);
  // The creation screen's turn: one after it is another screen's, which
  // keeps the sidebar whether the creation ends saved or dismissed.
  const turn = currentSidebarTurn();
  const ours = () => activeDetailOrigin === origin && detailVisit === visit;
  let back = null;
  try {
    const state = await creating;
    if (turn !== currentSidebarTurn() || !ours() || !takeSidebar()) {
      if (ours()) resetDetailState();
      // Its turn went to something that took no screen: the home again.
      showHomeIfUnowned();
      return;
    }
    back = currentSidebarTurn();
    // Saved: the newest selection, as it returns; an activation still on
    // its way writes nothing after this. Cancelled: nothing selected, no
    // number moves, and its read writes only if no selection came while it
    // read (`detailOps`, #1599).
    const op = state ? ++detailOps : detailOps;
    const current = () => ours() && back === currentSidebarTurn() && op === detailOps;
    screen?.classList.remove('hidden');
    detailView?.classList.remove('hidden');
    listView?.classList.add('hidden');

    if (state) {
      activeDetailState = state;
      const entries = await reloadEntries();
      if (!current()) return;
      cachedEntries = entries;
      const label = identityLabel(getActivePublisherIdentity(state));
      noteSelection(state, `${label} was created and selected. ${feedAutoApproveNote(state.feedAutoApprove, IN_SWARM_PERMISSIONS)}`);
    } else {
      // Cancelled: the note an earlier selection wrote stays (#1599).
      await refreshDetail(null, current);
    }
  } catch (err) {
    console.error('[PublisherIdentities] Publisher identity creation dismissed:', err);
    // Back on its screen already: a later failure is not a dismissal, and
    // never touches a newer visit.
    if (back !== null) return;
    // A tab change or the sidebar closing dismissed it (the coordinator
    // closes this screen too): the home is back. Another screen dismissed it
    // by taking the sidebar: that screen keeps it, home stays hidden.
    // Another site's detail up by then is that site's.
    if (!ours()) return;
    if (turn === currentSidebarTurn() && !isSignatureInFlight()) closePublisherIdentities();
    else {
      resetDetailState();
      showHomeIfUnowned();
    }
  }
}

// Where the Publisher screen sends the user to turn a site's feed
// auto-approve off when it couldn't be turned off, or checked, here.
const IN_SWARM_PERMISSIONS = "in this site's Swarm permissions";

async function reloadEntries() {
  let entries;
  try {
    entries = (await window.swarmFeedStore?.getAllOrigins?.()) || [];
  } catch {
    entries = [];
  }
  return entries;
}

function resetDetailState() {
  detailVisit += 1;
  activeDetailOrigin = null;
  activeDetailState = null;
  if (detailSelector) detailSelector.innerHTML = '';
  if (detailNote) {
    detailNote.textContent = '';
    detailNote.classList.add('hidden');
  }
}

function truncateOrigin(origin) {
  if (origin.length <= 40) return origin;
  return `${origin.slice(0, 20)}…${origin.slice(-17)}`;
}

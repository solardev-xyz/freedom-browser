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
import { showPublisherIdentityCreate } from './publisher-identity-create.js';
import {
  BEE_WALLET_IDENTITY_ID,
  getActivePublisherIdentity,
  identityChangeFailedNote,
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
// A site's detail as one opening shows it: `{ origin, state, reads,
// actions }`, a new one each time a detail opens, null while the list shows
// or the screen is closed. Each async step captures the opening it began for
// and renders only while it is still the screen's (`detailIs`): a change the
// user asked for goes to main whatever the screen shows by then, and an
// identity made because the site had none is made only for the opening the
// user is on. `reads` numbers its reads of the site's identities, `actions`
// the identity changes the user made on it (see `refreshDetail`).
let detail = null;
const detailIs = (opened) => opened !== null && opened === detail;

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
    if (detail) {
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
  const read = ++entryReads;
  let entries;
  try {
    entries = await readEntries();
  } finally {
    releaseRead();
  }
  if (turn !== currentSidebarTurn()) return;
  // The list's cache only from the read that shows it, and only while no
  // newer read of it came (#1599).
  if (read === entryReads) cachedEntries = entries;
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
  // sidebar meanwhile (#1599).
  const turn = await ensurePublisherIdentityUnlocked(origin, startNavigation());
  if (turn === null || turn !== currentSidebarTurn()) return;

  const opened = { origin, state: null, reads: 0, actions: 0 };
  detail = opened;
  listView?.classList.add('hidden');
  detailView?.classList.remove('hidden');
  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');
  if (detailOrigin) detailOrigin.textContent = origin;

  await refreshDetail(opened, note);
}

/**
 * The site's identities as main has them now, with `note`: a text, or a
 * function of the state read (an identity change's, whose claims come from
 * this final read). A read that fails keeps the identities shown, and the
 * note still shows.
 *
 * `action` is the identity change this refresh ends, numbered from the
 * user's click; a refresh that ends none (the opening's own, a cancelled
 * creation's) passes the number current when it began. Once a newer change
 * began on this opening, this refresh reads and writes nothing: an earlier
 * change answering late, its refusal included, never replaces a later
 * change's note, however long that change's own read takes (#1599).
 */
async function refreshDetail(opened, note = '', action = opened.actions) {
  if (!detailIs(opened) || action !== opened.actions) return;
  // Only the latest read of this opening renders: an older one (a cancelled
  // creation's, an earlier pick's) answering after a newer one writes
  // nothing over it (#1599).
  const reading = ++opened.reads;
  let state = opened.state;
  let read = false;
  try {
    state = await loadOrCreateIdentityState(opened);
    read = true;
  } catch (err) {
    console.error('[PublisherIdentities] Failed to load the identities:', err);
  }
  if (!detailIs(opened) || reading !== opened.reads || action !== opened.actions) return;
  opened.state = state;
  renderIdentityDetail(opened, typeof note === 'function' ? note(read ? state : null) : note);
}

/**
 * An identity change's note: what came of it (`said`), then the active
 * identity as the final read has it (none when that read failed), "now"
 * after a change that went through.
 */
function outcomeNote(said, state, changed) {
  const parts = said ? [said] : [];
  const active = getActivePublisherIdentity(state);
  if (active) parts.push(`${identityLabel(active)} is ${changed ? 'now ' : ''}active.`);
  return parts.join(' ');
}

// The site's identities, one made for it if it has none: only for the
// opening the user is on, and only if the site still has none when main
// reads it again under the lock (`ifNoIdentity`).
async function loadOrCreateIdentityState(opened) {
  let state = await window.swarmFeedStore.getOriginIdentities(opened.origin);
  if (!state?.activeIdentityId) {
    if (!detailIs(opened)) return null;
    state = await window.swarmFeedStore.createAppScopedIdentity(opened.origin, { ifNoIdentity: true });
    await reloadEntries();
  }
  return state;
}

function renderIdentityDetail(opened, note) {
  renderPublisherIdentitySelector(detailSelector, opened.state, {
    onSelect: (identity) => activateIdentityForDetail(opened, identity),
    onCreateAppScoped: () => createAppScopedIdentityForDetail(opened),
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
 * another screen took the sidebar before the prompt would have (#1599).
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

async function activateIdentityForDetail(opened, identity) {
  // A pick in the selector of a detail the screen no longer shows is no
  // pick.
  if (!identity || !detailIs(opened) || identity.id === opened.state?.activeIdentityId) return;
  // This change's number, taken at the click: a change the user makes after
  // it keeps its own note, whenever this one answers (#1599).
  const action = ++opened.actions;
  // The user's pick goes to main whatever the screen shows by then; main
  // reads the site's signer and, for a switch, takes the site's feed
  // auto-approve off, confirmed, first. It says `feedAutoApprove: 'off'`
  // for a switch it made; the signer the site had already comes back
  // without it.
  let said = '';
  let changed = false;
  try {
    const state =
      identity.id === BEE_WALLET_IDENTITY_ID
        ? await window.swarmFeedStore.ensureAntWalletIdentity(opened.origin, { activate: true })
        : await window.swarmFeedStore.activateFeedIdentity(opened.origin, identity.id);
    changed = state?.feedAutoApprove === 'off';
  } catch (err) {
    said = identityChangeFailedNote(err);
  }
  await reloadEntries();
  // Whatever came of it, the identities as main has them now, the note's
  // claims from that read; nothing once a newer change began.
  await refreshDetail(opened, (state) => outcomeNote(said, state, changed), action);
}

async function createAppScopedIdentityForDetail(opened) {
  if (!detailIs(opened)) return;
  screen?.classList.add('hidden');
  const creating = showPublisherIdentityCreate(opened.origin);
  // The creation screen's turn: one after it is another screen's, which
  // keeps the sidebar whether the creation ends saved or dismissed (#1599).
  const turn = currentSidebarTurn();
  let state;
  try {
    state = await creating;
  } catch (err) {
    console.error('[PublisherIdentities] Publisher identity creation dismissed:', err);
    // A tab change or the sidebar closing dismissed it: the home is back.
    // Another screen dismissed it by taking the sidebar: that screen keeps
    // it, the home stays hidden. Another site's detail is that site's.
    if (!detailIs(opened)) return;
    if (turn === currentSidebarTurn() && !isSignatureInFlight()) closePublisherIdentities();
    else {
      resetDetailState();
      showHomeIfUnowned();
    }
    return;
  }
  if (!detailIs(opened)) return;
  // A creation's number, taken when the dialog answers with it: this screen
  // stays hidden while the dialog is up, so no other change can begin on
  // this opening between the Save and that answer. A Cancel takes none, so
  // an earlier change still out can still say what came of it, and the
  // Cancel's quiet read writes nothing once a change began after it (#1599).
  const action = state ? ++opened.actions : opened.actions;
  // Back only on the creation screen's own turn: one that went to
  // something that took no screen gives the home back (#1599).
  if (turn !== currentSidebarTurn() || !takeSidebar()) {
    resetDetailState();
    showHomeIfUnowned();
    return;
  }
  screen?.classList.remove('hidden');
  detailView?.classList.remove('hidden');
  listView?.classList.add('hidden');
  await reloadEntries();
  if (!state) {
    await refreshDetail(opened, '', action);
    return;
  }
  const made = `${identityLabel(getActivePublisherIdentity(state))} was created.`;
  await refreshDetail(opened, (read) => outcomeNote(made, read, true), action);
}

// The sites' list, read; [] when it can't be.
async function readEntries() {
  try {
    return (await window.swarmFeedStore?.getAllOrigins?.()) || [];
  } catch {
    return [];
  }
}

// Each read of the sites' list after a change, numbered: only the latest
// writes the cache, so one answering late never puts back an older list
// (#1599).
let entryReads = 0;

async function reloadEntries() {
  const read = ++entryReads;
  const entries = await readEntries();
  if (read === entryReads) cachedEntries = entries;
}

function resetDetailState() {
  detail = null;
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

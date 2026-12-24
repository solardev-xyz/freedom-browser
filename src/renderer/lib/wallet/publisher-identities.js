/**
 * Publisher Identities Module
 *
 * Sidebar sub-screen listing origins and managing each origin's active Swarm
 * publisher identity.
 */

import { walletState, registerScreenHider } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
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
// A site's detail as one opening shows it: `{ origin, state }`, a new one
// each time a detail opens, null while the list shows or the screen is
// closed. Each async step captures the opening it began for and renders
// only while it is still the screen's (`detailIs`): a change the user asked
// for goes to main whatever the screen shows by then, and an identity made
// because the site had none is made only for the opening the user is on.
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

  await reloadEntries();
  if (filterInput) filterInput.value = '';
  showPublisherIdentityList();

  walletState.identityView?.classList.add('hidden');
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
  const unlocked = await ensurePublisherIdentityUnlocked(origin);
  if (!unlocked) return;

  const opened = { origin, state: null };
  detail = opened;
  listView?.classList.add('hidden');
  detailView?.classList.remove('hidden');
  walletState.identityView?.classList.add('hidden');
  screen?.classList.remove('hidden');
  if (detailOrigin) detailOrigin.textContent = origin;

  await refreshDetail(opened, note);
}

/**
 * The site's identities as main has them now, with `note`: a text, or a
 * function of the state read (an identity change's, whose claims come from
 * this final read). A read that fails keeps the identities shown, and the
 * note still shows.
 */
async function refreshDetail(opened, note = '') {
  if (!detailIs(opened)) return;
  let state = opened.state;
  let read = false;
  try {
    state = await loadOrCreateIdentityState(opened);
    read = true;
  } catch (err) {
    console.error('[PublisherIdentities] Failed to load the identities:', err);
  }
  if (!detailIs(opened)) return;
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

async function ensurePublisherIdentityUnlocked(origin) {
  try {
    const status = await window.identity.getStatus();
    if (status.isUnlocked) return true;
    await showVaultUnlock(origin);
    return true;
  } catch {
    return false;
  }
}

async function activateIdentityForDetail(opened, identity) {
  // A pick in the selector of a detail the screen no longer shows is no
  // pick.
  if (!identity || !detailIs(opened) || identity.id === opened.state?.activeIdentityId) return;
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
  // claims from that read.
  await refreshDetail(opened, (state) => outcomeNote(said, state, changed));
}

async function createAppScopedIdentityForDetail(opened) {
  if (!detailIs(opened)) return;
  screen?.classList.add('hidden');
  let state;
  try {
    state = await showPublisherIdentityCreate(opened.origin);
  } catch (err) {
    console.error('[PublisherIdentities] Publisher identity creation dismissed:', err);
    if (detailIs(opened)) closePublisherIdentities();
    return;
  }
  if (!detailIs(opened)) return;
  screen?.classList.remove('hidden');
  detailView?.classList.remove('hidden');
  listView?.classList.add('hidden');
  await reloadEntries();
  if (!state) {
    await refreshDetail(opened);
    return;
  }
  const made = `${identityLabel(getActivePublisherIdentity(state))} was created.`;
  await refreshDetail(opened, (read) => outcomeNote(made, read, true));
}

async function reloadEntries() {
  try {
    cachedEntries = await window.swarmFeedStore?.getAllOrigins?.() || [];
  } catch {
    cachedEntries = [];
  }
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

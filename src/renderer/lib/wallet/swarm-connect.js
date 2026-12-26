/**
 * The Swarm connection banner in the sidebar: the site in front, whether it
 * holds a Swarm grant and auto-approves anything, with Disconnect and Manage.
 * Main's Swarm prompts for a page's requests (connect, publish, messaging,
 * storage, ACT shares, feeds and signing; freedom-core design 0011) show
 * and are decided in the approvals panel.
 */

import { isVisible as isSidebarVisible } from '../sidebar.js';
import { getPermissionKey } from '../origin-utils.js';
import { getActivePageUrl } from '../dapp-provider.js';
import { showSwarmPermissions } from './permission-manage.js';
import { swarmRuleAnswers } from './swarm-rule-status.js';

let swarmConnectionBanner;
let swarmConnectionSite;
let swarmConnectionDisconnect;
let swarmAutoApproveBadge;
let swarmConnectionManage;
let swarmConnectionLabel;
let swarmConnectionNotice;
let currentBannerPermissionKey = null;

const BANNER_LABEL = 'Publishing via Swarm';
const DISCONNECT_FAILED_TEXT = "Couldn't disconnect. Try again.";
// What main said of a Disconnect that didn't simply go through (cored
// 0.48.0; core/grants.js, swarm/swarm-permissions.js), by its words in the
// error: the core refused it before Swarm had started, for a store it can't
// read, or as a change Swarm couldn't apply yet, and the site is still
// connected; main couldn't tell, after the refusal, whether it was
// disconnected; or it was disconnected, the rest unfinished and perhaps
// not saved, or not saved (yet). A Disconnect main couldn't confirm, after
// which a read finds the site disconnected, can't say whether the rest
// finished or was saved.
const DISCONNECT_STARTING_TEXT = "Couldn't disconnect: Swarm is still starting. Try again in a moment.";
const DISCONNECT_UNREAD_TEXT = "Couldn't disconnect: Freedom can't read the permission files right now. Try again in a moment.";
const DISCONNECT_WAITS_TEXT =
  "Couldn't disconnect: Swarm couldn't apply the change yet. Check the site's permissions and try again.";
const DISCONNECT_UNCONFIRMED_TEXT = "Couldn't confirm the site was disconnected. Check again in a moment.";
const DISCONNECTED_UNFINISHED_TEXT =
  "Disconnected, but Freedom couldn't finish removing this site's manifest permissions or confirm it was saved: the connection could come back after a restart.";
const DISCONNECTED_UNCONFIRMED_TEXT = "Disconnected. Freedom couldn't confirm that cleanup and saving finished.";
const DISCONNECTED_FEEDS_OWED_TEXT =
  "Disconnected, but not saved yet: the site's feed access could come back after a restart until Freedom finishes.";
const DISCONNECTED_NOT_SAVED_TEXT = 'Disconnected, but not saved: the connection may come back after a restart.';

/**
 * A Disconnect's error read for what main said came of it: `{ disconnected,
 * note }`, `note` the sentence to show, or null for a failure main said no
 * more of.
 */
function disconnectOutcome(err) {
  const message = String(err?.message ?? err ?? '');
  if (message.includes('The site was disconnected, but')) {
    let note = DISCONNECTED_NOT_SAVED_TEXT;
    if (message.includes("couldn't finish removing its manifest permissions")) note = DISCONNECTED_UNFINISHED_TEXT;
    else if (message.includes('feed access could come back')) note = DISCONNECTED_FEEDS_OWED_TEXT;
    return { disconnected: true, note };
  }
  if (message.includes("couldn't confirm whether the site was disconnected")) {
    return { disconnected: false, note: DISCONNECT_UNCONFIRMED_TEXT };
  }
  if (message.includes('Swarm is still starting')) return { disconnected: false, note: DISCONNECT_STARTING_TEXT };
  if (message.includes("Freedom can't read the permission files right now")) return { disconnected: false, note: DISCONNECT_UNREAD_TEXT };
  if (message.includes("Swarm couldn't apply this change yet")) return { disconnected: false, note: DISCONNECT_WAITS_TEXT };
  return { disconnected: false, note: null };
}
const MANAGE_UNREAD_TEXT = "Couldn't read this site's permissions. Try again.";
// Sites whose Disconnect Freedom couldn't confirm, and sites whose Manage
// couldn't read them (the screen opens all the same, saying so), each with
// when it happened: the banner says the most recent in place of its label
// while it stands (#1599).
const failedDisconnects = new Map();
// Each site's latest Disconnect that failed, what main said of it, for the
// banner's label; and each site's latest Disconnect that disconnected it
// with a warning (unfinished or unsaved), for the notice under where the
// banner was, which stays until the site connects again or a Disconnect of
// it goes through cleanly (`disconnectOutcome`'s note).
const failureNotes = new Map();
const disconnectedNotes = new Map();
// Sites whose latest Disconnect main couldn't confirm either way: kept apart
// from the banner's failure, which a later read that finds the site
// disconnected clears, so that read leaves the notice
// (`DISCONNECTED_UNCONFIRMED_TEXT`) in its place.
const unconfirmedDisconnects = new Set();
const unreadManages = new Map();
let failures = 0;

export function initSwarmConnect() {
  swarmConnectionBanner = document.getElementById('swarm-connection-banner');
  swarmConnectionSite = document.getElementById('swarm-connection-site');
  swarmConnectionDisconnect = document.getElementById('swarm-connection-disconnect');
  swarmAutoApproveBadge = document.getElementById('swarm-auto-approve-badge');
  swarmConnectionManage = document.getElementById('swarm-connection-manage');
  swarmConnectionLabel = document.getElementById('swarm-connection-label');
  swarmConnectionNotice = document.getElementById('swarm-connection-notice');

  // The banner's buttons act on the site it shows only while that site is
  // still the one in front (#1599). Each Disconnect shows its own outcome
  // (`showOutcome`).
  if (swarmConnectionDisconnect) {
    swarmConnectionDisconnect.addEventListener('click', async () => {
      const key = bannerKeyInFront();
      if (!key) return;
      showOutcome(key, await runDisconnect(key));
    });
  }

  if (swarmConnectionManage) {
    swarmConnectionManage.addEventListener('click', () => {
      const key = bannerKeyInFront();
      if (key) showSwarmPermissions(key);
    });
  }

  document.addEventListener('sidebar-opened', () => {
    updateSwarmConnectionBanner();
  });

  document.addEventListener('navigation-completed', () => {
    if (isSidebarVisible()) {
      updateSwarmConnectionBanner();
    }
  });
}

// Counts banner updates: only the latest one paints.
let bannerUpdate = 0;

// The banner's site, while it is the visible tab's; otherwise none, and the
// banner is read again for the site in front (#1599).
function bannerKeyInFront() {
  const key = currentBannerPermissionKey;
  if (!key) return null;
  if (key === getPermissionKey(getActivePageUrl())) return key;
  void updateSwarmConnectionBanner();
  return null;
}

// Counts each site's Disconnects, as they start and as they answer: a
// banner read for that site from before one paints nothing over it, and
// another site's read goes on (#1599).
const siteDisconnects = new Map();
const disconnectsOf = (key) => siteDisconnects.get(key) || 0;
const noteDisconnect = (key) => siteDisconnects.set(key, disconnectsOf(key) + 1);

function hideBanner() {
  swarmConnectionBanner?.classList.add('hidden');
  currentBannerPermissionKey = null;
}

function paintLabel(key) {
  if (!swarmConnectionLabel) return;
  const disconnect = failedDisconnects.get(key) ?? 0;
  const manage = unreadManages.get(key) ?? 0;
  if (!disconnect && !manage) swarmConnectionLabel.textContent = BANNER_LABEL;
  else swarmConnectionLabel.textContent = disconnect > manage ? (failureNotes.get(key) ?? DISCONNECT_FAILED_TEXT) : MANAGE_UNREAD_TEXT;
}

// The notice for the site in front: what its latest Disconnect left
// unfinished or unsaved, while the banner is gone; none for any other site.
function paintNotice() {
  if (!swarmConnectionNotice) return;
  const key = getPermissionKey(getActivePageUrl());
  const note = key ? (disconnectedNotes.get(key) ?? null) : null;
  swarmConnectionNotice.textContent = note ?? '';
  swarmConnectionNotice.classList.toggle('hidden', !note);
}

/**
 * What one Disconnect of `key` came to, shown for that click: the site
 * disconnected, its banner gone and its warning (if any) in the notice; or
 * still connected (or not known), said on its banner, and one main couldn't
 * confirm either way read again, with no second Disconnect.
 */
function showOutcome(key, outcome) {
  if (outcome.disconnected) {
    if (key === currentBannerPermissionKey) hideBanner();
    paintNotice();
    return;
  }
  if (key === currentBannerPermissionKey) {
    paintLabel(key);
    if (outcome.note === DISCONNECT_UNCONFIRMED_TEXT) void updateSwarmConnectionBanner();
  } else if (key === getPermissionKey(getActivePageUrl())) void updateSwarmConnectionBanner();
}

/**
 * Whether the site's Manage could read it (permission-manage.js), as the
 * latest opening's newest read found: Manage still opens on a site it
 * can't read, saying so (#1629), and its banner says so too until a read
 * of it succeeds (#1599). An opening a newer one replaced, or the user
 * left, says nothing here.
 */
export function noteSwarmManageRead(key, read) {
  if (!key) return;
  if (read) unreadManages.delete(key);
  else unreadManages.set(key, ++failures);
  if (key === currentBannerPermissionKey) paintLabel(key);
}

/**
 * Update the Swarm connection banner for the current tab. *
 * The banner always describes the visible tab's committed page, never the
 * address bar (a draft) and never a site named by the caller that is not
 * on screen: a caller's `permissionKey` names the site whose state just
 * changed — a grant made for a background tab's request, say (#764) — and
 * is only a refresh hint, ignored unless it is the visible tab's own key.
 *
 * A site main's mirror holds is shown from it (#1629); one it lacks is
 * asked of the core with a read that says whether it could be made
 * (`readPermission`): main's mirror drops a site while a write for it runs
 * or a read fails, which says nothing of what the core holds. One that
 * can't be made leaves the site's banner as it is; another site's banner
 * goes as soon as that site isn't in front (#1599).
 */
export async function updateSwarmConnectionBanner(permissionKey = null) {
  if (!swarmConnectionBanner) return;

  const activeKey = getPermissionKey(getActivePageUrl());
  if (permissionKey && permissionKey !== activeKey) return;
  permissionKey = activeKey;
  // The notice is the site in front's, at once: none on a page with no
  // key, the other site's own on another site, whatever its read finds.
  // Each site keeps its own for when it is in front again.
  paintNotice();
  const update = ++bannerUpdate;
  const disconnects = disconnectsOf(permissionKey);
  const current = () =>
    update === bannerUpdate &&
    getPermissionKey(getActivePageUrl()) === permissionKey &&
    disconnectsOf(permissionKey) === disconnects;

  if (currentBannerPermissionKey !== permissionKey) hideBanner();
  if (!permissionKey) return;

  let answer = null;
  try {
    // Main's mirror first, a hint shown on every tab switch without waiting
    // for the site's lock (a manifest check may hold it): a site it holds
    // is the banner's. Keys are main's own (`getPermissionKey` is main's
    // `normalizeOrigin`). A site it lacks may only be hidden for now (a
    // write running, a read that failed): that is asked of the core with
    // the read that says whether it could be made, so an unreadable site
    // keeps its banner (#1599).
    const all = (await window.swarmPermissions.getAllPermissions()) || [];
    const mirrored = all.find((record) => record?.origin === permissionKey) || null;
    answer = mirrored ? { read: true, permission: mirrored } : await window.swarmPermissions.readPermission(permissionKey);
  } catch (err) {
    console.error('[SwarmConnect] Failed to check connection:', err);
  }
  if (!current()) return;
  // Can't tell: the banner stays as it is for this site.
  if (answer?.read !== true) return;
  const permission = answer.permission;
  if (!permission) {
    failedDisconnects.delete(permissionKey);
    failureNotes.delete(permissionKey);
    unreadManages.delete(permissionKey);
    // A Disconnect main couldn't confirm did take the site away: whether
    // its cleanup and its save finished is still unknown, said under where
    // the banner was.
    if (unconfirmedDisconnects.delete(permissionKey)) disconnectedNotes.set(permissionKey, DISCONNECTED_UNCONFIRMED_TEXT);
    hideBanner();
    // A warning its Disconnect left stays, under where the banner was.
    paintNotice();
    return;
  }
  // Connected: no warning of an earlier Disconnect stands.
  disconnectedNotes.delete(permissionKey);
  unconfirmedDisconnects.delete(permissionKey);
  paintNotice();
  if (swarmConnectionSite) {
    swarmConnectionSite.textContent = permissionKey;
  }
  // A feed or signing rule counts while it may answer for the site
  // (swarm-rule-status.js): one that covers no active signer answers nothing.
  const hasAutoApprove =
    permission.autoApprove?.publish ||
    swarmRuleAnswers(permission, 'feeds') ||
    swarmRuleAnswers(permission, 'signing') ||
    Object.keys(permission.act || {}).length > 0;
  swarmAutoApproveBadge?.classList.toggle('hidden', !hasAutoApprove);
  paintLabel(permissionKey);

  currentBannerPermissionKey = permissionKey;
  swarmConnectionBanner.classList.remove('hidden');
}

/**
 * What the latest Disconnect of `key` came to beyond yes or no, as a
 * sentence (`disconnectOutcome`): why it is still connected, or that it
 * couldn't be told; disconnected with the rest unfinished or not saved;
 * null for a clean one, or a failure main said no more of.
 */
export function swarmDisconnectNote(key) {
  return failureNotes.get(key) ?? disconnectedNotes.get(key) ?? null;
}

/**
 * One Disconnect of `key`, sent once: `{ disconnected, note }`, the site
 * disconnected once main confirms it, `note` what else main said came of
 * it (`disconnectOutcome`), kept for the banner, its notice and the site's
 * screen. A banner read of the site from before it answers paints nothing
 * over it (#1599).
 */
async function runDisconnect(key) {
  noteDisconnect(key);
  let outcome;
  try {
    if (window.swarmManifest?.disconnect) await window.swarmManifest.disconnect(key);
    else {
      if ((await window.swarmPermissions.revokePermission(key)) === false) throw new Error('The site could not be disconnected');
      await window.swarmFeedStore?.revokeFeedAccess?.(key);
    }
    outcome = { disconnected: true, note: null };
  } catch (err) {
    console.error('[SwarmConnect] Failed to disconnect:', err);
    outcome = disconnectOutcome(err);
  }
  noteDisconnect(key);
  if (outcome.note === DISCONNECT_UNCONFIRMED_TEXT) unconfirmedDisconnects.add(key);
  else unconfirmedDisconnects.delete(key);
  if (outcome.disconnected) {
    failedDisconnects.delete(key);
    failureNotes.delete(key);
    unreadManages.delete(key);
    if (outcome.note) disconnectedNotes.set(key, outcome.note);
    else disconnectedNotes.delete(key);
    console.log('[SwarmConnect] Disconnected:', key);
    // Main tells every open page of the site once it confirms the
    // connection gone, whichever route removed it (page-swarm.js
    // `registerSwarmPageEvents`; freedom-core design 0011, "Events").
  } else {
    // Said on the site's banner, its Disconnect there to try again (#1599).
    failedDisconnects.set(key, ++failures);
    if (outcome.note) failureNotes.set(key, outcome.note);
    else failureNotes.delete(key);
    disconnectedNotes.delete(key);
  }
  return outcome;
}

/**
 * Disconnect a site from Swarm (or the banner's), as its screen does.
 * Resolves true once main confirms the site is disconnected, its note
 * (`swarmDisconnectNote`) saying what else came of it where main said: a
 * refused or failed disconnect leaves the banner and its screen up, saying
 * so (#1599); one main couldn't confirm either way reads the site again,
 * never sending a second Disconnect. Only the banner of the site that was
 * revoked goes: a key from the permissions list can name a site in another
 * tab.
 */
export async function disconnectSwarmApp(permissionKey = null) {
  const key = permissionKey || currentBannerPermissionKey;
  if (!key) return false;
  const outcome = await runDisconnect(key);
  showOutcome(key, outcome);
  return outcome.disconnected;
}

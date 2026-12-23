/**
 * Radicle connection banner and permissions screen.
 *
 * The chrome's place to see and change what a site may do with
 * window.radicle, the Radicle sibling of the Wallet and Swarm banners and
 * their permissions screens (permission-manage.js):
 *
 *  - the banner shows while the visible tab's site is connected, with an
 *    "auto" badge while one of its rules is on, and an × that disconnects it;
 *  - clicking it opens Radicle Permissions, where the "always allow writes"
 *    rule (autoApprove.signing, R-6) can be switched off at any time, not
 *    only from a fallback prompt after the rate limit refuses a write.
 *
 * The chrome only narrows a grant (freedom-core design 0011, "Grants";
 * PRQ-8): main revokes the connection and turns the rule off, and the rule
 * is turned on by the user's answer to a write prompt alone.
 *
 * Radicle needs no wallet, so unlike its siblings the banner sits outside
 * #sidebar-identity and also shows in the set-up view (sidebar.css hides it
 * where the identity view's banners would be out of sight).
 */

import { walletState, registerScreenHider, hideAllSubscreens, takeSidebar, startNavigation, currentSidebarTurn } from './wallet-state.js';
import { isSignatureInFlight } from './signature-flight.js';
import { open as openSidebarPanel, isVisible as isSidebarVisible } from '../sidebar.js';
import { getPermissionKey } from '../origin-utils.js';
import { getActiveDisplayUrl } from '../dapp-provider.js';

const WRITES_ON_NOTE =
  'On: this site publishes issues, comments and state changes as you without asking, ' +
  'until it reaches the limit.';
const WRITES_OFF_NOTE =
  'Off: every issue, comment or state change this site publishes as you asks first. ' +
  'You can turn this on in one of those prompts.';

let banner;
let bannerSite;
let bannerBadge;
let bannerManage;
let bannerDisconnect;
let bannerLabel;
let currentBannerKey = null;

const BANNER_LABEL = 'Using your Radicle node';
const DISCONNECT_FAILED_TEXT = "Couldn't disconnect. Try again.";
// Sites whose Disconnect Freedom couldn't confirm: the banner says so in
// place of its label while they stay connected (#1599).
const failedDisconnects = new Set();

let permsScreen;
let permsBack;
let permsSite;
let permsWritesToggle;
let permsWritesNote;
let permsDisconnect;
let permsError;
let permsKey = null;

export function initRadicleConnection() {
  banner = document.getElementById('radicle-connection-banner');
  bannerSite = document.getElementById('radicle-connection-site');
  bannerBadge = document.getElementById('radicle-auto-approve-badge');
  bannerManage = document.getElementById('radicle-connection-manage');
  bannerDisconnect = document.getElementById('radicle-connection-disconnect');
  bannerLabel = document.getElementById('radicle-connection-label');

  permsScreen = document.getElementById('sidebar-radicle-permissions');
  permsBack = document.getElementById('radicle-perms-back');
  permsSite = document.getElementById('radicle-perms-site');
  permsWritesToggle = document.getElementById('radicle-perms-writes-toggle');
  permsWritesNote = document.getElementById('radicle-perms-writes-note');
  permsDisconnect = document.getElementById('radicle-perms-disconnect');
  permsError = document.getElementById('radicle-perms-error');

  // The banner's buttons act on the site it shows only while that site is
  // still the one in front: a banner left from a tab switched away from
  // acts on nothing, and is read again for the site now in front (#1599).
  bannerManage?.addEventListener('click', () => {
    const key = bannerKeyInFront();
    if (key) return showRadiclePermissions(key);
  });
  bannerDisconnect?.addEventListener('click', () => {
    const key = bannerKeyInFront();
    if (key) return disconnect(key);
  });

  permsBack?.addEventListener('click', closeRadiclePerms);
  permsDisconnect?.addEventListener('click', async () => {
    const key = permsKey;
    if (!key) return;
    setPermsError('');
    let gone = await disconnect(key);
    // Not confirmed: checked with a read that says whether it could be
    // made. Found gone (removed elsewhere, say), the screen closes; still
    // connected, or unreadable, it stays and says so, its Disconnect there
    // to try again (#1599).
    if (!gone) {
      const answer = await readSite(key);
      gone = answer?.read === true && !answer.permission;
    }
    if (permsKey !== key) return;
    if (gone) closeRadiclePerms();
    else setPermsError("Couldn't disconnect this site: it may still be connected. Try again.");
  });
  permsWritesToggle?.addEventListener('change', () => {
    if (!permsWritesToggle.checked) return turnWritesRuleOff();
  });
  registerScreenHider(() => closeRadiclePerms());

  document.addEventListener('sidebar-opened', () => {
    updateRadicleConnectionBanner();
  });
  document.addEventListener('navigation-completed', () => {
    if (isSidebarVisible()) updateRadicleConnectionBanner();
  });
}

/**
 * A prompt of main's closed: it may have connected a site or changed its
 * rule. Repaints the banner, and the permissions screen if it is open.
 */
export async function refreshRadicleConnection() {
  await updateRadicleConnectionBanner();
  if (permsKey) await refreshPermsScreen(permsKey);
}

// The banner's site, while it is the visible tab's; otherwise none, and the
// banner is read again for the site in front (#1599).
function bannerKeyInFront() {
  const key = currentBannerKey;
  if (!key) return null;
  if (key === getPermissionKey(getActiveDisplayUrl())) return key;
  void updateRadicleConnectionBanner();
  return null;
}

// The site's grant, read with the answer saying whether it could be made:
// `{ read: true, permission }` or `{ read: false }`; never rejects (#1599).
async function readSite(key) {
  try {
    return await window.radiclePermissions.readPermission(key);
  } catch (err) {
    console.error('[RadicleConnection] Failed to check connection:', err);
    return { read: false };
  }
}

function setPermsError(message) {
  if (!permsError) return;
  permsError.textContent = message || '';
  permsError.classList.toggle('hidden', !message);
}

async function readWritesRule(key) {
  return (await window.radiclePermissions.getPermission(key))?.autoApprove?.signing === true;
}

/**
 * Update the banner for the visible tab's committed page, by the identity
 * main keys its grants under (a DNS-named site over IPNS by its name). A caller's
 * `permissionKey` names the site whose state changed and is only a refresh
 * hint, ignored unless it is the visible tab's own key (as in
 * updateSwarmConnectionBanner).
 */
export async function updateRadicleConnectionBanner(permissionKey = null) {
  if (!banner) return;

  const activeKey = getPermissionKey(getActiveDisplayUrl());
  if (permissionKey && permissionKey !== activeKey) return;

  const hide = () => {
    banner.classList.add('hidden');
    currentBannerKey = null;
  };
  if (!activeKey || !window.radiclePermissions) {
    hide();
    return;
  }

  // A read that says whether it could be made: main's mirror drops a site
  // while a write for it runs or a read fails, which says nothing of what
  // the core holds (#1599).
  const answer = await readSite(activeKey);
  // The visible tab may have changed while main answered.
  if (getPermissionKey(getActiveDisplayUrl()) !== activeKey) return;

  // Can't tell: the site's banner stays as it is, a failed Disconnect's
  // warning and its × there to try again; another site's banner goes. Only
  // a read finding the site gone, or a Disconnect that goes through, clears
  // the warning (#1599).
  if (answer?.read !== true) {
    if (currentBannerKey !== activeKey) hide();
    return;
  }
  const permission = answer.permission;
  if (!permission) {
    failedDisconnects.delete(activeKey);
    hide();
    return;
  }
  if (bannerSite) bannerSite.textContent = activeKey;
  if (bannerLabel) bannerLabel.textContent = failedDisconnects.has(activeKey) ? DISCONNECT_FAILED_TEXT : BANNER_LABEL;
  const autoOn = permission.autoApprove?.signing === true || permission.autoApprove?.node === true;
  bannerBadge?.classList.toggle('hidden', !autoOn);
  currentBannerKey = activeKey;
  banner.classList.remove('hidden');
}

export async function showRadiclePermissions(permissionKey) {
  // A live device confirmation owns the sidebar (see signature-flight.js).
  if (isSignatureInFlight()) {
    console.warn('[RadicleConnection] Permissions not opened: a signature is already in flight');
    return;
  }

  // Read first: a newer request, a dismissal or a screen that took the
  // sidebar meanwhile wins, checked before any screen is hidden (#1599).
  const turn = startNavigation();
  const permission = await window.radiclePermissions.getPermission(permissionKey);
  if (!permission) {
    // The site disconnected itself since the banner was painted.
    updateRadicleConnectionBanner(permissionKey);
    return;
  }
  if (turn !== currentSidebarTurn() || isSignatureInFlight()) return;

  hideAllSubscreens();
  permsKey = permissionKey;
  setPermsError('');
  if (permsSite) permsSite.textContent = permissionKey;
  renderWritesRule(permission.autoApprove?.signing === true);

  if (!takeSidebar()) return;
  document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
  permsScreen?.classList.remove('hidden');
  openSidebarPanel();
}

export function closeRadiclePerms() {
  if (!permsScreen || permsScreen.classList.contains('hidden')) {
    permsKey = null;
    return;
  }
  permsScreen.classList.add('hidden');
  permsKey = null;
  setPermsError('');
  // Back to whichever view the sidebar was showing: this screen is also
  // reachable from the set-up view, where there is no identity view.
  walletState.identityView?.classList.toggle('hidden', walletState.viewMode !== 'identity');
  document
    .getElementById('sidebar-setup-cta')
    ?.classList.toggle('hidden', walletState.viewMode !== 'setup');
}

function renderWritesRule(on) {
  if (permsWritesToggle) {
    permsWritesToggle.checked = on;
    // Only a write prompt turns the rule on.
    permsWritesToggle.disabled = !on;
  }
  if (permsWritesNote) permsWritesNote.textContent = on ? WRITES_ON_NOTE : WRITES_OFF_NOTE;
}

async function refreshPermsScreen(key) {
  let permission;
  try {
    permission = await window.radiclePermissions.getPermission(key);
  } catch (err) {
    console.error('[RadicleConnection] Failed to refresh permissions:', err);
    return;
  }
  if (permsKey !== key) return;
  if (!permission) {
    closeRadiclePerms();
    return;
  }
  renderWritesRule(permission.autoApprove?.signing === true);
}

/**
 * Turn the site's "always allow writes" rule off. The toggle then shows what
 * main stored, not what was clicked: a refused or failed save must never
 * paint "off" over a rule that is still on.
 */
async function turnWritesRuleOff() {
  const key = permsKey;
  if (!key) return;
  if (permsWritesToggle) permsWritesToggle.disabled = true;
  let stored = true;
  try {
    await window.radiclePermissions.setAutoApprove(key, 'signing', false);
  } catch (err) {
    console.error(`[RadicleConnection] Could not turn off "always allow writes" for ${key}:`, err);
  }
  try {
    stored = await readWritesRule(key);
  } catch (err) {
    console.error(`[RadicleConnection] Could not read "always allow writes" for ${key}:`, err);
  }
  if (permsKey === key) renderWritesRule(stored);
  updateRadicleConnectionBanner(key);
}

// Resolves true once main confirms the site disconnected. One Freedom
// can't confirm (refused, or failed) is said on the site's banner, its
// Disconnect there to try again (#1599).
async function disconnect(key) {
  if (!key) return false;
  let revoked = false;
  try {
    // Main tells every open page of the site (freedom-core design 0011,
    // "Events").
    revoked = (await window.radiclePermissions.revokePermission(key)) === true;
  } catch (err) {
    console.error(`[RadicleConnection] Failed to disconnect ${key}:`, err);
  }
  if (revoked) failedDisconnects.delete(key);
  else {
    console.error(`[RadicleConnection] Disconnecting ${key} wasn't confirmed`);
    failedDisconnects.add(key);
    if (key === currentBannerKey && bannerLabel) bannerLabel.textContent = DISCONNECT_FAILED_TEXT;
  }
  await updateRadicleConnectionBanner(key);
  return revoked;
}

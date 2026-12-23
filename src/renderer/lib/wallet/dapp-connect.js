/**
 * dApp Connect Module
 *
 * The connection banner in the sidebar: the site in front, the account it
 * is connected with and whether it auto-approves, with Disconnect and
 * Manage. A page's eth_requestAccounts is main's prompt (freedom-core design
 * 0011, PRQ-4), shown and decided in the approvals panel; main writes the
 * grant itself from the decision.
 */

import { isVisible as isSidebarVisible } from '../sidebar.js';
import { getActiveDisplayUrl } from '../dapp-provider.js';
import { getPermissionKey } from '../origin-utils.js';
import { showDappPermissions } from './permission-manage.js';

// Connection banner DOM references
let dappConnectionBanner;
let dappConnectionSite;
let dappConnectionWallet;
let dappConnectionDisconnect;
let dappAutoApproveBadge;
let dappConnectionManage;

let currentBannerPermissionKey = null;

export function initDappConnect() {
  dappConnectionBanner = document.getElementById('dapp-connection-banner');
  dappConnectionSite = document.getElementById('dapp-connection-site');
  dappConnectionWallet = document.getElementById('dapp-connection-wallet');
  dappConnectionDisconnect = document.getElementById('dapp-connection-disconnect');
  dappAutoApproveBadge = document.getElementById('dapp-auto-approve-badge');
  dappConnectionManage = document.getElementById('dapp-connection-manage');

  if (dappConnectionDisconnect) {
    dappConnectionDisconnect.addEventListener('click', () => disconnectDapp());
  }

  if (dappConnectionManage) {
    dappConnectionManage.addEventListener('click', () => {
      if (currentBannerPermissionKey) {
        showDappPermissions(currentBannerPermissionKey);
      }
    });
  }

  document.addEventListener('sidebar-opened', () => {
    updateConnectionBanner();
  });

  document.addEventListener('navigation-completed', () => {
    if (isSidebarVisible()) {
      updateConnectionBanner();
    }
  });
}

// Counts banner updates: only the latest one paints.
let bannerUpdate = 0;

/**
 * Update the connection banner for the current tab *
 * The banner always describes the visible tab's committed page, never the
 * address bar (a draft) and never a site named by the caller that is not
 * on screen: a caller's `permissionKey` names the site whose state just
 * changed — a grant made for a background tab's request, say (#764) — and
 * is only a refresh hint, ignored unless it is the visible tab's own key.
 */
export async function updateConnectionBanner(permissionKey = null) {
  if (!dappConnectionBanner) return;

  const activeKey = getPermissionKey(getActiveDisplayUrl());
  if (permissionKey && permissionKey !== activeKey) return;
  permissionKey = activeKey;
  // Only the latest update paints, and only while the same site is visible,
  // whatever order the awaits finish in.
  const update = ++bannerUpdate;
  const current = () =>
    update === bannerUpdate && getPermissionKey(getActiveDisplayUrl()) === permissionKey;

  if (!permissionKey) {
    dappConnectionBanner.classList.add('hidden');
    currentBannerPermissionKey = null;
    return;
  }

  // Sites whose Disconnect failed keep saying so on their banner while they
  // stay connected; a site whose connection can't be read now keeps its
  // banner as it was (#1599).
  try {
    const answer = await window.dappPermissions.readPermission(permissionKey);
    if (!current()) return;
    if (answer?.read !== true) {
      // Can't tell: the banner stays as it is for this site; another
      // site's banner goes.
      if (currentBannerPermissionKey !== permissionKey) {
        dappConnectionBanner.classList.add('hidden');
        currentBannerPermissionKey = null;
      }
      return;
    }
    const permission = answer.permission;

    if (permission) {
      const walletsResult = await window.wallet.getDerivedWallets();
      if (!current()) return;
      const wallets = walletsResult.success ? walletsResult.wallets : [];
      const wallet = wallets.find(w => w.index === permission.walletIndex);
      const walletName = wallet?.name || 'Unknown Wallet';

      if (dappConnectionSite) {
        dappConnectionSite.textContent = permissionKey;
      }
      if (dappConnectionWallet) {
        dappConnectionWallet.textContent = failedDisconnects.has(permissionKey) ? DISCONNECT_FAILED_TEXT : walletName;
      }

      dappAutoApproveBadge?.classList.toggle('hidden', !storesAutoApproveRule(permission));

      currentBannerPermissionKey = permissionKey;
      dappConnectionBanner.classList.remove('hidden');
    } else {
      failedDisconnects.delete(permissionKey);
      dappConnectionBanner.classList.add('hidden');
      currentBannerPermissionKey = null;
    }
  } catch (err) {
    console.error('[WalletUI] Failed to check connection:', err);
    if (!current()) return;
    if (currentBannerPermissionKey !== permissionKey) {
      dappConnectionBanner.classList.add('hidden');
      currentBannerPermissionKey = null;
    }
  }
}

// Sites whose Disconnect main didn't confirm (#1599).
const failedDisconnects = new Set();

/**
 * Whether a site stores a standing rule, for the banner's badge: Q9's limited
 * signing or contract rules, which "Always allow" writes (freedom-core design
 * 0012, APB-2), or today's, which an older build still answers. The same
 * rules the permission screen lists (permission-manage.js); the core judges
 * whether one answers a request.
 */
function storesAutoApproveRule(permission) {
  const rules = permission?.autoApprove;
  const some = (list) => Array.isArray(list) && list.length > 0;
  return rules?.signing === true
    || Boolean(rules?.limited?.signing)
    || some(rules?.transactions)
    || some(rules?.limited?.transactions);
}

/**
 * Disconnect a site (or the banner's). Resolves true only when main confirms
 * it: the banner then goes. A refused or failed revoke leaves the banner, its
 * Disconnect there to try again, and says so (#1599).
 */
export async function disconnectDapp(permissionKey = null) {
  const key = permissionKey || currentBannerPermissionKey;
  if (!key) return false;

  // A banner read from before this answer paints nothing over it (#1599).
  bannerUpdate += 1;
  try {
    const revoked = (await window.dappPermissions.revokePermission(key)) === true;
    bannerUpdate += 1;
    if (!revoked) {
      console.error('[WalletUI] Disconnecting the dApp was refused:', key);
      failedDisconnects.add(key);
      if (key === currentBannerPermissionKey && dappConnectionWallet) dappConnectionWallet.textContent = DISCONNECT_FAILED_TEXT;
      return false;
    }
    failedDisconnects.delete(key);
    console.log('[WalletUI] Disconnected dApp:', key);

    // The banner shows the visible tab's site; a key from the permissions
    // list can name a site in another tab, whose revocation must leave the
    // visible site's banner alone.
    if (key === currentBannerPermissionKey) {
      dappConnectionBanner?.classList.add('hidden');
      currentBannerPermissionKey = null;
    }

    // Main tells every open page of the site, in every window
    // (`accountsChanged`, freedom-core design 0011, PRQ-6): the chrome
    // sends no page an event.
    return true;
  } catch (err) {
    console.error('[WalletUI] Failed to disconnect:', err);
    bannerUpdate += 1;
    failedDisconnects.add(key);
    if (key === currentBannerPermissionKey && dappConnectionWallet) dappConnectionWallet.textContent = DISCONNECT_FAILED_TEXT;
    return false;
  }
}

const DISCONNECT_FAILED_TEXT = "Couldn't disconnect. Try again.";


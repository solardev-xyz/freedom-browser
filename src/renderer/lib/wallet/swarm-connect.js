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

let swarmConnectionBanner;
let swarmConnectionSite;
let swarmConnectionDisconnect;
let swarmAutoApproveBadge;
let swarmConnectionManage;
let currentBannerPermissionKey = null;

export function initSwarmConnect() {
  swarmConnectionBanner = document.getElementById('swarm-connection-banner');
  swarmConnectionSite = document.getElementById('swarm-connection-site');
  swarmConnectionDisconnect = document.getElementById('swarm-connection-disconnect');
  swarmAutoApproveBadge = document.getElementById('swarm-auto-approve-badge');
  swarmConnectionManage = document.getElementById('swarm-connection-manage');

  if (swarmConnectionDisconnect) {
    swarmConnectionDisconnect.addEventListener('click', () => disconnectSwarmApp());
  }

  if (swarmConnectionManage) {
    swarmConnectionManage.addEventListener('click', () => {
      if (currentBannerPermissionKey) {
        showSwarmPermissions(currentBannerPermissionKey);
      }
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

/**
 * Update the Swarm connection banner for the current tab. *
 * The banner always describes the visible tab's committed page, never the
 * address bar (a draft) and never a site named by the caller that is not
 * on screen: a caller's `permissionKey` names the site whose state just
 * changed — a grant made for a background tab's request, say (#764) — and
 * is only a refresh hint, ignored unless it is the visible tab's own key.
 */
export async function updateSwarmConnectionBanner(permissionKey = null) {
  if (!swarmConnectionBanner) return;

  const activeKey = getPermissionKey(getActivePageUrl());
  if (permissionKey && permissionKey !== activeKey) return;
  permissionKey = activeKey;

  if (!permissionKey) {
    swarmConnectionBanner.classList.add('hidden');
    currentBannerPermissionKey = null;
    return;
  }

  try {
    // Main's mirror, a hint shown on every tab switch: never the permission
    // screen's confirmed read (swarm:get-permission), which waits for the
    // site's lock, behind a manifest check if one runs. Keys are main's own
    // (`getPermissionKey` is main's `normalizeOrigin`).
    const all = (await window.swarmPermissions.getAllPermissions()) || [];
    const permission = all.find((record) => record?.origin === permissionKey) || null;

    if (permission) {
      if (swarmConnectionSite) {
        swarmConnectionSite.textContent = permissionKey;
      }
      const hasAutoApprove =
        permission.autoApprove?.publish ||
        permission.autoApprove?.feeds ||
        permission.autoApprove?.signing ||
        Object.keys(permission.act || {}).length > 0;
      swarmAutoApproveBadge?.classList.toggle('hidden', !hasAutoApprove);

      currentBannerPermissionKey = permissionKey;
      swarmConnectionBanner.classList.remove('hidden');
    } else {
      swarmConnectionBanner.classList.add('hidden');
      currentBannerPermissionKey = null;
    }
  } catch (err) {
    console.error('[SwarmConnect] Failed to check connection:', err);
    swarmConnectionBanner.classList.add('hidden');
    currentBannerPermissionKey = null;
  }
}

export async function disconnectSwarmApp(permissionKey = null) {
  const key = permissionKey || currentBannerPermissionKey;
  if (!key) return;

  try {
    if (window.swarmManifest?.disconnect) await window.swarmManifest.disconnect(key);
    else {
      await window.swarmPermissions.revokePermission(key);
      await window.swarmFeedStore?.revokeFeedAccess?.(key);
    }
    console.log('[SwarmConnect] Disconnected:', key);
    // Main tells every open page of the site (freedom-core design 0011,
    // "Events"; PRQ-7b).

    // Only the banner of the site that was revoked: a key from the
    // permissions list can name a site in another tab.
    if (key === currentBannerPermissionKey) {
      swarmConnectionBanner?.classList.add('hidden');
      currentBannerPermissionKey = null;
    }
  } catch (err) {
    console.error('[SwarmConnect] Failed to disconnect:', err);
  }
}

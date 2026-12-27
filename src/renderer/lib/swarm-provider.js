/**
 * Swarm Provider Handler (Renderer Side)
 *
 * Handles Swarm provider requests from webviews:
 * - Routes swarm_requestAccess through connection approval UI
 * - Forwards validated requests to main process (the authority)
 * - Fast-fail checks for feature gate, and main's param checks before any
 *   prompt
 *
 * Communication flow:
 * webview (window.swarm) → renderer (this) → main (swarm-provider-ipc.js)
 */

import { getPermissionKey } from './dapp-provider.js';
import { getDisplayUrlForWebview, getNavigationKeyForWebview, getTabs, isTabAgentOwned } from './tabs.js';
import { trackGuestMainFrame, isFromGuestMainFrame } from './guest-main-frame.js';
import { showSwarmConnect, updateSwarmConnectionBanner, showSwarmPublishApproval, showSwarmFeedApproval, showSwarmMessagingApproval, showSwarmStorageApproval, showSwarmActApproval, showVaultUnlock, showPermissionManifest, routeToPublishSetup } from './wallet-ui.js';

const ERRORS = {
  USER_REJECTED: { code: 4001, message: 'User rejected the request' },
  UNAUTHORIZED: { code: 4100, message: 'Origin not authorized' },
  DISCONNECTED: { code: 4900, message: 'Swarm provider is not available' },
  INTERNAL_ERROR: { code: -32603, message: 'Internal error' },
};

// Feature flag state (same pattern as dapp-provider.js)
let identityWalletEnabled = false;
const manifestChecks = new WeakMap();

// Per-webview navigation generation, bumped on every committed navigation
// and on webview destruction (same as dapp-provider.js / radicle-provider.js).
// Requests capture it on arrival and their response or error is only
// delivered while it still matches: request ids restart per document, so a
// reply that settles after a navigation could otherwise satisfy a reused id
// in the replacement document.
const navigationGenerations = new WeakMap();

const getNavigationGeneration = (webview) => navigationGenerations.get(webview) ?? 0;

// A site's auto-approve rule never answers for a tab in Agent custody: the
// request is prompted instead, as dapp-provider.js does for wallet rules.
// Main refuses an automatic write from such a tab on its own custody
// reading (swarm-provider-ipc.js agentCustodyRefusal), so every write names
// its guest and the path it took.
const isAgentHeld = (webview) => isTabAgentOwned?.(Number(webview?.dataset?.tabId)) === true;
const guestIdOf = (webview) => {
  try {
    return webview?.getWebContentsId?.();
  } catch {
    return undefined;
  }
};
const approvalMeta = (webview, autoApproved) => ({
  webContentsId: guestIdOf(webview),
  approval: autoApproved ? 'auto' : 'user',
});
// Writes the node refuses with 4900 when publishing is not set up
// (swarm-provider-ipc.js checkSwarmPreFlight). A failure for one of these
// reasons takes the user to the setup screen, where it can be fixed.
const SETUP_ROUTED_METHODS = new Set([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
  'swarm_sendPss',
  'swarm_sendGsoc',
]);
const SETUP_REASONS = new Set([
  'node-stopped',
  'node-not-ready',
  'ultra-light-mode',
  'no-usable-stamps',
]);

// Same answer main gives (#1157); refused here first so a malformed request
// never reaches a sheet or prompt.
const SUBSCRIBE_HISTORY_NOT_BOOLEAN = {
  code: -32602,
  message: 'history must be a boolean',
  data: { reason: 'invalid_params' },
};

const PSS_HISTORY_UNAVAILABLE = {
  code: -32602,
  message: 'history is not available on this node',
  data: { reason: 'unsupported_option', option: 'history' },
};

const PUBLIC_METHODS = new Set([
  'swarm_getCapabilities',
  'swarm_readFeedEntry',
  'swarm_readChunk',
  'swarm_readData',
  'swarm_readSingleOwnerChunk',
  'swarm_listFeeds',
  'swarm_unsubscribe',
]);

window.electronAPI?.getSettings?.().then((settings) => {
  identityWalletEnabled = settings?.enableIdentityWallet === true;
}).catch(() => {});
window.addEventListener('settings:updated', (event) => {
  identityWalletEnabled = event.detail?.enableIdentityWallet === true;
});

// Main tells every window when a site loses its connection, whichever route
// revoked it (the banner, Settings, a manifest that withdraws it).
window.swarmPermissions?.onOriginDisconnected?.((origin) => notifySiteDisconnected(origin));

/**
 * Send `disconnect` to every page of `origin` in this window's tabs, not only
 * the one in front (#1158), and refresh the connection banner.
 */
export function notifySiteDisconnected(origin) {
  if (!origin) return;
  for (const tab of getTabs?.() || []) {
    const webview = tab?.webview;
    if (webview && getPermissionKey(getDisplayUrlForWebview(webview)) === origin) {
      // A later reconnect in the same document is announced again.
      connectAnnounced.get(webview)?.origins.delete(origin);
      sendSwarmEvent(webview, 'disconnect', { origin });
    }
  }
  updateSwarmConnectionBanner(origin);
}

// Which sites each page has been told `connect` for, in its current
// document. An operation's manifest check and a later requestAccess can each
// open a refresh that sees the site unconnected and then shares one sheet's
// decision; the page hears `connect` once.
const connectAnnounced = new WeakMap();

function announceConnect(webview, navigationKey, origin) {
  // Not to a document the tab has navigated to since the check began.
  if (getNavigationKeyForWebview(webview) !== navigationKey) return;
  let seen = connectAnnounced.get(webview);
  if (!seen || seen.navigationKey !== navigationKey) {
    seen = { navigationKey, origins: new Set() };
    connectAnnounced.set(webview, seen);
  }
  if (seen.origins.has(origin)) return;
  seen.origins.add(origin);
  sendSwarmEvent(webview, 'connect', { origin });
}

/**
 * Setup Swarm provider request listener for a webview.
 * Called from tabs.js when creating a webview.
 */
export function setupSwarmProvider(webview) {
  if (!webview) return;

  trackGuestMainFrame(webview);
  webview.addEventListener('ipc-message', (event) => {
    if (event.channel === 'swarm:provider-request') {
      // Top frame only — see guest-main-frame.js (audit O-6).
      if (!isFromGuestMainFrame(webview, event)) return;
      const request = event.args[0];
      handleSwarmRequest(webview, request);
    }
  });

  const invalidateDocument = () => {
    navigationGenerations.set(webview, getNavigationGeneration(webview) + 1);
  };
  webview.addEventListener('did-navigate', invalidateDocument);
  webview.addEventListener('destroyed', invalidateDocument);
}

/**
 * Handle a Swarm provider request from a webview.
 */
async function handleSwarmRequest(webview, request) {
  const { id, method, params } = request;
  // Captured at arrival; see navigationGenerations above.
  const generation = getNavigationGeneration(webview);
  // The document that asked, for events that must not reach a later one.
  const navigationKey = getNavigationKeyForWebview(webview);

  // Gate: reject if feature disabled
  if (!identityWalletEnabled) {
    sendSwarmResponse(webview, id, null, ERRORS.DISCONNECTED);
    return;
  }

  const displayUrl = getDisplayUrlForWebview(webview);
  const permissionKey = getPermissionKey(displayUrl);

  try {
    let result;

    // A malformed `history`, or a PSS mailbox request on a node without the
    // mailbox, is refused before any sheet or prompt, so it can't leave a
    // grant behind; main refuses both too (#1157). If the capabilities can't
    // be read, main decides. Main checks `kind` first, so only a valid kind
    // is refused for `history` here.
    if (
      method === 'swarm_subscribe' &&
      (params?.kind === 'pss' || params?.kind === 'gsoc') &&
      params.history !== undefined &&
      typeof params.history !== 'boolean'
    ) {
      throw SUBSCRIBE_HISTORY_NOT_BOOLEAN;
    }
    if (method === 'swarm_subscribe' && params?.kind === 'pss' && params?.history === true) {
      const capabilities = await forwardToMain('swarm_getCapabilities', {}, permissionKey).catch(() => null);
      // The asking document is gone: nothing more may run on its behalf (a
      // manifest check would read the new document's navigation key).
      if (getNavigationGeneration(webview) !== generation) return;
      if (capabilities?.extensions?.pssHistory === false) throw PSS_HISTORY_UNAVAILABLE;
    }

    // Main's param checks, before any sheet or prompt (#1609). A site the
    // manifest sheet has just connected is checked right after it, before
    // any grant, approval or unlock prompt.
    const checksParams = !PUBLIC_METHODS.has(method) && method !== 'swarm_requestAccess';
    let paramsChecked = false;
    if (checksParams) {
      paramsChecked = await refuseInvalidParams(method, params, permissionKey);
      if (getNavigationGeneration(webview) !== generation) return;
    }

    if (!PUBLIC_METHODS.has(method)) {
      await ensureManifestFresh(webview, displayUrl, permissionKey, method === 'swarm_requestAccess');
    }

    if (checksParams && !paramsChecked) {
      await refuseInvalidParams(method, params, permissionKey);
      if (getNavigationGeneration(webview) !== generation) return;
    }

    if (method === 'swarm_requestAccess') {
      result = await handleRequestAccess(webview, displayUrl, permissionKey, navigationKey);
    } else if (method === 'swarm_getCapabilities') {
      // No prompt needed — coarse capability info, safe for any origin
      result = await forwardToMain(method, params, permissionKey);
    } else if (
      method === 'swarm_publishData' ||
      method === 'swarm_publishFiles' ||
      method === 'swarm_publishChunk' ||
      // Signed by the page itself: the publish tier, no feed/signing grant.
      method === 'swarm_publishSingleOwnerChunk'
    ) {
      const permission = await requirePermissionAndReturn(permissionKey);
      const autoApproved = Boolean(permission?.autoApprove?.publish) && !isAgentHeld(webview);

      if (!autoApproved) {
        await new Promise((resolve, reject) => {
          showSwarmPublishApproval(permissionKey, params, resolve, reject, method);
        });
      }

      result = await executeWithPermission(method, params, permissionKey, approvalMeta(webview, autoApproved));
    } else if (
      method === 'swarm_readFeedEntry' ||
      method === 'swarm_readChunk' ||
      method === 'swarm_readData' ||
      method === 'swarm_readSingleOwnerChunk'
    ) {
      // No permission required — feeds/chunks are public Swarm data
      result = await forwardToMain(method, params, permissionKey);
    } else if (method === 'swarm_listFeeds') {
      // No permission required — origin-scoped introspection of own feed metadata
      result = await forwardToMain(method, params, permissionKey);
    } else if (
      method === 'swarm_createFeed' ||
      method === 'swarm_updateFeed' ||
      method === 'swarm_writeFeedEntry'
    ) {
      result = await handleFeedSigningRequest(method, params, permissionKey, 'feeds', webview);
    } else if (
      method === 'swarm_writeSingleOwnerChunk' ||
      method === 'swarm_getSigningIdentity' ||
      method === 'swarm_getEncryptionKey' ||
      method === 'swarm_deriveSharedSecrets'
    ) {
      result = await handleFeedSigningRequest(method, params, permissionKey, 'signing', webview);
    } else if (
      method === 'swarm_getMessagingIdentity' ||
      method === 'swarm_subscribe' ||
      method === 'swarm_unsubscribe' ||
      method === 'swarm_sendPss' ||
      method === 'swarm_sendGsoc'
    ) {
      result = await handleMessagingRequest(method, params, permissionKey, webview);
    } else if (method === 'swarm_openAct') {
      result = await handleActRequest(params, permissionKey, webview);
    } else if (
      method === 'swarm_getStorageOwner' ||
      method === 'swarm_addBatch' ||
      method === 'swarm_getStorageStatus' ||
      method === 'swarm_signIn'
    ) {
      result = await handleStorageRequest(method, params, permissionKey, webview);
    } else {
      // All other methods: check permission, forward to main
      result = await executeWithPermission(method, params, permissionKey);
    }

    // Send success response — unless the requesting document is gone
    if (getNavigationGeneration(webview) !== generation) return;
    sendSwarmResponse(webview, id, result, null);
  } catch (error) {
    // Never deliver a stale response (success or error) into a replacement
    // document — request ids can be reused across navigations.
    if (getNavigationGeneration(webview) !== generation) return;
    if (
      error?.code === ERRORS.DISCONNECTED.code &&
      SETUP_ROUTED_METHODS.has(method) &&
      SETUP_REASONS.has(error.data?.reason)
    ) {
      routeToPublishSetup(permissionKey, error.data.reason);
    }
    sendSwarmResponse(webview, id, null, {
      code: error.code || ERRORS.INTERNAL_ERROR.code,
      message: error.message || ERRORS.INTERNAL_ERROR.message,
      data: error.data,
    });
  }
}

/**
 * A request main would refuse for its params alone is refused here, before
 * any sheet or prompt (permission manifest, grant, approval, vault unlock),
 * with main's own error (#1609). Main runs the check (its handlers' own
 * first step, swarm-provider-ipc.js PARAM_CHECKS), so there is one set of
 * rules, and main runs it again on execute: this is not the boundary.
 *
 * Only for a connected site: an unconnected one's params never reach the
 * check, and its request goes on exactly as before (manifest sheet, then
 * 4100). Resolves to whether the check ran. If main can't be asked, execute
 * decides, as before.
 */
async function refuseInvalidParams(method, params, permissionKey) {
  let invalid;
  try {
    if (!(await window.swarmPermissions.getPermission(permissionKey))) return false;
    invalid = await window.swarmProvider.checkParams(method, params, permissionKey);
  } catch {
    return true;
  }
  if (invalid) throw invalid;
  return true;
}

async function ensureManifestFresh(webview, committedUrl, permissionKey, eager) {
  if (!window.swarmManifest?.check || !permissionKey) return;
  const navigationKey = getNavigationKeyForWebview(webview);
  let navigationCache = manifestChecks.get(webview);
  if (!navigationCache || navigationCache.key !== navigationKey) {
    navigationCache = { key: navigationKey, origins: new Map() };
    manifestChecks.set(webview, navigationCache);
  }
  let cached = navigationCache.origins.get(permissionKey);
  if (!cached || (eager && !cached.eager)) {
    cached = {
      eager,
      promise: performManifestRefresh({ webview, permissionKey, committedUrl, navigationKey, eager }),
    };
    navigationCache.origins.set(permissionKey, cached);
  }

  try {
    await cached.promise;
  } catch (err) {
    if (err?.code !== ERRORS.USER_REJECTED.code && navigationCache.origins.get(permissionKey) === cached) {
      navigationCache.origins.delete(permissionKey);
    }
    throw err;
  }
}

async function performManifestRefresh({ webview, permissionKey, committedUrl, navigationKey, eager }) {
  const result = await window.swarmManifest.check({
    origin: permissionKey,
    committedUrl,
    navigationKey,
    eager,
  });
  if (result.kind === 'unresolved') {
    throw { ...ERRORS.DISCONNECTED, message: 'Could not refresh this app’s permission manifest' };
  }
  if (result.kind !== 'consent') return;

  const wasConnected = Boolean(await window.swarmPermissions.getPermission(permissionKey));
  const outcome = await showPermissionManifest(result.model, result.token);
  const decision = await window.swarmManifest.decide(result.token, outcome);
  if (!decision.allowed) throw ERRORS.USER_REJECTED;

  // The sheet connected the site ("Allow all" or "ask each time"): tell the
  // page, as the plain connect prompt does (#1158).
  if (!wasConnected && (await window.swarmPermissions.getPermission(permissionKey))) {
    announceConnect(webview, navigationKey, permissionKey);
  }
}

/**
 * Messaging methods (PSS/GSOC). The messaging tier is granted once per
 * origin via the messaging prompt; sends additionally require per-send
 * approval unless the origin has messaging auto-approve. Unsubscribe is
 * teardown and never prompts.
 */
async function handleMessagingRequest(method, params, permissionKey, webview) {
  await requirePermission(permissionKey);

  const isSend = method === 'swarm_sendPss' || method === 'swarm_sendGsoc';
  let autoApproved = false;

  if (method !== 'swarm_unsubscribe') {
    const [hasGrant, sendAutoApproved] = await Promise.all([
      window.swarmPermissions.hasMessagingGrant(permissionKey),
      isSend ? window.swarmPermissions.getAutoApprove(permissionKey, 'messaging') : false,
    ]);
    autoApproved = hasGrant && Boolean(sendAutoApproved) && !isAgentHeld(webview);
    if (!hasGrant) {
      await new Promise((resolve, reject) => {
        showSwarmMessagingApproval(permissionKey, params, resolve, reject, { method, grantMode: true });
      });
      await window.swarmPermissions.grantMessaging(permissionKey);
    } else if (isSend && !autoApproved) {
      await new Promise((resolve, reject) => {
        showSwarmMessagingApproval(permissionKey, params, resolve, reject, { method, grantMode: false });
      });
    }
  }

  // Subscriptions push messages back to the page: main needs to know
  // which webview to deliver to, and only the renderer can map the
  // request to its webContents.
  return executeWithPermission(method, params, permissionKey, approvalMeta(webview, autoApproved));
}

/**
 * Storage extension (#1405). The first storage call asks for the storage
 * grant; swarm_addBatch and swarm_signIn then ask per call (the first one
 * too, right after the grant) unless the storage auto-approve is on. The
 * auto-approve answers a swarm_addBatch only for a batch this origin added
 * before (main's description says so, and main refuses an automatic first
 * add): batch owners are public, so a site could otherwise claim a batch
 * another site's provider bought for the node wallet.
 * swarm_addBatch is described by main first (its own chain reading of the
 * batch), and that is what the prompt shows; a request main would refuse
 * gets main's error and no per-call prompt. The description comes only after
 * the grant: whether a batch is the node's says which address the node
 * wallet is, which is what the grant gates (main refuses it without one).
 */
async function handleStorageRequest(method, params, permissionKey, webview) {
  await requirePermission(permissionKey);

  const perCall = method === 'swarm_addBatch' || method === 'swarm_signIn';
  const [hasGrant, autoApprove] = await Promise.all([
    window.swarmPermissions.hasStorageGrant(permissionKey),
    perCall ? window.swarmPermissions.getAutoApprove(permissionKey, 'storage') : false,
  ]);
  let autoApproved = hasGrant && Boolean(autoApprove) && !isAgentHeld(webview);

  if (!hasGrant) {
    await new Promise((resolve, reject) => {
      showSwarmStorageApproval(permissionKey, null, resolve, reject, { method, grantMode: true });
    });
    await window.swarmPermissions.grantStorage(permissionKey);
  }

  let details = null;
  if (method === 'swarm_addBatch') {
    const described = await window.swarmPermissions.describeStorageBatch(permissionKey, params);
    if (!described?.ok) {
      throw {
        code: described?.code ?? -32602,
        message: described?.message || 'Invalid parameters',
        data: {
          reason: described?.reason || 'invalid_params',
          ...(described?.option && { option: described.option }),
        },
      };
    }
    details = described.value;
    if (details?.addedBefore !== true) autoApproved = false;
  }

  // The grant prompt only grants access: a first-call add or sign-in still
  // gets its own prompt, with main's reading of the batch or the sign-in
  // warning (a fresh grant has no auto-approve yet).
  if (perCall && !autoApproved) {
    await new Promise((resolve, reject) => {
      showSwarmStorageApproval(permissionKey, details, resolve, reject, { method, grantMode: false });
    });
  }

  return executeWithPermission(method, params, permissionKey, approvalMeta(webview, autoApproved));
}

// Per-site queue for the consent half of swarm_openAct: a page that opens
// several shares at once has them asked about one after another, so the
// "always allow" ticked on the first answers the rest from the same
// publisher instead of leaving their prompts queued behind it.
const actConsentTails = new Map();

/**
 * swarm_openAct (#648): open content a publisher shared with the user's
 * node through ACT. Consent is per (site, publisher): the prompt names the
 * publisher, and its "always allow" covers that publisher only. What the
 * prompt shows is main's own validation of the request
 * (describeActRequest): a request main would refuse gets main's -32602 and
 * no prompt, and a valid one is shown in main's canonical form, never the
 * page's text.
 */
async function handleActRequest(params, permissionKey, webview) {
  await requirePermission(permissionKey);

  const previous = actConsentTails.get(permissionKey) || Promise.resolve();
  let release;
  const tail = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => tail);
  actConsentTails.set(permissionKey, chained);

  let autoApproved;
  try {
    await previous;
    const described = await window.swarmPermissions.describeActRequest(permissionKey, params);
    if (!described?.valid) {
      throw {
        code: -32602,
        message: described?.message || 'Invalid parameters',
        data: {
          reason: described?.reason || 'invalid_params',
          ...(described?.option && { option: described.option }),
        },
      };
    }

    autoApproved = described.granted === true && !isAgentHeld(webview);
    if (!autoApproved) {
      await new Promise((resolve, reject) => {
        showSwarmActApproval(permissionKey, described.request, described, resolve, reject);
      });
    }
  } finally {
    release();
    if (actConsentTails.get(permissionKey) === chained) actConsentTails.delete(permissionKey);
  }

  return executeWithPermission('swarm_openAct', params, permissionKey, approvalMeta(webview, autoApproved));
}

async function handleFeedSigningRequest(method, params, permissionKey, autoApproveType, webview) {
  await requirePermission(permissionKey);

  // What the prompt shows for swarm_deriveSharedSecrets comes from main's
  // own check of the request (describeSharedSecretsRequest): one main would
  // refuse (no keys, too many, a malformed or off-curve key) gets main's
  // -32602 and no prompt, so the user is never asked to approve a request
  // that cannot succeed.
  let promptParams = params;
  if (method === 'swarm_deriveSharedSecrets') {
    const described = await window.swarmPermissions.describeSharedSecretsRequest(params);
    if (!described?.valid) {
      throw {
        code: -32602,
        message: described?.message || 'Invalid parameters',
        data: { reason: described?.reason || 'invalid_params', ...described?.data },
      };
    }
    promptParams = { publicKeys: described.publicKeys };
  }

  const [hasFeedAccess, vaultStatus] = await Promise.all([
    window.swarmFeedStore?.hasFeedGrant?.(permissionKey),
    window.identity?.getStatus?.(),
  ]);
  const vaultLocked = !vaultStatus?.isUnlocked;
  let autoApproved = false;

  if (!hasFeedAccess) {
    await new Promise((resolve, reject) => {
      showSwarmFeedApproval(permissionKey, promptParams, resolve, reject, { method, autoApproveType });
    });
  } else {
    // A locked vault does not stand in for the per-operation approval: only
    // the site's auto-approve rule (never for an Agent-held tab) skips the
    // feed prompt, which unlocks the vault itself. An auto-approved write
    // still needs the vault, so it gets just the unlock screen, and main is
    // told the rule answered.
    autoApproved =
      Boolean(await window.swarmPermissions.getAutoApprove(permissionKey, autoApproveType)) &&
      !isAgentHeld(webview);
    if (!autoApproved) {
      await new Promise((resolve, reject) => {
        showSwarmFeedApproval(permissionKey, promptParams, resolve, reject, { method, autoApproveType });
      });
    } else if (vaultLocked) {
      await showVaultUnlock(permissionKey);
    }
  }

  return executeWithPermission(method, params, permissionKey, approvalMeta(webview, autoApproved));
}

/**
 * Check that the origin has Swarm permission. Throws UNAUTHORIZED if not.
 */
async function requirePermission(permissionKey) {
  const permission = await window.swarmPermissions.getPermission(permissionKey);
  if (!permission) {
    throw { ...ERRORS.UNAUTHORIZED, message: 'Origin not authorized. Call swarm_requestAccess first.' };
  }
}

/**
 * Same as requirePermission but returns the permission object for callers
 * that need to inspect it (e.g., checking autoApprove) without a second IPC.
 */
async function requirePermissionAndReturn(permissionKey) {
  const permission = await window.swarmPermissions.getPermission(permissionKey);
  if (!permission) {
    throw { ...ERRORS.UNAUTHORIZED, message: 'Origin not authorized. Call swarm_requestAccess first.' };
  }
  return permission;
}

/**
 * Check permission, update lastUsed, forward to main, unwrap result.
 * @param {Object} [meta] - Renderer-only routing info passed to main
 *   (e.g. the subscribing webview's webContentsId).
 */
async function executeWithPermission(method, params, permissionKey, meta) {
  await requirePermission(permissionKey);
  await window.swarmPermissions.updateLastUsed(permissionKey);
  const response = await window.swarmProvider.execute(method, params, permissionKey, meta);
  if (response.error) throw response.error;
  return response.result;
}

/**
 * Forward to main without any permission check — used for public-data
 * methods like swarm_getCapabilities and swarm_readFeedEntry where the
 * origin doesn't need to have called requestAccess.
 */
async function forwardToMain(method, params, permissionKey) {
  const response = await window.swarmProvider.execute(method, params, permissionKey);
  if (response.error) throw response.error;
  return response.result;
}

/**
 * Handle swarm_requestAccess: check existing permission or show prompt.
 */
async function handleRequestAccess(webview, displayUrl, permissionKey, navigationKey) {
  // Check if already connected
  const existing = await window.swarmPermissions.getPermission(permissionKey);
  if (existing) {
    await window.swarmPermissions.updateLastUsed(permissionKey);
    // Verify with main process
    const response = await window.swarmProvider.execute('swarm_requestAccess', {}, permissionKey);
    if (response.error) throw response.error;
    updateSwarmConnectionBanner(permissionKey);
    return response.result;
  }

  // Show connection approval UI (returns promise that resolves on approve or rejects on cancel)
  const connectResult = await new Promise((resolve, reject) => {
    showSwarmConnect(displayUrl, permissionKey, resolve, reject, webview);
  });
  // Through the same guard as the manifest sheet: the asking document only,
  // and once even when two queued prompts are both approved.
  announceConnect(webview, navigationKey, permissionKey);

  return connectResult;
}

/**
 * Send a response back to the webview.
 */
function sendSwarmResponse(webview, id, result, error) {
  if (webview && webview.send) {
    webview.send('swarm:provider-response', { id, result, error });
  }
}

/**
 * Send an event to a webview.
 */
export function sendSwarmEvent(webview, event, data) {
  if (webview && webview.send) {
    webview.send('swarm:provider-event', { event, data });
  }
}

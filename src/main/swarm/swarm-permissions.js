/**
 * Swarm Provider Permissions
 *
 * Manages which origins have been granted permission to publish through
 * the user's Swarm node. Separate from dApp wallet permissions — Swarm
 * permissions consume storage/bandwidth, wallet permissions expose accounts.
 *
 * Permissions are persisted to disk. Schema per origin:
 *   { origin, connectedAt, lastUsed,
 *     autoApprove: { publish: false, feeds: false, signing: false, messaging: false },
 *     messaging?: { grantedAt } }
 *
 * `messaging` is the messaging-tier grant (PSS/GSOC subscribe + send +
 * identity disclosure); `autoApprove.messaging` additionally skips the
 * per-send prompt for granted origins.
 *
 * `act` holds the publishers this origin may open ACT shares from without a
 * prompt (#648): `{ [compressed publisher key]: { grantedAt } }`. It is per
 * publisher on purpose: the node's ACT key is one identity for every site,
 * so a per-site flag would hand everything ever shared with the user to any
 * site allowed once. It lives in the origin's record, so disconnecting the
 * origin drops it with everything else.
 *
 * `storage.batches` (the batches the origin added with swarm_addBatch) is
 * the one thing a disconnect keeps: those batches stay with the node, bound
 * to the origin's relay, and the record is the origin's claim on them (no
 * other site may re-bind them, storage-service.js checkBatchClaim). A
 * disconnected origin's claims move to `swarm-storage-claims.json` and come
 * back, without the storage grant, when it connects again.
 */

const { app, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const IPC = require('../../shared/ipc-channels');
const { normalizeOrigin } = require('../../shared/origin-utils');
const { withOriginLock } = require('./origin-mutation-lock');
const { normalizeActPublisher } = require('./act-publisher');
const { validateActRequest } = require('./act-request');
const { validateSharedSecretsRequest } = require('./shared-secrets-request');
// Required on first use: private-windows.js pulls in the app logger and
// BrowserWindow, which most of this module's callers (and tests) never need.
function isPrivateSender(event) {
  return require('../private/private-sender').isPrivateSender(event);
}

const PERMISSIONS_FILE = 'swarm-permissions.json';
const STORAGE_CLAIMS_FILE = 'swarm-storage-claims.json';

let permissionsCache = null;
// Disconnected origins' batch claims: { [origin]: { batches } }.
let storageClaimsCache = null;

function getPermissionsPath() {
  return path.join(app.getPath('userData'), PERMISSIONS_FILE);
}

function loadPermissions() {
  if (permissionsCache !== null) {
    return permissionsCache;
  }

  try {
    const filePath = getPermissionsPath();
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      permissionsCache = JSON.parse(data);
    } else {
      permissionsCache = {};
    }
  } catch (err) {
    console.error('[SwarmPermissions] Failed to load permissions:', err);
    permissionsCache = {};
  }

  return permissionsCache;
}

function savePermissions() {
  const filePath = getPermissionsPath();
  const tempPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(permissionsCache, null, 2), 'utf-8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    permissionsCache = null;
    throw err;
  }
}

function getStorageClaimsPath() {
  return path.join(app.getPath('userData'), STORAGE_CLAIMS_FILE);
}

// A claims file that reads but doesn't parse (truncated, not an object) is
// moved aside to `swarm-storage-claims.json.corrupt-<time>`, byte for byte,
// and the claims start empty: the app can't use those bytes either way, and
// saving over them would lose them for good. A file that can't be read at
// all (EACCES, EIO) may be fine, so it is left in place, not cached (the
// next read tries again), and saveStorageClaims refuses to write over it.
// Either way the claims it held read as none, which fails closed: a batch
// the node already holds and no origin claims is batch_in_use for every site.
function loadStorageClaims() {
  if (storageClaimsCache !== null) return storageClaimsCache;
  const filePath = getStorageClaimsPath();
  let text;
  try {
    if (!fs.existsSync(filePath)) {
      storageClaimsCache = {};
      return storageClaimsCache;
    }
    text = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    console.error('[SwarmPermissions] Failed to read storage claims:', err);
    return {};
  }
  try {
    const claims = JSON.parse(text);
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
      throw new Error('not an object');
    }
    storageClaimsCache = claims;
    return storageClaimsCache;
  } catch (err) {
    const aside = `${filePath}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(filePath, aside);
    } catch (renameErr) {
      console.error('[SwarmPermissions] Storage claims unparsable and could not be moved aside:', renameErr);
      return {};
    }
    console.error(`[SwarmPermissions] Storage claims unparsable (${err.message}); moved to ${aside}`);
    storageClaimsCache = {};
    return storageClaimsCache;
  }
}

function saveStorageClaims() {
  if (storageClaimsCache === null) {
    throw new Error(`${STORAGE_CLAIMS_FILE} could not be read; not overwriting it`);
  }
  const filePath = getStorageClaimsPath();
  const tempPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(storageClaimsCache, null, 2), 'utf-8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    storageClaimsCache = null;
    throw err;
  }
}

function hasBatches(batches) {
  return !!batches && typeof batches === 'object' && Object.keys(batches).length > 0;
}

/**
 * Check if an origin has Swarm publishing permission.
 * @param {string} origin
 * @returns {Object|null} Permission data or null
 */
function getPermission(origin) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  return permissions[key] || null;
}

/**
 * Grant Swarm publishing permission to an origin.
 * @param {string} origin
 * @returns {Object} The created permission
 */
function grantPermission(origin) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  const now = Date.now();

  const permission = {
    origin: key,
    connectedAt: now,
    lastUsed: now,
    autoApprove: DEFAULT_AUTO_APPROVE(),
  };
  // The batches it added (before a disconnect, or on a live record this
  // grant replaces) come back without the storage grant, as revokeStorage
  // leaves them: listed again once storage is granted, counted toward
  // maxStorageBatchesPerOrigin, and still this origin's to re-add.
  const claims = loadStorageClaims();
  const batches = {
    ...(claims[key]?.batches || {}),
    ...(permissions[key]?.storage?.batches || {}),
  };
  if (hasBatches(batches)) permission.storage = { batches };

  permissions[key] = permission;
  permissionsCache = permissions;
  // Restore the record before dropping the parked claim, so a failed write
  // leaves the claim in one place or both, never neither.
  savePermissions();
  if (claims[key]) {
    delete claims[key];
    saveStorageClaims();
  }

  console.log('[SwarmPermissions] Granted permission to:', key);
  return permission;
}

/**
 * Revoke Swarm publishing permission for an origin.
 * @param {string} origin
 * @returns {boolean} True if permission was revoked
 */
function revokePermission(origin, { source = 'user' } = {}) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);

  if (permissions[key]) {
    // Park the origin's batch claims before the record goes: its batches
    // stay bound to its relay, so no other site may take them over. If they
    // can't be parked (the claims file can't be read, or the write fails)
    // the disconnect still goes ahead and the claims are dropped, which
    // fails closed: an unclaimed batch the node holds is batch_in_use for
    // every site, this one included. Throwing here instead would leave the
    // user unable to disconnect, and inside a permission-manifest
    // transaction a journal entry that replays and throws on every later
    // manifest call and at startup.
    const batches = permissions[key].storage?.batches;
    if (hasBatches(batches)) {
      try {
        const claims = loadStorageClaims();
        claims[key] = { batches: { ...(claims[key]?.batches || {}), ...batches } };
        saveStorageClaims();
      } catch (err) {
        console.error(`[SwarmPermissions] Could not park batch claims for ${key}; dropping them:`, err);
      }
    }
    delete permissions[key];
    permissionsCache = permissions;
    savePermissions();
    notifyRevokeListeners(key, 'connection');
    if (source === 'user') notifyManifestMutation(key, 'connection');
    console.log('[SwarmPermissions] Revoked permission for:', key);
    return true;
  }

  return false;
}

// Revocation hook — this module is a pure permission store; live-resource
// teardown (e.g. cancelling messaging subscriptions) is owned by the
// provider layer, which registers itself here at startup.
const revokeListeners = new Set();
let manifestMutationListener = null;

function onRevoke(listener) {
  if (listener === null) {
    revokeListeners.clear();
    return () => {};
  }
  if (typeof listener !== 'function') return () => {};
  revokeListeners.add(listener);
  return () => revokeListeners.delete(listener);
}

function onManifestMutation(listener) {
  manifestMutationListener = listener;
}

function notifyManifestMutation(origin, projectionKey) {
  manifestMutationListener?.(origin, projectionKey);
}

// `scope` says what was revoked: 'connection' (the origin is disconnected,
// every tier with it) or 'messaging' (only that tier; still connected).
function notifyRevokeListeners(origin, scope) {
  for (const listener of revokeListeners) {
    try {
      listener(origin, { scope });
    } catch (err) {
      console.error('[SwarmPermissions] Revoke listener failed:', err);
    }
  }
}

/**
 * Get all granted Swarm permissions.
 * @returns {Object[]} Array of permission objects, sorted by lastUsed desc
 */
function getAllPermissions() {
  const permissions = loadPermissions();
  return Object.values(permissions).sort((a, b) => b.lastUsed - a.lastUsed);
}

/**
 * Update the last used timestamp for an origin.
 * @param {string} origin
 * @returns {boolean} True if updated
 */
function updateLastUsed(origin) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);

  if (permissions[key]) {
    permissions[key].lastUsed = Date.now();
    permissionsCache = permissions;
    savePermissions();
    return true;
  }

  return false;
}

const VALID_AUTO_APPROVE_TYPES = new Set(['publish', 'feeds', 'signing', 'messaging', 'storage']);
const DEFAULT_AUTO_APPROVE = () => ({
  publish: false,
  feeds: false,
  signing: false,
  messaging: false,
  storage: false,
});

/**
 * Check if an auto-approve type is enabled for an origin.
 * @param {string} origin
 * @param {'publish'|'feeds'} type
 * @returns {boolean}
 */
function getAutoApprove(origin, type) {
  if (!VALID_AUTO_APPROVE_TYPES.has(type)) return false;
  const permission = getPermission(origin);
  return permission?.autoApprove?.[type] === true;
}

/**
 * Set an auto-approve type for an origin.
 * @param {string} origin
 * @param {'publish'|'feeds'} type
 * @param {boolean} enabled
 * @returns {boolean} True if updated
 */
function setAutoApprove(origin, type, enabled, { source = 'user' } = {}) {
  if (!VALID_AUTO_APPROVE_TYPES.has(type)) return false;

  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);

  if (!permissions[key]) return false;

  if (!permissions[key].autoApprove) {
    permissions[key].autoApprove = DEFAULT_AUTO_APPROVE();
  }

  permissions[key].autoApprove[type] = enabled;
  permissionsCache = permissions;
  savePermissions();
  if (source === 'user') notifyManifestMutation(key, `autoApprove.${type}`);

  console.log(`[SwarmPermissions] Auto-approve ${type} ${enabled ? 'enabled' : 'disabled'} for:`, key);
  return true;
}

/**
 * Grant the messaging tier (PSS/GSOC) to an already-connected origin.
 * @param {string} origin
 * @returns {boolean} True if granted
 */
function grantMessaging(origin, { source = 'user' } = {}) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);

  if (!permissions[key]) return false;

  permissions[key].messaging = { grantedAt: Date.now() };
  permissionsCache = permissions;
  savePermissions();
  if (source === 'user') notifyManifestMutation(key, 'messagingGrant');

  console.log('[SwarmPermissions] Messaging granted for:', key);
  return true;
}

function revokeMessaging(origin, { source = 'user' } = {}) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  if (!permissions[key]?.messaging) return false;

  delete permissions[key].messaging;
  if (permissions[key].autoApprove) permissions[key].autoApprove.messaging = false;
  permissionsCache = permissions;
  savePermissions();
  notifyRevokeListeners(key, 'messaging');
  if (source === 'user') notifyManifestMutation(key, 'messagingGrant');
  return true;
}

/**
 * Check whether an origin holds the messaging-tier grant.
 * @param {string} origin
 * @returns {boolean}
 */
function hasMessagingGrant(origin) {
  const permission = getPermission(origin);
  return !!permission?.messaging;
}

/**
 * Grant the storage tier (site-funded batches, #1405) to an already-connected
 * origin. Batches it added before keep being listed.
 * @param {string} origin
 * @returns {boolean} True if granted
 */
function grantStorage(origin, { source = 'user' } = {}) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);

  if (!permissions[key]) return false;

  permissions[key].storage = {
    grantedAt: Date.now(),
    batches: permissions[key].storage?.batches || {},
  };
  permissionsCache = permissions;
  savePermissions();
  if (source === 'user') notifyManifestMutation(key, 'storageGrant');

  console.log('[SwarmPermissions] Storage granted for:', key);
  return true;
}

/**
 * Revoke the storage tier. The batches the origin added stay with the node
 * (the user owns them); the origin just stops seeing them. Their record is
 * kept (without `grantedAt`), so a later re-grant lists them again and they
 * still count toward maxStorageBatchesPerOrigin: revoking and re-granting
 * doesn't reset the limit.
 */
function revokeStorage(origin, { source = 'user' } = {}) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  if (!permissions[key]?.storage?.grantedAt) return false;

  permissions[key].storage = { batches: permissions[key].storage.batches || {} };
  if (permissions[key].autoApprove) permissions[key].autoApprove.storage = false;
  permissionsCache = permissions;
  savePermissions();
  notifyRevokeListeners(key, 'storage');
  if (source === 'user') notifyManifestMutation(key, 'storageGrant');
  return true;
}

/**
 * Check whether an origin holds the storage-tier grant.
 * @param {string} origin
 * @returns {boolean}
 */
function hasStorageGrant(origin) {
  const permission = getPermission(origin);
  return !!permission?.storage?.grantedAt;
}

/**
 * Remember that an origin added a batch (swarm_addBatch), with its relay.
 * @returns {boolean} True if recorded
 */
function recordStorageBatch(origin, batchId, relay) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  const storage = permissions[key]?.storage;
  if (!storage?.grantedAt) return false;
  storage.batches = storage.batches || {};
  storage.batches[batchId] = { relay: relay || null, addedAt: Date.now() };
  permissionsCache = permissions;
  savePermissions();
  return true;
}

/**
 * Forget a batch an origin's swarm_addBatch recorded before the node
 * refused it (swarm-provider-ipc.js records first, so a second origin can't
 * claim the same batch while the node is still answering).
 * @returns {boolean} True if removed
 */
function removeStorageBatch(origin, batchId) {
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  const batches = permissions[key]?.storage?.batches;
  if (batches && Object.prototype.hasOwnProperty.call(batches, batchId)) {
    delete batches[batchId];
    permissionsCache = permissions;
    savePermissions();
    return true;
  }
  // The origin disconnected while the node was refusing the batch: its
  // claim was parked with the rest.
  const claims = loadStorageClaims();
  const parked = claims[key]?.batches;
  if (!parked || !Object.prototype.hasOwnProperty.call(parked, batchId)) return false;
  delete parked[batchId];
  if (!hasBatches(parked)) delete claims[key];
  saveStorageClaims();
  return true;
}

/**
 * The origin that added a batch (swarm_addBatch), or null. Every origin's
 * record counts, a revoked grant's and a disconnected origin's too: its
 * batch is still bound to its relay.
 * @param {string} batchId - lower-case hex, no 0x
 * @returns {string|null}
 */
function findStorageBatchOrigin(batchId) {
  const stores = [loadPermissions(), loadStorageClaims()];
  for (const store of stores) {
    for (const [origin, record] of Object.entries(store)) {
      const batches = record?.storage?.batches || record?.batches;
      if (batches && Object.prototype.hasOwnProperty.call(batches, batchId)) return origin;
    }
  }
  return null;
}

/**
 * The batches an origin added, oldest first. Kept across a storage revoke
 * (callers check the grant before showing them).
 * @returns {Array<{ batchId: string, relay: string|null, addedAt: number }>}
 */
function getStorageBatches(origin) {
  const batches = getPermission(origin)?.storage?.batches || {};
  return Object.entries(batches)
    .map(([batchId, entry]) => ({ batchId, relay: entry?.relay || null, addedAt: Number(entry?.addedAt) || 0 }))
    .sort((a, b) => a.addedAt - b.addedAt);
}

/**
 * Let an origin open ACT shares from one publisher without asking ("always
 * allow" on the ACT prompt). Needs the origin's connection grant.
 * @param {string} origin
 * @param {string} publisher - any spelling normalizeActPublisher accepts
 * @returns {boolean} True if stored
 */
function grantActPublisher(origin, publisher) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  if (!permissions[key]) return false;

  if (!permissions[key].act || typeof permissions[key].act !== 'object') {
    permissions[key].act = {};
  }
  permissions[key].act[normalized.publicKey] = { grantedAt: Date.now() };
  permissionsCache = permissions;
  savePermissions();
  console.log('[SwarmPermissions] ACT publisher allowed for:', key);
  return true;
}

/**
 * @returns {boolean} True if a stored grant was removed
 */
function revokeActPublisher(origin, publisher) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const permissions = loadPermissions();
  const key = normalizeOrigin(origin);
  const grants = permissions[key]?.act;
  if (!grants || !Object.hasOwn(grants, normalized.publicKey)) return false;

  delete grants[normalized.publicKey];
  if (Object.keys(grants).length === 0) delete permissions[key].act;
  permissionsCache = permissions;
  savePermissions();
  console.log('[SwarmPermissions] ACT publisher removed for:', key);
  return true;
}

/**
 * Whether `origin` may open ACT shares from `publisher` without a prompt.
 * False for a malformed publisher and for an origin with no connection.
 */
function hasActGrant(origin, publisher) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const grants = getPermission(origin)?.act;
  return !!grants && typeof grants === 'object' && Object.hasOwn(grants, normalized.publicKey);
}

/**
 * The publishers an origin may open ACT shares from without a prompt.
 * @returns {{ publicKey: string, address: string, grantedAt: number }[]}
 */
function getActGrants(origin) {
  const grants = getPermission(origin)?.act;
  if (!grants || typeof grants !== 'object') return [];
  const out = [];
  for (const [publicKey, entry] of Object.entries(grants)) {
    const normalized = normalizeActPublisher(publicKey);
    if (!normalized) continue;
    out.push({ ...normalized, grantedAt: Number(entry?.grantedAt) || 0 });
  }
  return out.sort((a, b) => b.grantedAt - a.grantedAt);
}

/**
 * What the ACT prompt shows for a swarm_openAct request: main's own
 * validation of the whole request (act-request.js, the same check
 * swarm-provider-ipc.js runs before executing), its canonical values, and
 * whether a rule for this publisher already exists. The prompt shows only
 * these, never the page's text, and is not shown at all for a request main
 * would refuse.
 * @returns {{ valid: false, reason: string, message: string }
 *   | { valid: true, request: Object, publicKey: string, address: string, granted: boolean }}
 */
function describeActRequest(origin, params) {
  const checked = validateActRequest(params);
  if (!checked.ok) {
    return {
      valid: false,
      reason: checked.reason,
      message: checked.message,
      ...(checked.option && { option: checked.option }),
    };
  }
  const request = checked.value;
  return {
    valid: true,
    request,
    publicKey: request.publisher,
    address: request.address,
    granted: hasActGrant(origin, request.publisher),
  };
}

/**
 * Whether a swarm_deriveSharedSecrets request is one main would run
 * (shared-secrets-request.js, the same check swarm-provider-ipc.js runs
 * before executing). The chrome asks before it shows the encryption-key
 * prompt, so a request main would refuse gets main's -32602 and no prompt.
 * @returns {{ valid: false, reason: string, message: string, data: Object }
 *   | { valid: true, publicKeys: string[] }}
 */
function describeSharedSecretsRequest(params) {
  const checked = validateSharedSecretsRequest(params);
  if (!checked.ok) {
    return { valid: false, reason: checked.reason, message: checked.message, data: checked.data };
  }
  return { valid: true, publicKeys: checked.value.publicKeys };
}

/**
 * Register IPC handlers for Swarm permissions.
 */
function registerSwarmPermissionsIpc() {
  ipcMain.handle(IPC.SWARM_GET_PERMISSION, (_event, origin) => {
    return getPermission(origin);
  });

  ipcMain.handle(IPC.SWARM_GRANT_PERMISSION, (_event, origin) => {
    return withOriginLock(origin, () => grantPermission(origin));
  });

  ipcMain.handle(IPC.SWARM_REVOKE_PERMISSION, (_event, origin) => {
    return withOriginLock(origin, () => revokePermission(origin));
  });

  ipcMain.handle(IPC.SWARM_GET_ALL_PERMISSIONS, () => {
    return getAllPermissions();
  });

  ipcMain.handle(IPC.SWARM_UPDATE_LAST_USED, (_event, origin) => {
    return updateLastUsed(origin);
  });

  ipcMain.handle(IPC.SWARM_GET_AUTO_APPROVE, (_event, origin, type) => {
    return getAutoApprove(origin, type);
  });

  ipcMain.handle(IPC.SWARM_SET_AUTO_APPROVE, (_event, origin, type, enabled) => {
    return withOriginLock(origin, () => setAutoApprove(origin, type, enabled));
  });

  ipcMain.handle(IPC.SWARM_GRANT_MESSAGING, (_event, origin) => {
    return withOriginLock(origin, () => grantMessaging(origin));
  });

  ipcMain.handle(IPC.SWARM_HAS_MESSAGING_GRANT, (_event, origin) => {
    return hasMessagingGrant(origin);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_MESSAGING, (_event, origin) => {
    return withOriginLock(origin, () => revokeMessaging(origin));
  });

  ipcMain.handle(IPC.SWARM_GRANT_STORAGE, (_event, origin) => {
    return withOriginLock(origin, () => grantStorage(origin));
  });

  ipcMain.handle(IPC.SWARM_HAS_STORAGE_GRANT, (_event, origin) => {
    return hasStorageGrant(origin);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_STORAGE, (_event, origin) => {
    return withOriginLock(origin, () => revokeStorage(origin));
  });

  // What the swarm_addBatch prompt shows: main's own reading of the batch on
  // chain (storage-service.js), never the page's text. A request main would
  // refuse gets its error and no prompt.
  // Only for an origin that holds the storage grant: the answer (owner
  // mismatch, a batch the node holds) says things about the node wallet that
  // the grant exists to gate, so the chrome grants first, then describes.
  ipcMain.handle(IPC.SWARM_DESCRIBE_STORAGE_BATCH, (_event, origin, params) => {
    if (typeof origin !== 'string' || !hasStorageGrant(origin)) {
      return {
        ok: false,
        code: 4100,
        reason: 'storage_not_granted',
        message: 'The origin has no storage grant',
      };
    }
    return require('./storage-service').describeAddBatch(params, {
      origin: normalizeOrigin(origin),
      claimedBy: findStorageBatchOrigin,
    });
  });

  // A private window gets no lasting ACT grant (#648). It has no
  // window.swarm to ask from, so this refusal is defence in depth; an
  // unclassifiable sender counts as private (private-sender.js).
  ipcMain.handle(IPC.SWARM_GRANT_ACT, (event, origin, publisher) => {
    if (isPrivateSender(event)) return false;
    return withOriginLock(origin, () => grantActPublisher(origin, publisher));
  });

  ipcMain.handle(IPC.SWARM_REVOKE_ACT, (_event, origin, publisher) => {
    return withOriginLock(origin, () => revokeActPublisher(origin, publisher));
  });

  ipcMain.handle(IPC.SWARM_GET_ACT_GRANTS, (_event, origin) => {
    return getActGrants(origin);
  });

  ipcMain.handle(IPC.SWARM_DESCRIBE_ACT_REQUEST, (_event, origin, params) => {
    return describeActRequest(origin, params);
  });

  ipcMain.handle(IPC.SWARM_DESCRIBE_SHARED_SECRETS_REQUEST, (_event, params) => {
    return describeSharedSecretsRequest(params);
  });

  console.log('[SwarmPermissions] IPC handlers registered');
}

// Exported for testing
function _resetCache() {
  permissionsCache = null;
  storageClaimsCache = null;
}

module.exports = {
  getPermission,
  grantPermission,
  revokePermission,
  getAllPermissions,
  updateLastUsed,
  getAutoApprove,
  setAutoApprove,
  grantMessaging,
  revokeMessaging,
  hasMessagingGrant,
  grantStorage,
  revokeStorage,
  hasStorageGrant,
  recordStorageBatch,
  removeStorageBatch,
  findStorageBatchOrigin,
  getStorageBatches,
  grantActPublisher,
  revokeActPublisher,
  hasActGrant,
  getActGrants,
  describeActRequest,
  describeSharedSecretsRequest,
  onRevoke,
  onManifestMutation,
  registerSwarmPermissionsIpc,
  _resetCache,
};

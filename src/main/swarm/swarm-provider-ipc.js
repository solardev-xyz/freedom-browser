/**
 * Swarm Provider IPC — Main-Process Enforcement Layer
 *
 * The authority for all page-facing Swarm provider requests.
 * The renderer shows prompts and provides fast UX feedback, but this
 * module re-validates everything before executing.
 *
 * IPC handler: swarm:provider-execute
 *   Receives { method, params, origin } from renderer.
 *   Checks permissions, validates params, runs pre-flight, dispatches.
 * IPC handler: swarm:provider-check-params
 *   The same param checks alone (PARAM_CHECKS), asked by the renderer before
 *   it prompts.
 *
 * Trust model for origin:
 *   The main process trusts the origin string from the renderer because:
 *   (a) The renderer is Freedom's own code, not arbitrary web content.
 *   (b) The renderer derives origin from the per-webview display URL
 *       (via getDisplayUrlForWebview), not from the page's window.location
 *       which is http://127.0.0.1:port for all dweb pages.
 *   (c) The renderer-supplied origin is the *authority* for grant checks;
 *       webContents.getURL() is used only as an independent cross-check that
 *       the subscribing/receiving document still belongs to that origin (see
 *       the delivery guard and the subscribe post-await re-check below). This
 *       works because bzz://, ipfs:// and ipns:// are served by custom
 *       protocol handlers that preserve the dweb URL — getURL() carries the
 *       dweb identity, so normalizeOrigin(getURL()) matches the renderer key.
 *       NOTE: those two guards depend on that invariant. If a future transport
 *       reintroduces gateway-URL loading (http://127.0.0.1:port) for a dweb
 *       scheme, getURL() would stop carrying the identity and the guards would
 *       fail *closed* for it (messaging blocked, not leaked) — update them here
 *       rather than assuming this comment still holds.
 *   The renderer is the only process that can map webview → tab → display URL.
 */

const { ipcMain, webContents } = require('electron');
const IPC = require('../../shared/ipc-channels');
const { normalizeOrigin } = require('../../shared/origin-utils');
const {
  getPermission,
  hasMessagingGrant,
  hasActGrant,
  hasStorageGrant,
  recordStorageBatch,
  removeStorageBatch,
  findStorageBatchOrigin,
  getStorageBatches,
  onRevoke,
} = require('./swarm-permissions');
const storageService = require('./storage-service');
// Loaded on first use, like storage-service's chain reads.
const getStamps = (...args) => require('./stamp-service').getStamps(...args);
const { validateActRequest } = require('./act-request');
const { validateSharedSecretsRequest, MAX_SHARED_SECRET_KEYS } = require('./shared-secrets-request');
const { openActShare } = require('./act-service');
// Required on first use: private-windows.js pulls in the app logger and
// BrowserWindow, which most of this module's callers (and tests) never need.
function isPrivateSender(event) {
  return require('../private/private-sender').isPrivateSender(event);
}
const { publishData, publishFilesFromContent, getUploadStatus } = require('./publish-service');
const {
  createFeed,
  updateFeed,
  writeFeedPayload,
  readFeedPayload,
  buildTopicString,
  unwritablePayloadError,
} = require('./feed-service');
const { Topic } = require('@ethersphere/bee-js');
const { SigningKey } = require('ethers');
const { VAULT_LOCKED_MESSAGE } = require('../wallet/vault-errors');
const { currentVaultEpoch } = require('../identity/vault-epoch');
const {
  getOriginEntry,
  getFeed,
  setFeed,
  updateFeedReference,
  hasFeedGrant,
  getAllFeeds,
  isIdentitySharedWithOtherOrigins,
} = require('./feed-store');
const {
  publishChunk,
  readChunk,
  readDataRoot,
  readData,
  writeSingleOwnerChunk,
  publishSignedSingleOwnerChunk,
  signedSingleOwnerChunkError,
  readSingleOwnerChunk,
  getSignerAddress,
} = require('./chunk-service');
const { addEntry, updateEntry } = require('./publish-history');
const messagingService = require('./messaging-service');
const subscriptionRegistry = require('./subscription-registry');
const { getAntApiUrl } = require('../service-registry');
const { getPublishReadiness } = require('./publish-setup-service');
const { isBatchNotYetKnownError, BATCH_NOT_YET_KNOWN_MESSAGE } = require('./ant-storage-api');
const { isNoUsableBatchError } = require('./batch-errors');
const {
  getDerivedKeys,
  getPublisherKey,
  getSitePublisherKey,
  getSiteEncryptionKey,
  getUserWalletKey,
  getFreedomSigningAddresses,
} = require('../identity-manager');
const { resetVaultAutoLockTimer } = require('../vault-timer');
const { isAgentPageId, autoApproveRefused } = require('../wallet/agent-tab-custody');
const log = require('electron-log');

const LIMITS = {
  maxDataBytes: 10 * 1024 * 1024,    // 10 MB
  maxFilesBytes: 50 * 1024 * 1024,   // 50 MB
  maxFileCount: 100,
  maxPathBytes: 100,
  maxChunkPayloadBytes: 4096,
  // Messaging extension — maxMessageBytes/maxTargetDepth mirror the Ant
  // node's own enforcement (see messaging-service.js). minTargetDepth is
  // the SWIP storability floor (2 bytes); defaultTargetDepth is the L=16
  // interop convention we emit as `pssTarget`.
  maxMessageBytes: messagingService.MAX_MESSAGE_BYTES,
  maxTargetDepth: messagingService.MAX_TARGET_DEPTH,
  defaultTargetDepth: messagingService.DEFAULT_TARGET_DEPTH,
  minTargetDepth: messagingService.DEFAULT_TARGET_DEPTH,
  maxSubscriptions: 32,
  // Public keys per swarm_deriveSharedSecrets call (shared-secrets-request.js).
  maxSharedSecretKeys: MAX_SHARED_SECRET_KEYS,
  // Storage extension: batches one origin may add (storage-service.js).
  maxStorageBatchesPerOrigin: storageService.MAX_STORAGE_BATCHES_PER_ORIGIN,
};

const SPEC_VERSION = '1.0';
const MAX_U64 = (1n << 64n) - 1n;
// A read's reachability probe: a node that stopped answering must not hang
// the page's request.
const REACHABLE_TIMEOUT_MS = 5_000;
// How long a call waits for a node Freedom is starting, stopping or
// restarting on purpose (#988). Under the 60 s the page's shim gives a short
// call, so the call itself still has time once the node is up.
const NODE_SETTLE_WAIT_MS = 30_000;

const READ_BUDGETS = {
  connected: {
    windowMs: 60_000,
    maxRequests: 600,
    maxBytes: 5 * 1024 * 1024,
  },
  anonymous: {
    windowMs: 60_000,
    maxRequests: 120,
    maxBytes: 512 * 1024,
  },
};

const ERRORS = {
  USER_REJECTED: { code: 4001, message: 'User rejected the request' },
  UNAUTHORIZED: { code: 4100, message: 'Origin not authorized' },
  UNSUPPORTED_METHOD: { code: 4200, message: 'Method not supported' },
  NODE_UNAVAILABLE: { code: 4900, message: 'Swarm node is not available' },
  INVALID_PARAMS: { code: -32602, message: 'Invalid parameters' },
  INTERNAL_ERROR: { code: -32603, message: 'Internal error' },
};

/**
 * The error for a write the node took but could not complete. A batch bought
 * moments ago that storer peers have not synced yet is "node not ready", with
 * the pre-flight's own reason, so an app can retry shortly. No batch with
 * room for the write (the pre-flight cannot know an upload's size) is the
 * pre-flight's `no-usable-stamps`, so the page routes the user to the setup.
 * Anything else is an internal error carrying the node's message.
 */
function nodeWriteError(err) {
  if (isNoUsableBatchError(err)) {
    return {
      error: {
        ...ERRORS.NODE_UNAVAILABLE,
        message: err.message,
        data: { reason: 'no-usable-stamps' },
      },
    };
  }
  if (isBatchNotYetKnownError(err?.message)) {
    return {
      error: {
        ...ERRORS.NODE_UNAVAILABLE,
        message: BATCH_NOT_YET_KNOWN_MESSAGE,
        data: { reason: 'node-not-ready' },
      },
    };
  }
  return { error: { ...ERRORS.INTERNAL_ERROR, message: err?.message } };
}

const KNOWN_METHODS = [
  'swarm_requestAccess',
  'swarm_getCapabilities',
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_getUploadStatus',
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_readFeedEntry',
  'swarm_listFeeds',
  'swarm_publishChunk',
  'swarm_readChunk',
  'swarm_readData',
  'swarm_writeSingleOwnerChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_readSingleOwnerChunk',
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
  'swarm_getMessagingIdentity',
  'swarm_subscribe',
  'swarm_unsubscribe',
  'swarm_sendPss',
  'swarm_sendGsoc',
  'swarm_openAct',
  'swarm_getStorageOwner',
  'swarm_addBatch',
  'swarm_getStorageStatus',
  'swarm_signIn',
];

// Tag ownership: tagUid → origin. Session-scoped, not persisted.
// Prevents cross-origin tag snooping via getUploadStatus.
const tagOwnership = new Map();
const permissionFreeReadBuckets = new Map();

function clearTagOwnership() {
  tagOwnership.clear();
}

function clearPermissionFreeReadBudgets() {
  permissionFreeReadBuckets.clear();
}

function invalidParams(message, reason = 'invalid_params', extra = {}) {
  return {
    error: {
      ...ERRORS.INVALID_PARAMS,
      message,
      data: { reason, ...extra },
    },
  };
}

function notAuthorized(reason) {
  return {
    error: {
      ...ERRORS.UNAUTHORIZED,
      message: 'The origin is not authorized for this operation',
      data: { reason },
    },
  };
}

// Methods a site's auto-approve rule (publish, feeds, signing, messaging)
// may let run without a prompt. The renderer reports the path it took in
// `meta.approval` ('user' after a prompt, 'auto' when a rule answered) and
// names the requesting guest in `meta.webContentsId`; main's own custody
// reading decides whether an automatic path may run. A guest in Agent
// custody, or an automatic request main cannot attribute to a guest of the
// sending window, is refused — the same refusal wallet-ipc.js applies to
// dApp auto-approve rules.
const AUTO_APPROVABLE_METHODS = new Set([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
  'swarm_sendPss',
  'swarm_sendGsoc',
  // Its "always allow" is per publisher (#648), but it is still a rule
  // answering for the user, so an Agent-held tab is prompted instead.
  'swarm_openAct',
  'swarm_addBatch',
  'swarm_signIn',
]);

function agentCustodyRefusal(sender, method, meta) {
  if (!AUTO_APPROVABLE_METHODS.has(method) || meta?.approval === 'user') return null;
  const webContentsId = meta?.webContentsId;
  if (
    isAgentPageId(webContentsId) ||
    (meta?.approval === 'auto' && autoApproveRefused(sender, webContentsId))
  ) {
    return notAuthorized('agent_custody');
  }
  return null;
}

function notConnected() {
  return notAuthorized('not_connected');
}

function feedNotGranted() {
  return notAuthorized('feed_not_granted');
}

function storageNotGranted() {
  return notAuthorized('storage_not_granted');
}

function validateEmptyOptions(options) {
  if (options === undefined || options === null) return null;
  if (typeof options !== 'object' || Array.isArray(options)) {
    return invalidParams('options must be an object', 'invalid_params');
  }
  const keys = Object.keys(options);
  if (keys.length > 0) {
    return invalidParams(`Unsupported option: ${keys[0]}`, 'unsupported_option', { option: keys[0] });
  }
  return null;
}

function validateHexString(value, bytes, reason, field, options = {}) {
  const chars = bytes * 2;
  if (typeof value !== 'string') {
    return invalidParams(`${field} must be a ${chars}-character hex string`, reason);
  }
  if (!options.allow0xPrefix && value.startsWith('0x')) {
    return invalidParams(`${field} must be a ${chars}-character hex string`, reason);
  }
  const normalized = options.allow0xPrefix ? value.replace(/^0x/, '') : value;
  if (normalized.length !== chars || !/^[0-9a-fA-F]+$/.test(normalized)) {
    return invalidParams(`${field} must be a ${chars}-character hex string`, reason);
  }
  return null;
}

function normalizeAddress(address) {
  // Ethereum owners conventionally include 0x; Swarm refs and identifiers do not.
  return typeof address === 'string' ? address.replace(/^0x/, '') : '';
}

function validateSpan(span) {
  if (span === undefined || span === null) return { ok: true, value: undefined };
  if (typeof span === 'number') {
    if (!Number.isInteger(span) || span < 0 || !Number.isSafeInteger(span)) {
      return { ok: false };
    }
    return { ok: true, value: BigInt(span) };
  }
  if (typeof span === 'bigint') {
    if (span < 0n || span > MAX_U64) return { ok: false };
    return { ok: true, value: span };
  }
  return { ok: false };
}

function normalizePayloadParam(data) {
  if (data === undefined || data === null) return null;
  if (typeof data === 'string') return Buffer.from(data, 'utf-8');
  return normalizeBytes(data);
}

/**
 * Shared bounded-payload validation for chunk and message writes.
 * Returns { payload } on success or an invalidParams result to return as-is.
 * Empty payloads are rejected by default (bee refuses empty chunks/SOCs);
 * PSS opts out via allowEmpty — its trojan framing carries an explicit
 * length, so a zero-byte message is well-formed (spec: pings/signals).
 */
function validateBoundedPayload(data, maxBytes, label, options = {}) {
  const payload = normalizePayloadParam(data);
  if (!payload) {
    return invalidParams('data must be a string, Uint8Array, or ArrayBuffer');
  }
  if (payload.length === 0 && !options.allowEmpty) {
    return invalidParams('data must not be empty', options.emptyReason || 'invalid_params');
  }
  if (payload.length > maxBytes) {
    return invalidParams(
      `Payload exceeds maximum ${label} size of ${maxBytes} bytes`,
      'payload_too_large',
      { limit: maxBytes, actual: payload.length }
    );
  }
  return { payload };
}

function validateChunkPayload(data) {
  return validateBoundedPayload(data, LIMITS.maxChunkPayloadBytes, 'chunk');
}

function getReadBudget(origin) {
  return getPermission(origin) ? READ_BUDGETS.connected : READ_BUDGETS.anonymous;
}

function consumePermissionFreeReadBudget(origin, { requests = 0, bytes = 0 } = {}) {
  const budget = getReadBudget(origin);
  const now = Date.now();
  const existing = permissionFreeReadBuckets.get(origin);
  const bucket = existing && now - existing.startedAt < budget.windowMs
    ? existing
    : { startedAt: now, requests: 0, bytes: 0 };

  bucket.requests += requests;
  bucket.bytes += bytes;
  permissionFreeReadBuckets.set(origin, bucket);

  if (bucket.requests > budget.maxRequests || bucket.bytes > budget.maxBytes) {
    return readBudgetExceeded(budget);
  }
  return null;
}

function readBudgetExceeded(budget) {
  return invalidParams('Permission-free read budget exceeded', 'rate_limited', {
    windowMs: budget.windowMs,
    maxRequests: budget.maxRequests,
    maxBytes: budget.maxBytes,
  });
}

/**
 * Reserve `bytes` of the origin's current read window up front, or refuse
 * without reserving anything. Unlike consumePermissionFreeReadBudget, which
 * charges after the fact, the check and the charge happen in one synchronous
 * step, so concurrent reads cannot all pass a "does it still fit" check and
 * then each pay for a download only one of them may return.
 */
function reservePermissionFreeReadBytes(origin, bytes) {
  const budget = getReadBudget(origin);
  const now = Date.now();
  const existing = permissionFreeReadBuckets.get(origin);
  const bucket = existing && now - existing.startedAt < budget.windowMs
    ? existing
    : { startedAt: now, requests: 0, bytes: 0 };

  if (bucket.bytes + bytes > budget.maxBytes) {
    return readBudgetExceeded(budget);
  }
  bucket.bytes += bytes;
  permissionFreeReadBuckets.set(origin, bucket);
  return null;
}

/**
 * The read budget as feed-service meters a feed read (readFeedPayload):
 * what came off the network is charged, what is about to be read is
 * reserved first, and an entry larger than the whole byte budget is refused
 * as data_too_large.
 */
function permissionFreeReadMeter(origin) {
  return {
    maxBytes: getReadBudget(origin).maxBytes,
    charge: (bytes) => consumePermissionFreeReadBudget(origin, { bytes }),
    reserve: (bytes) => reservePermissionFreeReadBytes(origin, bytes),
  };
}

/**
 * Execute a Swarm provider method.
 * @param {string} method
 * @param {*} params
 * @param {string} origin - Normalized origin from renderer
 * @param {{ webContentsId?: number, approval?: 'user'|'auto' }} [meta] -
 *   Renderer-supplied routing info (trusted like origin — the renderer is
 *   Freedom's own code). swarm_subscribe uses webContentsId to target
 *   message delivery at the webview; the IPC handler checks both fields
 *   against Agent custody first (agentCustodyRefusal).
 * @param {{ sender?: Electron.WebContents }} [context] - main's own view of
 *   the request: the IPC sender, for checks that must not rest on the
 *   renderer's word (swarm_openAct refuses a private window's).
 * @returns {{ result?, error? }}
 */
async function executeSwarmMethod(method, params, origin, meta, context = {}) {
  try {
    if (!method || typeof method !== 'string') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'Method is required' } };
    }

    if (!KNOWN_METHODS.includes(method)) {
      return { error: { ...ERRORS.UNSUPPORTED_METHOD, message: `Unknown method: ${method}` } };
    }

    const normalizedOrigin = normalizeOrigin(origin);

    // swarm_requestAccess: verify the renderer already granted permission
    if (method === 'swarm_requestAccess') {
      return handleRequestAccess(normalizedOrigin);
    }

    // swarm_getCapabilities: no permission required (returns coarse info)
    if (method === 'swarm_getCapabilities') {
      return handleGetCapabilities(normalizedOrigin);
    }

    if (method === 'swarm_readChunk') {
      return handleReadChunk(params, normalizedOrigin);
    }

    if (method === 'swarm_readData') {
      return handleReadData(params, normalizedOrigin);
    }

    if (method === 'swarm_readSingleOwnerChunk') {
      return handleReadSingleOwnerChunk(params, normalizedOrigin);
    }

    // swarm_readFeedEntry: no permission required. Feeds are public Swarm
    // data — any origin can read them via any Bee gateway without auth.
    // Gating this behind connection permission would force unnecessary
    // prompts for passive use cases (e.g. profile pages displaying other
    // users' activity feeds discovered on-chain).
    if (method === 'swarm_readFeedEntry') {
      return handleReadFeedEntry(params, normalizedOrigin);
    }

    // swarm_listFeeds: no permission required. Returns the feed metadata
    // this origin has accumulated via createFeed. Feed coordinates are
    // deterministic given (origin, name), so listing them isn't a leak;
    // and the metadata is preserved across permission revocation by design
    // (so a re-granted origin sees its prior feeds), so requiring permission
    // here would just be friction without security benefit.
    if (method === 'swarm_listFeeds') {
      return handleListFeeds(normalizedOrigin);
    }

    // All other methods require permission
    const permission = getPermission(normalizedOrigin);
    if (!permission) {
      return notConnected();
    }

    if (method === 'swarm_publishData') {
      const result = await handlePublishData(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_publishFiles') {
      const result = await handlePublishFiles(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_publishChunk') {
      const result = await handlePublishChunk(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_publishSingleOwnerChunk') {
      const result = await handlePublishSingleOwnerChunk(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_getUploadStatus') {
      return handleGetUploadStatus(params, normalizedOrigin);
    }

    if (method === 'swarm_createFeed') {
      const result = await handleCreateFeed(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_updateFeed') {
      const result = await handleUpdateFeed(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_writeFeedEntry') {
      const result = await handleWriteFeedEntry(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_writeSingleOwnerChunk') {
      const result = await handleWriteSingleOwnerChunk(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_getSigningIdentity') {
      const result = await handleGetSigningIdentity(normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_getEncryptionKey') {
      const result = await handleGetEncryptionKey(normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    if (method === 'swarm_deriveSharedSecrets') {
      const result = await handleDeriveSharedSecrets(params, normalizedOrigin);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    // Messaging extension — no vault-timer reset: PSS/GSOC use node/mined
    // keys, never vault-derived signing keys.
    if (method === 'swarm_getMessagingIdentity') {
      return handleGetMessagingIdentity(normalizedOrigin);
    }

    if (method === 'swarm_sendPss') {
      return handleSendPss(params, normalizedOrigin);
    }

    if (method === 'swarm_sendGsoc') {
      return handleSendGsoc(params, normalizedOrigin);
    }

    if (method === 'swarm_subscribe') {
      return handleSubscribe(params, normalizedOrigin, meta);
    }

    if (method === 'swarm_unsubscribe') {
      return handleUnsubscribe(params, normalizedOrigin);
    }

    if (method === 'swarm_openAct') {
      return handleOpenAct(params, normalizedOrigin, meta, context.sender);
    }

    // Storage extension (#1405): batches a site pays for, owned by the node.
    if (method === 'swarm_getStorageOwner') {
      return handleGetStorageOwner(normalizedOrigin);
    }

    if (method === 'swarm_addBatch') {
      return handleAddBatch(params, normalizedOrigin, meta);
    }

    if (method === 'swarm_getStorageStatus') {
      return handleGetStorageStatus(normalizedOrigin);
    }

    if (method === 'swarm_signIn') {
      const result = await handleSignIn(params, normalizedOrigin, meta);
      if (result.result) resetVaultAutoLockTimer();
      return result;
    }

    return { error: ERRORS.INTERNAL_ERROR };
  } catch (err) {
    log.error('[SwarmProvider] executeSwarmMethod failed:', err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

function handleRequestAccess(origin) {
  const permission = getPermission(origin);
  if (!permission) {
    return notConnected();
  }
  return { result: { connected: true, origin, capabilities: ['publish'] } };
}

async function handleGetCapabilities(origin) {
  const permission = getPermission(origin);
  const isConnected = !!permission;

  // A status read: answers at once, `node-not-ready` while the node restarts.
  const preFlight = await checkSwarmPreFlight({ waitForNode: false });

  // `canPublish` is the very pre-flight every write runs (swarm_publishData
  // and the rest refuse on it), so it can't promise a write that pre-flight
  // refuses. A batch a site added (swarm_addBatch) isn't counted on its own:
  // only through the node's readiness, like any other batch.
  return {
    result: {
      specVersion: SPEC_VERSION,
      canPublish: isConnected && preFlight.ok,
      reason: !isConnected ? 'not-connected' : (preFlight.ok ? null : preFlight.reason),
      publisherIdentityModes: ['app-scoped', 'bee-wallet', 'ethereum-wallet'],
      // Storage extension: the node stamps with one key, its wallet, so
      // batches are owned by it (app-scoped owners need freedom-hq/ant#349).
      storageOwnerModes: ['bee-wallet'],
      // Extensions a page can detect, named as in the Swarm provider SWIP's
      // companion drafts (messaging, encryption key, storage).
      features: ['messaging', 'encryption-key', 'storage'],
      extensions: {
        ethereumWalletPublisherIdentity: true,
        publisherSigning: true,
        encryptionKey: true,
        // swarm_publishSingleOwnerChunk: a SOC the page signed (#647).
        pageSignedSingleOwnerChunks: true,
        // swarm_openAct: content shared with this node through ACT (#648).
        actShares: true,
        // swarm_subscribe's PSS `history` (the node's mailbox) works here.
        // While the node is still starting nobody knows yet whether Ant
        // spawns its own antd or reuses a node on the port: report what is
        // possible then, and let swarm_subscribe decide once it settles.
        pssHistory: require('../ant-manager').isNodeSettled()
          ? nodeHasMailbox()
          : nodeMayHaveMailbox(),
      },
      limits: {
        maxDataBytes: LIMITS.maxDataBytes,
        maxFilesBytes: LIMITS.maxFilesBytes,
        maxFileCount: LIMITS.maxFileCount,
        maxPathBytes: LIMITS.maxPathBytes,
        maxChunkPayloadBytes: LIMITS.maxChunkPayloadBytes,
        maxMessageBytes: LIMITS.maxMessageBytes,
        maxTargetDepth: LIMITS.maxTargetDepth,
        maxSubscriptions: LIMITS.maxSubscriptions,
        maxSharedSecretKeys: LIMITS.maxSharedSecretKeys,
        maxStorageBatchesPerOrigin: LIMITS.maxStorageBatchesPerOrigin,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Storage extension (#1404, #1405; storage-service.js)
// ---------------------------------------------------------------------------

/** A storage-service failure as a provider error. */
function storageError(failure) {
  if (failure.code === -32602) {
    return invalidParams(failure.message, failure.reason, failure.option ? { option: failure.option } : {});
  }
  if (failure.code === 4900) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: failure.message, data: { reason: failure.reason } } };
  }
  // `vault_locked` keeps its reason, so the site can ask the user to unlock.
  const data = failure.reason ? { data: { reason: failure.reason } } : {};
  return { error: { ...ERRORS.INTERNAL_ERROR, message: failure.message, ...data } };
}

async function handleGetStorageOwner(origin) {
  if (!hasStorageGrant(origin)) return storageNotGranted();
  const owner = await storageService.getStorageOwner();
  return owner.ok ? { result: owner.value } : storageError(owner);
}

/** The origin's batches as the node reports them now. */
async function storageStatusFor(origin) {
  const [owner, stamps] = await Promise.all([storageService.getStorageOwner(), getStamps()]);
  return storageService.storageStatus(getStorageBatches(origin), stamps, owner.ok ? owner.value.owner : null);
}

/** Per-origin queue for swarm_addBatch (handleAddBatch). */
const addBatchTails = new Map();

/**
 * Handle swarm_addBatch: check the batch on chain (owner = this origin's
 * storage owner, still funded), have the node adopt it with the relay, and
 * remember that this origin added it. The chrome prompted with main's own
 * description of the same request (SWARM_DESCRIBE_STORAGE_BATCH).
 */
async function handleAddBatch(params, origin, meta) {
  if (!hasStorageGrant(origin)) return storageNotGranted();
  // One add per origin at a time: the limit check below reads the count
  // before awaiting the chain and the node, and records after, so
  // concurrent calls would all pass it.
  const previous = addBatchTails.get(origin) || Promise.resolve();
  const run = previous.then(() => addBatchLocked(params, origin, meta));
  const settled = run.then(() => undefined, () => undefined);
  addBatchTails.set(origin, settled);
  settled.then(() => {
    if (addBatchTails.get(origin) === settled) addBatchTails.delete(origin);
  });
  return run;
}

async function addBatchLocked(params, origin, meta) {
  // The grant may have been revoked while this call waited its turn.
  if (!hasStorageGrant(origin)) return storageNotGranted();
  // Refuses a batch the node already holds unless this origin added it: Ant's
  // connect re-binds a registered batch's relay (storage-service.js).
  const described = await storageService.describeAddBatch(params, {
    origin,
    claimedBy: findStorageBatchOrigin,
  });
  if (!described.ok) return storageError(described);
  const { batchId, relay } = described.value;
  const added = getStorageBatches(origin);
  const previous = added.find((b) => b.batchId === batchId);
  // The storage auto-approve answers only a re-add of a batch this origin
  // added before. A batch's first add needs the user's yes: batch owners are
  // public, so a site could watch for batches bought for the node wallet
  // and claim one another site's provider paid for, first.
  if (!previous && meta?.approval !== 'user') return notAuthorized('batch_not_approved');
  if (!previous && added.length >= LIMITS.maxStorageBatchesPerOrigin) {
    return invalidParams('This origin has added as many batches as it may', 'limit_exceeded', {
      limit: LIMITS.maxStorageBatchesPerOrigin,
      actual: added.length + 1,
    });
  }
  // Claim the batch before the node is asked, in the same tick as this
  // re-check: another origin's add of the same batch, running alongside
  // (the queue above is per origin), then finds the claim and is refused
  // instead of re-binding the relay after this one.
  const claimant = findStorageBatchOrigin(batchId);
  if (claimant && claimant !== origin) {
    return invalidParams('The node already holds this batch', 'batch_in_use');
  }
  if (!previous && !recordStorageBatch(origin, batchId, relay)) return storageNotGranted();
  const connected = await storageService.connectBatch({ batchId, relay });
  if (!connected.ok) {
    // A refusal drops the claim; no answer keeps it, since the node may have
    // adopted the batch, so the same origin can retry and no other can.
    if (!previous && !connected.uncertain) removeStorageBatch(origin, batchId);
    return storageError(connected);
  }
  // Without `relay`, Ant keeps the batch's earlier binding.
  recordStorageBatch(origin, batchId, relay || previous?.relay || null);
  let batch;
  try {
    batch = (await storageStatusFor(origin)).find((b) => b.batchId === batchId);
  } catch {
    batch = null;
  }
  return {
    result: {
      added: true,
      batch: batch || {
        batchId,
        owner: described.value.owner,
        depth: described.value.depth,
        capacityBytes: 0,
        usedBytes: 0,
        fullness: 0,
        expiresAt: described.value.expiresAt,
        relay,
        usable: false,
        reason: 'not-on-node',
      },
    },
  };
}

async function handleGetStorageStatus(origin) {
  if (!hasStorageGrant(origin)) return storageNotGranted();
  try {
    return { result: { batches: await storageStatusFor(origin) } };
  } catch (err) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: err.message, data: { reason: 'node-stopped' } } };
  }
}

/**
 * Handle swarm_signIn: the ERC-4361 message storage-service builds for this
 * origin, signed with the storage-owner key. The chrome prompted first.
 */
async function handleSignIn(params, origin) {
  if (!hasStorageGrant(origin)) return storageNotGranted();
  const signed = await storageService.signIn(origin, params);
  return signed.ok ? { result: signed.value } : storageError(signed);
}

/**
 * swarm_publishData's params, checked before anything reads state (see
 * PARAM_CHECKS). Returns an error result, or `{ value }` with the payload.
 */
function checkPublishDataParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { data, contentType, name } = params;

  if (data === undefined || data === null) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'data is required', data: { reason: 'invalid_params' } } };
  }

  if (!contentType || typeof contentType !== 'string') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'contentType is required', data: { reason: 'missing_content_type' } } };
  }

  // Accept string or binary (Buffer, Uint8Array, ArrayBuffer, JSON-serialized Buffer).
  let payload = data;
  const isString = typeof payload === 'string';
  if (!isString) {
    payload = normalizeBytes(payload);
    if (!payload) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'data must be a string, Uint8Array, or ArrayBuffer', data: { reason: 'invalid_params' } } };
    }
  }

  // Enforce size limit on decoded content
  const size = isString ? Buffer.byteLength(payload, 'utf-8') : payload.length;
  if (size > LIMITS.maxDataBytes) {
    return {
      error: {
        ...ERRORS.INVALID_PARAMS,
        message: `Payload exceeds maximum size of ${LIMITS.maxDataBytes} bytes`,
        data: { reason: 'payload_too_large', limit: LIMITS.maxDataBytes, actual: size },
      },
    };
  }

  return { value: { payload, size, contentType, name } };
}

/**
 * Handle swarm_publishData: validate, enforce limits, publish via publish-service.
 */
async function handlePublishData(params, origin) {
  const checked = checkPublishDataParams(params);
  if (checked.error) return checked;
  const { payload, size, contentType, name } = checked.value;

  // Pre-flight check
  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  // Record history entry before upload. bytesSize is populated here (not only
  // on the success-path update) so failed rows also carry payload size.
  const historyEntry = addEntry({
    type: 'data',
    name: name || 'Published data',
    status: 'uploading',
    origin,
    bytesSize: size,
  });

  try {
    const result = await publishData(payload, {
      contentType,
      name: name || undefined,
    });

    updateEntry(historyEntry.id, { status: 'completed', ...result });
    log.info(`[SwarmProvider] publishData succeeded for ${origin}: ${result.bzzUrl}`);

    return { result: { reference: result.reference, bzzUrl: result.bzzUrl } };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] publishData failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

// Windows device names: a path segment named one of these (any case, with or
// without an extension, trailing dots/spaces ignored) opens the device instead
// of a file on Windows. publishFiles no longer writes the files to disk
// (#1052), but these paths stay refused: a site that uses them can't be saved
// to a Windows disk, and the paths a page may publish stay what they were.
const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

function isWindowsReservedName(segment) {
  const stem = segment.split('.')[0].replace(/[ .]+$/, '');
  return WINDOWS_RESERVED_NAMES.test(stem);
}

/**
 * Validate a virtual path for manifest inclusion.
 * @returns {{ valid: boolean, message?: string }}
 */
function validateVirtualPath(p) {
  if (typeof p !== 'string' || p.length === 0) {
    return { valid: false, message: 'Path must be a non-empty string' };
  }
  const pathBytes = Buffer.byteLength(p, 'utf-8');
  if (pathBytes > LIMITS.maxPathBytes) {
    return { valid: false, message: `Path exceeds ${LIMITS.maxPathBytes} UTF-8 bytes` };
  }
  if (p.includes('\\')) {
    return { valid: false, message: 'Backslashes are not allowed' };
  }
  if (p.startsWith('/')) {
    return { valid: false, message: 'Leading slash is not allowed' };
  }
  // A colon names a drive or an NTFS alternate data stream on Windows.
  if (p.includes(':')) {
    return { valid: false, message: 'Colons are not allowed' };
  }
  // Check for control characters and null bytes
  for (let i = 0; i < p.length; i++) {
    if (p.charCodeAt(i) < 32) {
      return { valid: false, message: 'Control characters are not allowed' };
    }
  }
  const segments = p.split('/');
  for (const seg of segments) {
    if (seg === '') {
      return { valid: false, message: 'Empty path segments are not allowed' };
    }
    if (seg === '.' || seg === '..') {
      return { valid: false, message: '"." and ".." segments are not allowed' };
    }
    // Win32 path normalization trims a trailing dot or space from every
    // segment, so 'foo.' would land on 'foo' (silently overwriting it once
    // saved to a Windows disk) and '.. ' would trim toward '..'.
    if (/[. ]$/.test(seg)) {
      return { valid: false, message: 'Path segments may not end in a dot or space' };
    }
    if (isWindowsReservedName(seg)) {
      return { valid: false, message: `"${seg}" is a reserved device name on Windows` };
    }
  }
  return { valid: true };
}

/**
 * Normalize bytes from IPC — handles Buffer, Uint8Array, ArrayBuffer,
 * and the JSON-serialized { type: 'Buffer', data: [...] } form.
 * Returns Buffer or null if invalid.
 */
function normalizeBytes(bytes) {
  if (Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes);
  }
  // IPC sometimes serializes Buffer as { type: 'Buffer', data: [...] }
  if (bytes && typeof bytes === 'object' && bytes.type === 'Buffer' && Array.isArray(bytes.data)) {
    return Buffer.from(bytes.data);
  }
  return null;
}

/**
 * swarm_publishFiles's params (see PARAM_CHECKS). Returns an error result, or
 * `{ value }` with the normalized files.
 */
function checkPublishFilesParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { files, indexDocument } = params;

  if (!Array.isArray(files) || files.length === 0) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'files must be a non-empty array', data: { reason: 'empty_files' } } };
  }

  if (files.length > LIMITS.maxFileCount) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: `File count exceeds maximum of ${LIMITS.maxFileCount}`, data: { reason: 'too_many_files', limit: LIMITS.maxFileCount, actual: files.length } } };
  }

  const seenPaths = new Set();
  let totalSize = 0;
  const normalizedFiles = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!file || typeof file !== 'object') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: `files[${i}] is not a valid file object`, data: { reason: 'invalid_params' } } };
    }

    const pathResult = validateVirtualPath(file.path);
    if (!pathResult.valid) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: `files[${i}].path: ${pathResult.message}`, data: { reason: 'invalid_path' } } };
    }

    if (seenPaths.has(file.path)) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: `Duplicate path: ${file.path}`, data: { reason: 'duplicate_path', path: file.path } } };
    }
    seenPaths.add(file.path);

    const bytes = normalizeBytes(file.bytes);
    if (!bytes) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: `files[${i}].bytes must be a Buffer, Uint8Array, or ArrayBuffer`, data: { reason: 'invalid_params' } } };
    }

    totalSize += bytes.length;
    normalizedFiles.push({
      path: file.path,
      bytes,
      contentType: typeof file.contentType === 'string' ? file.contentType : undefined,
    });
  }

  if (totalSize > LIMITS.maxFilesBytes) {
    return {
      error: {
        ...ERRORS.INVALID_PARAMS,
        message: `Total size exceeds maximum of ${LIMITS.maxFilesBytes} bytes`,
        data: { reason: 'payload_too_large', limit: LIMITS.maxFilesBytes, actual: totalSize },
      },
    };
  }

  if (indexDocument !== undefined && indexDocument !== null) {
    if (typeof indexDocument !== 'string' || !seenPaths.has(indexDocument)) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'indexDocument must match an existing file path', data: { reason: 'invalid_index_document' } } };
    }
  }

  return { value: { normalizedFiles, totalSize, indexDocument } };
}

/**
 * Handle swarm_publishFiles: validate, enforce limits, publish the files as a collection.
 */
async function handlePublishFiles(params, origin) {
  const checked = checkPublishFilesParams(params);
  if (checked.error) return checked;
  const { normalizedFiles, totalSize, indexDocument } = checked.value;

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  const historyEntry = addEntry({
    type: 'directory',
    name: indexDocument || `${normalizedFiles.length} files`,
    status: 'uploading',
    origin,
    bytesSize: totalSize,
  });

  try {
    const result = await publishFilesFromContent(normalizedFiles, { indexDocument });

    if (result.tagUid) {
      tagOwnership.set(result.tagUid, origin);
    }

    updateEntry(historyEntry.id, { status: 'completed', ...result });
    log.info(`[SwarmProvider] publishFiles succeeded for ${origin}: ${result.bzzUrl} (${normalizedFiles.length} files)`);

    return { result: { reference: result.reference, bzzUrl: result.bzzUrl, tagUid: result.tagUid } };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] publishFiles failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/** swarm_getUploadStatus's params (see PARAM_CHECKS). */
function checkGetUploadStatusParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { tagUid } = params;

  if (typeof tagUid !== 'number' || !Number.isInteger(tagUid) || tagUid <= 0) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'tagUid must be a positive integer', data: { reason: 'invalid_params' } } };
  }
  return { value: { tagUid } };
}

/**
 * Handle swarm_getUploadStatus: origin-scoped tag progress query.
 */
async function handleGetUploadStatus(params, origin) {
  const checked = checkGetUploadStatusParams(params);
  if (checked.error) return checked;
  const { tagUid } = checked.value;

  const owner = tagOwnership.get(tagUid);
  if (!owner || owner !== origin) {
    return notAuthorized('tag_ownership_mismatch');
  }

  try {
    const status = await getUploadStatus(tagUid);
    // Clean up completed tags to prevent unbounded map growth
    if (status.done) {
      tagOwnership.delete(tagUid);
    }
    return { result: status };
  } catch (err) {
    log.error(`[SwarmProvider] getUploadStatus failed for tag ${tagUid}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

function mapChunkReadError(err) {
  // Only semantic chunk-read failures become invalid params. Bee 5xx/timeouts
  // must remain internal/transient errors so callers can distinguish them.
  if (err.reason === 'chunk_not_found' || err.reason === 'chunk_type_mismatch') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: err.message, data: { reason: err.reason } } };
  }
  return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
}

/** swarm_publishChunk's params (see PARAM_CHECKS). */
function checkPublishChunkParams(params) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const { payload, error } = validateChunkPayload(params.data);
  if (error) return { error };

  const span = validateSpan(params.span);
  if (!span.ok) {
    return invalidParams('span must be a non-negative unsigned 64-bit integer', 'invalid_span');
  }
  return { value: { payload, span } };
}

/**
 * Handle swarm_publishChunk: validate one CAC payload and publish it.
 */
async function handlePublishChunk(params, origin) {
  const checked = checkPublishChunkParams(params);
  if (checked.error) return checked;
  const { payload, span } = checked.value;

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  const historyEntry = addEntry({
    type: 'chunk',
    name: 'CAC chunk',
    status: 'uploading',
    origin,
    bytesSize: payload.length,
  });

  try {
    const result = await publishChunk(payload, { span: span.value });
    updateEntry(historyEntry.id, {
      status: 'completed',
      reference: result.reference,
      batchIdUsed: result.batchIdUsed,
    });
    return { result: { reference: result.reference } };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] publishChunk failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/**
 * Handle swarm_readChunk: permission-free CAC read with type validation.
 */
async function handleReadChunk(params, origin) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const referenceError = validateHexString(params.reference, 32, 'invalid_reference', 'reference');
  if (referenceError) return referenceError;

  const budgetError = consumePermissionFreeReadBudget(origin, { requests: 1 });
  if (budgetError) return budgetError;

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    const result = await readChunk(params.reference);
    const byteBudgetError = consumePermissionFreeReadBudget(origin, {
      bytes: Buffer.byteLength(result.data, 'base64'),
    });
    if (byteBudgetError) return byteBudgetError;
    return { result };
  } catch (err) {
    log.error(`[SwarmProvider] readChunk failed for ${origin}:`, err.message);
    return mapChunkReadError(err);
  }
}

/**
 * Handle swarm_readData: permission-free read of a whole blob, joined by the
 * node. One request against the read budget, like swarm_readChunk, and bytes
 * against the shared byte budget. The root chunk is charged as soon as it is
 * read, whatever happens next. A blob larger than the origin's whole byte
 * budget can never be returned, so it is refused with data_too_large from the
 * root chunk's span, before the node joins it. A blob that does not fit in
 * its root chunk has its full size reserved before the join, atomically, so
 * concurrent reads cannot each start a join the window has no room for; one
 * that does not fit what is left is rate_limited without downloading. The
 * reservation stands if the join then fails, since the node may already have
 * fetched most of it. A reservation is charged to the window it was made in;
 * when the window resets, a join still running from the old window no longer
 * counts, so the bound is bytes started per window, not bytes in flight.
 */
async function handleReadData(params, origin) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  // 32 bytes only: an encrypted reference (64 bytes, 128 hex) is refused here
  // too, as Freedom does not decrypt blobs for pages yet.
  const referenceError = validateHexString(params.reference, 32, 'invalid_reference', 'reference');
  if (referenceError) return referenceError;

  const budgetError = consumePermissionFreeReadBudget(origin, { requests: 1 });
  if (budgetError) return budgetError;

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    const root = await readDataRoot(params.reference);
    // The root chunk came off the network: charge it before any refusal.
    const rootBudgetError = consumePermissionFreeReadBudget(origin, { bytes: root.chunkBytes });

    const budget = getReadBudget(origin);
    if (root.size > BigInt(budget.maxBytes)) {
      const actual = root.size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(root.size) : root.size;
      return invalidParams(
        `Data exceeds the maximum read size of ${budget.maxBytes} bytes`,
        'data_too_large',
        { limit: budget.maxBytes, actual }
      );
    }
    if (rootBudgetError) return rootBudgetError;

    // A blob held in its root chunk is that chunk's payload: already paid
    // for. A larger one is charged its size in all (the root counts towards
    // it), reserved now, before the node joins it.
    const size = Number(root.size);
    if (size > root.chunkBytes) {
      const reserveError = reservePermissionFreeReadBytes(origin, size - root.chunkBytes);
      if (reserveError) return reserveError;
    }

    const result = await readData(params.reference, root);
    return { result };
  } catch (err) {
    log.error(`[SwarmProvider] readData failed for ${origin}:`, err.message);
    return mapChunkReadError(err);
  }
}

/** swarm_writeSingleOwnerChunk's params (see PARAM_CHECKS). */
function checkWriteSingleOwnerChunkParams(params) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const identifierError = validateHexString(params.identifier, 32, 'invalid_identifier', 'identifier');
  if (identifierError) return identifierError;

  const { payload, error } = validateChunkPayload(params.data);
  if (error) return { error };

  const span = validateSpan(params.span);
  if (!span.ok) {
    return invalidParams('span must be a non-negative unsigned 64-bit integer', 'invalid_span');
  }
  return { value: { payload, span } };
}

/**
 * Handle swarm_writeSingleOwnerChunk: sign and publish an SOC.
 */
async function handleWriteSingleOwnerChunk(params, origin) {
  const checked = checkWriteSingleOwnerChunkParams(params);
  if (checked.error) return checked;
  const { payload, span } = checked.value;

  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  const originEntry = getOriginEntry(origin);
  const activeIdentity = getActiveOriginIdentity(originEntry);
  // SW-1: the identifier is the page's to choose, so under an identity other
  // sites sign with too (the Ant wallet, an Ethereum wallet account, a
  // publisher key another origin holds) a raw SOC could be another site's
  // feed entry, keccak256(topic || index), written as that shared owner.
  // Feeds stay available under such an identity: their topics are
  // origin-namespaced. Raw SOCs need an identity only this site uses.
  if (isIdentitySharedWithOtherOrigins(origin, activeIdentity)) {
    return {
      error: {
        ...ERRORS.UNAUTHORIZED,
        message:
          'Single Owner Chunks need a publisher identity only this site uses; the active one is shared with other sites',
        data: { reason: 'shared_identity' },
      },
    };
  }
  // The key is good for the vault epoch it is read in; the write checks it
  // again before signing and uploading (K-1).
  const epoch = currentVaultEpoch();
  let signerKey;
  try {
    signerKey = await resolveSignerKey(activeIdentity);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  const historyEntry = addEntry({
    type: 'soc',
    name: 'SOC chunk',
    status: 'uploading',
    origin,
    bytesSize: payload.length,
  });

  try {
    const result = await writeSingleOwnerChunk(signerKey, params.identifier, payload, {
      span: span.value,
      epoch,
    });
    updateEntry(historyEntry.id, {
      status: 'completed',
      reference: result.reference,
      batchIdUsed: result.batchIdUsed,
    });
    return {
      result: {
        reference: result.reference,
        owner: result.owner,
        identifier: result.identifier,
      },
    };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] writeSingleOwnerChunk failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/** swarm_publishSingleOwnerChunk's params (see PARAM_CHECKS). */
function checkPublishSingleOwnerChunkParams(params) {
  if (!params || typeof params !== 'object') {

    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const owner = normalizeAddress(params.owner);
  if (!/^[0-9a-fA-F]{40}$/.test(owner)) {
    return invalidParams('owner must be a valid 40-character hex address', 'invalid_owner');
  }

  const identifierError = validateHexString(params.identifier, 32, 'invalid_identifier', 'identifier');
  if (identifierError) return identifierError;

  const signatureError = validateHexString(params.signature, 65, 'invalid_signature', 'signature', {
    allow0xPrefix: true,
  });
  if (signatureError) return signatureError;

  const { payload, error } = validateChunkPayload(params.data);
  if (error) return { error };

  const span = validateSpan(params.span);
  if (!span.ok) {
    return invalidParams('span must be a non-negative unsigned 64-bit integer', 'invalid_span');
  }


  return { value: { owner, payload, span } };
}

/**
 * Handle swarm_publishSingleOwnerChunk: publish a Single Owner Chunk the page
 * signed itself, stamped by the node (#647). Connection tier, like
 * swarm_publishChunk: no Freedom key is used, so the feed/signing grant is
 * not needed. The signature must recover to `owner` for this identifier and
 * chunk before anything is stamped.
 *
 * An owner that is one of Freedom's own signing addresses (the Ant node key,
 * a wallet account) is refused (SW-1, #950): a page can ask a wallet account
 * for a `personal_sign` of 32 bytes, which is exactly a SOC signature, and
 * would then write raw SOCs, another site's feed entries included, as that
 * shared owner. App-scoped publisher keys sign only Freedom's own writes, so
 * under one a page can publish only a chunk already signed for the network.
 */
async function handlePublishSingleOwnerChunk(params, origin) {
  const checked = checkPublishSingleOwnerChunkParams(params);
  if (checked.error) return checked;
  const { owner, payload, span } = checked.value;

  let held;
  try {
    held = await getFreedomSigningAddresses();
  } catch (err) {
    log.error(`[SwarmProvider] Freedom signing addresses unavailable for ${origin}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: 'Could not check the owner against Freedom identities' } };
  }
  if (held.addresses.has(owner.toLowerCase())) {
    return {
      error: {
        ...ERRORS.UNAUTHORIZED,
        message: 'The owner is one of Freedom\'s own identities; use swarm_writeSingleOwnerChunk or a feed method',
        data: { reason: 'freedom_identity' },
      },
    };
  }
  if (!held.complete) {
    return {
      error: {
        ...ERRORS.INTERNAL_ERROR,
        message: `${VAULT_LOCKED_MESSAGE}: an account address is not known while the vault is locked`,
        data: { reason: 'vault_locked' },
      },
    };
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  let historyEntry = null;
  try {
    const result = await publishSignedSingleOwnerChunk({
      owner,
      identifier: params.identifier,
      signature: params.signature,
      data: payload,
      span: span.value,
      onVerified: () => {
        historyEntry = addEntry({
          type: 'soc',
          name: 'Signed SOC chunk',
          status: 'uploading',
          origin,
          bytesSize: payload.length,
        });
      },
    });
    updateEntry(historyEntry.id, {
      status: 'completed',
      reference: result.reference,
      batchIdUsed: result.batchIdUsed,
    });
    return {
      result: {
        reference: result.reference,
        owner: result.owner,
        identifier: result.identifier,
      },
    };
  } catch (err) {
    if (err.reason === 'invalid_signature') {
      return invalidParams(err.message, 'invalid_signature');
    }
    if (historyEntry) updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] publishSingleOwnerChunk failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/**
 * Handle swarm_openAct (#648): open content shared with this node through
 * ACT. The node decrypts with its own key; Freedom only passes it the share's
 * coordinates, after checking the user's consent for this (origin,
 * publisher) pair:
 *
 * - the renderer reports `meta.approval: 'user'` when the user approved this
 *   call in the ACT prompt, which names the publisher;
 * - anything else (an "always allow" rule answered, or no meta at all) needs
 *   a stored grant for exactly this origin and publisher. A grant for one
 *   publisher opens nothing from another: the node's key is one identity for
 *   every site, so a per-site grant would expose everything ever shared with
 *   the user.
 *
 * A private window's sender is refused outright (private windows get no
 * provider and no lasting grant), as is one main cannot classify.
 *
 * The bytes are charged to the origin's read budget (connected origins only
 * reach this method, so 5 MiB per 60 s window): a declared length is
 * reserved before the body is read, an undeclared one as it streams.
 */
async function handleOpenAct(params, origin, meta, sender) {
  if (isPrivateSender({ sender })) {
    return {
      error: {
        ...ERRORS.UNAUTHORIZED,
        message: 'ACT content cannot be opened from a private window',
        data: { reason: 'private_window' },
      },
    };
  }

  // The same check, and the same canonical values, as the consent prompt
  // was given (swarm-permissions.js describeActRequest).
  const request = validateActRequest(params);
  if (!request.ok) {
    return invalidParams(request.message, request.reason, request.option ? { option: request.option } : {});
  }
  const share = request.value;

  if (meta?.approval !== 'user' && !hasActGrant(origin, share.publisher)) {
    return notAuthorized('act_not_granted');
  }

  const budgetError = consumePermissionFreeReadBudget(origin, { requests: 1 });
  if (budgetError) return budgetError;

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    const result = await openActShare(
      {
        reference: share.reference,
        publisher: share.publisher,
        historyAddress: share.historyAddress,
        timestamp: share.timestamp,
        path: share.path,
      },
      permissionFreeReadMeter(origin)
    );
    return { result };
  } catch (err) {
    if (err.reason === 'refused') return err.refusal;
    if (err.reason === 'data_too_large') {
      return invalidParams(err.message, 'data_too_large', {
        limit: err.limit,
        ...(err.actual !== undefined && { actual: err.actual }),
      });
    }
    if (err.reason === 'act_not_found' || err.reason === 'content_not_found') {
      return invalidParams(err.message, err.reason);
    }
    if (err.reason === 'invalid_params') return invalidParams(err.message);
    if (err.reason === 'node-stopped') {
      return { error: { ...ERRORS.NODE_UNAVAILABLE, message: err.message, data: { reason: 'node-stopped' } } };
    }
    log.error(`[SwarmProvider] openAct failed for ${origin}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Handle swarm_readSingleOwnerChunk: permission-free SOC read.
 */
async function handleReadSingleOwnerChunk(params, origin) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const hasAddress = params.address !== undefined && params.address !== null;
  const hasOwner = params.owner !== undefined && params.owner !== null;
  const hasIdentifier = params.identifier !== undefined && params.identifier !== null;

  if (hasAddress && (hasOwner || hasIdentifier)) {
    return invalidParams('Provide either address, or owner + identifier, not both');
  }
  if (!hasAddress && (!hasOwner || !hasIdentifier)) {
    return invalidParams('Either address, or owner + identifier, is required');
  }

  if (hasAddress) {
    const addressError = validateHexString(params.address, 32, 'invalid_reference', 'address');
    if (addressError) return addressError;
  } else {
    const owner = normalizeAddress(params.owner);
    if (!/^[0-9a-fA-F]{40}$/.test(owner)) {
      return invalidParams('owner must be a valid 40-character hex address', 'invalid_owner');
    }
    const identifierError = validateHexString(params.identifier, 32, 'invalid_identifier', 'identifier');
    if (identifierError) return identifierError;
  }

  const budgetError = consumePermissionFreeReadBudget(origin, { requests: 1 });
  if (budgetError) return budgetError;

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    const result = await readSingleOwnerChunk(params);
    const byteBudgetError = consumePermissionFreeReadBudget(origin, {
      bytes: Buffer.byteLength(result.data, 'base64'),
    });
    if (byteBudgetError) return byteBudgetError;
    return { result };
  } catch (err) {
    log.error(`[SwarmProvider] readSingleOwnerChunk failed for ${origin}:`, err.message);
    return mapChunkReadError(err);
  }
}

/**
 * Validate a feed name.
 * @returns {{ valid: boolean, message?: string }}
 */
function validateFeedName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    return { valid: false, message: 'Feed name must be a non-empty string' };
  }
  if (name.length > 64) {
    return { valid: false, message: 'Feed name exceeds 64 characters' };
  }
  if (name.includes('/')) {
    return { valid: false, message: 'Feed name must not contain "/"' };
  }
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) < 32) {
      return { valid: false, message: 'Feed name must not contain control characters' };
    }
  }
  return { valid: true };
}

/**
 * Return the active identity from an origin entry. Falls back to the
 * compatibility fields returned by older tests/mocks.
 * @param {Object} originEntry
 * @returns {Object|null}
 */
function getActiveOriginIdentity(originEntry) {
  if (!originEntry) return null;
  if (originEntry.activeIdentityId && originEntry.identities?.[originEntry.activeIdentityId]) {
    return originEntry.identities[originEntry.activeIdentityId];
  }
  if (originEntry.identityMode) {
    return {
      id: originEntry.activeIdentityId || null,
      mode: originEntry.identityMode,
      publisherKeyIndex: originEntry.publisherKeyIndex ?? null,
      siteKey: originEntry.siteKey ?? null,
    };
  }
  return null;
}

/**
 * Return the identity that owns a stored high-level feed. Existing feeds stay
 * bound to their creation identity even if the origin's active identity later
 * changes.
 * @param {Object} originEntry
 * @param {Object} feed
 * @returns {Object|null}
 */
function getFeedIdentity(originEntry, feed) {
  if (feed?.identityId && originEntry?.identities?.[feed.identityId]) {
    return originEntry.identities[feed.identityId];
  }
  return getActiveOriginIdentity(originEntry);
}

function getIdentityMode(identity) {
  return identity?.mode || identity?.identityMode || null;
}

/**
 * Resolve the signer private key for a feed/SOC identity.
 * @param {Object} identity - Identity record from feed-store
 * @returns {Promise<string>} 0x-prefixed hex private key
 */
async function resolveSignerKey(identity) {
  const identityMode = getIdentityMode(identity);
  if (identityMode === 'bee-wallet') {
    const keys = getDerivedKeys();
    if (!keys) {
      throw new Error(VAULT_LOCKED_MESSAGE);
    }
    return keys.beeWallet.privateKey;
  }

  if (identityMode === 'app-scoped') {
    // Either kind: counter-numbered, or derived from the site (#1155).
    if (typeof identity.publisherKeyIndex === 'number') {
      return (await getPublisherKey(identity.publisherKeyIndex)).privateKey;
    }
    const siteKey = identity.siteKey;
    if (typeof siteKey?.site === 'string' && Number.isInteger(siteKey.index)) {
      return (await getSitePublisherKey(siteKey.site, siteKey.index)).privateKey;
    }
    throw new Error('App-scoped identity is missing a publisher key index');
  }

  if (identityMode === 'ethereum-wallet') {
    if (typeof identity.walletIndex !== 'number') {
      throw new Error('Ethereum wallet identity is missing a wallet index');
    }
    const walletKey = await getUserWalletKey(identity.walletIndex);
    return walletKey.privateKey;
  }

  throw new Error(`Unknown identity mode: ${identityMode}`);
}

/**
 * Handle swarm_getSigningIdentity: disclose origin signing address after
 * connection + feed/signing grant. Does not require Bee node readiness.
 */
async function handleGetSigningIdentity(origin) {
  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  const originEntry = getOriginEntry(origin);
  const activeIdentity = getActiveOriginIdentity(originEntry);
  let signerKey;
  try {
    signerKey = await resolveSignerKey(activeIdentity);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  try {
    return {
      result: {
        owner: getSignerAddress(signerKey),
        identityMode: getIdentityMode(activeIdentity),
      },
    };
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Handle swarm_getEncryptionKey: the site's encryption public key, after
 * connection + feed/signing grant.
 *
 * The key (identity/derivation.js deriveSiteEncryptionKey) is one per
 * permission key, the same whatever publisher identity the site signs with,
 * and never shared with another site. That last point is why key agreement
 * uses it and not the publisher identity: a bee-wallet or ethereum-wallet
 * identity is shared across sites, so ECDH on it would let any site with
 * signing access read what was encrypted to another.
 */
async function handleGetEncryptionKey(origin) {
  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  try {
    const key = await getSiteEncryptionKey(origin);
    return {
      result: {
        publicKey: SigningKey.computePublicKey(key.privateKey, true).replace(/^0x/, ''),
        curve: 'secp256k1',
      },
    };
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Handle swarm_deriveSharedSecrets: ECDH between the site's encryption key
 * and each given public key. Returns each shared point's x coordinate, the
 * input of Bee's and Ant's ACT session keys, so a page can do ACT itself.
 * The request is checked by shared-secrets-request.js, the same check the
 * consent prompt is gated on.
 */
async function handleDeriveSharedSecrets(params, origin) {
  const checked = validateSharedSecretsRequest(params);
  if (!checked.ok) {
    return invalidParams(checked.message, checked.reason, checked.data);
  }
  const parsed = checked.value.publicKeys;

  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  let signingKey;
  try {
    const key = await getSiteEncryptionKey(origin);
    signingKey = new SigningKey(key.privateKey);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  const sharedSecrets = [];
  for (let index = 0; index < parsed.length; index += 1) {
    let point;
    try {
      // 0x04 ‖ x ‖ y. Throws for a key that is not a point on the curve.
      point = signingKey.computeSharedSecret(parsed[index]);
    } catch {
      return invalidParams('public key is not a point on secp256k1', 'invalid_public_key', { index });
    }
    sharedSecrets.push(point.slice(4, 68));
  }

  return { result: { sharedSecrets } };
}

/** swarm_createFeed's params (see PARAM_CHECKS). */
function checkCreateFeedParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const nameResult = validateFeedName(params.name);
  if (!nameResult.valid) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: nameResult.message, data: { reason: 'invalid_feed_name' } } };
  }
  return { value: { name: params.name } };
}

/**
 * Handle swarm_createFeed: validate, check capability, create feed + manifest.
 */
async function handleCreateFeed(params, origin) {
  const checked = checkCreateFeedParams(params);
  if (checked.error) return checked;
  const { name } = checked.value;

  // Feed capability = connection permission (already checked by caller) + active feed grant
  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  const originEntry = getOriginEntry(origin);

  // Idempotent: if feed already exists, return existing metadata
  const existingFeed = getFeed(origin, name);
  if (existingFeed) {
    const feedIdentity = getFeedIdentity(originEntry, existingFeed);
    return {
      result: {
        feedId: name,
        owner: existingFeed.owner,
        topic: existingFeed.topic,
        manifestReference: existingFeed.manifestReference,
        bzzUrl: `bzz://${existingFeed.manifestReference}`,
        identityMode: getIdentityMode(feedIdentity),
      },
    };
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  const activeIdentity = getActiveOriginIdentity(originEntry);
  let signerKey;
  try {
    signerKey = await resolveSignerKey(activeIdentity);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  const topicString = buildTopicString(origin, name);

  // No bytesSize: feed-create / feed-update are metadata-only operations.
  // Payload bytes are tracked on feed-entry writes (handleWriteFeedEntry).
  const historyEntry = addEntry({
    type: 'feed-create',
    name,
    status: 'uploading',
    origin,
  });

  try {
    const result = await createFeed(signerKey, topicString);

    setFeed(origin, name, {
      topic: result.topic,
      owner: result.owner,
      manifestReference: result.manifestReference,
      identityId: activeIdentity.id,
    });

    updateEntry(historyEntry.id, { status: 'completed', ...result });

    log.info(`[SwarmProvider] createFeed succeeded for ${origin}: feed=${name}, bzzUrl=${result.bzzUrl}`);

    return {
      result: {
        feedId: name,
        owner: result.owner,
        topic: result.topic,
        manifestReference: result.manifestReference,
        bzzUrl: result.bzzUrl,
        identityMode: getIdentityMode(activeIdentity),
      },
    };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] createFeed failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/** swarm_updateFeed's params (see PARAM_CHECKS). */
function checkUpdateFeedParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { feedId, reference } = params;

  if (!feedId || typeof feedId !== 'string') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'feedId is required', data: { reason: 'invalid_params' } } };
  }

  if (!reference || typeof reference !== 'string' || !/^[0-9a-fA-F]{64}$/.test(reference)) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'reference must be a 64-character hex string', data: { reason: 'invalid_reference' } } };
  }
  return { value: { feedId, reference } };
}

/**
 * Handle swarm_updateFeed: validate, check capability, update feed reference.
 */
async function handleUpdateFeed(params, origin) {
  const checked = checkUpdateFeedParams(params);
  if (checked.error) return checked;
  const { feedId, reference } = checked.value;

  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  const originEntry = getOriginEntry(origin);

  const existingFeed = getFeed(origin, feedId);
  if (!existingFeed) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: `Feed not found: ${feedId}`, data: { reason: 'feed_not_found' } } };
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  // The key is good for the vault epoch it is read in (K-1).
  const epoch = currentVaultEpoch();
  let signerKey;
  const feedIdentity = getFeedIdentity(originEntry, existingFeed);
  try {
    signerKey = await resolveSignerKey(feedIdentity);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  const topicString = buildTopicString(origin, feedId);

  const historyEntry = addEntry({
    type: 'feed-update',
    name: feedId,
    status: 'uploading',
    origin,
  });

  try {
    const updateResult = await updateFeed(signerKey, topicString, reference, undefined, { epoch });

    updateFeedReference(origin, feedId, reference);
    updateEntry(historyEntry.id, { status: 'completed', ...updateResult, reference });

    log.info(`[SwarmProvider] updateFeed succeeded for ${origin}: feed=${feedId}, ref=${reference}, index=${updateResult.index}`);

    return {
      result: {
        feedId,
        reference,
        bzzUrl: `bzz://${existingFeed.manifestReference}`,
        index: updateResult.index,
      },
    };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });
    log.error(`[SwarmProvider] updateFeed failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/** swarm_writeFeedEntry's params (see PARAM_CHECKS). */
function checkWriteFeedEntryParams(params) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { name, data, index } = params;

  const nameResult = validateFeedName(name);
  if (!nameResult.valid) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: nameResult.message, data: { reason: 'invalid_feed_name' } } };
  }

  if (data === undefined || data === null) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'data is required', data: { reason: 'invalid_params' } } };
  }

  // Accept string or binary
  let payload = data;
  const isString = typeof payload === 'string';
  if (!isString) {
    payload = normalizeBytes(payload);
    if (!payload) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'data must be a string, Uint8Array, or ArrayBuffer', data: { reason: 'invalid_params' } } };
    }
  }

  // publishData's limit: a payload over one chunk goes up through /bytes, so
  // without it a feed entry would upload any amount past that limit (#1053).
  const size = isString ? Buffer.byteLength(payload, 'utf-8') : payload.length;
  if (size > LIMITS.maxDataBytes) {
    return {
      error: {
        ...ERRORS.INVALID_PARAMS,
        message: `Payload exceeds maximum size of ${LIMITS.maxDataBytes} bytes`,
        data: { reason: 'payload_too_large', limit: LIMITS.maxDataBytes, actual: size },
      },
    };
  }

  if (index !== undefined && index !== null) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'index must be a non-negative integer', data: { reason: 'invalid_params' } } };
    }
  }
  return { value: { name, payload, index, size } };
}

/**
 * Handle swarm_writeFeedEntry: validate, check capability, write payload to feed.
 */
async function handleWriteFeedEntry(params, origin) {
  const checked = checkWriteFeedEntryParams(params);
  if (checked.error) return checked;
  const { name, payload, index } = checked.value;

  if (!hasFeedGrant(origin)) {
    return feedNotGranted();
  }

  const originEntry = getOriginEntry(origin);

  const existingFeed = getFeed(origin, name);
  if (!existingFeed) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: `Feed not found: ${name}. Create it with createFeed first.`, data: { reason: 'feed_not_found' } } };
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  // The key is good for the vault epoch it is read in (K-1).
  const epoch = currentVaultEpoch();
  let signerKey;
  const feedIdentity = getFeedIdentity(originEntry, existingFeed);
  try {
    signerKey = await resolveSignerKey(feedIdentity);
  } catch (err) {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }

  const topicString = buildTopicString(origin, name);

  const historyEntry = addEntry({
    type: 'feed-entry',
    name,
    status: 'uploading',
    origin,
    bytesSize: Buffer.byteLength(payload),
  });

  try {
    const result = await writeFeedPayload(signerKey, topicString, payload, { index, epoch });

    updateEntry(historyEntry.id, { status: 'completed' });
    log.info(`[SwarmProvider] writeFeedEntry succeeded for ${origin}: feed=${name}, index=${result.index}`);

    return { result: { index: result.index } };
  } catch (err) {
    updateEntry(historyEntry.id, { status: 'failed', errorMessage: err.message });

    // Translate known error reasons to appropriate error codes
    if (err.reason === 'index_already_exists') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: err.message, data: { reason: 'index_already_exists' } } };
    }

    // The page's payload, refused by feed-service. Matched by reason, not by
    // text: a node's malformed answer can read "payload size … exceeds" too,
    // and that is the node's failure, a retryable -32603 (#1054). The only
    // payload it refuses is an empty one, so its own text is the message.
    if (err.reason === 'payload_too_large') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: err.message, data: { reason: 'payload_too_large' } } };
    }

    log.error(`[SwarmProvider] writeFeedEntry failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/**
 * Handle swarm_readFeedEntry: validate, resolve topic/owner, read feed entry.
 * Does NOT require feed grant or vault — read-only operation. One request
 * against the permission-free read budget, like swarm_readData, and the
 * entry's bytes against the byte budget as they are read: an explicit
 * index's SOC is charged once read and the size its wrapped chunk's span
 * gives is reserved before the node joins it. The latest entry is read the
 * same way, at the index the node's feed lookup names (that lookup's body is
 * never read); when the lookup can't name one, the update chunks probed to
 * find it are charged too (see findLatestFeedIndex in feed-service.js). An
 * entry larger than the whole byte budget is data_too_large, and one that
 * does not fit what is left of the window is rate_limited, without reading
 * the rest of it.
 */
async function handleReadFeedEntry(params, origin) {
  if (!params || typeof params !== 'object') {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'params is required', data: { reason: 'invalid_params' } } };
  }

  const { topic: topicHex, name, owner, index } = params;

  // Exactly one of topic or name
  const hasTopic = topicHex !== undefined && topicHex !== null;
  const hasName = name !== undefined && name !== null;

  if (hasTopic && hasName) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'Provide either topic or name, not both', data: { reason: 'invalid_params' } } };
  }
  if (!hasTopic && !hasName) {
    return { error: { ...ERRORS.INVALID_PARAMS, message: 'Either topic or name is required', data: { reason: 'invalid_params' } } };
  }

  // Validate index
  if (index !== undefined && index !== null) {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'index must be a non-negative integer', data: { reason: 'invalid_params' } } };
    }
  }

  // Resolve topic and owner
  let resolvedTopic;
  let resolvedOwner;

  if (hasTopic) {
    // Raw topic hex — construct Topic directly (no hashing)
    if (typeof topicHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(topicHex)) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'topic must be a 64-character hex string', data: { reason: 'invalid_topic' } } };
    }
    resolvedTopic = new Topic(topicHex);

    // owner is required with topic
    if (!owner || typeof owner !== 'string') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'owner is required when using topic', data: { reason: 'invalid_owner' } } };
    }
    resolvedOwner = owner.replace(/^0x/, '');
    if (!/^[0-9a-fA-F]{40}$/.test(resolvedOwner)) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: 'owner must be a valid 40-character hex address', data: { reason: 'invalid_owner' } } };
    }
  } else {
    // Feed name — derive topic via hashing
    const nameResult = validateFeedName(name);
    if (!nameResult.valid) {
      return { error: { ...ERRORS.INVALID_PARAMS, message: nameResult.message, data: { reason: 'invalid_feed_name' } } };
    }

    const topicString = buildTopicString(origin, name);
    resolvedTopic = Topic.fromString(topicString);

    if (owner) {
      // Owner explicitly provided with name
      resolvedOwner = typeof owner === 'string' ? owner.replace(/^0x/, '') : '';
      if (!/^[0-9a-fA-F]{40}$/.test(resolvedOwner)) {
        return { error: { ...ERRORS.INVALID_PARAMS, message: 'owner must be a valid 40-character hex address', data: { reason: 'invalid_owner' } } };
      }
    } else {
      // Owner inferred from local feed store
      const existingFeed = getFeed(origin, name);
      if (!existingFeed || !existingFeed.owner) {
        return { error: { ...ERRORS.INVALID_PARAMS, message: `Feed not found: ${name}. Create it first or provide owner explicitly.`, data: { reason: 'feed_not_found' } } };
      }
      resolvedOwner = existingFeed.owner.replace(/^0x/, '');
    }
  }

  const budgetError = consumePermissionFreeReadBudget(origin, { requests: 1 });
  if (budgetError) return budgetError;

  // Read-only pre-flight: just check Bee API is reachable
  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    // The entry's bytes are paid for as they are read, before they are held.
    const result = await readFeedPayload(resolvedOwner, resolvedTopic, index, permissionFreeReadMeter(origin));

    return {
      result: {
        data: result.payload.toString('base64'),
        encoding: 'base64',
        index: result.index,
        nextIndex: result.nextIndex,
      },
    };
  } catch (err) {
    if (err.refusal) return err.refusal;
    if (err.reason === 'data_too_large') {
      return invalidParams(err.message, 'data_too_large', {
        limit: err.limit,
        ...(err.actual !== undefined && { actual: err.actual }),
      });
    }
    if (err.reason === 'feed_empty') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: err.message, data: { reason: 'feed_empty' } } };
    }
    if (err.reason === 'entry_not_found') {
      return { error: { ...ERRORS.INVALID_PARAMS, message: err.message, data: { reason: 'entry_not_found' } } };
    }
    log.error(`[SwarmProvider] readFeedEntry failed for ${origin}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Handle swarm_listFeeds: return the calling origin's feed records.
 *
 * Scoped to the caller — only feeds created under this origin are returned.
 * No permission required (see dispatcher comment for rationale). Returns
 * an empty array for origins with no feeds, including origins that have
 * never granted permission and origins whose permission was revoked.
 *
 * Takes no params (origin alone determines the result). Any params supplied
 * by the caller are silently ignored — kept lenient because this is
 * introspection-only and adding a strict guard buys nothing.
 */
function handleListFeeds(origin) {
  const feeds = getAllFeeds(origin);
  const result = Object.entries(feeds).map(([name, feed]) => ({
    name,
    topic: feed.topic,
    owner: feed.owner,
    manifestReference: feed.manifestReference,
    bzzUrl: `bzz://${feed.manifestReference}`,
    createdAt: feed.createdAt,
    lastUpdated: feed.lastUpdated,
    lastReference: feed.lastReference,
  }));
  const budgetError = consumePermissionFreeReadBudget(origin, {
    requests: 1,
    bytes: Buffer.byteLength(JSON.stringify(result), 'utf-8'),
  });
  if (budgetError) return budgetError;
  return { result };
}

// ---------------------------------------------------------------------------
// Messaging extension (PSS/GSOC) — see the messaging SWIP
// ---------------------------------------------------------------------------

function messagingNotGranted() {
  return notAuthorized('messaging_not_granted');
}

/**
 * Validate a messaging topic string (PSS topic or GSOC room topic).
 * Topics are hashed before hitting the wire, so the only constraints are
 * sanity ones: non-empty, bounded, no control characters.
 */
function validateMessagingTopic(topic) {
  if (typeof topic !== 'string' || topic.length === 0) {
    return invalidParams('topic must be a non-empty string', 'invalid_topic');
  }
  if (Buffer.byteLength(topic, 'utf-8') > 256) {
    return invalidParams('topic exceeds 256 UTF-8 bytes', 'invalid_topic');
  }
  for (let i = 0; i < topic.length; i++) {
    if (topic.charCodeAt(i) < 32) {
      return invalidParams('topic must not contain control characters', 'invalid_topic');
    }
  }
  return null;
}

/**
 * Handle swarm_getMessagingIdentity: disclose the PSS public key peers
 * encrypt to and the truncated routing target they send toward.
 *
 * The full node overlay MUST NOT cross the page boundary — it is
 * node-global (identical for every origin), so it would be a cross-origin
 * correlation handle and disclose the node's exact network position. Only
 * the first defaultTargetDepth (2) bytes leave as `pssTarget` — the L=16
 * routing convention, and enough neighborhood prefix to route. The PSS key itself
 * is the node key (the Ant lurker decrypts with it), i.e. bee-wallet mode:
 * origins that need unlinkable messaging identities must wait for
 * app-scoped PSS keys (node support required).
 */
async function handleGetMessagingIdentity(origin) {
  if (!hasMessagingGrant(origin)) {
    return messagingNotGranted();
  }

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }

  try {
    const identity = await messagingService.getMessagingIdentity();
    return {
      result: {
        pssPublicKey: identity.pssPublicKey,
        pssTarget: identity.overlay.slice(0, LIMITS.defaultTargetDepth * 2),
        identityMode: 'bee-wallet',
      },
    };
  } catch (err) {
    log.error(`[SwarmProvider] getMessagingIdentity failed for ${origin}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/** swarm_sendPss's params (see PARAM_CHECKS). */
function checkSendPssParams(params) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const topicError = validateMessagingTopic(params.topic);
  if (topicError) return topicError;

  const recipient = normalizeAddress(params.recipient);
  if (!/^0[23][0-9a-fA-F]{64}$/.test(recipient)) {
    return invalidParams(
      'recipient must be a 66-character hex compressed secp256k1 public key',
      'invalid_recipient'
    );
  }

  const { targets } = params;
  const targetByteLen = typeof targets === 'string' ? targets.length / 2 : NaN;
  // Bound the length before any regexp sees the page-supplied string: a
  // grouped-loop pattern on megabytes of input can overflow V8's regexp
  // backtrack stack once the isolate stops optimising regexps (#478), which
  // would surface as an internal error instead of invalid_target.
  const targetBytesValid =
    typeof targets === 'string' &&
    Number.isInteger(targetByteLen) &&
    targetByteLen >= LIMITS.minTargetDepth &&
    targetByteLen <= LIMITS.maxTargetDepth &&
    !/[^0-9a-fA-F]/.test(targets);
  if (!targetBytesValid) {
    // Floor is the storability depth (a 1-byte target is too shallow to
    // be retained by any storer); cap is the mining-cost ceiling.
    return invalidParams(
      `targets must be hex encoding ${LIMITS.minTargetDepth}-${LIMITS.maxTargetDepth} whole bytes`,
      'invalid_target'
    );
  }

  const { payload, error } = validateBoundedPayload(params.data, LIMITS.maxMessageBytes, 'message', {
    allowEmpty: true,
  });
  if (error) return { error };
  return { value: { recipient, targets, payload } };
}

/**
 * Handle swarm_sendPss: encrypted point-to-point message.
 */
async function handleSendPss(params, origin) {
  const checked = checkSendPssParams(params);
  if (checked.error) return checked;
  const { recipient, targets, payload } = checked.value;

  if (!hasMessagingGrant(origin)) {
    return messagingNotGranted();
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  try {
    await messagingService.sendPss({
      topic: params.topic,
      targets: targets.toLowerCase(),
      // The compressed SEC1 key, 66 hex, lowercased like `targets` (#1062).
      recipient: recipient.toLowerCase(),
      data: payload,
    });
    return { result: { sent: true } };
  } catch (err) {
    log.error(`[SwarmProvider] sendPss failed for ${origin}:`, err.message);
    return nodeWriteError(err);
  }
}

/**
 * The page-facing error for a GSOC topic derivation that failed before any
 * node write: the origin is over its new-topic budget, or mining the signer
 * failed or overran its hard timeout (messaging-service / gsoc-miner, #503).
 * Null for anything else.
 */
function gsocDerivationError(err) {
  if (err?.reason === 'topic_rate_limited') {
    return invalidParams(err.message, 'rate_limited', {
      limit: err.limit,
      windowMs: err.windowMs,
      retryAfterMs: err.retryAfterMs,
    });
  }
  if (err?.reason === 'gsoc_mining_timeout' || err?.reason === 'gsoc_mining_failed') {
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message, data: { reason: err.reason } } };
  }
  return null;
}

/** swarm_sendGsoc's params (see PARAM_CHECKS). */
function checkSendGsocParams(params) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  if (params.address !== undefined && params.address !== null) {
    return invalidParams(
      'Sending to a raw GSOC address is not supported: the signing key derives from the topic. Provide topic instead.',
      'invalid_address'
    );
  }

  const topicError = validateMessagingTopic(params.topic);
  if (topicError) return topicError;

  // A GSOC update is a SOC; bee's chunk layer rejects an empty SOC
  // payload, so an empty broadcast is inexpressible (spec: invalid_payload).
  const { payload, error } = validateBoundedPayload(params.data, LIMITS.maxMessageBytes, 'message', {
    emptyReason: 'invalid_payload',
  });
  if (error) return { error };
  return { value: { payload } };
}

/**
 * Handle swarm_sendGsoc: topic broadcast.
 *
 * Raw-address sends are rejected: a GSOC write is a signed SOC, and the
 * signing key is derived by mining from the topic — an address alone
 * carries no key, so there is nothing to sign with. Cross-provider
 * senders must share the topic (or use the feed/SOC layer).
 */
async function handleSendGsoc(params, origin) {
  const checked = checkSendGsocParams(params);
  if (checked.error) return checked;
  const { payload } = checked.value;

  if (!hasMessagingGrant(origin)) {
    return messagingNotGranted();
  }

  const preFlight = await checkSwarmPreFlight();
  if (!preFlight.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${preFlight.reason}`, data: { reason: preFlight.reason } } };
  }

  try {
    const result = await messagingService.sendGsoc({ topic: params.topic, data: payload, origin });
    return { result: { sent: true, address: result.address } };
  } catch (err) {
    log.error(`[SwarmProvider] sendGsoc failed for ${origin}:`, err.message);
    return gsocDerivationError(err) || nodeWriteError(err);
  }
}

// webContents ids that already have teardown listeners attached. A
// webview keeps its webContents across navigations, so subscriptions are
// torn down both on 'destroyed' (tab close) and 'did-navigate' (main-frame
// navigation away — the page that subscribed is gone either way).
// Deliberately not 'did-navigate-in-page': a hash route or pushState
// leaves the same document, with the same grant and the same live
// listeners, so tearing down there would break messaging on a page that
// is very much still there.
const teardownAttached = new Set();

// Per-webContents navigation counter. A webview keeps its webContents across
// navigations, so a same-origin *cross-document* navigation during the
// subscribe awaits (grant prompt + reachability probe) fires did-navigate but
// leaves the origin re-check happy (chat.eth → chat.eth) — binding the new
// document a subscription it never asked for. Snapshot this at request entry
// and compare after the awaits: a cross-document navigation bumps it (in-page
// hash/pushState does not fire did-navigate, so a live page's own routing is
// unaffected). Listener attached once per webContents, cleared on destroy.
const navEpochs = new Map();
const navEpochAttached = new Set();

function navEpoch(webContentsId) {
  if (!navEpochAttached.has(webContentsId)) {
    const contents = webContents.fromId(webContentsId);
    if (contents && !contents.isDestroyed()) {
      navEpochAttached.add(webContentsId);
      contents.on('did-navigate', () => {
        navEpochs.set(webContentsId, (navEpochs.get(webContentsId) || 0) + 1);
      });
      contents.once('destroyed', () => {
        navEpochAttached.delete(webContentsId);
        navEpochs.delete(webContentsId);
      });
    }
  }
  return navEpochs.get(webContentsId) || 0;
}

function attachWebContentsTeardown(webContentsId) {
  if (teardownAttached.has(webContentsId)) return;
  const contents = webContents.fromId(webContentsId);
  if (!contents || contents.isDestroyed()) {
    subscriptionRegistry.cancelByWebContents(webContentsId);
    return;
  }
  teardownAttached.add(webContentsId);
  contents.on('did-navigate', () => {
    subscriptionRegistry.cancelByWebContents(webContentsId);
  });
  contents.once('destroyed', () => {
    teardownAttached.delete(webContentsId);
    subscriptionRegistry.cancelByWebContents(webContentsId);
  });
}

function deliverSubscriptionMessage(subscription, payload) {
  const contents = webContents.fromId(subscription.webContentsId);
  if (!contents || contents.isDestroyed()) return;
  // A webview keeps its webContents across navigations, so the page on
  // screen may no longer belong to the origin that subscribed. Delivering
  // here would hand another origin's page the messages of a subscription
  // it never asked for (and has no grant for). The did-navigate teardown
  // below normally wins this race; this check is what makes it safe when
  // a message and a commit land in the same tick.
  //
  // The comparison is on the permission key, not the exact URL: an
  // in-page navigation (hash route, pushState) fires no did-navigate and
  // leaves the very same document — and the same grant — in place, so
  // keying on the URL would kill a live page's messaging on its first
  // route change.
  const currentOrigin = normalizeOrigin(contents.getURL());
  if (currentOrigin !== subscription.origin) {
    // Only the subscriptions whose origin is gone: a subscription the
    // origin now loaded already opened on this webview is still valid.
    subscriptionRegistry.cancelStaleByWebContents(subscription.webContentsId, currentOrigin);
    return;
  }
  // The webview preload bridges this channel to the page (the preload
  // itself keeps the literal string — sandboxed preloads cannot require
  // shared modules).
  contents.send(IPC.SWARM_PROVIDER_EVENT, {
    event: 'message',
    data: {
      type: 'swarm_subscription',
      subscription: subscription.id,
      result: {
        kind: subscription.kind,
        key: subscription.key,
        data: payload.toString('base64'),
        encoding: 'base64',
        receivedAt: Date.now(),
      },
    },
  });
}

/**
 * swarm_subscribe's params (see PARAM_CHECKS). The node-has-no-mailbox
 * refusal for `history` is here too, in the order main has always run it.
 */
function checkSubscribeParams(params) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const optionsError = validateEmptyOptions(params.options);
  if (optionsError) return optionsError;

  const { kind } = params;
  if (kind !== 'gsoc' && kind !== 'pss') {
    return invalidParams('kind must be "gsoc" or "pss"', 'invalid_kind');
  }

  // `history` asks for the PSS mailbox: messages sent to the node on this
  // topic while nobody listened (#1157). GSOC has no backlog, so the SWIP
  // ignores the field there.
  if (params.history !== undefined && typeof params.history !== 'boolean') {
    return invalidParams('history must be a boolean', 'invalid_params');
  }
  const history = kind === 'pss' && params.history === true;
  // Only Freedom's own Ant is known to have the mailbox (since v0.5.50). A
  // reused or external node may be Bee or an older Ant, which would ignore
  // `?history=true` without a word: refuse it there, as the SWIP asks. A node
  // known to be someone else's is refused here, before any prompt; one still
  // starting is checked again in handleSubscribe, once checkBeeReachable has
  // waited for Ant to settle on spawning its own antd or reusing the one on
  // the port.
  if (history && !nodeMayHaveMailbox()) {
    return historyUnsupported();
  }

  const hasTopic = params.topic !== undefined && params.topic !== null;
  const hasAddress = params.address !== undefined && params.address !== null;

  let key;
  if (kind === 'gsoc') {
    if (hasTopic === hasAddress) {
      return invalidParams('Provide either topic or address, not both', 'invalid_params');
    }
    if (hasAddress) {
      const addressError = validateHexString(params.address, 32, 'invalid_address', 'address');
      if (addressError) return addressError;
      key = params.address.toLowerCase();
    }
  } else {
    if (hasAddress) {
      return invalidParams('address is only valid for gsoc subscriptions', 'invalid_params');
    }
    if (!hasTopic) {
      return invalidParams('topic is required', 'invalid_topic');
    }
  }

  if (hasTopic) {
    const topicError = validateMessagingTopic(params.topic);
    if (topicError) return topicError;
  }
  return { value: { kind, history, key } };
}

/**
 * Handle swarm_subscribe: open a long-lived GSOC/PSS subscription.
 */
async function handleSubscribe(params, origin, meta) {
  const checked = checkSubscribeParams(params);
  if (checked.error) return checked;
  const { kind, history } = checked.value;
  let { key } = checked.value;

  const webContentsId = meta?.webContentsId;
  if (!Number.isInteger(webContentsId) || webContentsId <= 0) {
    return invalidParams('subscribe requires a webContents target', 'invalid_params');
  }

  // Snapshot before the user-paced grant prompt and the reachability probe, so
  // a cross-document navigation during either is detected below even when it
  // stays on the same origin (which the origin re-check alone cannot catch).
  const entryNavEpoch = navEpoch(webContentsId);

  if (!hasMessagingGrant(origin)) {
    return messagingNotGranted();
  }

  const reachable = await checkBeeReachable();
  if (!reachable.ok) {
    return { error: { ...ERRORS.NODE_UNAVAILABLE, message: `Node not available: ${reachable.reason}`, data: { reason: reachable.reason } } };
  }
  if (history && !nodeHasMailbox()) {
    return historyUnsupported();
  }

  if (!key) {
    // Topic-derived key: GSOC mines the room address, PSS hashes the topic.
    try {
      key = kind === 'gsoc'
        ? (await messagingService.deriveGsoc(params.topic, { origin })).address
        : messagingService.resolvePssTopicHex(params.topic);
    } catch (err) {
      log.error(`[SwarmProvider] subscribe derivation failed for ${origin}:`, err.message);
      return gsocDerivationError(err) || { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
    }
  }

  const contents = webContents.fromId(webContentsId);
  if (!contents || contents.isDestroyed()) {
    return invalidParams('subscribe requires a live webContents target', 'invalid_params');
  }

  // Everything above this line can take arbitrarily long — the messaging
  // grant prompt is user-paced, the reachability probe is a network
  // round-trip, and a GSOC topic's signer is mined in a worker that may
  // be busy with other topics — and a webview keeps its webContents across
  // navigations.
  // If the user navigated the tab elsewhere while we waited, the registry
  // entry we are about to create would bind `origin`'s subscription to a
  // webContents now hosting someone else, and the delivery check would
  // then happily validate it: every message for this topic would land in
  // the other site. did-navigate cannot save us here — it fired before
  // any entry existed. Re-check the live page instead.
  // Two shapes of "navigated away during the awaits": a different origin now
  // holds the webContents (origin check), or a same-origin cross-document
  // navigation replaced the subscribing document (epoch check — did-navigate
  // fired with no entry yet to cancel). Either way the requesting document is
  // gone; binding now would hand its slot to a page that never subscribed.
  if (normalizeOrigin(contents.getURL()) !== origin || navEpoch(webContentsId) !== entryNavEpoch) {
    log.warn(`[SwarmProvider] subscribe target navigated away from ${origin}: ${kind}:${key}`);
    return {
      error: {
        ...ERRORS.NODE_UNAVAILABLE,
        message: 'Page navigated away before the subscription was established',
        data: { reason: 'subscription_cancelled' },
      },
    };
  }

  // Teardown must be armed *before* the registry can hold a slot on this
  // page's behalf: establishment can take seconds (or, against a node
  // that stopped answering, never settle), and the page can navigate away
  // or be closed in the meantime. Attaching only on success leaked the
  // subscription — and its share of the per-origin cap — forever.
  attachWebContentsTeardown(webContentsId);

  try {
    const { subscriptionId } = await subscriptionRegistry.subscribe({
      origin,
      webContentsId,
      kind,
      key,
      ...(history && { history: true }),
    });
    log.info(`[SwarmProvider] subscribe succeeded for ${origin}: ${kind}:${key}`);
    return { result: { subscriptionId, kind, key } };
  } catch (err) {
    if (err.reason === 'establish_timeout' || err.reason === 'subscription_cancelled' || err.reason === 'cancelled') {
      // Never established within the window, or torn down while we waited
      // (navigation, tab close, grant revoke). Retryable, like any other
      // node-availability failure — the slot has already been released.
      log.warn(`[SwarmProvider] subscribe did not establish for ${origin} (${err.reason}): ${kind}:${key}`);
      return {
        error: {
          ...ERRORS.NODE_UNAVAILABLE,
          message: err.message,
          data: { reason: err.reason },
        },
      };
    }
    if (err.reason === 'too_many_subscriptions') {
      return invalidParams(err.message, 'too_many_subscriptions', {
        limit: LIMITS.maxSubscriptions,
      });
    }
    if (err.reason === 'node_subscription_limit') {
      // Node-wide pipeline pool exhausted (possibly by other origins) —
      // per spec this is a retryable 4900, NOT a parameter error: the
      // calling dApp did nothing wrong and capacity frees as other
      // subscriptions close.
      return {
        error: {
          ...ERRORS.NODE_UNAVAILABLE,
          message: `Node subscription capacity exhausted: ${err.message}`,
          data: { reason: 'node_subscription_limit' },
        },
      };
    }
    log.error(`[SwarmProvider] subscribe failed for ${origin}:`, err.message);
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Handle swarm_unsubscribe: close a subscription (origin-scoped).
 */
function handleUnsubscribe(params, origin) {
  if (!params || typeof params !== 'object') {
    return invalidParams('params is required');
  }

  const { subscriptionId } = params;
  if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
    return invalidParams('subscriptionId is required', 'invalid_params');
  }

  // Idempotent (#1157): an id that is already closed, never existed or is
  // another origin's gets the same answer as a live one, so a page tearing
  // down needn't track what the provider already closed, and no origin can
  // probe for another's subscription ids.
  try {
    subscriptionRegistry.unsubscribe(origin, subscriptionId);
    return { result: { unsubscribed: true } };
  } catch (err) {
    if (err.reason === 'subscription_not_found') {
      return { result: { unsubscribed: true } };
    }
    return { error: { ...ERRORS.INTERNAL_ERROR, message: err.message } };
  }
}

/**
 * Whether the node is past any start, stop or planned restart (#988). With
 * `wait`, waits up to NODE_SETTLE_WAIT_MS for it, so a node Freedom is
 * bringing back answers the call instead of failing it. Ant's manager is
 * required here, not at load, as publish-setup-service does.
 * @returns {Promise<boolean>}
 */
async function nodeSettled({ wait = true } = {}) {
  const antManager = require('../ant-manager');
  return wait ? antManager.waitForNodeSettled(NODE_SETTLE_WAIT_MS) : antManager.isNodeSettled();
}

/**
 * Read-only pre-flight: is the Bee HTTP API reachable?
 * Intentionally separate from checkSwarmPreFlight — reads don't need
 * mode, readiness, or stamp checks. A node still starting or restarting
 * after the wait is `node-not-ready`, which pages retry; `node-stopped` is
 * for a node that is off, failed or does not answer.
 * @returns {{ ok: boolean, reason?: string }}
 */
async function checkBeeReachable() {
  if (!(await nodeSettled())) return { ok: false, reason: 'node-not-ready' };
  // Global `fetch` (undici), which never sees `session.setProxy` — so an
  // external Ant API on a `.onion` host is handed to the system resolver
  // instead of Tor, the shape #355 fixed for the external IPFS gateway.
  // Tracked for every Swarm call site in #360.
  const beeUrl = getAntApiUrl();
  if (!beeUrl) return { ok: false, reason: 'node-stopped' };
  try {
    const res = await fetch(`${beeUrl}/node`, {
      signal: AbortSignal.timeout(REACHABLE_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Nobody reads this body: release the stream instead of leaving it to GC.
      res.body?.cancel?.().catch(() => {});
      return { ok: false, reason: 'node-stopped' };
    }
    await res.json(); // consume response body
    return { ok: true };
  } catch {
    return { ok: false, reason: 'node-stopped' };
  }
}

/**
 * Pre-flight for writes: can the node publish right now? Asks the publish
 * setup service, the one place that reads the node's chain init, mode, peer
 * readiness and usable stamps (publish-setup-service.js). `reason` is one of
 * `node-stopped`, `node-not-ready`, `ultra-light-mode`, `no-usable-stamps`.
 * Waits first for a node Freedom is starting, stopping or restarting, as
 * checkBeeReachable does; `waitForNode: false` answers at once instead.
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function checkSwarmPreFlight({ waitForNode = true } = {}) {
  try {
    if (!(await nodeSettled({ wait: waitForNode }))) return { ok: false, reason: 'node-not-ready' };
    const readiness = await getPublishReadiness();
    return readiness.ok ? { ok: true } : { ok: false, reason: readiness.reason };
  } catch (err) {
    log.error('[SwarmProvider] Pre-flight check failed:', err.message);
    return { ok: false, reason: 'node-stopped' };
  }
}

/**
 * The node is Freedom's own antd, so it has the PSS mailbox. False while Ant
 * is still deciding (launch, a start in flight), when it may yet reuse a Bee
 * or an older Ant on the port.
 */
function nodeHasMailbox() {
  try {
    return require('../ant-manager').isBundledAntNode() === true;
  } catch {
    return false;
  }
}

/** Not known to be a node without the mailbox (external, disabled, reused). */
function nodeMayHaveMailbox() {
  try {
    return require('../ant-manager').isManagedAntNode() === true;
  } catch {
    return false;
  }
}

function historyUnsupported() {
  return invalidParams('history is not available on this node', 'unsupported_option', {
    option: 'history',
  });
}

/**
 * Tell every browser window that `origin` lost its connection, so each can
 * send `disconnect` to its own pages of that site (#1158). Only the chrome
 * can map a page to its address-bar origin, and only the chrome hears this:
 * the origin a user disconnected is not for other sites' pages.
 */
function notifyChromeOfDisconnect(origin) {
  const { isChromeIndexUrl } = require('../ipc-sender-policy');
  for (const wc of webContents?.getAllWebContents?.() || []) {
    try {
      if (isChromeIndexUrl(wc.getURL())) wc.send(IPC.SWARM_ORIGIN_DISCONNECTED, { origin });
    } catch {
      // webContents may be destroyed mid-iteration
    }
  }
}

// Each method's check of its own params, for every method that can open a
// prompt or sheet, run by its handler before anything that reads state
// (grants, the vault, the node, the chain). Two entries add a check their
// handler runs later, at write time: the SOC signature and the empty feed
// entry.
// The chrome asks for the same check (swarm:provider-check-params) before it
// shows a connect, grant, approval or unlock prompt, so a request main would
// refuse with -32602 is refused before the user is asked, by these rules and
// no copy of them. Main still runs them on execute: the chrome's check is UX,
// not the boundary. Methods that prompt but take no params
// (swarm_requestAccess, swarm_getSigningIdentity, swarm_getEncryptionKey,
// swarm_getMessagingIdentity, swarm_getStorageOwner, swarm_getStorageStatus)
// have nothing to check.
const PARAM_CHECKS = {
  swarm_publishData: checkPublishDataParams,
  swarm_publishFiles: checkPublishFilesParams,
  // No prompt of its own, but the permission-manifest sheet can open first.
  swarm_getUploadStatus: checkGetUploadStatusParams,
  swarm_publishChunk: checkPublishChunkParams,
  // Plus the signature itself (chunk-service.js), which the publish checks
  // again after the owner and node checks.
  swarm_publishSingleOwnerChunk: (params) => {
    const checked = checkPublishSingleOwnerChunkParams(params);
    if (checked.error) return checked;
    const { owner, payload, span } = checked.value;
    const signedError = signedSingleOwnerChunkError({
      owner,
      identifier: params.identifier,
      signature: params.signature,
      data: payload,
      span: span.value,
    });
    return signedError ? invalidParams(signedError.message, 'invalid_signature') : checked;
  },
  swarm_createFeed: checkCreateFeedParams,
  swarm_updateFeed: checkUpdateFeedParams,
  // Plus the empty payload, which feed-service refuses at write time.
  swarm_writeFeedEntry: (params) => {
    const checked = checkWriteFeedEntryParams(params);
    if (checked.error) return checked;
    return checked.value.size === 0
      ? invalidParams(unwritablePayloadError().message, 'payload_too_large')
      : checked;
  },
  swarm_writeSingleOwnerChunk: checkWriteSingleOwnerChunkParams,
  swarm_deriveSharedSecrets: (params) => {
    const checked = validateSharedSecretsRequest(params);
    return checked.ok ? { value: checked.value } : invalidParams(checked.message, checked.reason, checked.data);
  },
  swarm_sendPss: checkSendPssParams,
  swarm_sendGsoc: checkSendGsocParams,
  swarm_subscribe: checkSubscribeParams,
  swarm_openAct: (params) => {
    const checked = validateActRequest(params);
    return checked.ok
      ? { value: checked.value }
      : invalidParams(checked.message, checked.reason, checked.option ? { option: checked.option } : {});
  },
  swarm_addBatch: (params) => {
    const checked = storageService.checkAddBatchParams(params);
    return checked.ok ? { value: checked.value } : storageError(checked);
  },
  swarm_signIn: (params, origin) => {
    const checked = storageService.checkSignInRequest(origin, params);
    return checked.ok ? { value: checked.value } : storageError(checked);
  },
};

/**
 * The error main would answer `method` with for these params alone, or null
 * (valid, a method with no params, or one this check does not know: execute
 * then decides). Only the error leaves, never a normalized value.
 * @returns {{ code: number, message: string, data?: Object } | null}
 */
function checkSwarmRequestParams(method, params, origin) {
  const check = typeof method === 'string' && Object.hasOwn(PARAM_CHECKS, method) ? PARAM_CHECKS[method] : null;
  if (!check) return null;
  try {
    const checked = check(params, normalizeOrigin(origin));
    return checked?.error || null;
  } catch (err) {
    log.warn(`[SwarmProvider] param check for ${method} failed:`, err.message);
    return null;
  }
}

/**
 * Register the swarm:provider-execute and swarm:provider-check-params IPC
 * handlers.
 */
function registerSwarmProviderIpc() {
  subscriptionRegistry.configure({
    openSocket: messagingService.openSubscriptionSocket,
    deliver: deliverSubscriptionMessage,
    maxSubscriptionsPerOrigin: LIMITS.maxSubscriptions,
  });

  // Live messaging subscriptions must not outlive the origin's grant.
  onRevoke((origin) => subscriptionRegistry.cancelByOrigin(origin));
  // Every route that revokes a connection (the banner, Settings, a manifest
  // that withdraws it) ends here, so this is where every window is told.
  // Revoking only the messaging tier leaves the origin connected: no event.
  onRevoke((origin, { scope } = {}) => {
    if (scope === 'connection') notifyChromeOfDisconnect(origin);
  });

  ipcMain.handle(IPC.SWARM_PROVIDER_EXECUTE, async (event, args) => {
    const { method, params, origin, meta } = args || {};
    return agentCustodyRefusal(event?.sender, method, meta) ||
      executeSwarmMethod(method, params, origin, meta, { sender: event?.sender });
  });

  ipcMain.handle(IPC.SWARM_PROVIDER_CHECK_PARAMS, (_event, args) => {
    const { method, params, origin } = args || {};
    return checkSwarmRequestParams(method, params, origin);
  });

  log.info('[SwarmProvider] IPC handler registered');
}

module.exports = {
  registerSwarmProviderIpc,
  executeSwarmMethod,
  checkSwarmRequestParams,
  PARAM_CHECKS,
  KNOWN_METHODS,
  checkSwarmPreFlight,
  checkBeeReachable,
  validateVirtualPath,
  validateFeedName,
  clearTagOwnership,
  clearPermissionFreeReadBudgets,
  LIMITS,
};

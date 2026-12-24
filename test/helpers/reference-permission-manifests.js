// The reference: src/main/swarm/permission-manifests.js as freedom-browser
// integration/rust-core has it at acd434535
// (acd434535f64a24a6932140279870bb76e068500, the SWM-6 to SWM-9 plan's
// reference; the same text as at dea09d2f, the commit freedom-core's
// vectors/swarm.json records as meta.freedomBrowserCommit), verbatim but for
// its require paths and the signing capability's detail, which main's #1153
// changed (the core's text from freedom-core #667, whose vectors patch the
// same line), and with main's #1160 (ffca27a57: the manifest read from
// swarm-manifest.json first, then freedom-manifest.json, each with its own
// schema, both fingerprinting as freedom-manifest/1), which freedom-core #672
// took; its `discoverFile` hands on the pin's `fetchContext`, as the core's
// vectors patch writes it. Its feed store is the reference's
// (reference-feed-store.js). It reads and writes swarm-manifest-grants.json
// and its projections onto the Swarm grants as the core does: for the
// simulated core of the unit suites (simulated-swarm-stores-core.js), and as
// the oracle of the real-core store suites' module cases. The released build
// has neither #1153 nor #1164: the rollback and rollout tests take
// released-permission-manifests.js, this file before them. Never main's
// code.
/**
 * Main-process authority for bzz-hosted Swarm permission manifests.
 *
 * The renderer receives only display data and an opaque, short-lived token.
 * Manifest bytes, persisted decisions, grant projection, and pruning stay here.
 */

const { ipcMain } = require('electron');
const { getFreedomDataPath } = require('../../src/main/freedom-root');
const crypto = require('crypto');
const fs = require('fs');
const IPC = require('../../src/shared/ipc-channels');
const { normalizeOrigin } = require('../../src/shared/origin-utils');
const { handleBzzRequest } = require('../../src/main/swarm/bzz-protocol');
const permissions = require('../../src/main/swarm/swarm-permissions');
const feeds = require('./reference-feed-store');
const { withOriginLock } = require('../../src/main/swarm/origin-mutation-lock');

const STORE_FILE = 'swarm-manifest-grants.json';
const MAX_BYTES = 8 * 1024;
// The per-attempt fetch timeout in the `bzz:` handler is cleared the moment
// response headers arrive, and its body idle bound (60 s, freedom-core design
// 0006) is far longer than this check can wait: every non-public swarm method
// for the origin queues behind the cached check promise. Each read gets its
// own, tighter inactivity deadline — a slow-but-steady body keeps going, a
// stalled one is aborted and classified transient, like any dropped socket.
const BODY_IDLE_TIMEOUT_MS = 15_000;
const TOKEN_TTL_MS = 5 * 60 * 1000;
// Main's page consents waiting on a decision, at most (PRQ-7b): past it the
// oldest goes, and its decision fails as expired.
const MAX_PAGE_TOKENS = 64;
const MAX_RECEIPTS = 20;
const UNRESOLVED_BACKOFF_MS = [2_000, 10_000, 30_000, 60_000];
// Where a site declares its manifest, newest name first. `swarm-manifest.json`
// is the name the Swarm provider SWIP standardises (#1159);
// `freedom-manifest.json` is Freedom's original name and stays readable, so
// apps that ship it keep working. Each file carries its own schema.
const MANIFEST_FILES = [
  { path: 'swarm-manifest.json', schema: 'swarm-manifest/1' },
  { path: 'freedom-manifest.json', schema: 'freedom-manifest/1' },
];
// Both schemas are the same v1 format, so the new name fingerprints as the
// original one. The fingerprint then keeps meaning "same format, same
// capabilities": records written before #1159 still match what they observe,
// and a consent sheet opened from one file stays decidable if the site
// switches to the other while it is open. (Whether to ask at all depends on
// the capabilities, so a rename never prompts either way.)
const FINGERPRINT_SCHEMA_ALIASES = { 'swarm-manifest/1': 'freedom-manifest/1' };
const CAPABILITY_KEYS = ['publish', 'feeds', 'signing', 'messaging'];
const CAPABILITY_META = {
  publish: { label: 'Publish content', detail: 'Use your postage stamps and bandwidth.' },
  feeds: { label: 'Manage feeds', detail: 'Create and update app feeds without repeated approval.' },
  signing: {
    label: 'Sign Swarm content',
    detail: 'Use an app-scoped publisher identity and this site’s encryption key.',
  },
  messaging: { label: 'Send and receive messages', detail: 'Use PSS and GSOC messaging.' },
};
const PROJECTIONS = {
  publish: ['connection', 'autoApprove.publish'],
  feeds: ['connection', 'identity', 'feedGrant', 'autoApprove.feeds'],
  signing: ['connection', 'identity', 'feedGrant', 'autoApprove.signing'],
  messaging: ['connection', 'messagingGrant', 'autoApprove.messaging'],
};
let storeCache = null;
let storeLoadedFromBackup = false;
let faultInjector = null;
// The in-process callers' consents (`checkManifest` with no owner): shared
// between their checks, and replayed once decided. The chrome's own channels
// for them (`swarm:manifest-check` / `swarm:manifest-decide`) are gone
// (freedom-core design 0011, PRQ-7d): only main checks a page's manifest.
const tokens = new Map();
const completedTokens = new Map();
// Main's own consents for a page's request (freedom-core design 0011,
// PRQ-7b; `checkPageManifest` / `decidePageManifest`): a pool of their own,
// which the chrome's channels never read, so the chrome is never handed a
// page's token nor can decide one. Each is single-use: never shared between
// two requests, and never replayed, so a second sheet the user answers
// differently fails as stale instead of silently taking the first answer.
const pageTokens = new Map();

// Drop the page consents past their time: on every page check and decision.
function sweepPageTokens(now = Date.now()) {
  for (const [token, pending] of pageTokens) {
    if (pending.expiresAt < now) pageTokens.delete(token);
  }
}

/**
 * A page's request is done with its consent (decided, refused, or closed
 * some other way: its document gone, its deadline, its window): the token
 * goes. Idempotent.
 */
function releasePageManifest(token) {
  pageTokens.delete(token);
}
const unresolvedBackoff = new Map();

function getStorePath() {
  return getFreedomDataPath(STORE_FILE);
}

function emptyStore() {
  return { version: 1, records: {} };
}

function loadStore() {
  if (storeCache) return storeCache;
  const filePath = getStorePath();
  if (!fs.existsSync(filePath)) {
    storeCache = emptyStore();
    return storeCache;
  }
  try {
    storeCache = { ...emptyStore(), ...JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (err) {
    const backupPath = `${filePath}.bak`;
    try {
      storeCache = { ...emptyStore(), ...JSON.parse(fs.readFileSync(backupPath, 'utf8')) };
      storeLoadedFromBackup = true;
      console.warn('[PermissionManifests] Recovered state from backup:', err.message);
    } catch {
      console.error('[PermissionManifests] Failed to load state:', err);
      throw err;
    }
  }
  return storeCache;
}

function saveStore() {
  const filePath = getStorePath();
  const tempPath = `${filePath}.tmp`;
  try {
    if (!storeLoadedFromBackup && fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, `${filePath}.bak`);
    }
    fs.writeFileSync(tempPath, JSON.stringify(storeCache, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
    storeLoadedFromBackup = false;
  } catch (err) {
    storeCache = null;
    throw err;
  }
}

function hasUnsafeText(value, maxLength) {
  if (typeof value !== 'string' || Array.from(value).length > maxLength) return true;
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || (codePoint >= 0x202a && codePoint <= 0x202e)
      || codePoint === 0x2028
      || codePoint === 0x2029
      || (codePoint >= 0x2066 && codePoint <= 0x2069);
  });
}

function assertExactKeys(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label} contains unknown field: ${key}`);
  }
}

function validateManifest(value, schema = MANIFEST_FILES[0].schema) {
  assertExactKeys(value, ['schema', 'name', 'description', 'capabilities'], 'manifest');
  if (value.schema !== schema) throw new Error('unsupported manifest schema');
  if (hasUnsafeText(value.name, 32) || value.name.trim() === '') throw new Error('invalid manifest name');
  if (value.description !== undefined && hasUnsafeText(value.description, 160)) throw new Error('invalid manifest description');
  assertExactKeys(value.capabilities, ['swarm'], 'capabilities');
  assertExactKeys(value.capabilities.swarm, CAPABILITY_KEYS, 'capabilities.swarm');
  if (Object.keys(value.capabilities.swarm).length === 0) throw new Error('capabilities.swarm must not be empty');

  const capabilities = {};
  for (const key of CAPABILITY_KEYS) {
    const row = value.capabilities.swarm[key];
    if (row === undefined) continue;
    assertExactKeys(row, ['why'], `capability ${key}`);
    if (hasUnsafeText(row.why, 140) || row.why.trim() === '') throw new Error(`invalid reason for ${key}`);
    capabilities[key] = { why: row.why };
  }
  return {
    schema: value.schema,
    name: value.name,
    description: value.description || '',
    capabilities,
  };
}

// A body that starts arriving and then dies — bee restart, dropped socket — is
// a transport failure, indistinguishable in outcome from one that never got
// past the request. It must feed the `unresolved` backoff like any other
// transient hiccup, never the `invalid` path that prunes the origin's
// manifest-managed authority. Only bytes we actually hold and cannot accept
// (oversized, non-JSON, schema-violating) are `invalid`.
function transportError(err) {
  const wrapped = new Error(err?.message || String(err));
  wrapped.transport = true;
  return wrapped;
}

// Resolves with `promise`, or rejects once `timeoutMs` passes with no answer.
// Applied per read, so the deadline is an inactivity one: every chunk that
// arrives restarts it.
function withIdleDeadline(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('manifest body read stalled')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readLimitedBody(response, idleTimeoutMs = BODY_IDLE_TIMEOUT_MS) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    let buffer;
    try {
      buffer = Buffer.from(await withIdleDeadline(response.arrayBuffer(), idleTimeoutMs));
    }
    catch (err) {
      throw transportError(err);
    }
    if (buffer.length > MAX_BYTES) throw new Error('manifest exceeds 8 KiB');
    return buffer;
  }
  const chunks = [];
  let length = 0;
  while (true) {
    let chunk;
    try {
      chunk = await withIdleDeadline(reader.read(), idleTimeoutMs);
    }
    catch (err) {
      await reader.cancel().catch(() => {});
      throw transportError(err);
    }
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('manifest exceeds 8 KiB');
    }
    chunks.push(Buffer.from(chunk.value));
  }
  return Buffer.concat(chunks);
}

async function readLimitedJson(response) {
  const raw = await readLimitedBody(response);
  return { raw, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) };
}

// Semantic fingerprint: schema plus sorted capability keys, per
// research/permission-manifest-design.md §6.1. It deliberately excludes the
// `why` texts — a wording-only redeploy must not re-ask for authority the
// user already granted. Receipt provenance is kept honest instead by binding
// each consent token to the `rawHash` of the bytes its sheet was built from
// (see `checkManifest`/`decideManifest`), so a receipt never pairs the
// wording one manifest showed with the hash of another.
function fingerprint(manifest) {
  return crypto.createHash('sha256').update(JSON.stringify({
    schema: FINGERPRINT_SCHEMA_ALIASES[manifest.schema] || manifest.schema,
    capabilities: Object.keys(manifest.capabilities).sort(),
  })).digest('hex');
}

// The manifest goes through the bzz: handler in process, on the session of
// the window that asked and with its private context (freedom-core design
// 0006, "Other callers"): a private window's lookup is private to the core
// and redacted in the log, its fetch stops with the window, and a remote Ant
// is dialled on that session's network stack.
//
// The window is read when the check comes in, before it queues behind the
// origin's lock: by the time the lock is free the window may be gone, and
// what it was must not be guessed then. A sender that is gone, or one known
// to be private whose partition can't be named, gets no context: its check
// is refused, never fetched on the default session.
function privateWindows() {
  return require('../../src/main/private/private-windows');
}

function manifestFetchContext(sender) {
  if (typeof sender?.isDestroyed !== 'function' || sender.isDestroyed()) return null;
  const { session } = require('electron');
  const { getPartitionForWebContents, isPrivateWebContents } = privateWindows();
  const partition = getPartitionForWebContents(sender);
  const isPrivate = Boolean(partition) || isPrivateWebContents(sender);
  if (isPrivate && !partition) return null;
  return {
    session: partition ? session.fromPartition(partition) : session.defaultSession,
    partition,
    isPrivate,
  };
}

// Whether the window a queued check was taken from is still there, on the
// same partition: a check that outlived its window fetches nothing.
function stillAsking(sender, fetchContext) {
  return (
    !sender.isDestroyed() &&
    privateWindows().getPartitionForWebContents(sender) === fetchContext.partition
  );
}

async function discover(committedUrl, fetchManifest = handleBzzRequest, fetchContext = {}) {
  let url;
  try {
    url = new URL(committedUrl);
  } catch {
    return { status: 'unsupported' };
  }
  if (url.protocol !== 'bzz:') return { status: 'unsupported' };

  // The first valid manifest wins. A transient failure ends the lookup, so a
  // flaky fetch can't read the site from one file now and the other next time.
  // An invalid `swarm-manifest.json` still lets `freedom-manifest.json` answer:
  // Bee serves a site's error document (often its index page) with a 200 for
  // any missing path, so on such a site a missing new file looks invalid. Both
  // files are the site's own content, so falling back grants nothing the site
  // doesn't declare. When neither is valid, the first file that isn't missing
  // decides: the new file's `invalid` if it has one, else the old file's
  // outcome (`invalid`, or `absent` when both are missing).
  let outcome = { status: 'absent' };
  for (const file of MANIFEST_FILES) {
    const found = await discoverFile(`bzz://${url.host}/${file.path}`, file.schema, fetchManifest, fetchContext);
    if (found.status === 'found' || found.status === 'unresolved') return found;
    if (outcome.status === 'absent') outcome = found;
  }
  return outcome;
}

async function discoverFile(manifestUrl, schema, fetchManifest, fetchContext) {
  let response;
  try {
    response = await fetchManifest(new Request(manifestUrl), fetchContext);
  } catch (err) {
    return { status: 'unresolved', error: err.message };
  }
  if (response.status === 404) return { status: 'absent' };
  if (!response.ok) return { status: response.status >= 400 && response.status < 500 ? 'invalid' : 'unresolved' };
  try {
    const { raw, value } = await readLimitedJson(response);
    const manifest = validateManifest(value, schema);
    return {
      status: 'found',
      manifest,
      rawHash: crypto.createHash('sha256').update(raw).digest('hex'),
      fingerprint: fingerprint(manifest),
    };
  } catch (err) {
    return { status: err.transport ? 'unresolved' : 'invalid', error: err.message };
  }
}

function currentProjectionValue(origin, key) {
  if (key === 'connection') return !!permissions.getPermission(origin);
  if (key === 'feedGrant') return feeds.hasFeedGrant(origin);
  if (key === 'identity') return feeds.hasIdentityMode(origin);
  if (key === 'messagingGrant') return permissions.hasMessagingGrant(origin);
  if (key.startsWith('autoApprove.')) return permissions.getAutoApprove(origin, key.slice(12));
  return false;
}

// The Swarm grants a projection writes go to the identity core as main's
// own (`shell`, naming the key: design 0012, "The model"; APB-3), and each
// resolves once main has read the key back.
async function applyProjectionValue(origin, key, enabled) {
  if (key === 'connection') {
    if (enabled && !permissions.getPermission(origin)) await permissions.grantPermission(origin, { source: 'manifest' });
    if (!enabled) await permissions.revokePermission(origin, { source: 'manifest' });
  } else if (key === 'feedGrant') {
    // `source: 'manifest'` keeps these projections out of the feed store's
    // user-mutation notifications — a manifest applying its own grant must
    // not detach the ownership it is establishing.
    if (enabled) feeds.grantFeedAccess(origin, { source: 'manifest' });
    else feeds.revokeFeedAccess(origin, { source: 'manifest' });
  } else if (key === 'identity') {
    if (enabled && !feeds.hasIdentityMode(origin)) {
      feeds.createAppScopedIdentity(origin, { activate: true, source: 'manifest' });
    }
  } else if (key === 'messagingGrant') {
    if (enabled) await permissions.grantMessaging(origin, { source: 'manifest' });
    else await permissions.revokeMessaging(origin, { source: 'manifest' });
  } else if (key.startsWith('autoApprove.')) {
    await permissions.setAutoApprove(origin, key.slice(12), enabled, { source: 'manifest' });
  }
}

function removeOwners(record, capabilities) {
  const operations = [];
  record.managed ||= {};
  for (const [projection, owners] of Object.entries(record.managed)) {
    const remaining = owners.filter((owner) => !capabilities.includes(owner));
    if (remaining.length === 0) {
      if (projection !== 'identity') operations.push({ projection, enabled: false });
      delete record.managed[projection];
    } else {
      record.managed[projection] = remaining;
    }
  }
  return operations.sort((left, right) => Number(left.projection === 'connection') - Number(right.projection === 'connection'));
}

function addManagedCapability(origin, record, capability) {
  const operations = [];
  record.managed ||= {};
  for (const projection of PROJECTIONS[capability]) {
    if (record.detached?.[projection]) continue;
    const owners = record.managed[projection] || [];
    if (owners.length > 0) {
      if (!owners.includes(capability)) record.managed[projection] = [...owners, capability];
      continue;
    }
    if (!currentProjectionValue(origin, projection)) {
      record.managed[projection] = [capability];
      operations.push({ projection, enabled: true });
    }
  }
  return operations;
}

// The projections that only mean something with a usable publisher
// identity: the identity itself (which a manifest never created here), a
// feed grant, and the auto-approve flags of the capabilities that need one
// (feeds, signing).
const IDENTITY_PROJECTIONS = ['identity', 'feedGrant', 'autoApprove.feeds', 'autoApprove.signing'];

/**
 * A journaled transaction, as it may be replayed for an origin whose
 * active publisher identity is a stored ethereum-wallet one (#89): it
 * grants none of the identity's projections and manages none of them, so
 * no managed permission stands that couldn't work. The identity is kept;
 * nothing picks another owner. Only a journal written before the mode was
 * removed can hold one: a decision now is refused before it is journaled.
 */
function withoutUnavailableIdentity(origin, record, operations) {
  if (!feeds.hasUnavailableIdentity(origin)) return { record, operations };
  if (record?.managed) {
    for (const projection of IDENTITY_PROJECTIONS) delete record.managed[projection];
  }
  return {
    record,
    operations: operations.filter(
      (operation) => !(operation.enabled && IDENTITY_PROJECTIONS.includes(operation.projection))
    ),
  };
}

// The store's changes, one at a time: a transaction's journal, its writes
// to the identity core (each waited for) and its commit run before the
// next change reads the store, and recovery replays only a journal no
// running transaction holds.
let changes = Promise.resolve();

function inOrder(task) {
  const run = changes.then(task);
  changes = run.catch(() => {});
  return run;
}

async function runTransaction(origin, record, operations) {
  const state = loadStore();
  state.pending = { origin, record, operations };
  saveStore();
  faultInjector?.('after-journal');
  for (const [index, operation] of operations.entries()) {
    await applyProjectionValue(origin, operation.projection, operation.enabled);
    faultInjector?.(`after-operation:${index}:${operation.projection}`);
  }
  if (record) state.records[origin] = record;
  else delete state.records[origin];
  delete state.pending;
  faultInjector?.('before-commit');
  saveStore();
}

// A journal a transaction left (a crash, a failed write), replayed once the
// Swarm grants have been read from the core: with none read, every
// projection would read as off, and a connection replayed over a site's
// own would replace it. Until then the journal waits for the next change.
async function replayPending() {
  const state = loadStore();
  if (!state.pending) return;
  if (!(await permissions.whenLoaded())) return;
  const { origin } = state.pending;
  const { record, operations } = withoutUnavailableIdentity(
    origin,
    state.pending.record,
    state.pending.operations
  );
  for (const operation of operations) await applyProjectionValue(origin, operation.projection, operation.enabled);
  if (record) state.records[origin] = record;
  else delete state.records[origin];
  delete state.pending;
  saveStore();
}

function recoverPending() {
  return inOrder(replayPending);
}

async function pruneRecord(origin) {
  const state = loadStore();
  const record = state.records[origin];
  if (!record) return;
  const operations = removeOwners(record, CAPABILITY_KEYS);
  await runTransaction(origin, null, operations);
}

function detachManaged(origin, projection) {
  const key = normalizeOrigin(origin);
  if (projection === 'connection') return disconnect(key);
  return inOrder(async () => {
    await replayPending();
    const state = loadStore();
    const record = state.records[key];
    if (!record) return;
    record.detached ||= {};
    record.detached[projection] = true;
    if (record.managed) delete record.managed[projection];
    record.revision = (record.revision || 0) + 1;
    await runTransaction(key, record, []);
  });
}

// A store's report of a user's change, which doesn't wait for it.
function detachManagedLater(origin, projection) {
  detachManaged(origin, projection).catch((err) => {
    console.error('[PermissionManifests] Could not detach a managed permission:', err);
  });
}

// `firstContact` is deliberately not compared: the first check of a fresh
// origin persists its observation, so a sibling tab checking a moment later
// sees a record and computes `false`. The outstanding token's value is the
// truthful one — the record it sees exists only because of that check — and
// keeping it is what still drops the observation on a denial.
function sameConsent(left, right) {
  return left.origin === right.origin
    && left.fingerprint === right.fingerprint
    && left.baseRevision === right.baseRevision
    && left.changed.length === right.changed.length
    && left.changed.every((capability, index) => capability === right.changed[index]);
}

/**
 * Two tabs of the same app check concurrently, see identical state, and would
 * otherwise each mint their own token off the same baseRevision. The user then
 * answers two identical sheets, and the second decision fails the revision
 * guard because the first one bumped the revision. One outstanding consent per
 * (origin, manifest, state) instead: the second decide() replays the recorded
 * result, and the renderer coalesces the duplicate sheet on the shared token.
 */
function outstandingToken(candidate) {
  const now = Date.now();
  let match = null;
  for (const [token, pending] of tokens) {
    if (pending.expiresAt < now) {
      tokens.delete(token);
      continue;
    }
    if (!match && sameConsent(pending, candidate)) match = token;
  }
  return match;
}

function buildConsentModel(origin, record, manifest, changed, removed) {
  return {
    origin,
    name: manifest.name,
    description: manifest.description,
    changed: changed.map((key) => ({ key, ...CAPABILITY_META[key], why: manifest.capabilities[key].why })),
    removed: removed.map((key) => ({ key, label: CAPABILITY_META[key].label })),
    createsIdentity: changed.some((key) => ['feeds', 'signing'].includes(key)) && !feeds.hasIdentityMode(origin),
    preservedIdentity: changed.some((key) => ['feeds', 'signing'].includes(key)) && feeds.hasIdentityMode(origin),
    isUpdate: !!record,
  };
}

/**
 * `deps.owner` says whose consent this is: `page` (main's own, for a page's
 * request: `checkPageManifest`), or none (in-process callers that decide
 * themselves, tests).
 */
async function checkManifest({ origin, committedUrl, eager = false }, deps = {}) {
  const forPage = deps.owner === 'page';
  await recoverPending();
  const key = normalizeOrigin(origin);
  const state = loadStore();
  const existing = state.records[key];
  const firstContact = !existing && !permissions.getPermission(key);
  if (!existing && !eager) return { kind: 'legacy' };

  const backoff = unresolvedBackoff.get(key);
  if (backoff && Date.now() < backoff.retryAt) {
    return existing
      ? { kind: 'unresolved', retryAt: backoff.retryAt }
      : { kind: 'legacy', reason: 'unresolved-backoff', retryAt: backoff.retryAt };
  }

  const found = await discover(committedUrl, deps.fetchManifest, deps.fetchContext);
  if (found.status === 'unresolved') {
    const failures = (backoff?.failures || 0) + 1;
    const delay = UNRESOLVED_BACKOFF_MS[Math.min(failures - 1, UNRESOLVED_BACKOFF_MS.length - 1)];
    const retryAt = Date.now() + delay;
    unresolvedBackoff.set(key, { failures, retryAt });
    return existing ? { kind: 'unresolved', retryAt } : { kind: 'legacy', reason: 'unresolved', retryAt };
  }
  unresolvedBackoff.delete(key);
  // Defense-in-depth: bail before any prune if the origin and committedUrl
  // don't agree, so origin A's record can never be pruned on origin B's
  // manifest state. (Unreachable from today's renderer — both derive from the
  // same displayUrl — but cheap to enforce here.)
  if (normalizeOrigin(committedUrl) !== key) return { kind: 'legacy' };
  if (found.status !== 'found') {
    if (existing) await inOrder(() => pruneRecord(key));
    return { kind: 'legacy', pruned: !!existing, reason: found.status };
  }

  const manifest = found.manifest;
  const nextKeys = Object.keys(manifest.capabilities);
  const acknowledged = existing?.acknowledged || {};
  const removed = Object.keys(acknowledged).filter((capability) => !nextKeys.includes(capability));
  const additions = nextKeys.filter((capability) => !acknowledged[capability]);

  const record = structuredClone(existing || { managed: {}, acknowledged: {} });
  const removalOperations = removeOwners(record, removed);
  for (const capability of removed) delete record.acknowledged[capability];
  record.observed = { fingerprint: found.fingerprint, rawHash: found.rawHash, capabilities: manifest.capabilities, checkedAt: Date.now() };
  record.app = { name: manifest.name, description: manifest.description };
  const satisfied = additions.filter((capability) => (
    PROJECTIONS[capability].every((projection) => currentProjectionValue(key, projection))
  ));
  for (const capability of satisfied) {
    record.acknowledged[capability] = {
      decision: 'individual',
      source: 'existing-grant',
      decidedAt: Date.now(),
    };
  }
  const changed = additions.filter((capability) => !satisfied.includes(capability));
  record.revision = existing?.revision || 0;
  if (removalOperations.length > 0 || removed.length > 0 || satisfied.length > 0) {
    record.revision += 1;
    await inOrder(() => runTransaction(key, record, removalOperations));
  }
  else {
    // `state` was read before the discover() await. `saveStore()` serializes
    // whatever `storeCache` is *now* — a concurrent operation on another
    // origin that failed its save meanwhile has nulled it — so re-read the
    // store and mutate that, exactly as `runTransaction` does.
    await inOrder(() => {
      const current = loadStore();
      current.records[key] = record;
      saveStore();
    });
  }

  if (changed.length === 0) return { kind: 'ready' };
  const pending = {
    origin: key,
    manifest,
    fingerprint: found.fingerprint,
    // The bytes this sheet's wording came from. `record.observed.rawHash` can
    // move under an outstanding token (a wording-only redeploy re-checked by
    // another tab updates it without bumping the revision), so the receipt
    // must attest this hash, not the latest one.
    rawHash: found.rawHash,
    baseRevision: record.revision,
    firstContact,
    changed,
    expiresAt: Date.now() + TOKEN_TTL_MS,
  };
  if (forPage) {
    // A page's consent is its request's own: never coalesced. The pool is
    // swept and bounded first: the oldest waiting consent goes past the
    // bound.
    sweepPageTokens();
    while (pageTokens.size >= MAX_PAGE_TOKENS) pageTokens.delete(pageTokens.keys().next().value);
    const token = crypto.randomBytes(24).toString('base64url');
    pageTokens.set(token, pending);
    return { kind: 'consent', token, model: buildConsentModel(key, existing, manifest, changed, removed) };
  }
  let token = outstandingToken(pending);
  if (!token) {
    token = crypto.randomBytes(24).toString('base64url');
    tokens.set(token, pending);
  } else {
    // A fresh tab just coalesced onto this consent — extend the window so the
    // shared token doesn't expire on the earliest requester's clock (a sheet
    // reused 4.5 min into a 5 min TTL would otherwise die 30 s later).
    tokens.get(token).expiresAt = pending.expiresAt;
  }
  return { kind: 'consent', token, model: buildConsentModel(key, existing, manifest, changed, removed) };
}

/**
 * Decide a consent. By default from the in-process callers' shared pool,
 * which replays a decided token's result. A page's (`owner: 'page'`, from
 * `decidePageManifest` only) comes from main's own pool, once.
 */
function decideManifest(token, outcome, options = {}) {
  return inOrder(async () => {
    await replayPending();
    return decideInOrder(token, outcome, options);
  });
}

async function decideInOrder(token, outcome, { owner = null } = {}) {
  const forPage = owner === 'page';
  const pool = forPage ? pageTokens : tokens;
  if (forPage) sweepPageTokens();
  if (!forPage && completedTokens.has(token)) return completedTokens.get(token);
  const pending = pool.get(token);
  if (!pending || pending.expiresAt < Date.now()) {
    pool.delete(token);
    throw new Error('Manifest consent expired');
  }
  if (!['allow', 'individual', 'deny'].includes(outcome)) throw new Error('Invalid manifest decision');

  const state = loadStore();
  if (state.records[pending.origin]?.observed?.fingerprint !== pending.fingerprint) {
    pool.delete(token);
    throw new Error('Manifest consent is stale');
  }
  if ((state.records[pending.origin]?.revision || 0) !== pending.baseRevision) {
    pool.delete(token);
    throw new Error('Manifest consent is stale');
  }
  const record = structuredClone(state.records[pending.origin] || { managed: {}, acknowledged: {} });
  const operations = [];
  if (outcome !== 'deny') {
    if (outcome === 'individual') {
      record.detached ||= {};
      record.detached.connection = true;
      delete record.managed?.connection;
      // Journaled like every other mutation in this flow rather than applied
      // ahead of `runTransaction`: a crash between the grant and the journal
      // would otherwise leave the origin connected with no record, receipt or
      // acknowledgement, and nothing for `recoverPending` to replay.
      if (!permissions.getPermission(pending.origin)) {
        operations.push({ projection: 'connection', enabled: true });
      }
    }
    // A stored ethereum-wallet identity (#89) can't take a feed grant: a
    // manifest asking for feeds or signing is refused with the mode's own
    // error, before anything is journaled or applied. The identity is
    // kept, and the user has to switch it explicitly.
    if (
      outcome === 'allow' &&
      pending.changed.some((capability) => ['feeds', 'signing'].includes(capability))
    ) {
      feeds.assertFeedGrantable(pending.origin);
    }
    for (const capability of pending.changed) {
      record.acknowledged[capability] = {
        decision: outcome === 'allow' ? 'managed' : 'individual',
        source: 'sheet',
        whyShown: pending.manifest.capabilities[capability].why,
        decidedAt: Date.now(),
      };
      if (outcome === 'allow') operations.push(...addManagedCapability(pending.origin, record, capability));
      else operations.push(...removeOwners(record, [capability]));
    }
    record.receipts ||= [];
    record.receipts.push({
      decidedAt: Date.now(),
      outcome: outcome === 'allow' ? 'managed' : 'individual',
      originShown: pending.origin,
      manifestNameShown: pending.manifest.name,
      manifestDescriptionShown: pending.manifest.description,
      rows: pending.changed.map((capability) => ({
        capability,
        browserLabelVersion: 1,
        whyShown: pending.manifest.capabilities[capability].why,
      })),
      rawHash: pending.rawHash,
    });
    record.receipts = record.receipts.slice(-MAX_RECEIPTS);
    record.revision = pending.baseRevision + 1;
    await runTransaction(pending.origin, record, operations);
  } else if (pending.firstContact) {
    await runTransaction(pending.origin, null, []);
  }
  const result = { allowed: outcome !== 'deny', mode: outcome };
  pool.delete(token);
  if (!forPage) {
    completedTokens.set(token, result);
    if (completedTokens.size > 100) completedTokens.delete(completedTokens.keys().next().value);
  }
  return result;
}

function useIndividual(origin, capability) {
  return inOrder(async () => {
    await replayPending();
    return useIndividualInOrder(origin, capability);
  });
}

async function useIndividualInOrder(origin, capability) {
  if (!CAPABILITY_KEYS.includes(capability)) throw new Error('Unknown capability');
  const key = normalizeOrigin(origin);
  const record = structuredClone(loadStore().records[key] || null);
  if (!record?.acknowledged?.[capability]) return false;
  record.detached ||= {};
  record.detached.connection = true;
  delete record.managed?.connection;
  const operations = removeOwners(record, [capability]);
  record.acknowledged[capability] = {
    ...record.acknowledged[capability],
    decision: 'individual',
    decidedAt: Date.now(),
  };
  record.revision = (record.revision || 0) + 1;
  await runTransaction(key, record, operations);
  return true;
}

function disconnect(origin) {
  const key = normalizeOrigin(origin);
  return inOrder(async () => {
    await replayPending();
    await runTransaction(key, null, [
      { projection: 'feedGrant', enabled: false },
      { projection: 'connection', enabled: false },
    ]);
    return true;
  });
}

async function getRecord(origin) {
  await recoverPending();
  return loadStore().records[normalizeOrigin(origin)] || null;
}

/**
 * The manifest check for a page's request through main (freedom-core design
 * 0011, PRQ-7b): for the requester's attested key and its own committed URL,
 * fetched on the guest's own session, under the key's lock. Nothing here is
 * the chrome's: main names the site and the URL. A consent answer's token
 * stays in main, which shows the sheet as its own prompt
 * (`swarm.manifest`) and decides it (`decidePageManifest`).
 *
 * @param {{ key: string, url: string, guest: object, eager?: boolean }} request
 * @returns {Promise<{ kind: string, token?: string, model?: object }>}
 */
function checkPageManifest({ key, url, guest, eager = false }) {
  const fetchContext = manifestFetchContext(guest);
  if (!fetchContext) return Promise.resolve({ kind: 'unresolved' });
  return withOriginLock(key, () => (
    stillAsking(guest, fetchContext)
      ? checkManifest({ origin: key, committedUrl: url, eager }, { fetchContext, owner: 'page' })
      : { kind: 'unresolved' }
  ));
}

/**
 * Decide a consent main showed for a page (PRQ-7b), under the key's lock:
 * inside it, `recheck()` checks the name again, and `holds()`, the document
 * still holding its key, runs in the same run as the decision's grant
 * writes. Resolves `{ refused: true }` with nothing written, or the
 * decision.
 */
function decidePageManifest(key, token, outcome, guard) {
  return withOriginLock(key, () => decidePageConsent(key, token, outcome, guard));
}

/**
 * `decidePageManifest` inside the key's lock, for a caller that already
 * orders the site's changes itself: the simulated core
 * (simulated-swarm-stores-core.js), under its own lock, since main holds
 * this one while it waits for the core's decide.
 */
async function decidePageConsent(key, token, outcome, { recheck, holds }) {
  sweepPageTokens();
  // Only a page consent main issued for this very key.
  if (pageTokens.get(token)?.origin !== normalizeOrigin(key)) throw new Error('Manifest consent expired');
  // A refused decision spends the consent too: its request answers
  // keyless, and nothing decides it after.
  if (!(await recheck()) || !holds()) {
    pageTokens.delete(token);
    return { refused: true };
  }
  return decideManifest(token, outcome, { owner: 'page' });
}

function registerPermissionManifestIpc() {
  recoverPending().catch((err) => {
    console.error('[PermissionManifests] Could not finish an interrupted change:', err);
  });
  // Both stores that hold manifest-projected state report user mutations, so
  // a grant the user changes by hand (revoking feed access, switching the
  // publisher identity) drops manifest ownership instead of leaving a record
  // that claims it — and can re-assert it on the next projection.
  permissions.onManifestMutation(detachManagedLater);
  feeds.onManifestMutation(detachManagedLater);
  // No check or decide for the chrome (freedom-core design 0011, PRQ-7d):
  // main checks a page's manifest itself, for the document's own key and
  // URL, and decides the consent on its own prompt (checkPageManifest,
  // decidePageManifest). The chrome reads a site's record, and narrows it.
  ipcMain.handle(IPC.SWARM_MANIFEST_GET, (_event, origin) => (
    withOriginLock(origin, () => getRecord(origin))
  ));
  ipcMain.handle(IPC.SWARM_MANIFEST_USE_INDIVIDUAL, (_event, { origin, capability }) => (
    withOriginLock(origin, () => useIndividual(origin, capability))
  ));
  ipcMain.handle(IPC.SWARM_MANIFEST_DISCONNECT, (_event, origin) => (
    withOriginLock(origin, () => disconnect(origin))
  ));
  console.log('[PermissionManifests] IPC handlers registered');
}

function _resetForTests() {
  changes = Promise.resolve();
  storeCache = null;
  storeLoadedFromBackup = false;
  tokens.clear();
  completedTokens.clear();
  pageTokens.clear();
  unresolvedBackoff.clear();
  faultInjector = null;
}

function _setFaultInjectorForTests(injector) {
  faultInjector = injector;
}

module.exports = {
  BODY_IDLE_TIMEOUT_MS,
  validateManifest,
  discover,
  checkManifest,
  decideManifest,
  checkPageManifest,
  decidePageManifest,
  decidePageConsent,
  releasePageManifest,
  MAX_PAGE_TOKENS,
  _pageTokenCountForTests: () => pageTokens.size,
  detachManaged,
  disconnect,
  getRecord,
  useIndividual,
  registerPermissionManifestIpc,
  _resetForTests,
  _setFaultInjectorForTests,
};

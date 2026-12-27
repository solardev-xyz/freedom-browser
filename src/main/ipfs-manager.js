const log = require('./logger');
const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const IPC = require('../shared/ipc-channels');
const { getIpfsDataDir } = require('./profile-paths');
const { getActiveProfile } = require('./profile-resolver');
const {
  MODE,
  updateService,
  setStatusMessage,
  setErrorState,
  clearErrorState,
  clearService,
} = require('./service-registry');
const { FreedomIpfsNativeNode } = require('./ipfs/freedom-ipfs-native-node');
const { describeGlibcTooOld } = require('./ipfs/freedom-ipfs-native-binding');
const {
  IPFS_GATEWAY_PROBE_PATH,
  isIpfsGatewayProbeResponse,
} = require('./ipfs/ipfs-gateway-probe');
// Every dial of the configured gateway goes through this one transport, so a
// remote endpoint follows the session's proxy policy (the Tor proxy) instead of
// undici's own socket stack, which never sees it. See ipfs/gateway-transport.js.
const { gatewayFetch, isLoopbackHostname, isOnionHostname } = require('./ipfs/gateway-transport');
const { stripPageStateHeaders } = require('./lib/gateway-response-headers');
const { redactForLog, errorCodeForLog } = require('./private/private-log-context');
const { rewriteGatewayLocation } = require('./lib/gateway-location');
const { normalizeHttpEndpoint } = require('../shared/http-endpoint');

const STATUS = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ERROR: 'error',
};

let currentState = STATUS.STOPPED;
let lastError = null;
let activeNode = null;
let healthCheckInterval = null;

// "IPFS off" serves what is already stored (#30). While the managed node is
// stopped, an `ipfs://` request starts this second node on the same data dir
// in the add-on's offline routing mode: it answers from the local store and
// from IPNS/DNSLink records saved earlier, and opens no network connection.
// It starts on the first request, not when IPFS is switched off, so a profile
// that never opens IPFS content while off never opens the store. Every
// start/stop goes through enqueueOp, so it and the managed node never hold
// the data dir at the same time. Not for a profile with IPFS disabled (that
// means no IPFS at all) or on an external gateway (Freedom's store isn't the
// one in use there).
let cacheNode = null;
// When a cache-only start last failed (performance.now(), null if it hasn't),
// so a page full of subresources doesn't retry the add-on once per request.
// Monotonic: a wall clock stepped back would stretch the back-off to hours.
let cacheNodeFailedAt = null;
const CACHE_NODE_RETRY_MS = 10_000;
// Closed by the final stop at quit: a request still waiting on its name
// lookup when the windows went away must not reopen the store afterwards.
let cacheAdmissionClosed = false;
// Set on the cache-only node's responses for ipfs-protocol.js, which turns a
// miss on a page load into a page that says why, and strips the header.
// Its value is CACHE_UNAVAILABLE when no cache-only node could answer at all.
const CACHE_ONLY_HEADER = 'x-freedom-ipfs-cache-only';
const CACHE_UNAVAILABLE = 'unavailable';

// Which backend is currently serving `ipfs://` / `ipns://`. BUNDLED is the
// in-process freedom-ipfs native node; EXTERNAL routes gateway requests to a
// user-provided HTTP gateway (e.g. a local Kubo / IPFS Desktop on :8080). The
// external path is the escape hatch when the native addon cannot load
let currentMode = MODE.BUNDLED;
let externalGatewayUrl = null;

// The explicit "configured but not serving" state of external mode (#356): the
// profile names an external gateway, a start dialled it and it did not answer
// (or the profile names no endpoint at all), so nothing is being served — but
// the manager stays responsible for that endpoint and keeps the same 5s health
// probe armed against it, so the node recovers by itself when the gateway comes
// up. `null` means "not in that state"; `{ url }` carries the endpoint the
// failed start dialled, or `null` when none is configured (nothing to probe, so
// no retry is armed — only a config change can resolve that one).
//
// Deliberately NOT recorded in `currentMode`/`externalGatewayUrl`: those two
// mean "this backend / this endpoint is serving `ipfs://` right now" — the same
// split the registry draws between `gateway` and `externalGateway` (see
// publishExternalIpfsMode) — and `serveExternalGatewayRequest` and
// `getNativeDiagnostics` read them. A node that never came up must not describe
// itself through either.
let externalStandby = null;

// Bumped on every external-state transition (activate / standby / teardown) so
// a probe still in flight can tell its verdict is about a state that has since
// been replaced — including a replacement that happens to name the same
// endpoint (stop → start onto the same gateway), which the endpoint comparison
// alone cannot see.
let externalStateGeneration = 0;

// `active_native_handles` is the count of in-flight requests (registered at start,
// released when the response stream ends/cancels/errors) and `bytes_read` is the
// running total of bytes actually streamed through, counted as they pass, not from
// Content-Length
let externalActiveRequests = 0;
let externalBytesServed = 0;

// Detected from the node's RPC API when reachable.
// Null until detected / when the gateway exposes no recognizable RPC.
let externalGatewayVersion = null;

// Serializes start/stop transitions. The renderer's optimistic toggle awaits
// start()/stop() and treats the resolved status as the *settled* backend state
// (see reconcileIpfsToggle in renderer/lib/ipfs-ui.js). To honor that contract
// even when the user flips the switch mid-transition, every transition runs to
// completion before the next begins — a start requested during a stop waits for
// the stop, then runs, and only then does its promise resolve.
let opChain = Promise.resolve();

function enqueueOp(op) {
  const result = opChain.then(op, op);
  // A failing op must not poison the chain for the next transition.
  opChain = result.catch(() => {});
  return result;
}

function defaultNativeDiagnostics() {
  return {
    progress: '{"active":[],"events":[]}',
    nativeGatewayStats: '{}',
    nativeVersion: null,
    nativeBuildInfo: null,
  };
}

function readNativeVersion(node) {
  try {
    const version = node?.version;
    return typeof version === 'string' && version.length > 0 ? version : null;
  } catch (err) {
    log.warn('[IPFS] Failed to read native version:', err.message);
    return null;
  }
}

function readNativeBuildInfoJson(node) {
  if (!node || typeof node.buildInfoJson !== 'function') return null;
  try {
    const buildInfo = node.buildInfoJson();
    return typeof buildInfo === 'string' && buildInfo.length > 0 ? buildInfo : null;
  } catch (err) {
    log.warn('[IPFS] Failed to read native build info:', err.message);
    return null;
  }
}

function nativeNodeLabel(node) {
  const version = readNativeVersion(node);
  return version ? `freedom-ipfs ${version}` : 'freedom-ipfs';
}

function getIpfsDataPath() {
  const dataDir = path.join(getIpfsDataDir(), 'freedom-ipfs');
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function getProfileIpfsConfig() {
  return getActiveProfile()?.metadata?.nodes?.ipfs || null;
}

function isDisabledIpfsConfig(config = getProfileIpfsConfig()) {
  return config?.mode === 'disabled';
}

function isExternalIpfsConfig(config = getProfileIpfsConfig()) {
  return config?.mode === 'external';
}

// Whether "IPFS off" can still serve saved content for this profile: the
// managed (bundled) backend, with an add-on that loads.
function canServeFromCache(config = getProfileIpfsConfig()) {
  return !isDisabledIpfsConfig(config) && !isExternalIpfsConfig(config) && checkBinary();
}

// Accept a bare host:port or a full URL and return a canonical http(s) origin
// with no trailing slash, or null when the value is unusable. This is the same
// normalizer the profile IPC boundary validates the stored value with, so what
// Settings accepts is exactly what gets dialled here.
function normalizeExternalGatewayUrl(rawUrl) {
  return normalizeHttpEndpoint(rawUrl);
}

function getEndpointLabel(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

// A stock Kubo serves `localhost` as a *subdomain* gateway: `/ipfs/<cid>` on
// `Host: localhost:<port>` answers 301 to `http://<cid>.ipfs.localhost:<port>/`
// with no `X-Ipfs-*` headers, while the identical node answers the same path
// with a 200 + `X-Ipfs-Path` on `127.0.0.1` (measured against a default-config
// Kubo 0.42.0 on 2026-09-14; also pinned by
// `__tests__/integration/ipfs-subdomain-gateway.test.js`). The probe never
// follows a redirect (see probeExternalGateway), so a working default Kubo
// typed in as `localhost:8080` reads as unreachable with nothing pointing at
// the one-word cause. Say it in the status the nodes menu shows.
const LOCALHOST_GATEWAY_HINT = ' — for Kubo, use 127.0.0.1 instead of localhost';

// A `.onion` gateway is only reachable while Tor's onion routing is on: the
// transport refuses to dial one the session would send DIRECT, rather than
// handing the name to the system resolver (see ipfs/gateway-transport.js). At
// launch that is the normal state for the first seconds-to-minutes, while Arti
// bootstraps — the retry below picks the gateway up on its own, so say what is
// being waited for instead of leaving "unreachable" unexplained.
const ONION_GATEWAY_HINT = ' — .onion gateways need Tor running';

function unreachableEndpointHint(rawUrl) {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    if (hostname === 'localhost') return LOCALHOST_GATEWAY_HINT;
    if (isOnionHostname(hostname)) return ONION_GATEWAY_HINT;
    return '';
  } catch {
    return '';
  }
}

// `isLoopbackHostname` lives in ipfs/gateway-transport.js: the same literal
// loopback test decides which transport dials the gateway and whether the
// unsolicited `:5001` RPC POST below is allowed, and the two must not drift.

// The user configures only the gateway (e.g. :8080), but Kubo's RPC API answers
// on the same host: POST /api/v0/version with the running version, and
// /api/v0/swarm/peers + /api/v0/stats/bw with the numbers the nodes menu shows
// for an external node (#417). We derive the host from the configured gateway
// URL and try the RPC there. Any failure just yields null and the UI falls back
// to showing the gateway endpoint / `Unknown`, so this only ever adds information.
function kuboRpcUrl(gatewayUrl, rpcPath) {
  try {
    const parsed = new URL(gatewayUrl);
    // ASSUMPTION: the RPC API is on port 5001 on the same host as the gateway.
    // This is Kubo's conventional default and it is NOT user-configured.
    // If a deployment moves the RPC port, detection simply fails.
    //
    // Only attempted for a loopback gateway. The user configures a gateway, not
    // an RPC API, so on any other host `:5001` belongs to whoever is listening
    // there — a LAN box, or a remote `https://gw.example.com:5001` — and Kubo's
    // own `:5001` is its *admin* RPC. Freedom must not send an unsolicited POST
    // to an address the user never named; remote gateways simply fall back to
    // showing the endpoint instead of a detected version and node stats.
    if (!isLoopbackHostname(parsed.hostname)) return null;
    return `${parsed.protocol}//${parsed.hostname}:5001${rpcPath}`;
  } catch {
    return null;
  }
}

// POST one Kubo RPC call and parse its JSON body; null on any failure.
async function kuboRpcJson(gatewayUrl, rpcPath, { timeoutMs = 2000 } = {}) {
  const url = kuboRpcUrl(gatewayUrl, rpcPath);
  if (!url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await gatewayFetch(url, { method: 'POST', signal: controller.signal });
    if (!res.ok) {
      // Nothing reads an error body: cancel it so the request is closed now
      // rather than left paused behind an unread stream.
      res.body?.cancel?.().catch(() => {});
      return null;
    }
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function detectExternalGatewayVersion(gatewayUrl, options) {
  const data = await kuboRpcJson(gatewayUrl, '/api/v0/version', options);
  const version = typeof data?.Version === 'string' ? data.Version.trim() : '';
  return version ? `Kubo ${version}` : null;
}

const finiteOrNull = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

// Live numbers for an external Kubo node: connected peer count and current
// bandwidth rates (bytes/s). Kubo answers `{"Peers": null}` when it has no
// peers, which is a real 0, not a missing value. Null when neither call
// answered (no RPC reachable — e.g. a remote gateway, see kuboRpcUrl).
async function fetchExternalNodeStats(gatewayUrl, options) {
  const [peers, bandwidth] = await Promise.all([
    kuboRpcJson(gatewayUrl, '/api/v0/swarm/peers', options),
    kuboRpcJson(gatewayUrl, '/api/v0/stats/bw', options),
  ]);
  if (!peers && !bandwidth) return null;
  let peerCount = null;
  if (peers) {
    if (Array.isArray(peers.Peers)) peerCount = peers.Peers.length;
    else if (peers.Peers === null) peerCount = 0;
  }
  const stats = {
    peers: peerCount,
    rateIn: finiteOrNull(bandwidth?.RateIn),
    rateOut: finiteOrNull(bandwidth?.RateOut),
  };
  // Something answered on :5001 but not in Kubo's shape: no stats either.
  if (Object.values(stats).every((value) => value === null)) return null;
  return stats;
}

// Back-off after a stats read that learned nothing (RPC down, filtered, or not
// Kubo). The menu polls every second while open; without this a loopback
// gateway whose :5001 is something else — or nothing — would get two POSTs a
// second for as long as the menu stays open. Doubles per consecutive miss, up
// to a minute; any answer resets it, and a new activation starts clean.
const EXTERNAL_NODE_STATS_BACKOFF_BASE_MS = 5_000;
const EXTERNAL_NODE_STATS_BACKOFF_MAX_MS = 60_000;
let externalNodeStatsBackoff = null; // { generation, failures, retryAt }

function externalNodeStatsBackingOff(generation) {
  return (
    externalNodeStatsBackoff?.generation === generation &&
    Date.now() < externalNodeStatsBackoff.retryAt
  );
}

function recordExternalNodeStatsResult(generation, stats) {
  // A read from a previous activation says nothing about the current node.
  if (generation !== externalStateGeneration) return;
  if (stats) {
    if (externalNodeStatsBackoff?.generation === generation) externalNodeStatsBackoff = null;
    return;
  }
  const failures =
    externalNodeStatsBackoff?.generation === generation ? externalNodeStatsBackoff.failures + 1 : 1;
  const delay = Math.min(
    EXTERNAL_NODE_STATS_BACKOFF_BASE_MS * 2 ** (failures - 1),
    EXTERNAL_NODE_STATS_BACKOFF_MAX_MS
  );
  externalNodeStatsBackoff = { generation, failures, retryAt: Date.now() + delay };
}

// One in-flight stats read per external activation. The nodes menu polls every
// second while the RPC may take up to its 2s timeout, so polls share the read
// instead of stacking. Keyed by the activation generation (not the endpoint):
// a stop and restart onto the same endpoint must not hand the new activation a
// read started for the old one — the same blind spot the version detect guards.
let externalNodeStatsRead = null;

async function getExternalNodeStats() {
  if (currentMode !== MODE.EXTERNAL || !externalGatewayUrl) return null;
  const generation = externalStateGeneration;
  if (!externalNodeStatsRead || externalNodeStatsRead.generation !== generation) {
    if (externalNodeStatsBackingOff(generation)) return null;
    const read = {
      generation,
      promise: fetchExternalNodeStats(externalGatewayUrl).then((stats) => {
        if (externalNodeStatsRead === read) externalNodeStatsRead = null;
        recordExternalNodeStatsResult(generation, stats);
        return stats;
      }),
    };
    externalNodeStatsRead = read;
  }
  const stats = await externalNodeStatsRead.promise;
  // Landed after the external state moved on: it describes a node that is no
  // longer the one being shown.
  if (externalStateGeneration !== generation || currentMode !== MODE.EXTERNAL) return null;
  return stats;
}

// Probe an external IPFS gateway by requesting the empty-file CID `bafkqaaa`,
// which every gateway resolves locally. Only an IPFS-specific answer counts (an
// `X-Ipfs-*` header, or the exactly-empty 200 body that CID must produce) — a
// plain 200 would also come from the dev server that is far more likely to be
// listening on :8080. Redirects are not followed, so a gateway answering with a
// 3xx (e.g. Kubo's subdomain redirect) reads as unreachable rather than sending
// this probe somewhere else. Uses the same fetch stack that serves real gateway
// requests, so the health probe can't disagree with a working request path.
async function probeExternalGateway(gatewayUrl, { timeoutMs = 2000 } = {}) {
  if (!gatewayUrl) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await gatewayFetch(`${gatewayUrl}${IPFS_GATEWAY_PROBE_PATH}`, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'manual',
    });
    const bodyBytes = await probeBodyBytes(res);
    return isIpfsGatewayProbeResponse({ status: res.status, headers: res.headers, bodyBytes });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Read just enough of the probe body to tell "empty" from "not empty", then
// release the socket. A gateway's answer for `bafkqaaa` is zero bytes; anything
// else is some other server and there is no reason to buffer its page.
async function probeBodyBytes(res) {
  const reader = res.body?.getReader?.();
  if (!reader) return 0;
  try {
    // Skip zero-length chunks: only "the stream ended without bytes" is empty.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return 0;
      if (value?.byteLength) return value.byteLength;
    }
  } catch {
    // A body that failed mid-read proves nothing; null never reads as empty.
    return null;
  } finally {
    reader.cancel?.().catch(() => {});
  }
}

function updateState(newState, error = null) {
  currentState = newState;
  lastError = error;
  const windows = require('electron').BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(IPC.IPFS_STATUS_UPDATE, { status: currentState, error: lastError });
  }
}

function checkHealth() {
  if (!activeNode || currentState !== STATUS.RUNNING) return false;
  if (typeof activeNode.isHealthy === 'function' && !activeNode.isHealthy()) return false;
  try {
    activeNode.nativeGatewayStatsJson();
    return true;
  } catch (err) {
    log.warn('[IPFS] Native health check failed:', err.message);
    return false;
  }
}

function getStatus() {
  return { status: currentState, error: lastError };
}

function stopHealthCheck() {
  if (!healthCheckInterval) return;
  clearInterval(healthCheckInterval);
  healthCheckInterval = null;
}

// Is this manager on the external backend at all — serving it (RUNNING, or the
// soft ERROR a running node drops into when the gateway stops answering) or
// standing by for it (a start that never reached it)?
function isOnExternalBackend() {
  return currentMode === MODE.EXTERNAL || externalStandby !== null;
}

// The single external endpoint this manager is currently responsible for: the
// one being served, or the one a standby retry is armed against. Null when
// neither applies. The health probe and the profile-sync guard both key on it,
// so the two states cannot drift apart.
function externalProbeTarget() {
  if (currentMode === MODE.EXTERNAL) return externalGatewayUrl;
  return externalStandby ? externalStandby.url : null;
}

// Leave the external backend entirely: drop the serving bookkeeping, the
// standby endpoint, and the retry probe armed for either. Every path that stops
// being responsible for the configured gateway goes through here, so no probe
// can outlive the endpoint it was armed for.
function clearExternalGatewayState() {
  stopHealthCheck();
  externalStandby = null;
  externalStateGeneration += 1;
  currentMode = MODE.BUNDLED;
  externalGatewayUrl = null;
  externalGatewayVersion = null;
}

function handleNativeNodeFailure(reason, node = activeNode) {
  if (node && activeNode && node !== activeNode) return;
  if (![STATUS.STARTING, STATUS.RUNNING].includes(currentState)) return;

  const message = reason || 'Native node unavailable';
  const failedNode = activeNode;
  activeNode = null;
  stopHealthCheck();
  clearService('ipfs');
  setStatusMessage('ipfs', 'Node unavailable');
  setErrorState('ipfs', 'Node unavailable. Restart IPFS from the nodes menu.');
  updateState(STATUS.ERROR, message);

  if (failedNode) {
    failedNode.stop().catch((err) => {
      log.warn('[IPFS] Error while cleaning up failed freedom-ipfs native node:', err.message);
    });
  }
}

function startHealthCheck() {
  if (healthCheckInterval) clearInterval(healthCheckInterval);
  healthCheckInterval = setInterval(async () => {
    if (isOnExternalBackend()) {
      // Soft health: an external gateway (e.g. Kubo) may briefly stop answering
      // while busy, so surface the outage without tearing down external mode and
      // recover automatically when it responds again. The same probe drives the
      // standby state (#356), where the gateway was already down at start: there
      // is nothing to tear down, only the endpoint to keep trying.
      const probedGeneration = externalStateGeneration;
      const probedUrl = externalProbeTarget();
      const wasServing = currentMode === MODE.EXTERNAL;
      const isHealthy = await probeExternalGateway(probedUrl);
      // The probe can hang for its full 2s timeout, and the user can stop the
      // node, switch profiles or restart into the native backend meanwhile. A
      // verdict about an endpoint that is no longer the one being served must
      // not be applied: a stale `false` landing on a healthy native node would
      // set an ERROR the native health path never clears (every ipfs:// load
      // 503s until the user toggles off/on), and a stale `true` would promote a
      // standby the user has since switched away from. Same guard the version
      // probe applies below, plus the generation so a restart onto the *same*
      // endpoint is still recognized as a different state.
      const isServing = currentMode === MODE.EXTERNAL;
      if (externalStateGeneration !== probedGeneration) return;
      if (externalProbeTarget() !== probedUrl || isServing !== wasServing) return;
      if (!wasServing) {
        // Standby: the gateway that was down at start is answering now. Bring it
        // up through the same activation the start path uses.
        if (isHealthy && currentState === STATUS.ERROR) activateExternalGateway(probedUrl);
        return;
      }
      if (!isHealthy && currentState === STATUS.RUNNING) {
        // Same hint as the failed-start branch in startExternalIpfs(): losing
        // the route mid-session (Tor stopped, Kubo's localhost subdomain
        // redirect) reads exactly like never having had it, so the line that
        // names the cause has to travel with this message too.
        const hint = unreachableEndpointHint(probedUrl);
        updateState(STATUS.ERROR, `External IPFS gateway is unreachable${hint}`);
        setErrorState('ipfs', `External node unreachable${hint}. Retrying…`);
      } else if (isHealthy && currentState === STATUS.ERROR) {
        // A node that was serving and went soft-ERROR only has to go back to
        // RUNNING — the registry still describes it. The other shape of
        // "unreachable" (a start that never committed to serving, e.g. an
        // `.onion` gateway whose Tor route came up minutes after launch) is a
        // standby, and the branch above finished its start through
        // activateExternalGateway().
        clearErrorState('ipfs');
        updateState(STATUS.RUNNING);
      }
      return;
    }

    const isHealthy = checkHealth();
    if (!isHealthy && currentState === STATUS.RUNNING) {
      handleNativeNodeFailure('Native node unavailable');
    }
  }, 5000);
  healthCheckInterval.unref?.();
}

function checkBinary() {
  return FreedomIpfsNativeNode.isAvailable();
}

let glibcTooOldPublished = false;

// A glibc older than the add-on's build (#350) is the one load failure no
// restart fixes. The registry carries it as a fact about this machine (a
// reset between runs keeps it), so the error page can point to an external
// node instead of the Nodes menu. Returns `{ host }` or null.
function publishGlibcTooOld(err = FreedomIpfsNativeNode.loadError()) {
  const glibc = describeGlibcTooOld(err);
  if (glibc) {
    updateService('ipfs', { unavailableReason: 'glibc', hostGlibc: glibc.host });
    glibcTooOldPublished = true;
  }
  return glibc;
}

// The add-on loads after all (a dev rebuilt it mid-session, say).
function clearGlibcTooOld() {
  if (!glibcTooOldPublished) return;
  updateService('ipfs', { unavailableReason: null, hostGlibc: null });
  glibcTooOldPublished = false;
}

// The native add-on can't load: log why (isAvailable() keeps the error to
// itself) and say so in the Nodes menu.
function reportNativeAddonUnavailable() {
  const err = FreedomIpfsNativeNode.loadError();
  const glibc = publishGlibcTooOld(err);
  if (glibc) {
    log.error(
      `[IPFS] freedom-ipfs native addon needs a newer glibc than this system's (${glibc.host || 'unknown'}):`,
      err.message
    );
    updateState(STATUS.ERROR, 'freedom-ipfs native addon needs a newer glibc');
    setStatusMessage('ipfs', 'Needs a newer Linux');
    return;
  }
  if (err) log.error('[IPFS] freedom-ipfs native addon failed to load:', err.message);
  updateState(STATUS.ERROR, 'freedom-ipfs native addon not built');
  setStatusMessage('ipfs', 'Native node unavailable');
}

function startDisabledIpfs() {
  // Reachable from a soft-ERROR external node or from a standby one, both of
  // which still have their health check running (both deliberately keep probing
  // so they can recover). It must not outlive the endpoint it was armed for.
  clearExternalGatewayState();
  currentMode = MODE.DISABLED;
  clearService('ipfs');
  updateService('ipfs', {
    api: null,
    gateway: null,
    mode: MODE.DISABLED,
    backend: 'freedom-ipfs',
  });
  setStatusMessage('ipfs', 'Node disabled for this profile');
  updateState(STATUS.STOPPED);
  log.info('[IPFS] Disabled for active profile');
}

// Publish "this profile is on an external gateway" to the registry. The mode is
// what tells the renderer the backend is one Freedom can control without the
// native addon (see updateIpfsToggleState in renderer/lib/ipfs-ui.js), so it has
// to be published on every external path — including the ones that did not reach
// a running node — or the nodes-menu toggle stays disabled with no way to retry.
//
// `gateway` and `externalGateway` are deliberately not the same thing:
//   - `gateway` means "ipfs:// traffic is being served here right now". Its
//     consumers act on it without asking anything else — `ens-prefetch.js`
//     speculatively GETs `<gateway>/ipfs/<cid>` for every resolved ipfs://
//     contenthash, and the renderer's `state.ipfsBase` sends view-source
//     straight at it. Publishing it while the node is stopped/unreachable means
//     "IPFS off" would not stop IPFS-gateway traffic, and a remote gateway would
//     keep learning names the user resolved but never visited.
//   - `externalGateway` is the *configured* endpoint, for display only.
function publishExternalIpfsMode(gateway, { serving = false } = {}) {
  updateService('ipfs', {
    api: null,
    gateway: serving ? gateway || null : null,
    externalGateway: gateway || null,
    mode: MODE.EXTERNAL,
    backend: 'external-gateway',
    cacheOnly: false,
  });
}

// Enter the standby state: external mode is what the profile asks for, but
// nothing is being served. `url` is the endpoint a start dialled and could not
// reach, or null when the profile names none. The retry probe is armed for the
// former (the gateway can come up on its own) and not for the latter (only a
// config change can resolve it, and that arrives through syncProfileMode).
// Any serving bookkeeping left by an earlier run is dropped first — a soft-ERROR
// external node can be restarted straight into this path.
function enterExternalStandby(url) {
  clearExternalGatewayState();
  externalStandby = { url };
  externalStateGeneration += 1;
  // Publish the profile's external mode before the status update, as every other
  // path does, so the renderer never sees a new status against a stale mode.
  publishExternalIpfsMode(url);
  if (url) startHealthCheck();
}

// The external gateway answered: serve `ipfs://` from it. Shared by the start
// path and by the standby retry, so a gateway that was down at launch comes up
// exactly the way one started against a live gateway does.
function activateExternalGateway(url) {
  externalStandby = null;
  externalStateGeneration += 1;
  const activationGeneration = externalStateGeneration;
  externalGatewayUrl = url;
  currentMode = MODE.EXTERNAL;
  externalActiveRequests = 0;
  externalBytesServed = 0;
  externalGatewayVersion = null;
  clearService('ipfs');
  publishExternalIpfsMode(url, { serving: true });
  clearErrorState('ipfs');
  setStatusMessage('ipfs', `External node: ${getEndpointLabel(url)}`);
  updateState(STATUS.RUNNING);
  startHealthCheck();
  log.info('[IPFS] Connected to external gateway at', url);

  // Identify the gateway in the background. The nodes menu picks
  // it up on its next stats poll. Ignored if the mode/endpoint changed meanwhile
  // — including a stop/start back onto the *same* endpoint, which mode and
  // endpoint alone cannot tell apart, so this carries the generation counter the
  // health probe uses for the identical blind spot.
  detectExternalGatewayVersion(url)
    .then((version) => {
      if (
        version &&
        externalStateGeneration === activationGeneration &&
        currentMode === MODE.EXTERNAL &&
        externalGatewayUrl === url
      ) {
        externalGatewayVersion = version;
        log.info('[IPFS] External gateway identified as', version);
      }
    })
    .catch(() => {});
}

// Route `ipfs://` / `ipns://` gateway requests to a user-provided external HTTP
// gateway instead of the in-process native node. This is what lets IPFS work on
// hosts where the native addon cannot load
async function startExternalIpfs(config) {
  const url = normalizeExternalGatewayUrl(config?.externalGateway);
  if (!url) {
    // Nothing to serve and nothing to probe — but this is an external teardown
    // too, so it owns its state instead of trusting that doSyncIpfsProfileMode
    // already ran one (today it always does; a future caller reaching
    // doStartIpfs from an armed-external state would not). enterExternalStandby
    // drops the serving bookkeeping and disarms a probe left armed for a
    // previously-configured endpoint, which this profile no longer names.
    enterExternalStandby(null);
    updateState(STATUS.ERROR, 'External IPFS gateway is not configured');
    // Drop any "…unreachable. Retrying…" error inherited from the endpoint the
    // profile used to name: nothing is being retried any more. setStatusMessage
    // below also clears it today, but this teardown owns its own state rather
    // than riding on another call's side effect — as the serving path does.
    clearErrorState('ipfs');
    setStatusMessage('ipfs', 'External node not configured');
    return;
  }

  const reachable = await probeExternalGateway(url);
  if (!reachable) {
    // The endpoint is configured but not answering (gateway not started yet,
    // still booting, or — for a `.onion` gateway — its Tor route not up yet:
    // startIpfs() runs at launch within ~1s while Arti's SOCKS bootstrap takes
    // seconds to ~120s, and the transport refuses to dial an onion name the
    // session would send DIRECT). Keep the profile's external mode published so
    // the user can start their gateway and hit the toggle again without
    // relaunching Freedom, and keep the health probe armed against it so they do
    // not have to: the standby state recovers on its own within one interval of
    // the gateway answering, exactly as the running→error path already does
    // (#356) — which is also how an `.onion` gateway finishes its start by
    // itself once Tor's proxy lands.
    enterExternalStandby(url);
    const hint = unreachableEndpointHint(url);
    updateState(STATUS.ERROR, `External IPFS gateway is unreachable${hint}`);
    setStatusMessage('ipfs', `External node unreachable${hint}`);
    // The error state overlays the status message (service-registry), so the
    // hint has to travel with it or an unreachable `localhost`/`.onion`
    // endpoint loses the one line that says why.
    setErrorState('ipfs', `External node unreachable${hint}. Retrying…`);
    return;
  }

  activateExternalGateway(url);
}

function handleCacheNodeFailure(reason, node) {
  if (!node || node !== cacheNode) return;
  log.warn(`[IPFS] Cache-only node failed: ${reason || 'unknown reason'}`);
  cacheNodeFailedAt = performance.now();
  void enqueueOp(() => stopCacheNode(node));
}

// Stops the cache-only node (or the given one, if it is still the current
// one). Called inside enqueueOp ops only.
async function stopCacheNode(node = cacheNode) {
  if (!node || node !== cacheNode) return;
  cacheNode = null;
  try {
    await node.stop();
  } catch (err) {
    log.warn('[IPFS] Error while stopping the cache-only node:', err.message);
  }
}

async function doEnsureCacheNode(signal) {
  if (cacheNode) return cacheNode;
  if (cacheAdmissionClosed || signal?.aborted) return null;
  if (currentState !== STATUS.STOPPED || activeNode) return null;
  if (!canServeFromCache()) return null;
  if (cacheNodeFailedAt !== null && performance.now() - cacheNodeFailedAt < CACHE_NODE_RETRY_MS) {
    return null;
  }

  const node = new FreedomIpfsNativeNode({
    dataDir: getIpfsDataPath(),
    cacheOnly: true,
    onFailure: (reason, failedNode) => handleCacheNodeFailure(reason, failedNode),
  });
  try {
    if (!(await node.start())) {
      cacheNodeFailedAt = performance.now();
      log.warn('[IPFS] Cache-only node failed to start');
      return null;
    }
  } catch (err) {
    cacheNodeFailedAt = performance.now();
    log.warn('[IPFS] Cache-only node failed to start:', err.message);
    return null;
  }
  // A start or a config change queued meanwhile runs after this op, and
  // stops this node first.
  cacheNode = node;
  cacheNodeFailedAt = null;
  log.info('[IPFS] IPFS is off: serving saved content only');
  return node;
}

function ensureCacheNode(signal) {
  if (cacheNode && currentState === STATUS.STOPPED) return Promise.resolve(cacheNode);
  return enqueueOp(() => doEnsureCacheNode(signal));
}

async function serveFromCache({ path: gatewayPath, method, headers, signal }) {
  // A cancelled request (its tab closed) starts nothing.
  if (cacheAdmissionClosed || signal?.aborted) return null;
  const node = await ensureCacheNode(signal);
  if (!node || (typeof node.isHealthy === 'function' && !node.isHealthy())) return null;
  const response = await node.request({ method, path: gatewayPath, headers, signal });
  const marked = new Headers(response.headers);
  marked.set(CACHE_ONLY_HEADER, '1');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: marked,
  });
}

async function doStartIpfs() {
  if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) {
    log.info(`[IPFS] Ignoring start request, current state: ${currentState}`);
    return;
  }

  updateState(STATUS.STARTING);
  // The managed node opens the same data dir: the cache-only one goes first.
  await stopCacheNode();

  const profileConfig = getProfileIpfsConfig();

  if (isDisabledIpfsConfig(profileConfig)) {
    startDisabledIpfs();
    return;
  }

  if (isExternalIpfsConfig(profileConfig)) {
    await startExternalIpfs(profileConfig);
    return;
  }

  // Native (bundled) path from here on. A start requested straight out of an
  // external soft-ERROR or standby state (the profile switched to managed while
  // the node sat unreachable) has to disarm that retry here too, or it keeps
  // probing the old gateway behind a managed node.
  clearExternalGatewayState();

  if (!checkBinary()) {
    reportNativeAddonUnavailable();
    return;
  }
  clearGlibcTooOld();

  const dataDir = getIpfsDataPath();
  const node = new FreedomIpfsNativeNode({
    dataDir,
    onFailure: (reason, failedNode) => handleNativeNodeFailure(reason, failedNode),
  });

  // start() resolves once the addon has opened the cache and bound the gateway
  // on the libuv thread pool; the main thread keeps serving the UI meanwhile
  // (#503 item 13). The state stays STARTING throughout, and enqueueOp holds
  // any stop/sync requested meanwhile until this settles.
  try {
    if (!(await node.start())) {
      updateState(STATUS.ERROR, 'Failed to start freedom-ipfs native node');
      setStatusMessage('ipfs', 'Node failed to start');
      return;
    }
  } catch (err) {
    log.error('[IPFS] Failed to start freedom-ipfs native node:', err);
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('ipfs', 'Node failed to start');
    return;
  }

  activeNode = node;
  const nodeLabel = nativeNodeLabel(node);
  updateService('ipfs', {
    api: null,
    gateway: null,
    mode: MODE.BUNDLED,
    backend: 'freedom-ipfs',
    cacheOnly: false,
  });
  setStatusMessage('ipfs', `Node: ${nodeLabel}`);
  updateState(STATUS.RUNNING);
  startHealthCheck();
  log.info(`[IPFS] ${nodeLabel} native node started at ${dataDir}`);
}

// After a stop, keep the registry reflecting the profile's configured mode so
// the renderer can still tell an external-capable node (togglable back on) from
// a native one it can't control. Without this the nodes toggle could never be
// switched back on once the external node was stopped.
function publishStoppedIpfsMode() {
  const config = getProfileIpfsConfig();
  if (isExternalIpfsConfig(config)) {
    publishExternalIpfsMode(normalizeExternalGatewayUrl(config.externalGateway));
    setStatusMessage('ipfs', 'External node stopped');
    return;
  }
  clearService('ipfs');
  // Tells the renderer an `ipfs://` load can still go through (#30): the
  // Nodes menu says so, and navigation stops sending it to the "not running"
  // page.
  if (canServeFromCache(config)) {
    updateService('ipfs', { cacheOnly: true });
  }
}

// The profile's IPFS node config changed (Settings > Nodes) or the node was
// never started at launch. Nothing is restarted here — Settings' own save hint
// tells the user to restart the node to apply a mode/endpoint change — but the
// registry must still describe the *configured* backend: it is what the renderer
// reads to decide whether the nodes-menu toggle is controllable (external) and
// whether an `ipfs://` navigation lands on the "disabled for this profile"
// panel. Without it, switching a profile to external mode on a host where the
// native addon cannot load left the toggle hard-disabled until the next launch.
async function doSyncIpfsProfileMode() {
  const config = getProfileIpfsConfig();

  // A profile that no longer uses the managed node has nothing to serve from
  // Freedom's store.
  if (!canServeFromCache(config)) await stopCacheNode();

  if (isDisabledIpfsConfig(config)) {
    if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) {
      await doStopIpfs();
    }
    startDisabledIpfs();
    return;
  }

  // A live node keeps serving on the backend it actually started with until the
  // user restarts it, so don't publish a mode the running node contradicts.
  if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) return;

  // Not running, so nothing is being served — but an external node left in soft
  // ERROR still has its health check armed against the *old* endpoint (the soft
  // path keeps probing precisely so an unreachable gateway can recover on its
  // own). Once the profile names a different backend or endpoint that probe is
  // describing something the user no longer asked for: it would keep GETting
  // the old gateway every 5s while the UI says stopped, and could flip the
  // state back to RUNNING behind a managed/disabled config. Tear it down and
  // drop the endpoint with it, the same way doStopIpfs does.
  //
  // R1-F1: "changed" is the operative word. Settings saves node config
  // unconditionally, so a user troubleshooting a downed gateway who opens
  // Settings > Nodes > IPFS and clicks Save without editing anything lands
  // here too — and for an unchanged external endpoint the armed probe is still
  // describing exactly what the profile names. Tearing it down there settles a
  // recovering gateway to STOPPED permanently: nothing re-arms the retry and
  // the user has to notice and toggle the node by hand. Leave that state
  // untouched (the registry already describes it) and only tear down when the
  // config the probe was armed for is genuinely gone.
  //
  // #356: keyed on the endpoint this manager is responsible for, not on the
  // armed interval, so it covers both shapes of "this gateway is unreachable" —
  // the soft ERROR a *running* node drops into, and the standby a *failed start*
  // leaves behind. Keying on `healthCheckInterval !== null` silently skipped the
  // second (which arms no interval when no endpoint is configured at all) and
  // wiped its diagnosis, including the localhost hint only the start path emits.
  const stillOnConfiguredExternalGateway =
    isOnExternalBackend() &&
    isExternalIpfsConfig(config) &&
    normalizeExternalGatewayUrl(config.externalGateway) === externalProbeTarget();
  if (stillOnConfiguredExternalGateway) return;

  clearExternalGatewayState();

  // A failure recorded against the previous config no longer describes this one.
  const hadError = currentState === STATUS.ERROR;
  if (hadError) clearErrorState('ipfs');
  // Publish the profile mode to the registry BEFORE the status update, as the
  // stop path does, so the renderer never sees the new status against a stale mode.
  publishStoppedIpfsMode();
  if (hadError) updateState(STATUS.STOPPED);
}

async function doStopIpfs() {
  // Also the quit path: the cache-only node goes down with everything else.
  await stopCacheNode();
  if (currentState === STATUS.STOPPED && !activeNode) {
    publishStoppedIpfsMode();
    return;
  }
  updateState(STATUS.STOPPING);
  stopHealthCheck();

  const node = activeNode;
  activeNode = null;
  if (node) {
    try {
      await node.stop();
    } catch (err) {
      log.warn('[IPFS] Error while stopping freedom-ipfs native node:', err.message);
    }
  }

  clearExternalGatewayState();
  clearErrorState('ipfs');
  // Publish the profile mode to the registry BEFORE the status update
  publishStoppedIpfsMode();
  updateState(STATUS.STOPPED);
}

// Public entry points. Each returns a promise that resolves once the transition
// has fully settled, so awaiting start()/stop() yields the final node status.
function startIpfs() {
  return enqueueOp(doStartIpfs);
}

// `final` is the quit path: after it, no request starts the cache-only node.
function stopIpfs({ final = false } = {}) {
  if (final) cacheAdmissionClosed = true;
  return enqueueOp(doStopIpfs);
}

// Serialized with start/stop so a sync can't interleave with a transition and
// publish a mode the op that is still running is about to overwrite.
function syncProfileMode() {
  return enqueueOp(doSyncIpfsProfileMode);
}

// Proxy a gateway request to the configured external HTTP gateway. The protocol
// handler already canonicalizes the path to the `/ipfs/<cid>...` / `/ipns/<name>...`
// contract every gateway understands, so we just forward it verbatim.
// Wrap an upstream body so bytes are tallied as they stream to the caller and
// the in-flight counter is released exactly once when the stream ends, is
// cancelled, or errors.
function countingGatewayStream(upstreamBody, release) {
  const reader = upstreamBody.getReader();
  let released = false;
  const finish = () => {
    if (released) return;
    released = true;
    release();
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          finish();
          return;
        }
        externalBytesServed += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        finish();
      }
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
      finish();
    },
  });
}

// Response headers that must not survive the proxy hop. Both transports
// (undici for a loopback gateway, Chromium for a remote one — see
// ipfs/gateway-transport.js) hand back an already-decoded body while still
// reporting the upstream `content-encoding` and its compressed
// `content-length`, so forwarding the upstream
// `content-encoding` (and its compressed `content-length`) would have Chromium
// decode the plaintext a second time — ERR_CONTENT_DECODING_FAILED or a
// truncated page from any nginx/Caddy-fronted or public gateway. The rest are
// hop-by-hop headers that describe the upstream connection, not this response.
const DROPPED_UPSTREAM_RESPONSE_HEADERS = [
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
];

function proxiedResponseHeaders(upstreamHeaders) {
  const headers = new Headers(upstreamHeaders);
  for (const name of DROPPED_UPSTREAM_RESPONSE_HEADERS) {
    headers.delete(name);
  }
  // Nor may the external gateway set cookies or widen a service worker's
  // scope on the `ipfs://` origin (security audit O-12, #439).
  return stripPageStateHeaders(headers);
}

// 3xx from the gateway: rewrite `Location` in place when it can be expressed in
// the `ipfs://` URL space (see `lib/gateway-location.js`), leave it otherwise.
function proxiedRedirectHeaders(upstreamHeaders, requestUrl) {
  const headers = proxiedResponseHeaders(upstreamHeaders);
  const location = headers.get('location');
  if (!location) return headers;
  const rewritten = rewriteGatewayLocation(location, requestUrl);
  if (rewritten) headers.set('location', rewritten);
  return headers;
}

async function serveExternalGatewayRequest({ path: gatewayPath, method, headers, signal }) {
  if (currentState !== STATUS.RUNNING || !externalGatewayUrl) {
    return new Response(
      JSON.stringify({ code: 503, message: 'external IPFS gateway is not running' }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  externalActiveRequests += 1;
  let handled = false;
  const releaseHandle = () => {
    if (handled) return;
    handled = true;
    externalActiveRequests = Math.max(0, externalActiveRequests - 1);
  };

  const requestUrl = `${externalGatewayUrl}${gatewayPath}`;
  try {
    const upstream = await gatewayFetch(requestUrl, {
      method: method || 'GET',
      headers,
      signal,
      // Never follow the gateway's redirects: a hostile or MITM'd gateway
      // answering `302 Location: http://127.0.0.1:1633/…` would otherwise have
      // Freedom fetch the user's own loopback/LAN services and hand the body
      // back under the `ipfs://` origin. The 3xx is passed through to Chromium,
      // which applies the normal cross-origin rules to it. The native path does
      // not follow redirects either.
      redirect: 'manual',
    });

    const isRedirect = upstream.status >= 300 && upstream.status < 400;
    const responseHeaders = isRedirect
      ? proxiedRedirectHeaders(upstream.headers, requestUrl)
      : proxiedResponseHeaders(upstream.headers);

    // No body to stream (HEAD, 204/304, a 3xx): the request is already complete.
    if (!upstream.body) {
      releaseHandle();
      return new Response(null, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    }

    return new Response(countingGatewayStream(upstream.body, releaseHandle), {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    releaseHandle();
    if (err?.name === 'AbortError') throw err;
    // The code only: an error's text can name the URL or path asked for.
    const code = errorCodeForLog(err);
    log.warn(
      `[IPFS] External gateway request failed for ${redactForLog(gatewayPath)}` +
        (code ? ` (${code})` : '')
    );
    return new Response(
      JSON.stringify({ code: 502, message: 'external IPFS gateway request failed' }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }
}

async function serveNativeGatewayRequest({ path: gatewayPath, method, headers, signal }) {
  if (currentMode === MODE.EXTERNAL) {
    return serveExternalGatewayRequest({ path: gatewayPath, method, headers, signal });
  }

  if (currentState === STATUS.STOPPED && !activeNode) {
    const cached = await serveFromCache({ path: gatewayPath, method, headers, signal });
    if (cached) return cached;
    // The renderer let this load through because IPFS is off with saved pages
    // to serve (`cacheOnly`), so its own "IPFS unavailable" page never shows.
    // The cache-only node couldn't answer (start failed, back-off, unhealthy):
    // mark the 503 so ipfs-protocol.js shows a page that says so.
    if (!cacheAdmissionClosed && canServeFromCache()) {
      return new Response(
        JSON.stringify({ code: 503, message: 'freedom-ipfs node is not running' }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            [CACHE_ONLY_HEADER]: CACHE_UNAVAILABLE,
          },
        }
      );
    }
  }

  if (!activeNode || currentState !== STATUS.RUNNING || !checkHealth()) {
    return new Response(
      JSON.stringify({ code: 503, message: 'freedom-ipfs node is not running' }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }
  return activeNode.request({ method, path: gatewayPath, headers, signal });
}

function getNativeDiagnostics() {
  if (currentMode === MODE.EXTERNAL) {
    return {
      progress: '{"active":[],"events":[]}',
      nativeGatewayStats: JSON.stringify({
        active_native_handles: externalActiveRequests,
        bytes_read: externalBytesServed,
      }),
      nativeVersion: null,
      nativeBuildInfo: null,
      externalGateway: externalGatewayUrl,
      externalVersion: externalGatewayVersion,
    };
  }

  const diagnostics = defaultNativeDiagnostics();
  if (!activeNode) return diagnostics;

  try {
    diagnostics.progress = activeNode.progressSnapshotJson();
  } catch (err) {
    log.warn('[IPFS] Failed to collect native progress diagnostics:', err.message);
  }

  try {
    diagnostics.nativeGatewayStats = activeNode.nativeGatewayStatsJson();
  } catch (err) {
    log.warn('[IPFS] Failed to collect native gateway diagnostics:', err.message);
  }

  diagnostics.nativeVersion = readNativeVersion(activeNode);
  diagnostics.nativeBuildInfo = readNativeBuildInfoJson(activeNode);
  return diagnostics;
}

function setUseInjectedIdentity(enabled) {
  log.info(`[IPFS] Ignoring injected identity mode for freedom-ipfs native node: ${enabled}`);
}

function hasInjectedIdentity() {
  return false;
}

function getActivePort() {
  return null;
}

function getActiveGatewayPort() {
  return null;
}

function registerIpfsIpc() {
  ipcMain.handle(IPC.IPFS_START, async () => {
    await startIpfs();
    return { status: currentState, error: lastError };
  });

  ipcMain.handle(IPC.IPFS_STOP, async () => {
    await stopIpfs();
    return { status: currentState, error: lastError };
  });

  // `{ nodeStats: true }` is the nodes menu's stats poll: on an external node it
  // also reads peers/bandwidth off the Kubo RPC (#417). The plain status checks
  // don't ask for it, so they never dial the RPC.
  ipcMain.handle(IPC.IPFS_GET_STATUS, async (_event, options) => {
    const externalNodeStats =
      options?.nodeStats && currentMode === MODE.EXTERNAL ? await getExternalNodeStats() : null;
    const diagnostics = getNativeDiagnostics();
    if (diagnostics.externalGateway !== undefined) {
      diagnostics.externalNodeStats = externalNodeStats;
    }
    return { status: currentState, error: lastError, diagnostics };
  });

  ipcMain.handle(IPC.IPFS_CHECK_BINARY, () => {
    if (checkBinary()) {
      clearGlibcTooOld();
      return { available: true };
    }
    const glibc = publishGlibcTooOld();
    if (glibc) return { available: false, reason: 'glibc', hostGlibc: glibc.host };
    return { available: false };
  });
}

module.exports = {
  registerIpfsIpc,
  startIpfs,
  stopIpfs,
  syncProfileMode,
  getActivePort,
  getActiveGatewayPort,
  getIpfsDataPath,
  setUseInjectedIdentity,
  hasInjectedIdentity,
  serveNativeGatewayRequest,
  getNativeDiagnostics,
  getStatus,
  checkHealth,
  isExternalIpfsConfig,
  normalizeExternalGatewayUrl,
  probeExternalGateway,
  STATUS,
  CACHE_ONLY_HEADER,
  CACHE_UNAVAILABLE,
};

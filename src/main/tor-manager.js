/**
 * Tor (Arti) node manager.
 *
 * Spawns the bundled `arti` binary as a local SOCKS5 proxy and wires the
 * default Electron session to route `.onion` traffic through it. Mirrors the
 * lifecycle/state-machine shape of `radicle-manager.js` (STATUS states,
 * service-registry broadcasts, IPC handlers gated by an Experimental setting).
 *
 * Arti is the Tor Project's pure-Rust Tor client. We run it in SOCKS-proxy
 * mode (`arti proxy -c <config.toml>`); see README and `scripts/fetch-arti.js`.
 */

const log = require('./logger');
const { ipcMain, app, session, BrowserWindow } = require('electron');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');

const execFileAsync = promisify(execFile);
const fs = require('fs');
const net = require('net');
const IPC = require('../shared/ipc-channels');
const { normalizeSocksEndpoint, parseSocksEndpoint } = require('../shared/socks-endpoint');
const { success, failure } = require('./ipc-contract');
const { loadSettings, saveSettings } = require('./settings-store');
const { getTorDataDir } = require('./profile-paths');
const {
  getActiveProfile,
  getReservedProfilePorts,
  updateActiveProfileNodeConfigWhenIdle,
} = require('./profile-resolver');
const { promptForDefaultExternalCandidateProtocol } = require('./profile-external-candidates');
const { probeSocks5Endpoint, probeTcpEndpoint } = require('./socks-probe');
const { applyOnionProxy, clearOnionProxy, applyTorWindowProxy } = require('./tor-proxy');
const {
  MODE,
  DEFAULTS,
  updateService,
  setStatusMessage,
  setErrorState,
  clearErrorState,
  clearService,
} = require('./service-registry');

// States (mirrors radicle-manager.js)
const STATUS = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ERROR: 'error',
};

let currentState = STATUS.STOPPED;
let lastError = null;
let artiProcess = null;
let healthCheckInterval = null;
let pendingStart = false;
let forceKillTimeout = null;
// Set by a startup-timeout before it calls stopTor(), so the exit handler
// reports this error rather than the raw "arti exited with code N" that the
// SIGTERM/SIGKILL produces. Consumed once. (Arti is single-process, so unlike
// radicle there is no leaked-backstop hazard — this is message fidelity.)
let pendingStopError = null;
let currentSocksPort = DEFAULTS.tor.socksPort;
let currentSocksEndpoint = `127.0.0.1:${DEFAULTS.tor.socksPort}`;
// Every session that must follow the `.onion` routing policy, keyed by a
// stable id: DEFAULT_SESSION_KEY for the default session plus one entry per
// live private-window partition. A proxy config applies to exactly one session, so a
// private partition that is not in here resolves `*.onion` DIRECT and leaks
// the hostname to the system resolver — hence the private-window sessions are
// registered by src/main/index.js's private-session configurator.
const DEFAULT_SESSION_KEY = 'default';
const proxySessions = new Map();
// SOCKS endpoint currently pinned into every tracked session's proxy, or null
// when `.onion` is routed DIRECT. A session registered later adopts it, so a
// private window opened while Tor is already running inherits the same policy.
let appliedSocksEndpoint = null;
// The endpoint each tracked session's proxy was last applied with, by key, once
// the apply has completed. A session's `.onion` route is live only when this
// matches `appliedSocksEndpoint` and Tor is running (isOnionRouteLive): until
// then tor-onion-gate.js cancels its `.onion` requests rather than let them go
// DIRECT, where Chromium hands the name to the system resolver (#1248).
const onionRoutes = new Map();
// Tor windows (#473): sessions that send *all* their traffic through Arti,
// keyed by private partition. Unlike `proxySessions` they are never set to
// DIRECT. A stop leaves them pointed at the port Arti listened on, so their
// requests fail rather than leave outside Tor; a new endpoint (a restart on
// another port, an external Tor) is applied to them as it is to `.onion`.
const torWindowSessions = new Map();
// The endpoint each Tor window's proxy was last applied with, by partition.
// A Tor window's route is live only when this matches the endpoint Tor is
// running on (isTorWindowRouteLive): until then tor-window.js's gate cancels
// its requests, so they can't reach whatever else listens on an assumed port.
const torWindowRoutes = new Map();
// While Tor isn't running, Tor windows point at a loopback port Freedom holds
// itself and that refuses every connection, rather than at a port Arti isn't
// on (yet, or any more) that another program could take. The request gate
// covers page requests; this covers what doesn't pass through it, like
// WebRTC's TCP (#473).
let holdingEndpoint = null;

async function ensureHoldingEndpoint() {
  if (holdingEndpoint) return holdingEndpoint;
  const net = require('net');
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref?.();
  holdingEndpoint = `127.0.0.1:${server.address().port}`;
  return holdingEndpoint;
}
let artiBootstrapped = false;
let artiOutputBuffer = '';
// Bumped by every start attempt and by every stop, so a start that is awaiting
// something (external-candidate prompt, port probe, SOCKS probe) can tell that
// it has been superseded and must not spawn/commit anything.
let startGeneration = 0;

/**
 * Resolve the bundled arti binary path. Dev layout mirrors radicle:
 *   dev:      <root>/arti-bin/<platform>-<arch>/arti
 *   packaged: <resources>/arti-bin/arti
 */
function getArtiBinaryPath() {
  const platformMap = { darwin: 'mac', linux: 'linux', win32: 'win' };
  const platform = platformMap[process.platform] || process.platform;
  const binName = process.platform === 'win32' ? 'arti.exe' : 'arti';

  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'arti-bin', binName);
  }
  return path.join(__dirname, '..', '..', 'arti-bin', `${platform}-${process.arch}`, binName);
}

/**
 * State/cache directory for Arti. Honors FREEDOM_TOR_DATA (tests / advanced
 * users), mirroring the Ant/IPFS/Radicle data-dir overrides. Created with
 * 0700 perms so Arti's filesystem-permission checks pass.
 */
function getTorDataPath() {
  const dir = getTorDataDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // chmod unconditionally: mkdirSync's mode is subject to the process umask,
  // and a pre-existing dir may have looser perms. Arti refuses to start if its
  // data dir is group/world-accessible.
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Non-fatal: on Windows chmod is a no-op and Arti's perm checks differ.
  }
  return dir;
}

function getProfileTorConfig() {
  return getActiveProfile()?.metadata?.nodes?.tor || null;
}

function getPromptWindowForEvent(event) {
  return (
    BrowserWindow.fromWebContents?.(event?.sender) ||
    BrowserWindow.getFocusedWindow?.() ||
    BrowserWindow.getAllWindows?.()[0] ||
    null
  );
}

function isManagedTorConfig(config = getProfileTorConfig()) {
  return config?.mode === 'managed';
}

function isExternalTorConfig(config = getProfileTorConfig()) {
  return config?.mode === 'external';
}

function isDisabledTorConfig(config = getProfileTorConfig()) {
  return config?.mode === 'disabled';
}

function hasUnknownTorMode(config) {
  return (
    Boolean(config?.mode) &&
    !isManagedTorConfig(config) &&
    !isExternalTorConfig(config) &&
    !isDisabledTorConfig(config)
  );
}

function getConfiguredTorSocksPort(config = getProfileTorConfig()) {
  return Number.isInteger(config?.socksPort) ? config.socksPort : DEFAULTS.tor.socksPort;
}

async function persistManagedTorPort(socksPort) {
  const result = await updateActiveProfileNodeConfigWhenIdle('tor', { socksPort });
  if (result) {
    log.info('[Tor] Persisted managed profile SOCKS port:', socksPort);
  }
}

function setCurrentSocksEndpoint(endpoint) {
  currentSocksEndpoint = endpoint;
  currentSocksPort = parseSocksEndpoint(endpoint)?.port || null;
}

/**
 * Write an arti.toml that pins the SOCKS port and redirects state/cache into
 * our data dir, then return its path.
 */
function writeArtiConfig(dataDir, socksPort) {
  const stateDir = path.join(dataDir, 'state');
  const cacheDir = path.join(dataDir, 'cache');
  for (const d of [stateDir, cacheDir]) {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    // chmod unconditionally — same umask/pre-existing-dir rationale as the
    // parent data dir; Arti rejects group/world-accessible state/cache dirs.
    try {
      fs.chmodSync(d, 0o700);
    } catch {
      // Non-fatal on Windows.
    }
  }
  // TOML strings need forward slashes even on Windows; JSON.stringify escapes safely.
  //
  // `proxy.socks_listen` is the only supported spelling: Arti 2.0.0 removed the
  // long-deprecated `proxy.socks_port`. A bare integer means "listen on that
  // port on localhost"; note that Arti reads a literal `0` as "disabled", not
  // as "pick a free port" (that spelling is `"auto"`), so the port resolved by
  // findAvailablePort() is always a real one.
  const toml = [
    '[proxy]',
    `socks_listen = ${socksPort}`,
    '',
    '[storage]',
    `cache_dir = ${JSON.stringify(cacheDir)}`,
    `state_dir = ${JSON.stringify(stateDir)}`,
    '',
    '[logging]',
    'console = "info"',
    '',
  ].join('\n');
  const configPath = path.join(dataDir, 'arti.toml');
  fs.writeFileSync(configPath, toml, 'utf-8');
  return configPath;
}

/**
 * Claim the current start generation. The returned predicate reports whether a
 * stopTor() (or a newer startTor()) landed while this attempt was awaiting; the
 * caller must then bail out without spawning arti or touching shared state,
 * otherwise we leak an untracked process the stop path can never kill.
 * @returns {() => boolean}
 */
function beginStartAttempt() {
  startGeneration += 1;
  const generation = startGeneration;
  return () => {
    if (startGeneration === generation) return false;
    log.info('[Tor] Start attempt superseded by a stop/restart; aborting');
    return true;
  };
}

function updateState(newState, error = null) {
  log.info('[Tor] State change:', currentState, '->', newState, error ? `(error: ${error})` : '');
  const previousState = currentState;
  currentState = newState;
  lastError = error;
  // Tor windows follow the state: held off unless Tor is up (rerouteTorWindows).
  if (torWindowSessions.size > 0) rerouteTorWindows();
  // applyTorProxy applies `.onion` routing before it reports RUNNING, so the
  // sessions it routes are live by now (#1248).
  if (newState === STATUS.RUNNING) notifyOnionRoutingLive();
  // A start that ended without Tor: an `.onion` tab waiting for it says so
  // rather than wait for good (tor-onion-gate.js).
  if (
    newState === STATUS.ERROR ||
    (newState === STATUS.STOPPED && previousState === STATUS.STARTING)
  ) {
    notifyTorStartFailed();
  }
  broadcastStatus();
}

// What a window's Tor status reads: the state, its error, and for a Tor
// window's badge, why Tor can't run here (torWindowUnavailableReason).
function statusPayload() {
  return {
    status: currentState,
    error: lastError,
    torWindowUnavailable: torWindowUnavailableReason(),
  };
}

function broadcastStatus() {
  const windows = require('electron').BrowserWindow.getAllWindows();
  for (const win of windows) {
    try {
      win.webContents.send(IPC.TOR_STATUS_UPDATE, statusPayload());
    } catch {
      // Window might be closing
    }
  }
}

/** Check if a port is open (something is listening). */
function isPortOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, host);
  });
}

/** Find an available port starting from the default. */
async function findAvailablePort(
  defaultPort,
  maxAttempts = DEFAULTS.tor.fallbackRange,
  options = {}
) {
  const reservedPorts = options.reservedPorts || new Set();
  for (let i = 0; i < maxAttempts; i++) {
    const port = defaultPort + i;
    if (reservedPorts.has(port)) {
      log.info(`[Tor] Port ${port} is reserved by another profile, trying next...`);
      continue;
    }
    const open = await isPortOpen(port);
    if (!open) return port;
    log.info(`[Tor] Port ${port} is busy, trying next...`);
  }
  return null;
}

/** External liveness: the configured endpoint accepts a TCP connection. */
async function checkHealth() {
  return probeTcpEndpoint(currentSocksEndpoint);
}

async function checkSocksProtocolHealth() {
  return probeSocks5Endpoint(currentSocksEndpoint);
}

function startHealthCheck(mode) {
  if (healthCheckInterval) clearInterval(healthCheckInterval);
  if (mode === MODE.BUNDLED) {
    // Managed Arti reports readiness through its bootstrap log, and process
    // exit is handled separately. Repeated synthetic SOCKS connections make
    // Arti log warnings, so avoid polling the managed listener.
    healthCheckInterval = null;
    return;
  }
  healthCheckInterval = setInterval(async () => {
    const healthy = await checkHealth();
    if (!healthy && currentState === STATUS.RUNNING) {
      updateState(STATUS.ERROR, 'SOCKS port unreachable');
      setErrorState('tor', 'Tor unreachable. Retrying…');
    } else if (healthy && currentState === STATUS.ERROR) {
      clearErrorState('tor');
      updateState(STATUS.RUNNING);
    }
  }, 5000);
}

/**
 * Route `.onion` through `endpoint` on every tracked session. The endpoint is
 * recorded before the first apply so a session registered mid-flight adopts
 * the same policy (fail closed: an unreachable SOCKS port errors the request
 * instead of leaking the onion hostname to the system resolver).
 */
async function applyOnionRouting(endpoint) {
  appliedSocksEndpoint = endpoint;
  await Promise.all([
    ...[...proxySessions.entries()].map(([key, targetSession]) =>
      applyOnionRoute(key, targetSession, endpoint)
    ),
    rerouteTorWindows(),
  ]);
}

// Apply a session's `.onion` proxy, and record the endpoint once it's in place,
// unless the policy or the session changed meanwhile.
async function applyOnionRoute(key, targetSession, endpoint) {
  await applyOnionProxy(targetSession, endpoint);
  if (proxySessions.get(key) === targetSession && appliedSocksEndpoint === endpoint) {
    onionRoutes.set(key, endpoint);
  }
}

/**
 * Whether a session may send `.onion` requests now: Tor is running, and this
 * session's proxy sends `.onion` to the endpoint Tor validated. Anything else
 * (Tor off, starting, stopped, crashed, the session not tracked or not yet
 * re-pointed) is not live, and tor-onion-gate.js holds the request back.
 */
function isOnionRouteLive(targetSession) {
  if (currentState !== STATUS.RUNNING || !appliedSocksEndpoint) return false;
  for (const [key, candidate] of proxySessions) {
    if (candidate === targetSession) return onionRoutes.get(key) === appliedSocksEndpoint;
  }
  return false;
}

// Told each time `.onion` routing goes live, so the `.onion` page loads held
// back meanwhile can open (tor-held-loads.js#resumeHeldLoads).
const onionRoutingLiveListeners = new Set();

/** Call `listener` whenever `.onion` routing goes live on a session. */
function onOnionRoutingLive(listener) {
  onionRoutingLiveListeners.add(listener);
  return () => onionRoutingLiveListeners.delete(listener);
}

// Told each time Tor ends up down after all (an error, or a start that
// stopped), so `.onion` loads waiting for it can say so.
const torStartFailedListeners = new Set();

/** Call `listener` whenever Tor errors, or a start ends without it running. */
function onTorStartFailed(listener) {
  torStartFailedListeners.add(listener);
  return () => torStartFailedListeners.delete(listener);
}

function notifyTorStartFailed() {
  for (const listener of torStartFailedListeners) {
    try {
      listener();
    } catch (err) {
      log.error('[Tor] start-failed listener failed:', err.message);
    }
  }
}

function notifyOnionRoutingLive() {
  for (const listener of onionRoutingLiveListeners) {
    try {
      listener();
    } catch (err) {
      log.error('[Tor] .onion routing listener failed:', err.message);
    }
  }
}

// Apply a Tor window's proxy, and record the endpoint once it's in place.
async function applyTorWindowRoute(key, targetSession, endpoint) {
  torWindowRoutes.delete(key);
  await applyTorWindowProxy(targetSession, endpoint);
  if (torWindowSessions.get(key) === targetSession) torWindowRoutes.set(key, endpoint);
}

/**
 * Whether a Tor window's session may send requests now: Tor is running, on an
 * endpoint it validated, and this session's proxy points there. Anything else
 * (Tor off, starting, stopped, crashed, or this session not yet re-pointed)
 * is not live.
 */
function isTorWindowRouteLive(targetSession) {
  if (currentState !== STATUS.RUNNING || !appliedSocksEndpoint) return false;
  for (const [key, candidate] of torWindowSessions) {
    if (candidate === targetSession) return torWindowRoutes.get(key) === appliedSocksEndpoint;
  }
  return false;
}

/**
 * The SOCKS endpoint Tor windows go through while Tor runs, else null: they
 * are held off on Freedom's own refusing port then (rerouteTorWindows).
 */
function torWindowEndpoint() {
  // Only once running: after a crash `appliedSocksEndpoint` still names the
  // dead run's port (kept for `.onion`, see reassertOnionRouting), and a
  // restart's STARTING must not route Tor windows back to it before the new
  // run has validated its own (applyTorProxy sets RUNNING after that).
  return currentState === STATUS.RUNNING && appliedSocksEndpoint ? appliedSocksEndpoint : null;
}

// Told each time Tor windows have been pointed at a running Tor, so what they
// held back meanwhile can open (tor-held-loads.js#resumeHeldLoads).
const torWindowsLiveListeners = new Set();

/** Call `listener` whenever Tor windows are routed through a running Tor. */
function onTorWindowsLive(listener) {
  torWindowsLiveListeners.add(listener);
  return () => torWindowsLiveListeners.delete(listener);
}

// Re-point every Tor window at where it should go now: Arti while Tor is up on
// an endpoint in use (torWindowEndpoint), Freedom's refusing port otherwise.
// Runs are queued, and each decides when it runs, so the last one always
// reflects the current state, whatever order the triggers fired in.
let torWindowRouting = Promise.resolve();
function rerouteTorWindows() {
  torWindowRouting = torWindowRouting.then(async () => {
    const endpoint = torWindowEndpoint();
    const target = endpoint || (await ensureHoldingEndpoint());
    await Promise.all(
      [...torWindowSessions.entries()].map(([key, targetSession]) =>
        torWindowRoutes.get(key) === target
          ? null
          : applyTorWindowRoute(key, targetSession, target).catch((err) => {
              log.error(`[Tor] Failed to route Tor window session ${key}:`, err.message);
            })
      )
    );
    if (!endpoint) return;
    for (const listener of torWindowsLiveListeners) {
      try {
        listener();
      } catch (err) {
        log.error('[Tor] Tor window listener failed:', err.message);
      }
    }
  });
  return torWindowRouting;
}

/**
 * Track a Tor window's session and point it at Arti for everything. Resolves
 * once the proxy is in place; the caller opens the window only then, so its
 * first request can't go out before the route exists. Rejects if the proxy
 * can't be applied, and the caller then refuses to open the window.
 *
 * @param {string} key - the window's private partition
 * @param {import('electron').Session} targetSession
 */
async function registerTorWindowSession(key, targetSession) {
  if (!key || !targetSession) throw new Error('Tor window session missing');
  torWindowSessions.set(key, targetSession);
  await rerouteTorWindows();
  // rerouteTorWindows logs a failed apply; the window must not open on it.
  if (!torWindowRoutes.has(key)) {
    torWindowSessions.delete(key);
    throw new Error('could not route the session through Tor');
  }
}

/** Stop tracking a Tor window's session (its window closed). */
function unregisterTorWindowSession(key) {
  torWindowSessions.delete(key);
  torWindowRoutes.delete(key);
}

/**
 * Start Tor because something needs it now, unless it's running or on its way.
 * With Tor turned off in Settings, `turnOn` turns it on first, as Settings →
 * Advanced → Enable Tor would; without it, nothing starts. Returns whether Tor
 * is on (and so running or on its way).
 */
function startTorOnDemand({ promptWindow, turnOn, reason }) {
  // A start that can't succeed isn't attempted: it would leave the tab on
  // "Waiting for Tor" for good, and turn Enable Tor on for nothing. The tab
  // says why instead (tor-held-loads.js, the Tor window's badge).
  const unavailable = torWindowUnavailableReason();
  if (unavailable) {
    log.info(`[Tor] Not starting for ${reason}: ${unavailable}`);
    broadcastStatus();
    return unavailable;
  }
  if (loadSettings().enableTorIntegration !== true) {
    if (!turnOn) return 'off';
    log.info(`[Tor] Turning Tor on for ${reason}`);
    saveSettings({ enableTorIntegration: true });
  }
  // While stopping too: startTor queues the start for once the stop is done.
  if (currentState !== STATUS.RUNNING && currentState !== STATUS.STARTING) {
    log.info(`[Tor] Starting for ${reason}`);
    // The harness records the start instead in specs that check Tor's
    // on-demand starts with Tor not running (test-harness.js#recordTorWindowStarts).
    const start = globalThis.__FREEDOM_TEST_TOR_WINDOW_START__ || startTor;
    start({ checkDefaultExternalCandidate: true, promptWindow });
    // A start that failed before its first await (an unknown Tor mode, no
    // binary) has already told onTorStartFailed's listeners, before the
    // caller held anything: say so here.
    if (currentState === STATUS.ERROR) return 'failed';
  }
  return null;
}

/**
 * Start Tor for a Tor window. Opening a Tor window is the request, and so is
 * a page load in one while Tor isn't running (tor-window.js): the window can
 * do nothing without Tor, so this turns Tor on in Settings if it's off.
 * Returns why Tor can't run here (torWindowUnavailableReason), or null.
 */
function ensureTorForTorWindow({ promptWindow } = {}) {
  return startTorOnDemand({ promptWindow, turnOn: true, reason: 'a Tor window' });
}

/**
 * Start Tor for an `.onion` address in a normal or private window (#1248).
 * Turns Tor on in Settings only when the user asked (`turnOn`): an address
 * they typed, or the notice's Start Tor button. Returns null when Tor is
 * running or on its way, `off` when it's off in Settings and stays off,
 * `failed` when the start failed at once, or why it can't run here
 * (`disabled`, `missing`: torWindowUnavailableReason).
 */
function ensureTorForOnion({ promptWindow, turnOn = false } = {}) {
  return startTorOnDemand({ promptWindow, turnOn, reason: 'an .onion address' });
}

/**
 * Why Tor can't run here, for a Tor window or an `.onion` address
 * (startTorOnDemand), or null if it can: `disabled` (the
 * profile's Tor mode is Disabled, Settings > Nodes) or `missing` (the profile
 * runs the bundled Arti and the build bundles none, a source build that
 * skipped `npm run tor:download`). An external Tor needs no binary. A Tor
 * that's already up, or on its way, is never unavailable: the profile may
 * have changed under it, but it's the node the windows are routed through.
 */
function torWindowUnavailableReason() {
  if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) return null;
  const config = getProfileTorConfig();
  if (isDisabledTorConfig(config)) return 'disabled';
  // The harness's stand-in for startTor (test-harness.js#recordTorWindowStarts)
  // needs no binary: specs check Tor windows on CI runners that bundle none.
  const startStandIn = Boolean(globalThis.__FREEDOM_TEST_TOR_WINDOW_START__);
  if (
    !startStandIn &&
    !isExternalTorConfig(config) &&
    !hasUnknownTorMode(config) &&
    !checkBinary()
  ) {
    return 'missing';
  }
  return null;
}

/**
 * Re-apply the routing policy in force now on every tracked session: what an
 * obsolete apply does once it completes, instead of undoing anything itself.
 * After a crash and a restart, the policy in force is the restart's proxy;
 * after a deliberate stop, it is DIRECT. Clearing here instead would act on
 * the sessions as a later run left them, and hand `.onion` to the system
 * resolver while that run reports RUNNING.
 */
async function reassertOnionRouting() {
  if (appliedSocksEndpoint) {
    await applyOnionRouting(appliedSocksEndpoint);
  } else {
    await clearOnionRouting();
  }
}

/**
 * Restore DIRECT `.onion` connections on every tracked session. Tor window
 * sessions are deliberately not among them: they keep their SOCKS route.
 */
async function clearOnionRouting() {
  appliedSocksEndpoint = null;
  onionRoutes.clear();
  await Promise.all(
    [...proxySessions.values()].map((targetSession) =>
      clearOnionProxy(targetSession).catch(() => {})
    )
  );
}

/**
 * Track a session that must follow the `.onion` routing policy — the default
 * session at start, and every private-window partition session for as long as
 * its window lives. Applies the current policy immediately, so a private
 * window opened while Tor runs never resolves `.onion` DIRECT.
 *
 * @param {string} key - DEFAULT_SESSION_KEY or a private partition name
 * @param {import('electron').Session} targetSession
 */
function registerOnionRoutingSession(key, targetSession) {
  if (!key || !targetSession) return;
  proxySessions.set(key, targetSession);
  onionRoutes.delete(key);
  if (!appliedSocksEndpoint) return;
  applyOnionRoute(key, targetSession, appliedSocksEndpoint)
    .then(() => {
      if (isOnionRouteLive(targetSession)) notifyOnionRoutingLive();
    })
    .catch((err) => {
      log.error(`[Tor] Failed to apply .onion routing to session ${key}:`, err.message);
    });
}

/** Stop tracking a session (private window closed; its session is gone). */
function unregisterOnionRoutingSession(key) {
  proxySessions.delete(key);
  onionRoutes.delete(key);
}

/**
 * The SOCKS endpoint `.onion` is routed through (`host:port`), or null while
 * it goes DIRECT. Sign-in on a plain-HTTP onion service checks a session
 * routes the page through it (siwe-auth/intercept.js, #1152).
 * @returns {string | null}
 */
function getOnionRoutingEndpoint() {
  return appliedSocksEndpoint;
}

async function applyTorProxy(mode, statusMessage, superseded = () => false) {
  try {
    await applyOnionRouting(currentSocksEndpoint);
  } catch (err) {
    if (superseded()) return false;
    log.error('[Tor] Failed to apply proxy:', err.message);
    updateState(STATUS.ERROR, 'Failed to apply Tor proxy');
    setStatusMessage('tor', 'Tor failed to start');
    return false;
  }

  if (superseded()) {
    // Stopped or restarted while the proxy was being applied: no RUNNING for
    // this run, and the routing in force now (the stop's DIRECT or the
    // restart's proxy) is re-applied over whatever this apply's calls left.
    reassertOnionRouting().catch((err) => {
      log.error('[Tor] Failed to re-apply .onion routing:', err.message);
    });
    return false;
  }

  updateService('tor', {
    socks: currentSocksEndpoint,
    mode,
  });
  setStatusMessage('tor', statusMessage);
  updateState(STATUS.RUNNING);
  startHealthCheck(mode);
  return true;
}

async function startExternalTor(config, superseded = () => false) {
  const endpoint = normalizeSocksEndpoint(config?.externalSocks);
  if (!endpoint) {
    updateState(STATUS.ERROR, 'External Tor SOCKS endpoint is not configured');
    setStatusMessage('tor', 'External Tor not configured');
    return;
  }

  setCurrentSocksEndpoint(endpoint);
  setStatusMessage('tor', 'Checking external SOCKS…');

  const healthy = await checkSocksProtocolHealth();
  if (superseded()) return;
  if (!healthy) {
    updateState(STATUS.ERROR, 'External Tor SOCKS endpoint is unreachable');
    setStatusMessage('tor', 'External Tor unreachable');
    return;
  }

  if (await applyTorProxy(MODE.EXTERNAL, `External SOCKS: ${currentSocksEndpoint}`, superseded)) {
    log.info('[Tor] Connected to external SOCKS at', currentSocksEndpoint);
  }
}

function startDisabledTor() {
  setCurrentSocksEndpoint(`127.0.0.1:${DEFAULTS.tor.socksPort}`);
  clearService('tor');
  updateService('tor', {
    socks: null,
    mode: MODE.DISABLED,
  });
  setStatusMessage('tor', 'Tor disabled for this profile');
  updateState(STATUS.STOPPED);
  log.info('[Tor] Disabled for active profile');
}

// Settings > Nodes saved a new Tor mode for the active profile. Nothing is
// started or stopped here (the new mode applies on the next start), but a
// stopped Tor's registry entry has to follow the profile, because the Nodes
// menu reads the mode and the status message from it:
//
// - switched away from `disabled`, the "Tor disabled for this profile" notice
//   a refused start left behind, and the `disabled` mode that hides the bundled
//   version row, have to go, or they stay up until the next start click (#377);
// - switched to `disabled`, the menu has to know before the first click, so
//   the toggle stays clickable on a build with no Arti bundled and the click
//   reaches startDisabledTor() to say why it will not start.
//
// Called once at IPC registration too, so a profile launched with Tor already
// disabled publishes that mode before any click. A running, starting, stopping
// or errored node is left alone: its entry describes the node it actually is,
// and an errored external node may still be inside its health-check retry.
function syncProfileMode() {
  if (currentState !== STATUS.STOPPED) return;
  clearTorServiceEntry();
  // A Tor window's badge says whether this profile can run Tor at all.
  broadcastStatus();
}

// Clear the Tor registry entry, but keep publishing `disabled` for a stopped
// Tor whose profile is set to Disabled. Every path that ends a node in
// STOPPED goes through here rather than a bare clearService('tor'): the
// profile may have been switched to Disabled while Tor was running (which
// syncProfileMode() leaves alone), and once it stops the menu still needs the
// mode so the toggle stays clickable on a build with no Arti bundled (#377).
function clearTorServiceEntry() {
  clearService('tor');
  if (currentState === STATUS.STOPPED && isDisabledTorConfig()) {
    updateService('tor', { socks: null, mode: MODE.DISABLED });
  }
}

function checkBinary() {
  return fs.existsSync(getArtiBinaryPath());
}

let cachedVersion = null;

/**
 * Read the bundled arti binary's version (`arti --version`). Cached after the
 * first successful read since the binary doesn't change at runtime.
 * @returns {Promise<{success: boolean, name?: string, version?: string}>}
 */
async function getArtiVersion() {
  if (cachedVersion) {
    return success({ name: 'Arti', version: cachedVersion });
  }
  const artiPath = getArtiBinaryPath();
  if (!fs.existsSync(artiPath)) {
    return failure('TOR_BINARY_NOT_FOUND', 'arti binary not found');
  }
  try {
    const { stdout, stderr } = await execFileAsync(artiPath, ['--version'], { timeout: 5000 });
    const out = `${stdout || ''}${stderr || ''}`.trim();
    // `arti --version` prints clap's long version — a first line of
    // "Arti <version>" followed by the runtime and optional-feature lines:
    //   Arti 2.6.0
    //   using runtime: TokioNativeTlsRuntime { .. }
    //   optional features: <none>
    // Take the first version-shaped token; fall back to the raw output.
    const match = out.match(/(\d+\.\d+\.\d+[^\s]*)/);
    cachedVersion = match ? match[1] : out;
    return success({ name: 'Arti', version: cachedVersion });
  } catch (err) {
    log.warn('[Tor] version lookup failed:', err.message);
    return failure('TOR_VERSION_FAILED', err.message);
  }
}

function handleArtiLogLine(line) {
  if (/Sufficiently bootstrapped/i.test(line)) {
    artiBootstrapped = true;
    setStatusMessage('tor', 'Tor bootstrapped; opening SOCKS…');
  }
}

function handleArtiOutput(streamName, data) {
  const text = String(data || '');
  log.info(`[arti ${streamName}]: ${text}`);
  artiOutputBuffer += text;
  const lines = artiOutputBuffer.split(/\r?\n/);
  artiOutputBuffer = lines.pop() || '';
  for (const line of lines) {
    handleArtiLogLine(line);
  }

  // If a platform flushes without a trailing newline, still catch the readiness
  // marker. Keep the buffer so a split marker can complete on the next chunk.
  handleArtiLogLine(artiOutputBuffer);
}

/**
 * Start Arti as a SOCKS proxy and route `.onion` through it.
 * @param {object} [opts]
 * @param {import('electron').Session} [opts.targetSession] session to proxy
 */
async function startTor(opts = {}) {
  log.info('[Tor] startTor() called, currentState:', currentState);

  if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) {
    log.info(`[Tor] Ignoring start request, current state: ${currentState}`);
    return;
  }
  if (currentState === STATUS.STOPPING) {
    log.info('[Tor] Currently stopping, queuing start for after stop completes');
    pendingStart = true;
    return;
  }

  registerOnionRoutingSession(DEFAULT_SESSION_KEY, opts.targetSession || session.defaultSession);

  pendingStart = false;
  const superseded = beginStartAttempt();
  updateState(STATUS.STARTING);
  setStatusMessage('tor', 'Bootstrapping…');

  let profileConfig = getProfileTorConfig();
  let managedProfileNode = isManagedTorConfig(profileConfig);

  if (hasUnknownTorMode(profileConfig)) {
    updateState(STATUS.ERROR, `Unsupported Tor node mode: ${profileConfig.mode}`);
    setStatusMessage('tor', 'Tor failed to start');
    return;
  }

  if (managedProfileNode && opts.checkDefaultExternalCandidate === true) {
    try {
      // Saving the decision waits out an in-process async catalog write (a
      // profile deletion). Anything else that fails here (another process
      // holding the catalog) must still settle the state, not leave Tor in
      // STARTING with nobody awaiting this start.
      await promptForDefaultExternalCandidateProtocol(getActiveProfile(), 'tor', {
        window: opts.promptWindow,
        logger: log,
      });
    } catch (err) {
      if (superseded()) return;
      log.error('[Tor] Failed to save external Tor decision:', err.message);
      updateState(STATUS.ERROR, 'Failed to save Tor node choice');
      setStatusMessage('tor', 'Tor failed to start');
      return;
    }
    if (superseded()) return;
    profileConfig = getProfileTorConfig();
    managedProfileNode = isManagedTorConfig(profileConfig);
  }

  if (isDisabledTorConfig(profileConfig)) {
    startDisabledTor();
    return;
  }

  if (isExternalTorConfig(profileConfig)) {
    await startExternalTor(profileConfig, superseded);
    return;
  }

  const artiPath = getArtiBinaryPath();
  if (!fs.existsSync(artiPath)) {
    updateState(STATUS.ERROR, `arti binary not found at ${artiPath}`);
    setStatusMessage('tor', 'Tor binary not found');
    return;
  }

  // Resolve a free SOCKS port (profile default, fall back if busy/reserved).
  let socksPort = getConfiguredTorSocksPort(profileConfig);
  const configuredSocksPort = socksPort;
  const reservedProfilePorts = managedProfileNode ? getReservedProfilePorts() : new Set();
  const configuredPortUnavailable =
    reservedProfilePorts.has(socksPort) || (await isPortOpen(socksPort));

  if (configuredPortUnavailable) {
    const next = await findAvailablePort(socksPort + 1, DEFAULTS.tor.fallbackRange, {
      reservedPorts: reservedProfilePorts,
    });
    if (!next) {
      updateState(STATUS.ERROR, 'No available ports for Tor SOCKS proxy');
      setStatusMessage('tor', 'Tor failed to start');
      return;
    }
    socksPort = next;
  }

  // Port probing above is async: bail before persisting a port or spawning if a
  // stop landed in the meantime.
  if (superseded()) return;

  if (managedProfileNode && socksPort !== configuredSocksPort) {
    try {
      // Waits out an in-process async catalog write (a profile deletion)
      // rather than failing on it, so re-check for a stop afterwards.
      await persistManagedTorPort(socksPort);
    } catch (err) {
      if (superseded()) return;
      log.error('[Tor] Failed to persist managed profile SOCKS port:', err.message);
      updateState(STATUS.ERROR, 'Failed to save Tor port assignment');
      setStatusMessage('tor', 'Tor failed to start');
      return;
    }
    if (superseded()) return;
  }

  setCurrentSocksEndpoint(`127.0.0.1:${socksPort}`);
  artiBootstrapped = false;
  artiOutputBuffer = '';

  let configPath;
  try {
    configPath = writeArtiConfig(getTorDataPath(), socksPort);
  } catch (err) {
    updateState(STATUS.ERROR, `Failed to write arti config: ${err.message}`);
    setStatusMessage('tor', 'Tor failed to start');
    return;
  }

  log.info(`[Tor] Starting arti: ${artiPath} proxy -c ${configPath} (SOCKS ${socksPort})`);
  try {
    artiProcess = spawn(artiPath, ['proxy', '-c', configPath], {
      env: { ...process.env },
    });
  } catch (err) {
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('tor', 'Tor failed to start');
    return;
  }

  artiProcess.stdout.on('data', (data) => handleArtiOutput('stdout', data));
  artiProcess.stderr.on('data', (data) => handleArtiOutput('stderr', data));

  artiProcess.on('error', (err) => {
    log.error('[Tor] Failed to start process:', err);
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('tor', 'Tor failed to start');
  });

  artiProcess.on('close', (code) => {
    log.info(`[Tor] arti process exited with code ${code}`);
    artiProcess = null;
    artiBootstrapped = false;
    artiOutputBuffer = '';
    if (forceKillTimeout) {
      clearTimeout(forceKillTimeout);
      forceKillTimeout = null;
    }
    if (healthCheckInterval) {
      clearInterval(healthCheckInterval);
      healthCheckInterval = null;
    }
    // The `.onion` proxy is deliberately left in place here. Clearnet bypasses
    // it, so a dead SOCKS port only affects `.onion` — and there the
    // fail-closed behaviour is the point: onion requests fail with a proxy
    // error instead of silently falling back to DIRECT, which would hand the
    // onion hostname to the system resolver. A deliberate stop (stopTor
    // without preserveOnionRouting) is the only path that restores DIRECT.
    if (pendingStopError) {
      // A startup timeout initiated this stop: report its message instead of
      // the raw arti exit code from the SIGTERM/SIGKILL that carried it out.
      const message = pendingStopError;
      pendingStopError = null;
      updateState(STATUS.ERROR, message);
      setErrorState('tor', 'Tor failed to start');
    } else if (currentState !== STATUS.STOPPING && code !== 0) {
      // Unexpected exit (crash / killed): surface it as an error and keep the
      // service entry so the menu shows a failure indication, rather than a
      // silent stop that looks identical to a clean shutdown.
      updateState(STATUS.ERROR, `arti exited with code ${code}`);
      setErrorState('tor', `Tor exited unexpectedly (code ${code})`);
    } else {
      updateState(STATUS.STOPPED);
      clearTorServiceEntry();
    }

    if (pendingStart) {
      pendingStart = false;
      setTimeout(() => startTor({ targetSession: proxySessions.get(DEFAULT_SESSION_KEY) }), 100);
    }
  });

  // Poll for the SOCKS endpoint to come up, then wait for Arti's bootstrap
  // marker before routing Chromium traffic through it.
  let attempts = 0;
  const maxAttempts = 120; // up to ~120s for first bootstrap
  const pollInterval = setInterval(async () => {
    if (
      superseded() ||
      currentState === STATUS.STOPPED ||
      currentState === STATUS.ERROR ||
      !artiProcess
    ) {
      clearInterval(pollInterval);
      return;
    }
    if (artiBootstrapped) {
      clearInterval(pollInterval);
      await applyTorProxy(MODE.BUNDLED, `SOCKS: ${currentSocksEndpoint}`, superseded);
    } else {
      attempts++;
      if (attempts >= maxAttempts) {
        clearInterval(pollInterval);
        // Flag the terminal error before stopTor() so the exit handler reports
        // it instead of the raw arti exit code from the kill it performs.
        pendingStopError = 'Startup timed out';
        setStatusMessage('tor', 'Tor failed to start');
        // Fail closed: a failed start must not hand `.onion` back to DIRECT
        // (a previous session may already be routing through the proxy).
        stopTor({ preserveOnionRouting: true });
      }
    }
  }, 1000);
}

/**
 * Stop Arti and restore direct connections. Resolves when the process exits.
 *
 * @param {object} [options]
 * @param {boolean} [options.preserveOnionRouting] keep the `.onion` proxy in
 *   place instead of restoring DIRECT. Failure paths (startup timeout) pass
 *   this: only a deliberate stop should make `.onion` resolvable without Tor.
 */
function stopTor(options = {}) {
  const preserveOnionRouting = options?.preserveOnionRouting === true;
  return new Promise((resolve) => {
    pendingStart = false;
    // Cancel any startTor() still sitting on an await, so it can't spawn arti
    // after we've reported the service as stopped.
    startGeneration += 1;

    const finish = () => {
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }
      if (forceKillTimeout) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = null;
      }
      if (!preserveOnionRouting) clearOnionRouting().catch(() => {});
      clearTorServiceEntry();
      artiBootstrapped = false;
      artiOutputBuffer = '';
      resolve();
    };

    if (!artiProcess) {
      updateState(STATUS.STOPPED);
      finish();
      return;
    }

    updateState(STATUS.STOPPING);
    if (healthCheckInterval) clearInterval(healthCheckInterval);

    artiProcess.once('close', finish);

    if (forceKillTimeout) clearTimeout(forceKillTimeout);
    forceKillTimeout = setTimeout(() => {
      if (artiProcess) {
        log.warn('[Tor] Force killing arti...');
        artiProcess.kill('SIGKILL');
      }
      forceKillTimeout = null;
    }, 10000);

    artiProcess.kill('SIGTERM');
  });
}

function getActivePort() {
  return currentSocksPort;
}

function registerTorIpc() {
  log.info('[Tor] Registering IPC handlers');
  const torDisabledResponse = {
    status: STATUS.STOPPED,
    error: 'Tor integration is disabled. Enable it in Settings > Advanced',
  };
  const isTorEnabled = () => loadSettings().enableTorIntegration === true;

  ipcMain.handle(IPC.TOR_START, (event) => {
    if (!isTorEnabled()) {
      log.info('[Tor] IPC: start blocked, integration disabled');
      return torDisabledResponse;
    }
    log.info('[Tor] IPC: start requested');
    startTor({
      checkDefaultExternalCandidate: true,
      promptWindow: getPromptWindowForEvent(event),
    });
    return { status: currentState, error: lastError };
  });

  // The user asked for an `.onion` address: typed into the address bar (the
  // chrome), or the Start Tor button on the notice an `.onion` page load
  // shows while Tor is off (the error page, freedomAPI.startTorForOnion).
  // Unlike TOR_START, this turns Tor on in Settings first (#1248).
  ipcMain.handle(IPC.TOR_START_FOR_ONION, (event) => {
    log.info('[Tor] IPC: start for an .onion address');
    const sender = event?.sender?.hostWebContents || event?.sender;
    const result = ensureTorForOnion({
      promptWindow: getPromptWindowForEvent({ sender }),
      turnOn: true,
    });
    // `unavailable`: Tor can't run here (`disabled`, `missing`), nothing was
    // started or turned on, and the notice says why. `failed`: the start
    // failed at once.
    return {
      status: currentState,
      error: lastError,
      unavailable: result === 'disabled' || result === 'missing' ? result : null,
      failed: result === 'failed',
    };
  });

  ipcMain.handle(IPC.TOR_STOP, () => {
    log.info('[Tor] IPC: stop requested');
    stopTor();
    return { status: currentState, error: lastError };
  });

  ipcMain.handle(IPC.TOR_GET_STATUS, () => {
    if (!isTorEnabled()) {
      return { ...torDisabledResponse, torWindowUnavailable: torWindowUnavailableReason() };
    }
    return statusPayload();
  });

  ipcMain.handle(IPC.TOR_CHECK_BINARY, () => {
    const available = checkBinary();
    log.info('[Tor] IPC: checkBinary requested, available:', available);
    return { available };
  });

  ipcMain.handle(IPC.TOR_GET_VERSION, async () => {
    if (!isTorEnabled()) {
      return failure(
        'TOR_DISABLED',
        'Tor integration is disabled. Enable it in Settings > Advanced'
      );
    }
    return getArtiVersion();
  });

  syncProfileMode();
}

function getStatus() {
  return { status: currentState, error: lastError };
}

module.exports = {
  registerTorIpc,
  startTor,
  stopTor,
  registerOnionRoutingSession,
  unregisterOnionRoutingSession,
  getOnionRoutingEndpoint,
  registerTorWindowSession,
  unregisterTorWindowSession,
  torWindowEndpoint,
  isTorWindowRouteLive,
  onTorWindowsLive,
  // Tests: settle once the queued Tor-window routing has run.
  whenTorWindowsRouted: () => torWindowRouting,
  ensureTorForTorWindow,
  ensureTorForOnion,
  isOnionRouteLive,
  onOnionRoutingLive,
  onTorStartFailed,
  torWindowUnavailableReason,
  getActivePort,
  getArtiVersion,
  getArtiBinaryPath,
  getTorDataPath,
  writeArtiConfig,
  checkBinary,
  getStatus,
  syncProfileMode,
  STATUS,
};

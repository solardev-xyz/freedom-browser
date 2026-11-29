const fs = require('fs');
const path = require('path');
const { app, ipcMain, BrowserWindow, dialog } = require('electron');
const log = require('./logger');
const IPC = require('../shared/ipc-channels');
const { success, failure, validateNonEmptyString } = require('./ipc-contract');
const { getRadicleDataDir, getRadicledHomeDir, prepareRadicleDataDir } = require('./profile-paths');
const { getLockDir } = require('./service-locks');
const { getActiveProfile } = require('./profile-resolver');
const embedded = require('./radicle-embedded');
const { nodeBlockReason } = require('./core/node-identity-guard');
const { withPrivateDir } = require('./private-files');
const { writeFileAtomicSync } = require('./lib/atomic-file');
const { isPrivateSender } = require('./private/private-sender');
const { classifyWebContents } = require('./private/private-windows');
// PRIVATE MODE GUARD (#1073): window.radicle requests reach the log lines
// below inside the provider's private log context. The add-on's text can
// name its storage path, and a RID names the repository, so each goes
// through redactForLog. The context alone redacts nothing.
const { redactForLog, runWithPrivateLogContext } = require('./private/private-log-context');
const { OUTCOME_UNKNOWN_MESSAGE } = require('./radicle/radicle-service-backend');
const seedStatus = require('./radicle/seed-status');
const { QuarantineView } = require('./radicle/radicle-quarantine');
// What runs the node (plan B6): the freedom-radicled service, the default
// since plan B16, or the add-on, development builds' rollback.
const { radicleBackendKind } = require('./radicle/radicle-backend-kind');
const { takeRadicleGate, withRadicleGate, addonHomeRefusal } = require('./radicle/radicled-gate');
const {
  MODE,
  updateService,
  setStatusMessage,
  clearService,
} = require('./service-registry');

const FREEDOM_BROWSER_RID = 'rad:z3QXuMvMmSeEX3ZgoUidZC1v5MkKE';

const STATUS = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ERROR: 'error',
};

let currentState = STATUS.STOPPED;
let lastError = null;
let useInjectedIdentity = false;
let lifecycleTail = Promise.resolve();
let infoUpdatePromise = null;
// The Radicle home's gate (freedom-core design 0008, "Spawn and lock" and
// Rollback; radicle/radicled-gate.js), held for the add-on from before its
// start until its shutdown proves it stopped: `{ hold, lost }`, `hold` null
// in a development build without freedom-radicled (ungated). Null while no
// node can hold the home. A stop that wasn't proved keeps it: the node may
// still write the home (R-8).
let homeGate = null;
// The gate waits of the starts asked for and not yet past their gate. A
// stop gives each up at once, begun or not, so it never waits out another
// writer's hold (0008, Rollback). Under the service, every start asked for
// and not yet settled: a stop, or a re-key, gives it up at once, at any of
// its waits.
const gateWaits = new Set();
// The failure a node reports when the holder of its home's gate ends under
// it (0008, Rollback).
const GATE_LOST = 'freedom-radicled hold-lock exited';

// ---- the backend: the add-on, or the freedom-radicled service ----

// The node on the service (radicle/radicled-node.js) while it starts, runs
// or restarts; null otherwise. The last one, until its stop is proved, so a
// new one starts only after it.
let serviceNode = null;
let lastServiceNode = null;

const onService = () => radicleBackendKind() === 'service';

// Radicle's repair as the chrome shows it, under the service (0008, "The
// deadline" and "The escape", Main's view; plan B13): "still repairing"
// with Retry, and the quarantined repositories with Remove
// (radicle/radicle-quarantine.js). Empty under the add-on.
const quarantineView = new QuarantineView({
  broadcast: (snapshot) => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC.RADICLE_REPAIR_UPDATE, snapshot);
    }
  },
  readNames: (rids) => quarantineNames(rids),
  log,
});

// The quarantined repositories' names, from the node's `list_repos`,
// collected (0008, "JSON results"): rid -> name, for those it lists. Only
// the names leave the scope.
function quarantineNames(rids) {
  const wanted = new Set(rids);
  return embedded.callScoped('list_repos', {}, async (repos) => {
    const names = new Map();
    for (const repo of Array.isArray(repos) ? repos : []) {
      if (wanted.has(repo?.rid) && typeof repo.name === 'string') names.set(repo.rid, repo.name);
    }
    return names;
  });
}

// A start step's `deadline` the node gave up on: "Radicle is still
// repairing its data" (radicled-node.js's REPAIRING), with Retry.
const stillRepairing = (node) => node?.failureCode === 'deadline';

// Required when the service runs, not before: a run on the add-on (the
// rollback) loads none of it.
function radicledNodeModule() {
  return require('./radicle/radicled-node');
}

function radicledImportModule() {
  return require('./radicle/radicled-import');
}

/** Whether the profile routes Radicle through Tor: its "Route Radicle
 * through Tor" setting (freedom-core design 0008, "The setting"), a switch
 * of its own, apart from IPFS's. */
function routesRadicleThroughTor(settings = require('./settings-store').loadSettings()) {
  return require('./radicle/radicle-network').routesRadicleThroughTor(settings);
}

// The add-on, the rollback, has no network policy: it connects directly,
// as it always has, whatever Route Radicle through Tor says (plan B18: the
// setting is the service's). This says so in the log, and is only that: a
// settings read that fails leaves the line out, and changes nothing.
function warnAddonConnectsDirectly() {
  let routed;
  try {
    routed = routesRadicleThroughTor();
  } catch {
    return;
  }
  if (routed) {
    log.warn(
      '[Radicle] The add-on backend connects directly: Route Radicle through Tor applies to freedom-radicled only'
    );
  }
}

// The network policy the service's process runs under (freedom-core design
// 0008, "Modes"; plan B18): `direct`, or `socks5` through the endpoint
// tor-manager offers Radicle when the profile routes Radicle through Tor
// (radicle/radicle-network.js). Made at the service's first start, with
// the setting's hook: a run on the add-on makes none of it, and tor-manager
// is required when first asked, so a `direct` profile never loads it.
let radicleNetwork = null;

function profileRadicleNetwork() {
  if (radicleNetwork) return radicleNetwork;
  const { onSettingsChanged } = require('./settings-store');
  const { RadicleNetwork } = require('./radicle/radicle-network');
  const network = new RadicleNetwork({
    routesThroughTor: () => routesRadicleThroughTor(),
    tor: {
      getRadicleSocksEndpoint: () => require('./tor-manager').getRadicleSocksEndpoint(),
      onRadicleSocksEndpointChange: (listener) =>
        require('./tor-manager').onRadicleSocksEndpointChange(listener),
    },
    log,
  });
  // The setting moving is a change of policy: the process restarts under
  // the new one (0008, "Changing the policy restarts the process").
  onSettingsChanged((merged, previous) => {
    if (routesRadicleThroughTor(merged) !== routesRadicleThroughTor(previous)) network.changed();
  });
  radicleNetwork = network;
  return network;
}

// The imports asked for on the service and not yet over (plan B14): the
// node is stopped for each, and the GitHub bridge's check doesn't require
// it running meanwhile.
let importsPending = 0;

// Under the service, what the bound of the quit's Radicle leg adds to the
// service's own: the kill 10 s after `rad.shutdown`, and up to 1 s for its
// exit to be reaped.
const QUIT_REAP_MS = 1_000;

// The generation the background network start last ran for:
// `{ node, generation }`, so it runs once for each process that comes up.
let seededGeneration = null;

// What `untilAborted` resolves with once its signal has aborted.
const ABORTED = Symbol('aborted');

/**
 * `promise`'s outcome, or ABORTED as soon as `signal` aborts, whichever
 * comes first: a start gives up at a wait the moment a stop asks it to, and
 * what it waited for goes on by itself.
 */
function untilAborted(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/** A start's cancel: `{ signal, done }`, aborted by a stop until `done()`. */
function startCancel() {
  const controller = new AbortController();
  gateWaits.add(controller);
  return { signal: controller.signal, done: () => gateWaits.delete(controller) };
}

function enqueueLifecycle(operation) {
  const result = lifecycleTail.then(operation, operation);
  lifecycleTail = result.catch(() => {});
  return result;
}

function validateAndNormalizeRid(rid) {
  if (!rid || typeof rid !== 'string') return null;
  let bare = rid;
  if (bare.startsWith('rad://')) bare = bare.slice(6);
  else if (bare.startsWith('rad:')) bare = bare.slice(4);
  if (!/^z[1-9A-HJ-NP-Za-km-z]{20,60}$/.test(bare)) return null;
  return `rad:${bare}`;
}

function broadcastStatus(extra = {}) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC.RADICLE_STATUS_UPDATE, {
      status: currentState,
      error: lastError,
      ...extra,
    });
  }
}

function updateState(status, error = null) {
  log.info('[Radicle] State change:', currentState, '->', status, error || '');
  currentState = status;
  lastError = error;
  broadcastStatus();
  if (status === STATUS.RUNNING) void pushInfoUpdate();
}

function pushInfoUpdate() {
  if (currentState !== STATUS.RUNNING) return Promise.resolve();
  if (infoUpdatePromise) return infoUpdatePromise;
  infoUpdatePromise = getConnections()
    .then((info) => broadcastStatus({ info }))
    .catch((err) => log.warn('[Radicle] Could not publish node info:', redactForLog(err.message)))
    .finally(() => {
      infoUpdatePromise = null;
    });
  return infoUpdatePromise;
}

function isDisabledForProfile() {
  return getActiveProfile()?.metadata?.nodes?.radicle?.mode === 'disabled';
}

async function syncProfileMode() {
  if (isDisabledForProfile()) {
    const stopped = await stopRadicle();
    // A stop that wasn't proved (R-8): the node may still run, so it is
    // not published as disabled and stopped. The failed stop's error stays,
    // and a later stop can still recover. The service's stop is proved by
    // its process's exit; until then its node stays the last one.
    if (onService() ? lastServiceNode !== null : embedded.isStarted()) return stopped;
    updateService('radicle', { api: null, gateway: null, mode: MODE.DISABLED });
    setStatusMessage('radicle', 'Disabled for this profile');
    updateState(STATUS.STOPPED);
    return getCurrentStatus();
  }

  if (currentState === STATUS.STOPPED) {
    clearService('radicle');
    updateState(STATUS.STOPPED);
  }
  return getCurrentStatus();
}

// The node's network, for the background start below: the add-on's, or,
// under the service, `radicle-embedded.js`'s network operations on it
// (`rad.connect_seeds` and `rad.clone`, as any other caller's), with the
// peer count of the node's last stats.
function serviceNetwork(node) {
  return {
    connectSeeds: (timeoutMs) => embedded.connectSeeds(timeoutMs),
    status: async () => ({ connectedPeers: node.connectedPeers() }),
    cloneRepo: (rid, timeoutMs) => embedded.cloneRepo(rid, timeoutMs),
  };
}

async function connectAndSeedDefault(network = embedded) {
  try {
    const bootstrap = await network.connectSeeds(15000);
    const connected = Number.isFinite(bootstrap.connected) ? bootstrap.connected : 0;
    // v0.6.x returned only `{ connected }`; require at least one live peer
    // while an older addon is still installed instead of treating 0/0 as ready.
    const target = Number.isFinite(bootstrap.target) ? bootstrap.target : 1;
    const attempted = Number.isFinite(bootstrap.attempted) ? bootstrap.attempted : connected;
    const elapsedMs = Number.isFinite(bootstrap.elapsedMs) ? bootstrap.elapsedMs : 0;
    let livePeers = connected;
    try {
      const status = await network.status();
      if (Number.isFinite(status.connectedPeers)) {
        livePeers = Math.max(livePeers, status.connectedPeers);
      }
    } catch (err) {
      log.warn('[Radicle] Could not read peer count after seed bootstrap:', err.message);
    }
    const targetReached = (bootstrap.targetReached ?? connected >= target) || livePeers >= target;
    const readiness = targetReached ? 'ready' : 'degraded';
    log.info(
      `[Radicle] Seed bootstrap ${readiness}: ${connected}/${target} ` +
      `seed connections, ${livePeers} live peers, ${attempted} attempted in ${elapsedMs}ms`
    );
    if (!targetReached) {
      log.warn(
        `[Radicle] Seed bootstrap did not reach its target; continuing with ` +
        `${connected} connected peer(s)`
      );
    }
    await pushInfoUpdate();
    await network.cloneRepo(FREEDOM_BROWSER_RID, 120000);
    log.info(`[Radicle] Default repository available: ${FREEDOM_BROWSER_RID}`);
    await pushInfoUpdate();
  } catch (err) {
    log.warn('[Radicle] Background network initialization failed:', err.message);
  }
}

// A node whose stop was never proved (its shutdown rejected) may still be
// running on the home: the add-on still counts it as started. Until a later
// shutdown proves it stopped, only a stop (the recovery) may run; a start
// or an alias change is refused, and the shutdown's error stays (R-8).
function stopUnproved() {
  return currentState !== STATUS.RUNNING && embedded.isStarted();
}

const UNPROVED_STOP_MESSAGE = 'The Radicle node did not stop; stop it again before starting it';

/** Takes the home's gate for the add-on about to start; `signal` gives up
 * the wait. The add-on, the rollback, runs only under it (0008, Rollback):
 * a development build without freedom-radicled is refused too. Rejects
 * with a RadicleGateError. */
async function takeHomeGate(home, signal) {
  const gate = { hold: null, lost: false };
  gate.hold = await takeRadicleGate(home, {
    signal,
    required: true,
    onLost: () => onHomeGateLost(gate),
  });
  homeGate = gate;
  return gate;
}

async function releaseHomeGate() {
  const gate = homeGate;
  homeGate = null;
  await gate?.hold?.release();
}

/**
 * The gate's holder ended under the node: another gated writer (the
 * service, a profile delete, the core's identity write) could now take the
 * home while the add-on writes to it. A running node stops, with the loss as
 * its error, and the user starts it again, which takes the gate again. A
 * start still under way checks for the loss itself, before its node starts
 * and once it has.
 */
function onHomeGateLost(gate) {
  gate.lost = true;
  if (homeGate !== gate || currentState !== STATUS.RUNNING) return;
  void enqueueLifecycle(async () => {
    if (homeGate !== gate) return;
    try {
      await stopNode({ error: GATE_LOST });
    } catch {
      // Reported through the status.
    }
  });
}

function startRadicleInternal(options = {}) {
  return onService() ? startServiceInternal(options) : startAddonInternal(options);
}

async function startAddonInternal({ signal = null } = {}) {
  if (currentState === STATUS.RUNNING) return getCurrentStatus();
  if (stopUnproved()) {
    // Before prepareRadicleDataDir() or embedded.start(): nothing touches
    // the home a node may still hold.
    if (currentState !== STATUS.ERROR) updateState(STATUS.ERROR, UNPROVED_STOP_MESSAGE);
    log.warn('[Radicle] Not starting: the last stop was never proved');
    return getCurrentStatus();
  }
  if (isDisabledForProfile()) {
    updateService('radicle', { api: null, gateway: null, mode: MODE.DISABLED });
    setStatusMessage('radicle', 'Node disabled for this profile');
    updateState(STATUS.STOPPED);
    return getCurrentStatus();
  }
  const identityBlock = nodeBlockReason('radicle');
  if (identityBlock) {
    clearService('radicle');
    updateState(STATUS.ERROR, identityBlock);
    return getCurrentStatus();
  }
  if (!embedded.isAvailable()) {
    const message = 'libradicle addon is not installed';
    clearService('radicle');
    updateState(STATUS.ERROR, message);
    return getCurrentStatus();
  }

  updateState(STATUS.STARTING);
  try {
    // A legacy home's carry-over, if one is due, runs under the gate of its
    // own (profile-paths.js) and is done by now.
    const radHome = await prepareRadicleDataDir();
    // The home's gate, before anything here reads or writes the home's
    // files (0008, Rollback): the add-on is a writer the gate excludes, as
    // the service is, and runs only under it. Held until a shutdown proves
    // the node stopped (stopNode); a start that leaves no node lets it go
    // (below).
    const gate = await takeHomeGate(radHome, signal);
    // Under the gate, so no service switches the home meanwhile: without
    // keys/radicle, the add-on would start as a new identity.
    const refused = addonHomeRefusal(radHome);
    if (refused) {
      log.warn('[Radicle] Not starting the add-on: its home has no keys/radicle');
      clearService('radicle');
      updateState(STATUS.ERROR, refused);
      return getCurrentStatus();
    }
    // The home is owner-only now (profile-paths). Its keys/ is opened
    // through the home's handle, never through a link. The node opens
    // keys/radicle by its path, following a link there: a key that is a
    // link, not a regular file of ours, or not owner-only once narrowed
    // stops the start, and so does such a home or keys/. Keys an older
    // build left with the umask's modes are narrowed (K-3).
    withPrivateDir(radHome, (home) =>
      home.openDir('keys', { create: false })?.requirePrivate('radicle')
    );
    // Again at the boundary: an identity write may have begun meanwhile.
    const blockedNow = nodeBlockReason('radicle');
    if (blockedNow) {
      clearService('radicle');
      updateState(STATUS.ERROR, blockedNow);
      return getCurrentStatus();
    }
    if (gate.lost) throw new Error(GATE_LOST);
    warnAddonConnectsDirectly();
    const result = await embedded.start(radHome, 'FreedomBrowser');
    // The gate went while the node started: it never runs ungated.
    if (gate.lost) {
      await stopNode({ error: GATE_LOST });
      return getCurrentStatus();
    }
    updateService('radicle', {
      api: 'radapi://local',
      gateway: 'radapi://local',
      mode: MODE.EMBEDDED,
    });
    setStatusMessage('radicle', null);
    updateState(STATUS.RUNNING);
    log.info('[Radicle] Embedded node started:', result.did);
    void connectAndSeedDefault();
    return getCurrentStatus();
  } catch (err) {
    clearService('radicle');
    // A wait for the gate a stop gave up: nothing started, nothing failed.
    if (err?.name === 'RadicleGateError' && err.code === 'cancelled') {
      updateState(STATUS.STOPPED);
    } else {
      updateState(STATUS.ERROR, err.message);
    }
    return getCurrentStatus();
  } finally {
    // A start that left no node holds no gate.
    if (!embedded.isStarted()) await releaseHomeGate();
  }
}

/**
 * The node on the freedom-radicled service (radicle/radicled-node.js;
 * freedom-core design 0008, step 6). Its start lasts until it is up: through
 * a wait for the vault's unlock, the switch and restarts. A stop takes it
 * over at once (stopRadicle aborts `signal`): before the start has run, while
 * the last node's process ends, while the home is prepared, and once the
 * node exists, whatever it waits for. The start then returns at once,
 * changing nothing, and the stop's own op, queued after it, publishes the
 * state. So a stop never waits for an unlock.
 */
async function startServiceInternal({ signal = null } = {}) {
  if (signal?.aborted) return getCurrentStatus();
  // One node at a time: one that is starting, waiting for the unlock or
  // restarting is this start already.
  if (currentState === STATUS.RUNNING || serviceNode) return getCurrentStatus();
  // A new start: the Retry after "still repairing" among them.
  quarantineView.starting();
  if (isDisabledForProfile()) {
    updateService('radicle', { api: null, gateway: null, mode: MODE.DISABLED });
    setStatusMessage('radicle', 'Node disabled for this profile');
    updateState(STATUS.STOPPED);
    return getCurrentStatus();
  }
  const identityBlock = nodeBlockReason('radicle');
  if (identityBlock) {
    clearService('radicle');
    updateState(STATUS.ERROR, identityBlock);
    return getCurrentStatus();
  }
  const { RadicledNode, DEFAULT_ALIAS } = radicledNodeModule();
  if (!RadicledNode.isAvailable()) {
    clearService('radicle');
    updateState(STATUS.ERROR, 'freedom-radicled binary not found');
    return getCurrentStatus();
  }

  updateState(STATUS.STARTING);
  let radHome;
  try {
    // A node that failed may still be ending, its process holding the
    // home: the new one, which spawns a fresh process (the Retry after
    // "still repairing" among them), starts after it. A stop meanwhile
    // waits for that end itself.
    if ((await untilAborted(lastServiceNode?.stop(), signal)) === ABORTED) {
      return getCurrentStatus();
    }
    lastServiceNode = null;
    // A legacy home's carry-over, if one is due, runs under the gate of its
    // own (profile-paths.js) and is done by now.
    radHome = await untilAborted(prepareRadicleDataDir(), signal);
    if (radHome === ABORTED) return getCurrentStatus();
  } catch (err) {
    if (signal?.aborted) return getCurrentStatus();
    clearService('radicle');
    updateState(STATUS.ERROR, err.message);
    return getCurrentStatus();
  }
  // Again at the boundary: an identity write may have begun meanwhile.
  const blockedNow = nodeBlockReason('radicle');
  if (blockedNow) {
    clearService('radicle');
    updateState(STATUS.ERROR, blockedNow);
    return getCurrentStatus();
  }
  const node = new RadicledNode({
    home: radHome,
    lockDir: getLockDir(),
    ownHome: getRadicledHomeDir(),
    alias: DEFAULT_ALIAS,
    // The switch keeps the alias the home has (setNodeAlias's).
    switchAlias: () => getNodeAlias() || DEFAULT_ALIAS,
    shellVersion: app?.getVersion?.(),
    log,
    // Its policy (plan B18): a change of it is a new process.
    network: profileRadicleNetwork(),
    onFailure: (reason, failed) => handleServiceNodeFailure(reason, failed),
    onChange: (state, changed) => handleServiceNodeChange(state, changed),
    onQuarantine: (_count, changed) => {
      if (changed === serviceNode) void quarantineView.changed(changed);
    },
  });
  serviceNode = node;
  // The service's reads (radicle-embedded.js; 0008, "JSON results") go to
  // the running generation of the node this manager holds, if any.
  embedded.setServiceNodeSource(() => serviceNode);
  // From here on the stop is the node's: stopRadicle stops it at once too.
  signal?.addEventListener('abort', () => void node.stop(), { once: true });
  const started = await node.start();
  // A stop took it over meanwhile: its own op, queued after this one,
  // publishes the state.
  if (serviceNode !== node || node.stopping || signal?.aborted) return getCurrentStatus();
  if (!started) {
    serviceNode = null;
    lastServiceNode = node;
    clearService('radicle');
    quarantineView.stopped({ repairing: stillRepairing(node) });
    updateState(STATUS.ERROR, node.failureReason || 'Failed to start the Radicle node');
    return getCurrentStatus();
  }
  updateService('radicle', {
    api: 'radapi://local',
    gateway: 'radapi://local',
    mode: MODE.EMBEDDED,
  });
  setStatusMessage('radicle', null);
  updateState(STATUS.RUNNING);
  log.info('[Radicle] freedom-radicled node started:', node.activeIdentity()?.did);
  seedGeneration(node);
  void quarantineView.running(node);
  return getCurrentStatus();
}

/**
 * Today's background network start (connectAndSeedDefault: the seeds, then
 * the default repository's clone), on the service node's process that has
 * just come up: once for each process, the first and each crash's restart
 * alike, since each is a new node to the network (0008, "Start, stop and
 * reconciliation", step 7). A process that only went down and up again by
 * its stats doesn't run it twice.
 */
function seedGeneration(node) {
  const generation = node.generation;
  if (generation === null || currentState !== STATUS.RUNNING) return;
  if (seededGeneration?.node === node && seededGeneration.generation === generation) return;
  seededGeneration = { node, generation };
  void connectAndSeedDefault(serviceNetwork(node));
}

// The service node gave up after it was up (0008, "Crashes and restarts":
// three crashes in 60 s, a restart's start step error): the error state,
// with its reason. The user's start spawns a fresh one.
function handleServiceNodeFailure(reason, node) {
  if (node !== serviceNode) return;
  serviceNode = null;
  lastServiceNode = node;
  clearService('radicle');
  quarantineView.stopped({ repairing: stillRepairing(node) });
  updateState(STATUS.ERROR, reason);
}

// The service node went down for a restart, or came back; or its spawn
// waits for the vault's unlock (0008, "When the node can start"), or for
// Tor's endpoint while the profile routes Radicle through Tor (plan B18),
// which the status says while the node stays STARTING.
function handleServiceNodeChange(state, node) {
  if (node !== serviceNode) return;
  if (state === 'waiting') {
    setStatusMessage('radicle', 'Waiting for the vault to be unlocked');
  } else if (state === 'waiting-tor') {
    setStatusMessage('radicle', 'Waiting for Tor');
  } else if (state === 'restarting' && currentState === STATUS.RUNNING) {
    setStatusMessage('radicle', 'Node restarting');
    updateState(STATUS.STARTING);
  } else if (state === 'running' && currentState === STATUS.STARTING) {
    setStatusMessage('radicle', null);
    updateState(STATUS.RUNNING);
    // A crash's restart is a new process, which seeds again, and whose
    // reconciliation reported the quarantine anew.
    seedGeneration(node);
    void quarantineView.running(node);
  }
}

// Stops the service node: resolves once its process has exited, the proof
// it stopped, which the add-on's `isStarted()` gave (R-8). `error` is what
// the stop leaves as the status's error, if anything. The node stays the
// last one until that proof. A stop that rejects proved nothing: as the
// add-on's, it records the error and throws, and the node stays the last
// one, so a later stop asks it again (RadicledNode's stop runs again after
// one that rejected), and a start or an alias change waits for that proof
// first. The home's gate, which the process holds while it lives, keeps
// every other writer out meanwhile.
async function stopServiceNode({ error = null } = {}) {
  const node = serviceNode ?? lastServiceNode;
  if (!node && currentState === STATUS.STOPPED) return;
  updateState(STATUS.STOPPING);
  serviceNode = null;
  lastServiceNode = node;
  quarantineView.stopped();
  try {
    await node?.stop();
  } catch (err) {
    clearService('radicle');
    updateState(STATUS.ERROR, err?.message || UNPROVED_STOP_MESSAGE);
    throw err;
  }
  if (lastServiceNode === node) lastServiceNode = null;
  clearService('radicle');
  updateState(error ? STATUS.ERROR : STATUS.STOPPED, error);
}

function startRadicle() {
  // Made as the start is asked for, so a stop asked for after it gives up
  // its gate wait (the add-on's) or the start itself (the service's) even
  // before the start has begun.
  const { signal, done } = startCancel();
  const started = enqueueLifecycle(() => startRadicleInternal({ signal }));
  started.then(done, done);
  return started;
}

// Stop the node, on its backend.
function stopNode(options = {}) {
  return onService() ? stopServiceNode(options) : stopAddonNode(options);
}

// Stop the add-on's node. Resolves once the add-on proved it stopped (its
// shutdown joined the node's thread), and its home's gate is let go;
// otherwise records the error and throws, the gate still held. `error` is
// what a proved stop leaves as the status's error (the gate's loss), if
// anything.
async function stopAddonNode({ error = null } = {}) {
  // Stopped, and proved stopped: the add-on no longer counts it as started.
  if (currentState === STATUS.STOPPED && !embedded.isStarted()) return;
  updateState(STATUS.STOPPING);
  try {
    await embedded.shutdown();
  } catch (err) {
    clearService('radicle');
    updateState(STATUS.ERROR, err.message);
    throw err;
  }
  // Proved stopped: the gate goes last.
  await releaseHomeGate();
  clearService('radicle');
  updateState(error ? STATUS.ERROR : STATUS.STOPPED, error);
}

async function stopRadicleInternal() {
  try {
    await stopNode();
  } catch {
    // Reported through the status.
  }
  return getCurrentStatus();
}

function stopRadicle() {
  // A start still waiting for the home's gate gives up at once.
  for (const gateWait of gateWaits) gateWait.abort();
  // The service node stops at once too, whatever it waits for (an unlock, a
  // restart's back-off, its start steps): `rad.shutdown` goes now, and its
  // start settles, so this stop's own op runs next.
  void serviceNode?.stop();
  return enqueueLifecycle(stopRadicleInternal);
}

/**
 * The Radicle leg of the quit's wind-down (index.js). Under the service,
 * 0008's 10 s leg ("Start, stop and reconciliation", Quit): `rad.shutdown`
 * goes at once, the process is killed 10 s after it, and the leg ends once
 * it has exited, or 1 s after the kill whatever happened, which keeps it
 * under SHUTDOWN_WATCHDOG_MS's 20 s beside Tor's equal leg. The add-on's
 * stop is today's.
 */
function stopRadicleAtQuit({ setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const stopped = stopRadicle();
  if (!onService()) return stopped;
  const { SHUTDOWN_GRACE_MS } = require('./radicle/radicled-client');
  return new Promise((resolve) => {
    const timer = setTimer(() => {
      log.warn('[Radicle] freedom-radicled did not stop within the quit leg');
      resolve(getCurrentStatus());
    }, SHUTDOWN_GRACE_MS + QUIT_REAP_MS);
    timer?.unref?.();
    const settle = () => {
      clearTimer(timer);
      resolve(getCurrentStatus());
    };
    stopped.then(settle, settle);
  });
}

// ---- the running generation's identity, and write admission ----

/**
 * The running node's identity under the service (freedom-core design 0008,
 * Main's side, "The active identity belongs to the generation"):
 * `rad.identity`'s reply for the generation that runs now, `{ did, nid,
 * alias, ephemeral }`, kept and dropped with it (radicle/radicled-node.js).
 * The same frozen object while that generation runs, so a value kept for it
 * (cob-service.js's identity) can be told from one kept for another. Null
 * with no generation running, and under the add-on, whose paths are
 * today's.
 */
function activeRadicleIdentity() {
  if (!onService()) return null;
  return serviceNode?.activeIdentity() ?? null;
}

// What main answers for a COB write or the import while the running
// generation's key is a throwaway one (0008, "Profiles without a vault",
// Errors `needs_vault`).
const NEEDS_VAULT = 'needs_vault';
const NEEDS_VAULT_MESSAGE =
  "Radicle is running with a throwaway key and can't publish. Restart Radicle once your identity is set up.";

/**
 * Whether main may send a COB write or the import now (0008, Main's side):
 * `{ reason: 'needs_vault', message }` while the service's running
 * generation is `ephemeral`, else null. Main refuses such a write before
 * anything is sent, and the service would refuse it again.
 *
 * The running generation alone decides: creating, locking, unlocking or
 * deleting the vault changes nothing until the next start, so a throwaway
 * node keeps refusing after a vault is created, and a node with the derived
 * key keeps admitting after a lock or a delete. With no generation running
 * the write's own path answers (the node isn't running). Under the add-on,
 * null: today's paths.
 */
function radicleWriteRefusal() {
  return activeRadicleIdentity()?.ephemeral === true
    ? { reason: NEEDS_VAULT, message: NEEDS_VAULT_MESSAGE }
    : null;
}

function requireRunning() {
  return currentState === STATUS.RUNNING
    ? null
    : failure('RADICLE_NOT_RUNNING', 'Radicle node is not running');
}

// The seed paths' reads. Under the service each is collected, its value
// used inside its scope (0008, "JSON results"): none leaves it.
async function repoExists(rid) {
  try {
    if (onService()) await embedded.callScoped('repo_info', { rid }, async () => {});
    else await embedded.repoInfo(rid);
    return true;
  } catch {
    return false;
  }
}

async function getSeederCount(rid) {
  if (onService()) {
    return embedded.callScoped('seeders', { rid }, async (info) => info?.seeding);
  }
  return (await embedded.seeders(rid)).seeding;
}

// The fetch: the add-on's clone, or under the service `rad.clone` with its
// `rad.progress` events (radicle-embedded.js), whose peer failures past 8
// may come folded into one summary (seed-status.js).
function startTrackedFetch(rid, onStatus) {
  const publishStatus = (status) => {
    onStatus?.(status);
    if (
      status?.progress?.phase === 'connecting' ||
      status?.progress?.phase === 'fetching' ||
      status?.state !== 'fetching'
    ) {
      void pushInfoUpdate();
    }
  };
  const status = seedStatus.startFetch(rid, {
    fetchRepo: (value, onProgress) =>
      embedded.cloneRepoWithProgress(value, 120000, onProgress),
    getSeeders: getSeederCount,
    onStatus: publishStatus,
  });
  return success({ status });
}

/**
 * Seed a repository: the native fetch writes the seeding policy as it
 * replicates, so this commits the user's disk and bandwidth. Consent for
 * that commitment is the caller's job — every entry point either belongs
 * to the browser's own UI or sits behind the provider's per-repo prompt.
 */
async function seedRepository(rid, onStatus) {
  const unavailable = requireRunning();
  if (unavailable) return unavailable;
  const fullRid = validateAndNormalizeRid(rid);
  if (!fullRid) return failure('INVALID_RID', 'Invalid Radicle Repository ID', { rid });
  return startTrackedFetch(fullRid, onStatus);
}

async function isSeeded(fullRid) {
  const seeded = (repos) => Array.isArray(repos) && repos.some((repo) => repo?.rid === fullRid);
  try {
    if (onService()) {
      return await embedded.callScoped('list_seeded_repos', {}, async (repos) => seeded(repos));
    }
    return seeded(await embedded.listSeededRepos());
  } catch (err) {
    log.warn(
      `[Radicle] Could not read seeding policies for ${redactForLog(fullRid)}:`,
      redactForLog(err.message)
    );
    return false;
  }
}

/**
 * Re-run the network fetch for an ALREADY-seeded repository — the retry
 * path after a failed fetch (`radicle_sync`, and the sidebar's sync
 * action).
 *
 * This deliberately does NOT fall through to seedRepository. The native
 * fetch writes a persistent seeding policy as a side effect, so aliasing
 * the two would let anything holding only the lightweight connection
 * grant commit the user to replicating an arbitrary repo — exactly what
 * seeding gates behind a per-repo consent prompt. Unknown repos are
 * rejected, and a policy lookup that fails counts as "not seeded".
 *
 * `guard(start)`, a page's (freedom-core design 0011, PRQ-8b): run after
 * the policy's read, the last wait before the fetch, it checks the page
 * again and starts the fetch in the same run, or resolves null to start
 * nothing.
 */
async function refetchRepository(rid, onStatus, { guard } = {}) {
  const unavailable = requireRunning();
  if (unavailable) return unavailable;
  const fullRid = validateAndNormalizeRid(rid);
  if (!fullRid) return failure('INVALID_RID', 'Invalid Radicle Repository ID', { rid });
  if (!(await isSeeded(fullRid))) {
    return failure('NOT_SEEDED', 'Repository is not seeded — seed it before syncing', {
      rid: fullRid,
    });
  }
  if (typeof guard !== 'function') return startTrackedFetch(fullRid, onStatus);
  const started = await guard(() => startTrackedFetch(fullRid, onStatus));
  return started ?? failure('REFUSED', 'The fetch was not started', { rid: fullRid });
}

async function getSeedFetchStatus(rid, onStatus) {
  const fullRid = validateAndNormalizeRid(rid);
  if (!fullRid) return failure('INVALID_RID', 'Invalid Radicle Repository ID', { rid });
  if (onStatus) seedStatus.subscribe(fullRid, onStatus);
  const status = await seedStatus.getStatus(fullRid, {
    repoExists,
    getSeeders: getSeederCount,
  });
  return success({ status });
}

function unsubscribeSeedStatus(listener) {
  seedStatus.unsubscribe(listener);
}

async function cancelCloneWithRetry(rid) {
  const delays = [0, 10, 25, 50, 100];
  for (const delay of delays) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const result = await embedded.cancelClone(rid);
      if (result?.cancelled) return true;
    } catch (err) {
      log.warn(
        `[Radicle] Could not request clone cancellation for ${redactForLog(rid)}:`,
        redactForLog(err.message)
      );
      return false;
    }
  }
  return false;
}

/** Whether `err` is a write's `outcome_unknown` on the service: an unseed
 * it took and didn't confirm (0008, Writes), which may have been made. */
const outcomeUnknown = (err) => err?.code === 'outcome_unknown';

/**
 * Stop seeding `rid`. Under the service it is `rad.unseed` (0008, Writes),
 * on the generation running when it is asked: a write, so one whose outcome
 * main can't know answers OUTCOME_UNKNOWN and is never sent again, not even
 * as the re-apply after a fetch in flight.
 */
async function unseedRepository(rid) {
  const unavailable = requireRunning();
  if (unavailable) return unavailable;
  const fullRid = validateAndNormalizeRid(rid);
  if (!fullRid) return failure('INVALID_RID', 'Invalid Radicle Repository ID', { rid });
  const fetchDone = seedStatus.cancelFetch(fullRid);
  const cancellation = fetchDone ? cancelCloneWithRetry(fullRid) : Promise.resolve(false);
  const unseeded = embedded.unseedRepo(fullRid);
  // Heartwood's pack transfer is a blocking operation, so native
  // cancellation can only be observed when that call returns. Re-apply
  // the policy afterward to prevent a late clone from leaving the repo
  // seeded after the user explicitly unseeded it, even if the immediate
  // unseed attempt fails. On the service, not after an unseed whose outcome
  // is unknown: that would send it again.
  if (fetchDone) {
    const again = onService()
      ? unseeded.then(
          () => true,
          (err) => !outcomeUnknown(err)
        )
      : true;
    void Promise.all([fetchDone, cancellation, again])
      .then(([, , reapply]) => (reapply ? embedded.unseedRepo(fullRid) : undefined))
      .catch((err) =>
        log.warn(
          `[Radicle] Final unseed failed for ${redactForLog(fullRid)}:`,
          redactForLog(err.message)
        )
      );
  }
  try {
    await unseeded;
    await pushInfoUpdate();
    return success();
  } catch (err) {
    if (outcomeUnknown(err)) {
      return failure('OUTCOME_UNKNOWN', OUTCOME_UNKNOWN_MESSAGE, { rid: fullRid });
    }
    return failure('UNSEED_FAILED', err.message, { rid: fullRid });
  }
}

// Under the service (0008, "JSON results"): the counts from the composed
// `node_info`, collected, beside the libradicle build the process links and
// the confinement it got, for the nodes panel (design 0010, step 5). Its
// `repos_total` is null when the service couldn't list the repositories,
// as today's count is; a `node_info` that fails, `status` with it, is
// GET_CONNECTIONS_FAILED.
async function getServiceConnections() {
  const node = serviceNode;
  const diagnostics = {
    version: node?.version ?? null,
    confinement: node?.confinement ?? null,
    service: node?.buildInfo()?.service.version ?? null,
  };
  const unavailable = requireRunning();
  if (unavailable) return { ...unavailable, count: 0, reposCount: null, ...diagnostics };
  try {
    const { count, reposCount } = await embedded.callScoped('node_info', {}, async (info) => {
      if (typeof info?.repos_error === 'string') {
        log.warn(
          '[Radicle] Could not read seeded repository count:',
          redactForLog(info.repos_error)
        );
      }
      return {
        count: Number.isSafeInteger(info?.connected_peers) ? info.connected_peers : 0,
        reposCount: Number.isSafeInteger(info?.repos_total) ? info.repos_total : null,
      };
    });
    return success({ count, reposCount, ...diagnostics });
  } catch (err) {
    return failure('GET_CONNECTIONS_FAILED', err.message, undefined, {
      count: 0,
      reposCount: null,
      ...diagnostics,
    });
  }
}

async function getConnections() {
  if (onService()) return getServiceConnections();
  const unavailable = requireRunning();
  if (unavailable) {
    return {
      ...unavailable,
      count: 0,
      reposCount: null,
      version: embedded.getVersion(),
    };
  }
  try {
    const { connectedPeers } = await embedded.status();
    let reposCount = null;
    try {
      const repos = await embedded.listRepos();
      reposCount = Array.isArray(repos) ? repos.length : null;
    } catch (err) {
      log.warn('[Radicle] Could not read seeded repository count:', redactForLog(err.message));
    }
    return success({
      count: connectedPeers,
      reposCount,
      version: embedded.getVersion(),
    });
  } catch (err) {
    return failure('GET_CONNECTIONS_FAILED', err.message, undefined, {
      count: 0,
      reposCount: null,
      version: embedded.getVersion(),
    });
  }
}

function getCurrentStatus() {
  return { status: currentState, error: lastError };
}

/** Radicle's repair as the chrome shows it (radicle-quarantine.js): `{
 * repairing, count, entries }`. */
function getRadicleRepair() {
  return quarantineView.snapshot();
}

/** Remove, for the quarantined repository the chrome showed with that
 * `qid` (0008, "The escape"): `rad.remove_repo { rid, qid }`, refused
 * before anything is sent for any other pair. */
function removeQuarantinedRepo(rid, qid) {
  return quarantineView.remove(rid, qid);
}

function getRadicleDataPath() {
  return getRadicleDataDir();
}

function setUseInjectedIdentity(enabled) {
  useInjectedIdentity = Boolean(enabled);
}

function hasInjectedIdentity() {
  return useInjectedIdentity;
}

function checkBinary() {
  return onService() ? radicledNodeModule().RadicledNode.isAvailable() : embedded.isAvailable();
}

function getNodeAlias() {
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(getRadicleDataDir(), 'config.json'), 'utf8')
    );
    return config?.node?.alias || null;
  } catch {
    return null;
  }
}

function isValidAlias(alias) {
  return (
    typeof alias === 'string' &&
    alias.length > 0 &&
    Buffer.byteLength(alias, 'utf8') <= 32 &&
    // eslint-disable-next-line no-control-regex
    !/[\s\u0000-\u001f\u007f]/.test(alias)
  );
}

function setNodeAlias(alias) {
  if (!isValidAlias(alias)) {
    return Promise.resolve(failure(
      'INVALID_ALIAS',
      'Alias must be 1–32 bytes with no whitespace or control characters'
    ));
  }
  if (onService()) return setServiceNodeAlias(alias);
  return enqueueLifecycle(async () => {
    if (stopUnproved()) {
      return failure('RADICLE_NOT_STOPPED', UNPROVED_STOP_MESSAGE);
    }
    const restart = currentState === STATUS.RUNNING;
    if (restart) {
      await stopRadicleInternal();
      // A stop that wasn't proved: nothing is written or restarted.
      if (stopUnproved()) return failure('RADICLE_NOT_STOPPED', lastError || UNPROVED_STOP_MESSAGE);
    }
    const radHome = await prepareRadicleDataDir();
    try {
      await writeAlias(radHome, alias);
    } catch (err) {
      return failure('ALIAS_WRITE_FAILED', err.message);
    }
    if (restart) await startRadicleInternal();
    return success({ alias, restarted: restart });
  });
}

/**
 * Rewrites `node.alias` in the home's config.json, with the node stopped,
 * under the home's gate alone (freedom-core design 0008, "Identity changes"
 * and the parity table's `alias`): no other writer of the home, the service
 * among them, runs while the alias is rewritten, and the core isn't
 * involved. The file is replaced whole (lib/atomic-file.js), never written
 * in place: a write that fails leaves the old file, complete, for the start
 * after it. Throws if it wrote nothing: the gate refused (another writer
 * holds the home) or lost before the write, or the write failed.
 */
async function writeAlias(radHome, alias) {
  const configPath = path.join(radHome, 'config.json');
  await withRadicleGate(radHome, (gate) => {
    let config = {};
    if (fs.existsSync(configPath)) config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.node = config.node || {};
    config.node.alias = alias;
    if (gate.gated && !gate.held()) {
      throw new Error("The Radicle home's lock was lost; the alias was not written");
    }
    const { durable } = writeFileAtomicSync(configPath, JSON.stringify(config, null, 2));
    if (!durable) log.warn('[Radicle] The alias is written, but its flush to disk failed');
  });
}

/**
 * setNodeAlias under the service (freedom-core design 0008, "Identity
 * changes" and the parity table's `alias`): the add-on's steps, in one
 * lifecycle-queue operation.
 *  - A node that runs, or restarts after a crash, stops, and its process's
 *    exit proves it; a stop that proves nothing answers RADICLE_NOT_STOPPED,
 *    with nothing written or started. A node that failed may still be
 *    ending: the write waits for its exit.
 *  - The alias is written under the home's gate (`writeAlias`).
 *  - The node that ran starts again, whatever the write answered. Its start
 *    is a new process, and `rad.start`'s alias names only a home that has
 *    none, so the node reads the new alias from config.json (its
 *    `identity.alias`). The start's cancel is registered with the request,
 *    as a re-key's (withServiceStopped): a stop asked for from then on,
 *    while this op still waits in the queue (behind a start, say) as much
 *    as once it runs, gives the start up.
 * `restarted` says whether the node is running again.
 */
function setServiceNodeAlias(alias) {
  // A node runs, or a start is asked for and not yet settled (each holds a
  // cancel until it settles): there may be one to start again.
  const mayRestart = currentState === STATUS.RUNNING || serviceNode !== null || gateWaits.size > 0;
  const restart = mayRestart ? startCancel() : null;
  const changed = enqueueLifecycle(async () => {
    const wasUp = currentState === STATUS.RUNNING || serviceNode !== null;
    try {
      if (wasUp) await stopNode();
      else await lastServiceNode?.stop();
    } catch (err) {
      return failure('RADICLE_NOT_STOPPED', err?.message || UNPROVED_STOP_MESSAGE);
    }
    let written;
    try {
      await writeAlias(await prepareRadicleDataDir(), alias);
      written = success({ alias, restarted: false });
    } catch (err) {
      written = failure('ALIAS_WRITE_FAILED', err.message);
    }
    if (wasUp && restart && !restart.signal.aborted) {
      const restarted = await startRadicleInternal({ signal: restart.signal });
      if (restarted.status !== STATUS.RUNNING && !restart.signal.aborted) {
        log.warn('[Radicle] Node did not restart after the alias change:', restarted.error);
      }
      if (written.success) written.restarted = restarted.status === STATUS.RUNNING;
    }
    return written;
  });
  if (restart) changed.then(restart.done, restart.done);
  return changed;
}

// PRIVATE MODE GUARD (R-9): seeding writes a lasting seeding policy and
// fetches the repository into storage, which a private window leaves behind
// only when the user allows it: with Allow seeding from private windows on
// (freedom-core design 0008, "Private windows", question 11), and once they
// have confirmed that seed in main's prompt. Off, the default, a private
// window can't seed. Both checks fail closed: a sender whose window can no
// longer be read counts as private, and has no window to be asked in, so it
// is refused either way. Syncing stays refused in private windows whatever
// the setting says, and so does the page-facing provider, which refuses a
// private window's every request (radicle-provider-ipc.js, page-documents.js).
const PRIVATE_SEED_FAILURE = () =>
  failure('RADICLE_PRIVATE_WINDOW', 'Seeding is not available in private windows');

/** Whether the profile allows seeding from private windows: its "Allow
 * seeding from private windows" setting (settings-store.js), off by default.
 * A settings read that fails counts as off. */
function allowsPrivateSeeding() {
  try {
    return require('./settings-store').loadSettings().allowPrivateRadicleSeeding === true;
  } catch {
    return false;
  }
}

/**
 * Whether the node announces the repositories it seeds to its peers (0008,
 * "Seeding and serving"): always, for now. The inventory setting, "Don't
 * announce what I seed" (0008, question 12), is a later step. Once it
 * exists, `seedsAnnounced` reads it, and the private-seed prompt below
 * words itself by the answer, and asks again if it changes while the
 * prompt is open. Its key isn't read before then: a value only a
 * hand-edited file could hold would have the prompt say the node announces
 * nothing while it still does. Anything but `false` reads as announced, the
 * wording that says more.
 */
let seedsAnnounced = () => true;
function announcesSeeds() {
  try {
    return seedsAnnounced() !== false;
  } catch {
    return true;
  }
}

/** Test-only: stands in for the inventory setting's read until it exists
 * (no argument puts back "always"). */
function _setSeedsAnnouncedForTests(read) {
  seedsAnnounced = typeof read === 'function' ? read : () => true;
}

/**
 * Whether `event`'s sender may seed: 'public' for a known normal window's;
 * 'private' for a known private window's while the profile allows seeding
 * from private windows, a seed the user confirms first; else 'refused',
 * which also takes a sender main can't place in a known window.
 */
function seedAccess(event) {
  const kind = classifyWebContents(event?.sender);
  if (kind === 'public') return 'public';
  return kind === 'private' && allowsPrivateSeeding() ? 'private' : 'refused';
}

/**
 * The prompt a private window's seed waits on (0008, question 11): it names
 * the repository, and says it stays in the profile after the window closes,
 * and, while the node announces what it seeds, that its peers are told.
 * `announced` is for the tests of both wordings.
 */
function privateSeedPrompt(fullRid, { announced = announcesSeeds() } = {}) {
  const stays = 'It stays in this profile after the private window closes';
  return {
    type: 'question',
    title: 'Seed from a private window',
    message: 'Seed this repository from a private window?',
    detail: `${fullRid}\n\n${
      announced ? `${stays}, and your Radicle node announces it to its peers.` : `${stays}.`
    }`,
    buttons: ['Cancel', 'Seed'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

// The private windows with a seed prompt open: one prompt at a time each.
const seedPromptsOpen = new Set();

/** The window a private seed's prompt is shown over: the one holding the
 * asking page (a webview's host), or null when there is none to ask in. */
function promptWindowOf(contents) {
  try {
    const host = contents?.hostWebContents || contents;
    const win = host ? BrowserWindow.fromWebContents(host) : null;
    return win && !win.isDestroyed() ? win : null;
  } catch {
    return null;
  }
}

// At most this many prompts for one private-window seed: a first, and up
// to two more if announcing keeps changing from another window meanwhile.
const PRIVATE_SEED_PROMPTS = 3;

// The answer when announcing changed after each of those prompts: nothing
// is seeded, the window's prompt is released, and the user may start a
// fresh seed. RADICLE_PRIVATE_WINDOW's code, as it is this window's seed
// that isn't available now, with a message that says why.
const PRIVATE_SEED_UNSETTLED = () =>
  failure(
    'RADICLE_PRIVATE_WINDOW',
    'Seeding was not started: whether Radicle announces what it seeds kept changing. Try again.'
  );

/** Whether `win` is gone; a check that throws counts as gone. */
function windowGone(win) {
  try {
    return win.isDestroyed();
  } catch {
    return true;
  }
}

/**
 * Main's prompt for a private window's seed, until the user's answer holds
 * for the window and the settings as they are then: true on a Seed given to
 * the prompt's own wording, else a refusal or a Cancel, as `{ refused }`.
 * After each answer, before anything else, the window must still be there:
 * one gone by then has no one to have asked, and is refused, whatever the
 * answer. Then both settings are read again, as either may change from
 * another window while the prompt is open. Seeding turned off refuses, as
 * when it's off. Announcing changed asks again, with the wording that now
 * holds, rather than seed on a consequence the user wasn't told; after
 * PRIVATE_SEED_PROMPTS prompts it is refused instead (PRIVATE_SEED_UNSETTLED).
 */
async function askPrivateSeed(win, fullRid) {
  const cancelled = { refused: failure('RADICLE_SEED_CANCELLED', 'Seeding was cancelled') };
  for (let prompt = 1; ; prompt += 1) {
    const announced = announcesSeeds();
    let answer = null;
    try {
      answer = await dialog.showMessageBox(win, privateSeedPrompt(fullRid, { announced }));
    } catch (err) {
      log.warn('[Radicle] The private-window seed prompt failed:', err?.message || err);
    }
    if (windowGone(win)) return { refused: PRIVATE_SEED_FAILURE() };
    if (answer?.response !== 1) return cancelled;
    if (!allowsPrivateSeeding()) return { refused: PRIVATE_SEED_FAILURE() };
    if (announcesSeeds() === announced) return true;
    if (prompt >= PRIVATE_SEED_PROMPTS) return { refused: PRIVATE_SEED_UNSETTLED() };
  }
}

/**
 * A seed from a private window, with Allow seeding from private windows on:
 * what seedRepository would refuse is refused before the prompt, so the
 * user is never asked about a seed that can't start. Then main's prompt
 * (askPrivateSeed), and on its Seed, the seed a normal window's would be,
 * but for main's private-window log redaction, which its work keeps. The
 * repository then stays after the window closes: nothing of a private
 * window's cleanup touches Radicle.
 */
async function seedFromPrivateWindow(event, rid, onStatus) {
  const unavailable = requireRunning();
  if (unavailable) return unavailable;
  const fullRid = validateAndNormalizeRid(rid);
  if (!fullRid) return failure('INVALID_RID', 'Invalid Radicle Repository ID', { rid });
  const win = promptWindowOf(event?.sender);
  if (!win) return PRIVATE_SEED_FAILURE();
  if (seedPromptsOpen.has(win.id)) {
    return failure('RADICLE_SEED_PENDING', 'A seed in this window is waiting for your answer');
  }
  seedPromptsOpen.add(win.id);
  let asked;
  try {
    asked = await askPrivateSeed(win, fullRid);
  } finally {
    seedPromptsOpen.delete(win.id);
  }
  if (asked !== true) return asked.refused;
  return runWithPrivateLogContext(true, () => seedRepository(fullRid, onStatus));
}

/**
 * Run `work` with the node stopped (R-8): the wipe and key write of an
 * identity re-injection, which must never run under a live node. Under the
 * service, the identity change: the core's write, which takes the home's
 * gate the stopped process let go (freedom-core design 0008, "Identity
 * changes"; identity-manager.js changeRadicleIdentityOnService).
 *
 * One lifecycle-queue operation, so every start, stop, alias change and
 * other re-key queues behind it. Inside it, once the earlier operations
 * have run:
 *  - it notes whether the node is running,
 *  - stops it and requires proof that it stopped: the add-on's (a stop
 *    without that proof throws, and `work` never runs), or under the
 *    service the process's exit,
 *  - awaits `work`,
 *  - and in `finally` starts the node again if it was running: as the new
 *    identity, or as the old one when `work` failed before its key write.
 *    A start the identity write left blocked (node-identity-guard.js) is
 *    refused with its reason: the node stays stopped.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<T>} work's result
 */
function withRadicleStopped(work) {
  if (onService()) return withServiceStopped(work);
  return enqueueLifecycle(async () => {
    const wasRunning = currentState === STATUS.RUNNING || embedded.isStarted();
    await stopNode();
    if (embedded.isStarted()) {
      throw new Error('The Radicle node did not stop, so its data was not reset');
    }
    try {
      return await work();
    } finally {
      if (wasRunning) {
        const restarted = await startRadicleInternal();
        if (restarted.status !== STATUS.RUNNING) {
          log.warn('[Radicle] Node did not restart after the re-key:', restarted.error);
        }
      }
    }
  });
}

/**
 * withRadicleStopped under the service. When it is asked for, a start asked
 * for and not yet settled, and the node, stop at once, as for stopRadicle:
 * the start may be waiting for the vault, and this op would otherwise queue
 * behind it. If either was running or starting, the node starts again after
 * the work, and that restart's cancel is registered now, with the re-key's
 * request: a stop asked for at any point of the re-key, its work included,
 * gives the restart up, before it has begun or once it has.
 */
function withServiceStopped(work) {
  const startPending = gateWaits.size > 0;
  for (const start of gateWaits) start.abort();
  const wasRunning = currentState === STATUS.RUNNING || serviceNode !== null || startPending;
  void serviceNode?.stop();
  const restart = wasRunning ? startCancel() : null;
  const rekey = enqueueLifecycle(async () => {
    await stopNode();
    try {
      return await work();
    } finally {
      if (restart && !restart.signal.aborted) {
        const restarted = await startRadicleInternal({ signal: restart.signal });
        if (restarted.status !== STATUS.RUNNING && !restart.signal.aborted) {
          log.warn('[Radicle] Node did not restart after the re-key:', restarted.error);
        }
      }
    }
  });
  if (restart) rekey.then(restart.done, restart.done);
  return rekey;
}

// ---- the import, on the service (plan B14) ----

// What the import answers when main refuses it before anything runs: the
// GitHub bridge's codes.
const importRefusal = (code, message) => Object.assign(new Error(message), { code });

/**
 * `importRepo` on the service (freedom-core design 0010, D5; design 0008,
 * Writes "Import"): `{ rid }` for the working copy `source`, imported by
 * freedom-radicled's one-shot import process (radicle/radicled-import.js).
 *
 * One lifecycle-queue operation, so starts, stops, re-keys and other
 * imports queue around it. Inside it, once the earlier operations have run:
 *  - the node must be running (`RADICLE_NOT_RUNNING` otherwise), and the
 *    running generation's key not a throwaway one (`RADICLE_NEEDS_VAULT`,
 *    0008's `needs_vault`: refused before anything is sent), nor its
 *    identity in the middle of a write (node-identity-guard.js);
 *  - it stops the node, and waits for its process's exit, so the home's
 *    gate is free;
 *  - it runs the import process, which waits for the vault's unlock if it
 *    must, reconciles the home, and imports;
 *  - and in `finally` starts the node again, whatever the import answered:
 *    after an uncertain one, that start reconciles the home again.
 *
 * A stop asked for meanwhile (stopRadicle, or a re-key's) gives up the
 * import before it is sent, with nothing imported, and gives up the start
 * after it; once the import is sent, its answer is waited for.
 */
function importRepoOnService(source, name, description, defaultBranch) {
  importsPending += 1;
  // Registered now, with the request: a stop asked for at any point
  // aborts it (stopRadicle, withServiceStopped).
  const cancel = startCancel();
  const imported = enqueueLifecycle(async () => {
    if (cancel.signal.aborted) {
      throw importRefusal('RADICLE_NOT_RUNNING', 'Radicle was stopped before the import started');
    }
    if (currentState !== STATUS.RUNNING || !serviceNode?.activeIdentity()) {
      throw importRefusal('RADICLE_NOT_RUNNING', 'Radicle node is not running');
    }
    const refusal = radicleWriteRefusal();
    if (refusal) throw importRefusal('RADICLE_NEEDS_VAULT', refusal.message);
    const blocked = nodeBlockReason('radicle');
    if (blocked) throw importRefusal('RADICLE_NOT_RUNNING', blocked);
    await stopNode();
    setStatusMessage('radicle', 'Importing a repository');
    try {
      const home = await prepareRadicleDataDir();
      return await radicledImportModule().runRadicledImport({
        home,
        lockDir: getLockDir(),
        ownHome: getRadicledHomeDir(),
        source,
        name,
        description,
        defaultBranch,
        signal: cancel.signal,
        onWaiting: () => setStatusMessage('radicle', 'Waiting for the vault to be unlocked'),
        shellVersion: app?.getVersion?.(),
        log,
      });
    } finally {
      setStatusMessage('radicle', null);
      if (!cancel.signal.aborted) {
        const restarted = await startRadicleInternal({ signal: cancel.signal });
        if (restarted.status !== STATUS.RUNNING && !cancel.signal.aborted) {
          log.warn('[Radicle] Node did not start again after the import:', restarted.error);
        }
      }
    }
  });
  const done = () => {
    importsPending -= 1;
    cancel.done();
  };
  imported.then(done, done);
  return imported;
}

/** Whether an import on the service is asked for and not yet over: the
 * node is stopped for it, and started again after it. */
function radicleImportPending() {
  return importsPending > 0;
}

embedded.setServiceImport?.(importRepoOnService);

/** The hook identity-manager's setRadicleLifecycle takes (R-8). */
function createRadicleLifecycle() {
  return { withStopped: withRadicleStopped };
}

function registerRadicleIpc() {
  ipcMain.handle(IPC.RADICLE_START, () => startRadicle());
  ipcMain.handle(IPC.RADICLE_STOP, () => stopRadicle());
  ipcMain.handle(IPC.RADICLE_GET_STATUS, () => getCurrentStatus());
  ipcMain.handle(IPC.RADICLE_CHECK_BINARY, () => ({ available: checkBinary() }));
  const pushStatus = (event) => (status) => {
    if (!event?.sender?.isDestroyed?.()) {
      event?.sender?.send?.(IPC.RADICLE_SEED_STATUS_UPDATE, status);
    }
  };

  ipcMain.handle(IPC.RADICLE_SEED, async (event, rid) => {
    const access = seedAccess(event);
    if (access === 'refused') return PRIVATE_SEED_FAILURE();
    if (isDisabledForProfile()) {
      return failure('RADICLE_DISABLED', 'Radicle is disabled for this profile');
    }
    if (!validateNonEmptyString(rid)) return failure('INVALID_RID', 'Missing repository ID');
    if (access === 'private') return seedFromPrivateWindow(event, rid, pushStatus(event));
    return seedRepository(rid, pushStatus(event));
  });
  ipcMain.handle(IPC.RADICLE_GET_SEED_AVAILABILITY, (event) => ({
    available: seedAccess(event) !== 'refused',
  }));
  ipcMain.handle(IPC.RADICLE_GET_CONNECTIONS, () => getConnections());
  ipcMain.handle(IPC.RADICLE_SYNC_REPO, (event, rid) =>
    isPrivateSender(event) ? PRIVATE_SEED_FAILURE() : refetchRepository(rid, pushStatus(event))
  );
  ipcMain.handle(IPC.RADICLE_GET_SEED_STATUS, (_event, rid) => getSeedFetchStatus(rid));
  ipcMain.handle(IPC.RADICLE_GET_REPAIR, () => getRadicleRepair());
  ipcMain.handle(IPC.RADICLE_REMOVE_QUARANTINED, (_event, rid, qid) =>
    removeQuarantinedRepo(rid, qid)
  );
}

module.exports = {
  registerRadicleIpc,
  createRadicleLifecycle,
  radicleBackendKind,
  startRadicle,
  stopRadicle,
  stopRadicleAtQuit,
  getRadicleDataPath,
  checkBinary,
  setUseInjectedIdentity,
  hasInjectedIdentity,
  getCurrentStatus,
  getRadicleRepair,
  removeQuarantinedRepo,
  getConnections,
  // The private-window seed's prompt, and its announcing read's stand-in,
  // for their tests.
  privateSeedPrompt,
  _setSeedsAnnouncedForTests,
  // The seed paths' reads, for their tests.
  repoExists,
  getSeederCount,
  isSeeded,
  seedRepository,
  unseedRepository,
  getSeedFetchStatus,
  unsubscribeSeedStatus,
  refetchRepository,
  validateAndNormalizeRid,
  getNodeAlias,
  setNodeAlias,
  isDisabledForProfile,
  syncProfileMode,
  STATUS,
  QUIT_REAP_MS,
  // The running generation's identity, and write admission (plan B10).
  activeRadicleIdentity,
  radicleWriteRefusal,
  NEEDS_VAULT,
  NEEDS_VAULT_MESSAGE,
  // The import on the service (plan B14).
  radicleImportPending,
};

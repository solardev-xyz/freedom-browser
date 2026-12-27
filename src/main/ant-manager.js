const log = require('./logger');
const { ipcMain, app } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const IPC = require('../shared/ipc-channels');
const registry = require('./networks/network-registry');
const { startAntChainBridge } = require('./swarm/ant-chain-bridge');
const { getAntDataDir } = require('./profile-paths');
const { openPrivateDir } = require('./private-files');
const keystorePassword = require('./swarm/ant-keystore-password');
const { readConfigPassword, yamlPasswordScalar } = require('./swarm/ant-config-password');
const {
  getActiveProfile,
  getReservedProfilePorts,
  updateActiveProfileNodeConfigWhenIdle,
} = require('./profile-resolver');
const {
  MODE,
  DEFAULTS,
  updateService,
  setStatusMessage,
  setErrorState,
  clearErrorState,
  clearService,
} = require('./service-registry');
const { noteAntApiUrl } = require('./swarm/ant-api-guard');
const { isOnionGatewayUrl } = require('./ipfs/gateway-transport');
const { getLegacyExternalCandidateChoice } = require('./profile-external-candidates');
const {
  clearAntProcessMarker,
  fetchNodeOverlay,
  findOwnLiveAntd,
  recordAntProcessOverlay,
  writeAntProcessMarker,
} = require('./ant-process-marker');
const { antApiGet } = require('./swarm/ant-api-chrome');
const { loadSettings, saveSettings } = require('./settings-store');
const antCache = require('./swarm/ant-cache');

// States
const STATUS = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ERROR: 'error',
};

let currentState = STATUS.STOPPED;
let lastError = null;
let antProcess = null;
// When the current antProcess was spawned (ms), for getSpawnedAt.
let antSpawnedAt = null;
let healthCheckInterval = null;
let pendingStart = false;
// A start queued while stopping, scheduled for after the exit.
let startScheduled = false;
let forceKillTimeout = null;
let chainBridge = null;
let startGeneration = 0;
let overlayRetryTimer = null;
// The last start found keys/swarm.key but no usable password for it (its
// sealed copy would not decrypt): the vault's next unlock re-injects the key
// (identity-manager, through createAntLifecycle). K-3.
let keystoreNeedsReinjection = false;
// Told when a start stops for re-injection, so a vault that is already
// unlocked recovers at once instead of waiting for a lock and an unlock
// (identity-manager subscribes through createAntLifecycle). K-3.
let keyReinjectionListener = null;
const statusListeners = new Set();
// Restarts Freedom makes on purpose (#988): identity injection stops the
// node, writes the new key and starts it again, and so do the publish
// setup's Restart button, the agent's restart and keystore recovery after an
// unlock. While one is under way, or the node is starting or stopping, a
// `window.swarm` call waits for the node (waitForNodeSettled) instead of
// failing with `node-stopped`. A restart ends when its owner says so, or
// after PLANNED_RESTART_MAX_MS, so one that never starts the node again
// cannot hold calls for long.
const PLANNED_RESTART_MAX_MS = 30_000;
const plannedRestarts = new Set();
const settleWaiters = new Set();

function closeChainBridge(bridge = chainBridge) {
  if (chainBridge === bridge) chainBridge = null;
  return bridge ? bridge.close() : Promise.resolve();
}

const CONFIG_FILE = 'config.yaml';
const ETHEREUM_CHAIN_ID = 1;
const DEFAULT_ANT_RESOLVER_RPC_URL = 'https://ethereum-rpc.publicnode.com';

// Identity injection flag - when true, require pre-injected keys before start.
let useInjectedIdentity = false;

// Port configuration (resolved at startup)
// Note: Newer Ant versions serve debug endpoints on the main API port
let currentApiPort = DEFAULTS.ant.apiPort;
let currentApiUrl = `http://127.0.0.1:${DEFAULTS.ant.apiPort}`;
let currentMode = MODE.NONE;

function getAntBinaryPath() {
  const arch = process.arch;

  // Map Node.js platform names to our folder names
  const platformMap = {
    darwin: 'mac',
    linux: 'linux',
    win32: 'win',
  };
  const platform = platformMap[process.platform] || process.platform;

  // In dev, ant-bin is at project root (../../ from src/main)
  let basePath = path.join(__dirname, '..', '..', 'ant-bin');

  if (app.isPackaged) {
    basePath = path.join(process.resourcesPath, 'ant-bin');
    const binName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    return path.join(basePath, binName);
  }

  const binName = process.platform === 'win32' ? 'antd.exe' : 'antd';
  return path.join(basePath, `${platform}-${arch}`, binName);
}

function getAntDataPath() {
  return getAntDataDir();
}

// The profile directory that owns this node's --password-file handoffs
// (swarm/ant-keystore-password.js handoffRoot): the active profile's, or
// the one the Ant data directory sits in.
function getHandoffBaseDir() {
  return getActiveProfile()?.userDataDir || path.dirname(getAntDataPath());
}

function getProfileAntConfig() {
  // The persisted profile contract still uses `nodes.bee` for the Swarm node
  // slot/mode/port assignment. Ant is the managed Swarm implementation behind
  // that profile setting, so keep reading the existing key during this merge.
  return getActiveProfile()?.metadata?.nodes?.bee || null;
}

function isManagedAntConfig(config = getProfileAntConfig()) {
  return config?.mode === 'managed';
}

function isExternalAntConfig(config = getProfileAntConfig()) {
  return config?.mode === 'external';
}

function isDisabledAntConfig(config = getProfileAntConfig()) {
  return config?.mode === 'disabled';
}

function hasUnknownAntMode(config) {
  return Boolean(config?.mode) && !isManagedAntConfig(config)
    && !isExternalAntConfig(config)
    && !isDisabledAntConfig(config);
}

function getConfiguredAntApiPort(config = getProfileAntConfig()) {
  return Number.isInteger(config?.apiPort) ? config.apiPort : DEFAULTS.ant.apiPort;
}

function getConfiguredAntP2pPort(config = getProfileAntConfig()) {
  return Number.isInteger(config?.p2pPort) ? config.p2pPort : DEFAULTS.ant.p2pPort;
}

function normalizeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.hash = '';
    parsed.search = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function getPortFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

function getEndpointLabel(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

function getHttpClient(rawUrl) {
  return rawUrl.startsWith('https:') ? https : http;
}

async function persistManagedAntPorts(updates) {
  const result = await updateActiveProfileNodeConfigWhenIdle('bee', updates);
  if (result) {
    log.info('[Ant] Persisted managed profile ports:', updates);
  }
}

function getPrimaryKeylessRpcUrl(chainId) {
  // Ant config accepts one RPC URL per setting. A keyed commercial provider
  // can have a valid key while a specific chain is disabled for that app, so
  // prefer explicit/user/public keyless sources when available.
  const sources = registry.getEndpointSources(chainId, 'rpc');
  const keyless = sources.find((src) => !src.keyed);
  const keylessUrl = keyless?.coverage?.[String(chainId)];
  if (typeof keylessUrl === 'string' && keylessUrl.trim()) return keylessUrl.trim();

  const [primaryUrl] = registry.getEndpoints(chainId, 'rpc');
  return typeof primaryUrl === 'string' && primaryUrl.trim() ? primaryUrl.trim() : null;
}

function getPrimaryEthereumRpcUrl() {
  return getPrimaryKeylessRpcUrl(ETHEREUM_CHAIN_ID) || DEFAULT_ANT_RESOLVER_RPC_URL;
}

// No `cors-allowed-origins`: nothing in a browser origin may read the API.
// The chrome reaches the node over IPC (`ant:api-get`) and the main process
// over Node's fetch, neither of which is subject to CORS. The old `"null"`
// entry, there for the chrome's `file:` origin, also let every `data:` frame
// and sandboxed iframe read API responses (security audit O-1, #428).
//
// No `blockchain-rpc-endpoint` either. The node reaches Gnosis Chain only
// through the chain bridge, whose URL startAnt passes as `--gnosis-rpc-url`
// (antd lets the flag win over the YAML key), so no RPC URL, keyed or not,
// lands on disk.
//
// `swap-enable` is bee's node-wide switch for paying peers with cheques from
// the chequebook, downloads and uploads alike (#488; Ant's side is
// freedom-hq/ant#126). It comes from the `antSwapEnable` setting, default on
// as in bee and Ant. Ant releases from before the switch parse the key and
// ignore it, so it is always written. Releases with the switch also flip it
// live over `PUT /v0/settlement/swap`, which is not persisted: this key is
// what makes the next start match (browsing-credit-service.js).
//
// `cache-capacity` is bee's cache size key, a chunk count (× 4096 bytes), which
// Ant reads from the file since v0.5.60 (#579). It is used rather than antd's
// `--disk-cache-max-gb` flag because that flag only takes whole GiB, so it
// can't say 512 MB, and because the size then lives in the one file Freedom
// already regenerates every start. The value always comes from the fixed set
// in swarm/ant-cache.js — anything else resolves to the default there — since
// Ant refuses to start on a malformed one.
function buildAntConfigContent({
  dataDir,
  apiPort,
  p2pPort,
  password,
  rawPasswordLine = null,
  resolverRpcEndpoint,
  swapEnable = true,
  cacheCapacityBytes = antCache.DEFAULT_CACHE_BYTES,
}) {
  // The keystore password, as a YAML scalar Ant decodes back to it exactly,
  // or a line it reads that Freedom does not decode, kept as it was.
  let passwordLine = '';
  if (rawPasswordLine) passwordLine = `${rawPasswordLine}\n`;
  else if (password) passwordLine = `password: ${yamlPasswordScalar(password)}\n`;
  return `# Ant node configuration (bee-compatible keys)
api-addr: 127.0.0.1:${apiPort}
p2p-addr: :${p2pPort}
mainnet: true
full-node: false
swap-enable: ${swapEnable ? 'true' : 'false'}
skip-postage-snapshot: true
resolver-options: "${resolverRpcEndpoint}"
storage-incentives-enable: false
cache-capacity: ${antCache.cacheCapacityChunks(cacheCapacityBytes)}
data-dir: ${dataDir}
${passwordLine}`;
}

function isSwapEnabledSetting() {
  return loadSettings().antSwapEnable !== false;
}

// Whether this profile's node already has a cache from an older Freedom. The
// Settings view asks the same question, so it shows what the first start
// will write (R1-F1 on #588).
function hasExistingCacheFile(dataDir) {
  try {
    return Boolean(dataDir) && fs.existsSync(path.join(dataDir, 'chunks.sqlite'));
  } catch {
    return false;
  }
}

// The cache size for this start (see chooseCacheBytes): the saved choice, or
// on a profile's first start with this setting, 10 GB if its node already has
// a cache from an older Freedom (Ant's old default) and the default otherwise.
function resolveCacheCapacityBytes(dataDir) {
  const { bytes, save } = antCache.chooseCacheBytes({
    stored: loadSettings().antCacheCapacityBytes,
    hasExistingCache: hasExistingCacheFile(dataDir),
  });
  if (save) {
    log.info(`[Ant] Swarm cache size set to ${antCache.formatCacheBytes(bytes)} on first start`);
    saveSettings({ antCacheCapacityBytes: bytes });
  }
  return bytes;
}

/**
 * Whether Freedom runs this node itself (its bundled antd, its generated
 * config.yaml). A reused, external or disabled node is `false`: its own
 * configuration decides whether it pays peers, so the Browsing Credit switch
 * leaves it alone. Whether the running antd has the switch at all is read from
 * the node itself (`GET /node`'s `settlement`, browsing-credit-service.js).
 */
function isManagedAntNode() {
  return !(
    currentMode === MODE.REUSED ||
    currentMode === MODE.EXTERNAL ||
    currentMode === MODE.DISABLED ||
    isExternalAntConfig() ||
    isDisabledAntConfig()
  );
}

/**
 * True only once this run has positively settled on spawning Freedom's own
 * antd (MODE.BUNDLED). isManagedAntNode() is also true before that decision
 * (MODE.NONE, launch or a start in flight), when the port probe may still
 * pick a reused Bee or older Ant: callers that need to know the node's
 * actual binary (the PSS mailbox, #1157) ask this one instead.
 */
function isBundledAntNode() {
  return currentMode === MODE.BUNDLED && isManagedAntNode();
}

/**
 * The keystore password for this start, and whether it is sealed in the OS
 * keychain (handed to antd as a --password-file) or stays in config.yaml
 * (no OS keyring). See swarm/ant-keystore-password.js.
 *
 * `configPassword` is what config.yaml gives Ant (swarm/ant-config-password.js):
 * a decoded password, a line Freedom does not decode (kept for Ant to read,
 * never sealed), or none.
 *
 * Never mints a new password while keys/swarm.key exists: that keystore
 * opens only with the password it was written with, and a fresh one would
 * leave it undecryptable (e.g. the bee-data migration carried over the
 * keystore but not its password). The start fails with the re-inject error
 * instead, and the next vault unlock re-injects the key.
 *
 * @returns {Promise<{password: string|null, rawPasswordLine: string|null,
 *   sealed: boolean}>}
 */
async function resolveKeystorePassword(data, configPassword, pin) {
  const hasKeystore = pin.expected !== null;
  const hadSeal = keystorePassword.hasSealedPassword(data);
  let sealedPassword = null;
  let unsealError = null;
  try {
    sealedPassword = await keystorePassword.unsealPassword(data, { pin });
  } catch (err) {
    unsealError = err;
  }
  if (sealedPassword) return { password: sealedPassword, rawPasswordLine: null, sealed: true };

  if (configPassword.kind === 'raw') {
    log.warn('[Ant] Leaving a config.yaml password Freedom does not decode for Ant to read');
    return { password: null, rawPasswordLine: configPassword.line, sealed: false };
  }
  if (configPassword.kind === 'value') {
    // A seal that won't open is left alone: the config.yaml password is used
    // as it is, and only a config.yaml without a seal beside it is migrated.
    if (hadSeal) {
      // A broken pair can leave both (a seal for another keystore that could
      // not be withdrawn): the config.yaml password is used only if it opens
      // keys/swarm.key as it is now, not as it was before the seal's
      // keychain await (no keystore costs no scrypt), and only if that
      // keystore is still the one checked. Otherwise the start asks for
      // re-injection.
      const check = await keystorePassword.keystoreOpensWith(data, configPassword.value);
      if (!check.opens) throw new keystorePassword.KeystorePasswordUnavailableError();
      pin.confirm(check.digest);
      log.warn('[Ant] The sealed keystore password will not open; using the one in config.yaml');
      return { password: configPassword.value, rawPasswordLine: null, sealed: false };
    }
    // A password an older build (or a keyring-less one) kept in config.yaml
    // moves into the keychain when there is one; its line goes only once the
    // seal is verified (sealPassword). It must open keys/swarm.key first: a
    // crash between injection writing a new keystore and persisting its
    // password leaves the old one here, and sealing that would drop the
    // line and clear the re-injection. That throws the re-inject error and
    // leaves everything as it was.
    return {
      password: configPassword.value,
      rawPasswordLine: null,
      // Checked whether or not a keystore was there a moment ago: one that
      // appears meanwhile is checked too (none is the null digest).
      sealed: await keystorePassword.sealPassword(data, configPassword.value, {
        verifyKeystore: true,
        pin,
      }),
    };
  }
  if (unsealError) {
    if (hasKeystore) throw unsealError;
    // No keystore needs it any more: drop the copy that will not open.
    pin.guard('forget');
    keystorePassword.forgetSealedPassword(data);
  }
  if (hasKeystore) throw new keystorePassword.KeystorePasswordUnavailableError();

  const password = require('crypto').randomBytes(32).toString('hex');
  return {
    password,
    rawPasswordLine: null,
    // Checked too, cheaply (no keystore, no scrypt): a keystore that
    // appeared during the awaits above never gets this new password sealed.
    sealed: await keystorePassword.sealPassword(data, password, { verifyKeystore: true, pin }),
  };
}

/**
 * Write config.yaml for this start and settle the keystore password (K-3).
 * Runs under the data directory's keystore lock, so injection and automatic
 * recovery never interleave with it.
 * @returns {Promise<{configPath: string, sealedPassword: string|null}>}
 */
function ensureConfig(dataDir, apiPort, p2pPort = DEFAULTS.ant.p2pPort) {
  // The data directory and its keys/ are opened once, never through a link,
  // and every key, seal and config read or write below goes through those
  // handles, held across the keychain awaits. A keys/ that is a link, or
  // not ours, stops the start before anything is written (K-3).
  return keystorePassword.withKeystoreLock(dataDir, () => {
    const data = openPrivateDir(dataDir);
    let keys;
    try {
      keys = data.openDir('keys', { create: false });
    } catch (err) {
      data.close();
      throw err;
    }
    // writeConfig closes the handles once it is done.
    return writeConfig(data, keys, dataDir, apiPort, p2pPort);
  });
}

async function writeConfig(data, keys, dataDir, apiPort, p2pPort) {
  try {
    return await writeConfigWithHandles(data, keys, dataDir, apiPort, p2pPort);
  } finally {
    data.close();
  }
}

async function writeConfigWithHandles(data, keys, dataDir, apiPort, p2pPort) {
  const configPath = path.join(dataDir, CONFIG_FILE);
  // The keystore this start decides against, pinned before any await. Every
  // commit below (a seal, config.yaml, the password handed to Ant) is
  // preceded by the pin's synchronous guard: a keystore that appeared or
  // changed meanwhile fails the start with the re-inject error (K-3).
  const pin = keystorePassword.pinKeystore(data);
  if (keys) keystorePassword.removeStaleSealStaging(keys);

  // The password an existing config.yaml still gives Ant, if any
  let configPassword = { kind: 'none' };
  try {
    // Never through a link planted at the name (K-3).
    const existingConfig = data.read(CONFIG_FILE);
    if (existingConfig) configPassword = readConfigPassword(existingConfig.toString('utf-8'));
  } catch {
    log.warn('[Ant] Could not read the existing config');
  }

  const { password, rawPasswordLine, sealed } = await resolveKeystorePassword(
    data,
    configPassword,
    pin
  );

  const resolverRpcEndpoint = getPrimaryEthereumRpcUrl();

  // Always write config with current port
  // Note: Newer Ant versions don't have separate debug-api-addr, debug endpoints are on main API
  const configContent = buildAntConfigContent({
    dataDir,
    apiPort,
    p2pPort,
    // A sealed password never goes into the file; antd gets it through
    // --password-file at spawn.
    password: sealed ? null : password,
    rawPasswordLine,
    resolverRpcEndpoint,
    swapEnable: isSwapEnabledSetting(),
    cacheCapacityBytes: resolveCacheCapacityBytes(dataDir),
  });

  // config.yaml can hold the keystore password: owner-only (K-3).
  pin.guard('config');
  data.write(CONFIG_FILE, configContent);
  log.info(`[Ant] Config written at ${configPath} with API:${apiPort} P2P:${p2pPort}`);

  // Identity handling. Unlike bee, antd has no `init` subcommand: when an
  // injected Web3 v3 keystore exists at `keys/swarm.key` antd loads its
  // identity from it; otherwise antd self-generates a native identity
  // (`identity.json`) on start. So there is no separate init step to run.
  const keysDir = path.join(dataDir, 'keys');
  const swarmKeyPath = path.join(keysDir, 'swarm.key');
  // Keys an older build wrote with the umask's modes (K-3); opening keys/
  // narrowed the directory.
  keys?.repair('swarm.key');

  if (fs.existsSync(swarmKeyPath)) {
    log.info('[Ant] Using existing/injected keys from', keysDir);
  } else {
    log.info('[Ant] No injected keystore; antd will self-initialize its node identity on start');
  }

  pin.guard('handoff');
  return { configPath, sealedPassword: sealed ? password : null };
}

function updateState(newState, error = null) {
  currentState = newState;
  lastError = error;
  // Broadcast to all windows
  const windows = require('electron').BrowserWindow.getAllWindows();
  for (const win of windows) {
    win.webContents.send(IPC.ANT_STATUS_UPDATE, { status: currentState, error: lastError });
  }
  for (const listener of statusListeners) {
    try {
      listener({ status: currentState, error: lastError });
    } catch (err) {
      log.error('[Ant] Status listener failed:', err);
    }
  }
  notifySettleWaiters();
}

/**
 * Main-process subscribers to node status changes (the publish setup
 * service). Returns an unsubscribe function.
 */
function onStatusChange(listener) {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/**
 * Mark a planned restart as under way (#988). Returns the function that
 * ends it; it also ends by itself after PLANNED_RESTART_MAX_MS.
 * @returns {() => void}
 */
function beginPlannedRestart() {
  const restart = {};
  const end = () => {
    if (!plannedRestarts.delete(restart)) return;
    clearTimeout(restart.timer);
    notifySettleWaiters();
  };
  restart.timer = setTimeout(end, PLANNED_RESTART_MAX_MS);
  restart.timer.unref?.();
  plannedRestarts.add(restart);
  return end;
}

/**
 * Whether the node is past any start, stop or planned restart: running,
 * stopped or failed, with nothing on the way to change that.
 */
function isNodeSettled() {
  return (
    plannedRestarts.size === 0 &&
    !startScheduled &&
    currentState !== STATUS.STARTING &&
    currentState !== STATUS.STOPPING
  );
}

// Checked again a microtask later: what follows a status change in the same
// tick can begin a restart or queue a start (a start that stops for keystore
// re-injection publishes ERROR, then starts the recovery), and waiting calls
// must not resume into that.
function notifySettleWaiters() {
  if (!isNodeSettled() || settleWaiters.size === 0) return;
  queueMicrotask(() => {
    if (!isNodeSettled()) return;
    for (const waiter of settleWaiters) waiter();
  });
}

/**
 * Resolves true once the node is settled (isNodeSettled), or false if it
 * still is not after `timeoutMs`.
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function waitForNodeSettled(timeoutMs) {
  if (isNodeSettled()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (settled) => {
      clearTimeout(timer);
      settleWaiters.delete(waiter);
      resolve(settled);
    };
    const waiter = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    settleWaiters.add(waiter);
  });
}

/**
 * When the bundled node Freedom is running was spawned (ms since epoch), or
 * null for a reused, external, disabled or stopped node. Publish setup
 * measures its fallback rediscovery hold from this (#510), not from when it
 * first happened to look.
 */
function getSpawnedAt() {
  return antProcess && currentMode === MODE.BUNDLED ? antSpawnedAt : null;
}

/**
 * Check if a port is open (something is listening)
 */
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

/**
 * Probe Ant health endpoint
 */
function probeAntApiUrl(apiUrl) {
  return new Promise((resolve) => {
    const healthUrl = `${apiUrl}/health`;
    const req = getHttpClient(healthUrl).get(healthUrl, { timeout: 2000 }, (res) => {
      if (res.statusCode === 200) {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve({ valid: true, data: parsed });
          } catch {
            resolve({ valid: false });
          }
        });
      } else {
        resolve({ valid: false });
        res.resume();
      }
    });

    req.on('error', () => resolve({ valid: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ valid: false });
    });
    req.end();
  });
}

function probeAntApi(port) {
  return probeAntApiUrl(`http://127.0.0.1:${port}`);
}

/**
 * Find an available port starting from the default
 */
async function findAvailablePort(defaultPort, maxAttempts = DEFAULTS.ant.fallbackRange, options = {}) {
  const reservedPorts = options.reservedPorts || new Set();
  for (let i = 0; i < maxAttempts; i++) {
    const port = defaultPort + i;
    if (reservedPorts.has(port)) {
      log.info(`[Ant] Port ${port} is reserved by another profile, trying next...`);
      continue;
    }
    const open = await isPortOpen(port);
    if (!open) {
      return port;
    }
    log.info(`[Ant] Port ${port} is busy, trying next...`);
  }
  return null;
}

/**
 * Detect if an existing Ant daemon is running and reusable
 * Always checks default port first to detect conflicts properly
 */
async function detectExistingDaemon() {
  const defaultPort = DEFAULTS.ant.apiPort;

  // First check if anything is on the default API port
  const portOpen = await isPortOpen(defaultPort);
  if (!portOpen) {
    return { found: false };
  }

  // Probe to see if it's actually Ant
  const probe = await probeAntApi(defaultPort);
  if (probe.valid) {
    log.info('[Ant] Found existing daemon on port', defaultPort);
    return {
      found: true,
      port: defaultPort,
      version: probe.data?.version,
    };
  }

  // Port is open but not Ant - conflict
  log.info('[Ant] Port', defaultPort, 'is busy (not an Ant daemon)');
  return { found: false, conflict: true, port: defaultPort };
}

async function checkHealth() {
  return new Promise((resolve) => {
    const req = getHttpClient(currentApiUrl).get(`${currentApiUrl}/health`, { timeout: 2000 }, (res) => {
      if (res.statusCode === 200) {
        resolve(true);
      } else {
        resolve(false);
      }
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function startHealthCheck() {
  if (healthCheckInterval) {
    clearInterval(healthCheckInterval);
    healthCheckInterval = null;
  }
  healthCheckInterval = setInterval(async () => {
    const isHealthy = await checkHealth();
    if (!isHealthy && currentState === STATUS.RUNNING) {
      updateState(STATUS.ERROR, 'Health check failed');
      setErrorState('ant', 'Node unreachable. Retrying…');
    } else if (isHealthy && currentState === STATUS.ERROR) {
      // Recovered - clear error state (reveals original statusMessage)
      clearErrorState('ant');
      updateState(STATUS.RUNNING);
    }
  }, 5000);
}

async function startExternalAnt(config) {
  const apiUrl = normalizeExternalUrl(config?.externalApi);
  if (!apiUrl) {
    updateState(STATUS.ERROR, 'External Ant API endpoint is not configured');
    setStatusMessage('ant', 'External node not configured');
    return;
  }

  // Every dial of this API (the probe below, bzz:// pages, publishing) uses
  // Node's own HTTP stack, which ignores the session's Tor routing, so an
  // onion host would go to the system resolver: a lookup that leaks the name
  // and cannot succeed (#360). Settings refuses such an endpoint; this stops
  // one saved before it did, without dialling it.
  if (isOnionGatewayUrl(apiUrl)) {
    updateState(STATUS.ERROR, 'External Ant API on a .onion address is not supported');
    setStatusMessage('ant', 'External .onion node not supported');
    return;
  }

  const probe = await probeAntApiUrl(apiUrl);
  if (!probe.valid) {
    updateState(STATUS.ERROR, 'External Ant API endpoint is unreachable');
    setStatusMessage('ant', 'External node unreachable');
    return;
  }

  currentApiUrl = apiUrl;
  noteAntApiUrl(currentApiUrl);
  currentApiPort = getPortFromUrl(apiUrl);
  currentMode = MODE.EXTERNAL;

  updateService('ant', {
    api: currentApiUrl,
    gateway: currentApiUrl,
    mode: MODE.EXTERNAL,
  });
  setStatusMessage('ant', `External node: ${getEndpointLabel(currentApiUrl)}`);

  updateState(STATUS.RUNNING);
  startHealthCheck();
  log.info('[Ant] Connected to external API at', currentApiUrl);
}

function startDisabledAnt() {
  currentApiPort = null;
  currentApiUrl = null;
  currentMode = MODE.DISABLED;
  updateService('ant', {
    api: null,
    gateway: null,
    mode: MODE.DISABLED,
  });
  setStatusMessage('ant', 'Node disabled for this profile');
  updateState(STATUS.STOPPED);
  log.info('[Ant] Disabled for active profile');
}

function sweepPasswordHandoffs() {
  let dataDir;
  let handoffBaseDir;
  try {
    dataDir = getAntDataPath();
    handoffBaseDir = getHandoffBaseDir();
  } catch (err) {
    log.warn('[Ant] Not sweeping password handoffs:', err.message);
    return;
  }
  void keystorePassword
    .withKeystoreLock(dataDir, () => keystorePassword.sweepAbandonedHandoffs(handoffBaseDir))
    .catch((err) => log.warn('[Ant] Could not sweep password handoffs:', err.message));
}

async function startAnt() {
  if (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) {
    log.info(`[Ant] Ignoring start request, current state: ${currentState}`);
    return;
  }

  if (currentState === STATUS.STOPPING) {
    log.info('[Ant] Currently stopping, queuing start for after stop completes');
    pendingStart = true;
    return;
  }

  pendingStart = false;
  const generation = ++startGeneration;
  updateState(STATUS.STARTING);

  // --password-file handoffs a killed launch of this profile left behind
  // (K-3), whatever this start then does: reuse its orphaned antd, which
  // read its password long ago, or spawn a new one. This process holds the
  // profile lock, the sweep runs under the keystore lock (at once when no
  // injection or recovery holds it), and it skips the handoffs this
  // process's own starts still own. A data directory Freedom refuses (a
  // symbolic link, K-3) skips the sweep: the bundled start below ends in
  // ERROR with the refusal, and the other start paths do not need it.
  sweepPasswordHandoffs();

  const profileConfig = getProfileAntConfig();
  const managedProfileNode = isManagedAntConfig(profileConfig);

  if (hasUnknownAntMode(profileConfig)) {
    updateState(STATUS.ERROR, `Unsupported Ant node mode: ${profileConfig.mode}`);
    setStatusMessage('ant', 'Node failed to start');
    return;
  }

  if (isDisabledAntConfig(profileConfig)) {
    startDisabledAnt();
    return;
  }

  if (isExternalAntConfig(profileConfig)) {
    await startExternalAnt(profileConfig);
    return;
  }

  // Step 1: Legacy/profile-dir launches may still opt into a system daemon,
  // as answered in the launch prompt (profile-external-candidates.js, #218).
  const legacyChoice = managedProfileNode
    ? null
    : getLegacyExternalCandidateChoice(getActiveProfile(), 'bee');
  // This profile's own antd may have outlived a Freedom that crashed or was
  // killed (ant-process-marker.js), on 1633 or, if the profile keeps its own
  // node beside a foreign one, on the next free port. It holds the data dir's
  // statestore lock, so a second antd beside it cannot start: reuse it
  // whatever the saved choice says, as before #218.
  const ownOrphan = managedProfileNode
    ? null
    : await findOwnLiveAntd(getActiveProfile()?.userDataDir);
  if (generation !== startGeneration) return;

  let existing;
  if (managedProfileNode) {
    existing = { found: false };
  } else if (ownOrphan) {
    log.info(
      '[Ant] The node on port', ownOrphan.apiPort,
      `is this profile's own antd from an earlier run (pid ${ownOrphan.pid}); reusing it`
    );
    existing = { found: true, port: ownOrphan.apiPort };
  } else {
    existing = await detectExistingDaemon();
  }

  if (generation !== startGeneration) return;

  // Kept managed: the node on the default port is somebody else's, so start
  // the bundled one beside it, clear of both of its ports.
  const keepLegacyManaged = existing.found && !ownOrphan && legacyChoice === 'managed';
  if (keepLegacyManaged) {
    log.info('[Ant] Not reusing the node on port', existing.port, '(profile keeps its own node)');
    existing = { found: false, conflict: true, port: existing.port };
  } else if (existing.found && !ownOrphan && legacyChoice !== 'external') {
    log.warn(
      '[Ant] Reusing a node on port', existing.port,
      'without a saved choice for this profile; Swarm requests will go through it'
    );
  }

  if (existing.found) {
    // Reuse existing daemon
    currentApiPort = existing.port;
    currentApiUrl = `http://127.0.0.1:${currentApiPort}`;
    noteAntApiUrl(currentApiUrl);
    currentMode = MODE.REUSED;

    updateService('ant', {
      api: currentApiUrl,
      gateway: currentApiUrl,
      mode: MODE.REUSED,
    });
    setStatusMessage('ant', `Node: localhost:${currentApiPort}`);

    updateState(STATUS.RUNNING);
    startHealthCheck();
    log.info('[Ant] Reusing existing daemon on port', currentApiPort);
    return;
  }

  // Step 2: Start bundled node — but never on a data dir whose identity
  // migration hasn't completed. If the bee-data → ant-data migration failed
  // (it retries on next launch), spawning antd now would self-generate a
  // throwaway identity and the user's first post-upgrade session would run
  // under the wrong overlay address. This guards every start path: launch
  // auto-start, the IPC handler, and onboarding. (Reusing an external daemon
  // above is fine — it has its own data dir.)
  const { isBeeDataMigrationPending } = require('./migrate-user-data');
  if (isBeeDataMigrationPending()) {
    const msg =
      'Node start blocked: the Bee → Ant identity migration has not completed. Restart Freedom to retry.';
    log.error(`[Ant] ${msg}`);
    updateState(STATUS.ERROR, msg);
    setStatusMessage('ant', 'Node start deferred (identity migration pending)');
    return;
  }

  const binPath = getAntBinaryPath();
  if (!fs.existsSync(binPath)) {
    const msg = `Ant binary not found at ${binPath}`;
    log.error(`[Ant] ${msg}`);
    updateState(STATUS.ERROR, msg);
    setStatusMessage('ant', 'Node failed to start');
    return;
  }

  // A data directory that is a symbolic link is refused (K-3), with a
  // message naming it and saying what to do; that ends the start in ERROR,
  // not stuck in STARTING.
  let dataDir;
  try {
    dataDir = getAntDataPath();
  } catch (err) {
    log.error('[Ant] Data directory refused:', err.message);
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('ant', 'Node failed to start');
    return;
  }

  // In injected-identity mode (an identity vault exists) never spawn antd
  // without the injected keystore: antd would self-generate a throwaway
  // native identity — wrong overlay address, none of the user's postage
  // stamps or chequebook funds. IPFS and Radicle defer the same way. The
  // identity lifecycle start hook retries this start after injection, and
  // launch auto-start picks it up once keys/swarm.key exists.
  if (useInjectedIdentity && !fs.existsSync(path.join(dataDir, 'keys', 'swarm.key'))) {
    const msg =
      'Node start deferred: identity vault present but no node key injected yet. Complete identity setup to start the node.';
    log.warn(`[Ant] ${msg}`);
    updateState(STATUS.ERROR, msg);
    setStatusMessage('ant', 'Node start deferred (waiting for identity injection)');
    return;
  }

  // Step 3: Resolve ports (handle conflicts)
  let apiPort = getConfiguredAntApiPort(profileConfig);
  let p2pPort = getConfiguredAntP2pPort(profileConfig);
  const configuredApiPort = apiPort;
  const configuredP2pPort = p2pPort;
  let usingFallbackPort = false;
  const reservedProfilePorts = managedProfileNode ? getReservedProfilePorts() : new Set();

  const managedApiPortBusy = managedProfileNode ? await isPortOpen(apiPort) : false;
  if (existing.conflict || managedApiPortBusy) {
    const newApiPort = await findAvailablePort(apiPort + 1, DEFAULTS.ant.fallbackRange, {
      reservedPorts: reservedProfilePorts,
    });
    if (!newApiPort) {
      updateState(STATUS.ERROR, 'No available ports for Ant API');
      setStatusMessage('ant', 'Node failed to start');
      return;
    }
    usingFallbackPort = true;
    apiPort = newApiPort;
  }

  const managedP2pPortBusy = managedProfileNode || keepLegacyManaged
    ? await isPortOpen(p2pPort)
    : false;
  if (managedP2pPortBusy) {
    // Search above the API port too: with the defaults (1633/1634) both taken
    // the API moves to 1635, which is still free until antd binds it.
    const p2pSearchStart = Math.max(p2pPort, apiPort) + 1;
    const newP2pPort = await findAvailablePort(p2pSearchStart, DEFAULTS.ant.fallbackRange, {
      reservedPorts: reservedProfilePorts,
    });
    if (!newP2pPort) {
      updateState(STATUS.ERROR, 'No available ports for Ant P2P');
      setStatusMessage('ant', 'Node failed to start');
      return;
    }
    p2pPort = newP2pPort;
    usingFallbackPort = true;
  }

  if (managedProfileNode && (apiPort !== configuredApiPort || p2pPort !== configuredP2pPort)) {
    try {
      // Waits out an in-process async catalog write (a profile deletion)
      // rather than failing on it; the generation check below covers a stop
      // that lands meanwhile.
      await persistManagedAntPorts({ apiPort, p2pPort });
    } catch (err) {
      if (generation !== startGeneration) return;
      log.error('[Ant] Failed to persist managed profile ports:', err.message);
      updateState(STATUS.ERROR, 'Failed to save Ant port assignment');
      setStatusMessage('ant', 'Node failed to start');
      return;
    }
  }

  if (generation !== startGeneration) return;

  currentApiPort = apiPort;
  currentApiUrl = `http://127.0.0.1:${currentApiPort}`;
  noteAntApiUrl(currentApiUrl);
  currentMode = MODE.BUNDLED;

  let configPath;
  let sealedPassword;
  try {
    ({ configPath, sealedPassword } = await ensureConfig(dataDir, apiPort, p2pPort));
    keystoreNeedsReinjection = false;
  } catch (err) {
    if (generation !== startGeneration) return;
    log.error('[Ant] Failed to prepare config:', err.message);
    if (err instanceof keystorePassword.KeystorePasswordUnavailableError) {
      // Re-injected on the next vault unlock; never a new identity instead.
      keystoreNeedsReinjection = true;
      updateState(STATUS.ERROR, keystorePassword.REINJECT_MESSAGE);
      setStatusMessage('ant', keystorePassword.REINJECT_MESSAGE);
      // An unlocked vault re-injects now; a locked one on its next unlock.
      try {
        keyReinjectionListener?.();
      } catch (listenerErr) {
        log.warn('[Ant] Could not ask for re-injection:', listenerErr.message);
      }
      return;
    }
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('ant', 'Node failed to start');
    return;
  }
  // A keychain prompt can hold the config step; a stop meanwhile wins.
  if (generation !== startGeneration) return;

  /*
   * antd is flag-only (no `start` subcommand): it runs the node directly from
   * the bee-compatible YAML config Freedom writes.
   *
   * IMPORTANT: Do not let antd bind its default control socket at
   * `<data-dir>/antd.sock` when Freedom manages it. macOS and Linux impose a
   * hard sockaddr_un path limit, and profile-aware dev paths such as:
   *
   *   ~/Library/Application Support/Freedom Dev/<checkout>/Profiles/default/ant-data/antd.sock
   *
   * can exceed that limit and make antd exit with
   * "control socket: io: path must be shorter than SUN_LEN". Freedom talks to
   * the node through the HTTP API, not antctl, so the managed desktop node does
   * not need a control socket at all. Keeping the socket disabled avoids adding
   * a second profile-owned short-home exception like Radicle's.
   *
   * The node always gets a write-capable chain transport: there is no
   * browse-only mode to switch out of before publishing. The bridge's URL
   * carries a capability path only this spawn knows, and the only
   * transactions it forwards are signed ones for Gnosis Chain (chain 100).
   */
  let bridge;
  try {
    bridge = await startAntChainBridge({ allowBroadcast: true });
    if (generation !== startGeneration) {
      await bridge.close();
      return;
    }
    chainBridge = bridge;
  } catch {
    if (generation !== startGeneration) return;
    updateState(STATUS.ERROR, 'Could not start the local Ant chain transport');
    setStatusMessage('ant', 'Node failed to start');
    return;
  }
  const args = [`--config=${configPath}`, '--no-control-socket'];
  // The sealed keystore password reaches antd as a file only it reads, gone
  // again once the API is up (antd reads it before that) or antd exits.
  let passwordFile = null;
  if (sealedPassword) {
    try {
      passwordFile = keystorePassword.writePasswordFile(sealedPassword, getHandoffBaseDir());
    } catch (err) {
      await closeChainBridge(bridge);
      log.error('[Ant] Could not write the keystore password file:', err.message);
      updateState(STATUS.ERROR, 'Could not hand the keystore password to Ant');
      setStatusMessage('ant', 'Node failed to start');
      return;
    }
    args.push(`--password-file=${passwordFile.path}`);
  }
  const removePasswordFile = () => passwordFile?.remove();

  log.info(`[Ant] Starting: ${binPath} ${args.join(' ')} (private chain transport)`);
  args.push(`--gnosis-logs-rpc-url=${bridge.url}`, `--gnosis-rpc-url=${bridge.url}`);

  try {
    antProcess = spawn(binPath, args);
    antSpawnedAt = Date.now();
    const child = antProcess;
    const markerDir = getActiveProfile()?.userDataDir;
    writeAntProcessMarker(markerDir, { pid: child.pid, apiPort, dataDir });

    bridge.pipeLog(child.stdout, (line) => {
      log.info(`[Ant stdout]: ${line}`);
    });
    bridge.pipeLog(child.stderr, (line) => {
      log.error(`[Ant stderr]: ${line}`);
    });

    antProcess.on('close', (code) => {
      removePasswordFile();
      void closeChainBridge(bridge);
      clearAntProcessMarker(markerDir, child.pid);
      if (antProcess !== child) return;
      log.info(`[Ant] Process exited with code ${code}`);
      antProcess = null;
      clearOverlayRetry();

      if (forceKillTimeout) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = null;
      }
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }

      if (currentState !== STATUS.STOPPING) {
        updateState(STATUS.STOPPED, code !== 0 ? `Exited with code ${code}` : null);
      } else {
        updateState(STATUS.STOPPED);
      }
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }
      clearService('ant');

      if (pendingStart) {
        log.info('[Ant] Processing queued start request');
        pendingStart = false;
        // Not settled until the start runs (#988).
        startScheduled = true;
        setTimeout(() => {
          startScheduled = false;
          startAnt();
          // A start that had nothing to do changes no state to tell waiters.
          notifySettleWaiters();
        }, 100);
      }
    });

    antProcess.on('error', (err) => {
      removePasswordFile();
      void closeChainBridge(bridge);
      if (antProcess !== child) return;
      log.error('[Ant] Failed to start process:', err);
      updateState(STATUS.ERROR, err.message);
      setStatusMessage('ant', 'Node failed to start');
    });

    // Poll for health until running
    let attempts = 0;
    const maxAttempts = 60;
    const pollInterval = setInterval(async () => {
      if (generation !== startGeneration || antProcess !== child ||
          currentState === STATUS.STOPPED || currentState === STATUS.ERROR) {
        clearInterval(pollInterval);
        return;
      }

      const isHealthy = await checkHealth();
      if (generation !== startGeneration || antProcess !== child) {
        clearInterval(pollInterval);
        return;
      }
      if (isHealthy) {
        clearInterval(pollInterval);
        removePasswordFile();

        // Update registry (API and gateway are same port in newer Ant)
        updateService('ant', {
          api: currentApiUrl,
          gateway: currentApiUrl,
          mode: MODE.BUNDLED,
        });

        // Only show status line if using fallback port
        if (usingFallbackPort) {
          setStatusMessage('ant', `Fallback Port: ${currentApiPort}`);
        } else {
          // Clear any previous status for normal healthy state
          setStatusMessage('ant', null);
        }

        updateState(STATUS.RUNNING);
        startHealthCheck();
        // Lets the next launch recognise this antd if it outlives Freedom.
        recordOverlayUntilKnown(child, generation, markerDir, apiPort);
      } else {
        attempts++;
        if (attempts >= maxAttempts) {
          clearInterval(pollInterval);
          stopAnt();
          updateState(STATUS.ERROR, 'Startup timed out');
          setStatusMessage('ant', 'Node failed to start');
        }
      }
    }, 1000);
  } catch (err) {
    removePasswordFile();
    await closeChainBridge(bridge);
    updateState(STATUS.ERROR, err.message);
    setStatusMessage('ant', 'Node failed to start');
  }
}

// Until the spawned antd has reported its overlay, the marker cannot identify
// it after a crash (findOwnLiveAntd never matches a marker without one), so a
// failed /addresses fetch (a timeout on a loaded host, a node still settling)
// is retried with backoff for as long as this child is the current antd,
// instead of leaving the marker overlay-less for the whole run (#218 review
// R3-M1).
const OVERLAY_RETRY_INITIAL_MS = 2000;
const OVERLAY_RETRY_MAX_MS = 30000;

function clearOverlayRetry() {
  if (overlayRetryTimer) {
    clearTimeout(overlayRetryTimer);
    overlayRetryTimer = null;
  }
}

function recordOverlayUntilKnown(child, generation, markerDir, apiPort, delayMs = OVERLAY_RETRY_INITIAL_MS) {
  clearOverlayRetry();
  const isCurrent = () => generation === startGeneration && antProcess === child;
  void fetchNodeOverlay(apiPort).then((overlay) => {
    if (!isCurrent()) return;
    if (overlay) {
      recordAntProcessOverlay(markerDir, child.pid, overlay);
      return;
    }
    overlayRetryTimer = setTimeout(() => {
      overlayRetryTimer = null;
      if (!isCurrent()) return;
      recordOverlayUntilKnown(child, generation, markerDir, apiPort,
        Math.min(delayMs * 2, OVERLAY_RETRY_MAX_MS));
    }, delayMs);
  });
}

// Stop Ant and return a Promise that resolves when the process exits
function stopAnt() {
  ++startGeneration;
  clearOverlayRetry();
  const bridgeClosed = closeChainBridge();
  return new Promise((resolve) => {
    pendingStart = false;

    // If this process does not own a daemon, just clear state.
    if (currentMode === MODE.REUSED || currentMode === MODE.EXTERNAL || currentMode === MODE.DISABLED) {
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }
      updateState(STATUS.STOPPED);
      clearService('ant');
      currentMode = MODE.NONE;
      resolve();
      return;
    }

    if (!antProcess) {
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }
      updateState(STATUS.STOPPED);
      clearService('ant');
      resolve();
      return;
    }

    // Listen for the process to exit
    const onExit = () => {
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
      }
      if (forceKillTimeout) {
        clearTimeout(forceKillTimeout);
        forceKillTimeout = null;
      }
      resolve();
    };

    antProcess.once('close', onExit);

    updateState(STATUS.STOPPING);
    if (healthCheckInterval) {
      clearInterval(healthCheckInterval);
      healthCheckInterval = null;
    }

    // Try graceful shutdown via SIGTERM
    antProcess.kill('SIGTERM');

    // Force kill if it doesn't exit within 5 seconds
    if (forceKillTimeout) clearTimeout(forceKillTimeout);
    forceKillTimeout = setTimeout(() => {
      if (antProcess) {
        log.warn('[Ant] Force killing process...');
        antProcess.kill('SIGKILL');
      }
      forceKillTimeout = null;
    }, 5000);

    // Try graceful shutdown via SIGTERM
    antProcess.kill('SIGTERM');
  }).then(() => bridgeClosed);
}

/**
 * Stop the node and start it again as one planned restart, so page calls
 * made meanwhile wait for it (#988).
 */
async function restartAnt() {
  const end = beginPlannedRestart();
  try {
    await stopAnt();
    await startAnt();
  } finally {
    end();
  }
}

function checkBinary() {
  const binPath = getAntBinaryPath();
  return fs.existsSync(binPath);
}

/**
 * Enable injected identity mode - require pre-injected keys before start.
 * Call this before starting Ant when using the unified identity system
 */
function setUseInjectedIdentity(enabled) {
  useInjectedIdentity = enabled;
  log.info(`[Ant] Injected identity mode: ${enabled}`);
}

/**
 * Check if keys have been injected
 */
function hasInjectedKeys() {
  let dataDir;
  try {
    dataDir = getAntDataPath();
  } catch {
    // A refused (linked) data directory has no keys Freedom will use.
    return false;
  }
  const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
  return fs.existsSync(swarmKeyPath);
}

function getActivePort() {
  return currentApiPort;
}

function getStatus() {
  return { status: currentState, error: lastError };
}

function registerAntIpc() {
  ipcMain.handle(IPC.ANT_START, async () => {
    await startAnt();
    return { status: currentState, error: lastError };
  });

  ipcMain.handle(IPC.ANT_STOP, async () => {
    await stopAnt();
    return { status: currentState, error: lastError };
  });

  ipcMain.handle(IPC.ANT_GET_STATUS, () => {
    return { status: currentState, error: lastError };
  });

  ipcMain.handle(IPC.ANT_CHECK_BINARY, () => {
    return { available: checkBinary() };
  });

  // Chrome-only (no webview tier in ipc-sender-policy.js): read-only node
  // API access for the chrome's status/wallet screens. See ant-api-chrome.js.
  ipcMain.handle(IPC.ANT_API_GET, (_event, endpoint) => antApiGet(endpoint));

  // Settings page only (SETTINGS tier in ipc-sender-policy.js): Settings →
  // Nodes → Swarm cache's usage line, read from `/v0/cache` (or `/debugstore`
  // on a node without it) here rather than by widening the chrome's endpoint
  // allowlist (#579), and the cache's two writes, clear and resize, which the
  // chrome's allowlist never gets. Web content reaches neither these nor the
  // node's API (ant-api-guard.js).
  const cacheService = antCache.createAntCacheService({
    getNodeStatus: getStatus,
    getApiBase: () => require('./service-registry').getAntApiUrl(),
    getSpawnedAt,
    getDataDir: () => {
      if (!getSpawnedAt()) return null;
      try {
        return getAntDataPath();
      } catch {
        return null;
      }
    },
  });
  // The usage line, with whether Clear cache is on offer and why not.
  const getCacheStatus = async () => {
    const usage = await cacheService.getStatus();
    return { ...usage, ...antCache.clearAvailability(usage, getCacheSettingsView()) };
  };
  ipcMain.handle(IPC.ANT_CACHE_STATUS, () => getCacheStatus());

  // Settings page only too: the cache size picker, and applying a size, which
  // the node Freedom runs takes live (`PUT /v0/cache/capacity`, Ant v0.5.61+).
  ipcMain.handle(IPC.ANT_CACHE_GET_SETTINGS, () => getCacheSettingsView());
  ipcMain.handle(IPC.ANT_CACHE_SET_SIZE, (_event, bytes) =>
    antCache.applyCacheSize(bytes, {
      getView: getCacheSettingsView,
      save: (size) => saveSettings({ antCacheCapacityBytes: size }),
      isNodeActive: isBundledNodeActive,
      setLiveCapacity: (size) => cacheService.setCapacity(size),
      waitForNodeSettled: () => waitForStartSettled(),
      isNodeRunning: () => currentState === STATUS.RUNNING && currentMode === MODE.BUNDLED,
    })
  );

  // Settings page only: Clear cache (`POST /v0/cache/clear`, Ant v0.5.61+),
  // which keeps pinned and published content. Checked again here rather than
  // trusting the button's state, and one clear at a time: a second request
  // while one runs gets the same answer.
  let clearInFlight = null;
  ipcMain.handle(IPC.ANT_CACHE_CLEAR, () => {
    clearInFlight ||= (async () => {
      const { canClear, clearReason } = await getCacheStatus();
      if (!canClear) return { ok: false, error: clearReason };
      return cacheService.clearCache();
    })().finally(() => {
      clearInFlight = null;
    });
    return clearInFlight;
  });
}

// Startup polls health for up to 60s before giving up with ERROR; leave room
// for the port and config steps before the spawn.
const START_SETTLE_TIMEOUT_MS = 90_000;

/**
 * Resolves once the node is no longer STARTING (RUNNING, ERROR or STOPPED),
 * or after `timeoutMs`.
 */
function waitForStartSettled(timeoutMs = START_SETTLE_TIMEOUT_MS) {
  if (currentState !== STATUS.STARTING) return Promise.resolve();
  return new Promise((resolve) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      resolve();
    }, timeoutMs);
    unsubscribe = onStatusChange(({ status }) => {
      if (status === STATUS.STARTING) return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    });
  });
}

// The node Freedom spawned is up or coming up, so a new cache size applies live.
function isBundledNodeActive() {
  return (
    (currentState === STATUS.RUNNING || currentState === STATUS.STARTING) &&
    currentMode === MODE.BUNDLED
  );
}

function getCacheSettingsView() {
  // A data directory that is a symbolic link is refused (K-3): the view
  // carries why, which Settings shows on the cache row, instead of throwing.
  let dataDir = null;
  let dataDirError = '';
  try {
    dataDir = getAntDataPath();
  } catch (err) {
    dataDirError = err.message;
  }
  return antCache.cacheSettingsView({
    stored: loadSettings().antCacheCapacityBytes,
    hasExistingCache: hasExistingCacheFile(dataDir),
    dataDirError,
    profileMode: getProfileAntConfig()?.mode || null,
    registryMode: require('./service-registry').getRegistry().ant?.mode || null,
    nodeActive: isBundledNodeActive(),
  });
}

function hasLiveProcess() {
  return antProcess !== null;
}

// States in which an Ant node may still hold the statestore LevelDB lock even
// without a managed child process we can see: RUNNING also covers a reused
// external daemon (antProcess is null) and ERROR can be set by a failed health
// check without the process being killed.
const LOCK_HOLDING_STATES = new Set([
  STATUS.RUNNING,
  STATUS.STARTING,
  STATUS.STOPPING,
  STATUS.ERROR,
]);

// Lifecycle hooks for identity (re)injection: the injector must stop an Ant
// node that holds the statestore LevelDB lock before wiping it, then restart
// it with the new key. Any live process is treated as active (STARTING grabs
// the lock before health passes; STOPPING is before the close event; ERROR can
// leave the process alive), otherwise the wipe fails with EPERM on Windows
// (issue #90). A stop here is a planned restart until `start` runs (#988):
// the injector starts the node again once the key is written. Dependencies
// are injectable so the decision can be unit-tested without spawning a real
// node.
function createAntLifecycle(deps = {}) {
  const getStatusFn = deps.getStatus || getStatus;
  const hasLiveProcessFn = deps.hasLiveProcess || hasLiveProcess;
  const stopFn = deps.stopAnt || stopAnt;
  const startFn = deps.startAnt || startAnt;
  const setInjected = deps.setUseInjectedIdentity || setUseInjectedIdentity;
  const beginRestart = deps.beginPlannedRestart || beginPlannedRestart;
  let restartEnd = null;
  const finishRestart = () => {
    restartEnd?.();
    restartEnd = null;
  };
  return {
    stop: async () => {
      const status = getStatusFn().status;
      const active = hasLiveProcessFn() || LOCK_HOLDING_STATES.has(status);
      if (active) {
        finishRestart();
        restartEnd = beginRestart();
        try {
          await stopFn();
        } catch (err) {
          // The injector does not start a node it could not stop.
          finishRestart();
          throw err;
        }
      }
      return active;
    },
    start: async () => {
      setInjected(true);
      try {
        await startFn();
      } finally {
        finishRestart();
      }
    },
    // The injector will not start the node again (wiping its old state
    // failed after the stop): the restart `stop` began ends now.
    abandonRestart: finishRestart,
    // Keystore recovery after an unlock (K-3) rewrites the key and then
    // starts the node: a planned restart until `promise` settles.
    restartingUntil: (promise) => {
      const end = beginRestart();
      Promise.resolve(promise).then(end, end);
    },
    // The last start could not open keys/swarm.key (K-3).
    needsKeyReinjection: deps.needsKeyReinjection || (() => keystoreNeedsReinjection),
    // Automatic recovery refused to overwrite the keystore (it holds
    // another identity): say so, and stop asking each unlock to retry.
    refuseKeyReinjection:
      deps.refuseKeyReinjection ||
      ((message) => {
        keystoreNeedsReinjection = false;
        updateState(STATUS.ERROR, message);
        setStatusMessage('ant', message);
      }),
    // `listener()` runs each time a start stops for re-injection, so the
    // identity side can recover at once when the vault is already unlocked.
    onKeyReinjectionNeeded: (listener) => {
      keyReinjectionListener = typeof listener === 'function' ? listener : null;
    },
  };
}

module.exports = {
  registerAntIpc,
  ensureConfig,
  createAntLifecycle,
  hasLiveProcess,
  startAnt,
  stopAnt,
  restartAnt,
  getActivePort,
  getStatus,
  onStatusChange,
  waitForStartSettled,
  beginPlannedRestart,
  isNodeSettled,
  waitForNodeSettled,
  getSpawnedAt,
  getAntDataPath,
  setUseInjectedIdentity,
  hasInjectedKeys,
  getPrimaryEthereumRpcUrl,
  isManagedAntNode,
  isBundledAntNode,
  buildAntConfigContent,
  STATUS,
};

/**
 * The profile's Radicle node on the freedom-radicled service process
 * (freedom-core design 0008, step 6), for radicle-manager.js. The
 * process is radicled-client.js's; this is the node's life on it.
 *
 * - **The start** (0008, "Start, stop and reconciliation" and "The sealed
 *   release"), on each process, a crash's restart's too:
 *   1. spawn: `serve` on the Radicle home (the client), after main's check
 *      of its grant (design 0010, step 7);
 *   2. `rad.hello`, whose `recipient` is the X25519 key the process made
 *      for this start;
 *   3. `nodes.seal_radicle_key { recipient }` from the core
 *      (`vaultBackend.sealRadicleKey`): the node key sealed to it;
 *   4. `rad.identity { sealed }`, or `{ ephemeral: true }` on the core's
 *      `no_vault` only, never after another answer: a throwaway key, made
 *      in the process, never written (0008, "Profiles without a vault");
 *   5. `rad.reconcile`, under its 300 s;
 *   6. `rad.start { alias, inventory }`, the client's inventory mode (below),
 *      whose reply must echo it;
 *   7. running, once a `rad.stats` reply says `node_alive`. The manager
 *      then runs today's background `connect_seeds(15000)` and the default
 *      repository's clone, through radicle-embedded.js's network
 *      operations (`connectSeeds` and `clone` here).
 *
 *   Main sees the recipient, `enc` and the ciphertext, never the key, and
 *   logs none of them.
 * - **When the vault is locked** (0008, "When the node can start"): no
 *   process is spawned. The spawn waits, in main, for the core's
 *   `vault.unlocked` (B4's `deferSpawn`): at the start, and for a crash's
 *   restart that falls due while the vault is locked. The wait is no crash,
 *   and holds no gate on the home. The boundary is the seal's reply: a lock
 *   before it makes the core answer `vault_locked`, and the process is shut
 *   down and the start waits again; once the reply has arrived, a lock stops
 *   nothing, and the start completes.
 * - **`key_file_present`** (0008, "The switch"): the home still holds
 *   `keys/radicle`, from an older build's in-process node (the libradicle
 *   add-on, since removed). Once the process has exited, so the
 *   home's gate is free, the core runs the switch, `nodes.write_identity {
 *   node: 'radicle', home, alias, custody: 'sealed' }` with no wipe, which
 *   removes the key files and names the old identity in `node/dirty`. Only
 *   on `installed` does the start run once more; a second
 *   `key_file_present` in the same start is an error.
 * - **The other start steps' errors** end the process, which main doesn't
 *   restart (0008, Errors): `rad.reconcile`'s `deadline` is "Radicle is
 *   still repairing its data", for which the manager's start, the Retry,
 *   spawns a fresh process that continues from the checkpoints;
 *   `recovery_failed`, `start_failed` and `bad_sealed_key` give the
 *   service's message to the manager's error state.
 * - **Readiness** (0008, Main's side): up while the generation is live,
 *   its `rad.start` succeeded, and the last `rad.stats` reply says
 *   `node_alive` and is under 15 s old. `rad.stats` runs every 5 s once
 *   `rad.start` has succeeded. A running node that isn't up goes
 *   `restarting`, and comes back `running` once it is.
 * - **Crashes and restarts** are the client's: 0.5 s, 2 s, then 10 s, and
 *   three within 60 s stop them. Each restart is a new generation, with
 *   the whole start again: its key is sealed anew. Exit 71, a native
 *   library out of memory under the service's cap (design 0010, "The
 *   memory cap"), is a crash too; when the third is one, the node's failure
 *   says so.
 * - **Stop** is the process's end: `rad.shutdown`, and the kill 10 s after
 *   it. The exit is the proof that the node stopped (R-8).
 * - **Reads** (`read`, `rad.read`) go to the running generation only, as
 *   radicle-service-backend.js sends them: none while it starts or after
 *   it ended (`stopped`).
 * - **Writes** (0008, Writes; plan B11): `rad.write` and `rad.unseed` go to
 *   the generation their caller picked (`writeTarget`), in the same run as
 *   its check of that generation's identity, and to no other: once it no
 *   longer serves, nothing is sent (`stopped`). A write the process took is
 *   proven only by its success; any other end, a crash with the write in
 *   flight among them, is `outcome_unknown`, and main never sends it again.
 * - **Network operations** (0008, Methods, Progress): `connectSeeds` is
 *   `rad.connect_seeds`, and `clone` is `rad.clone`, on the running
 *   generation only. A clone's `rad.progress` events, `{ id, event }`, go to
 *   its own callback, found by the request's ID in its generation, while
 *   the request waits for its answer; an event for any other request is
 *   dropped. Its `signal` is its cancel: main's `cancel` goes at once, and
 *   the answer comes when the clone stops (radicled-client.js's `clone`).
 * - **The network policy** (0008, "Modes" and "The setting"; plan B18):
 *   `network` is the policy's source (radicle-network.js), and each
 *   process is spawned under the policy it says then, as `--network`,
 *   which `rad.hello` must report back (radicled-client.js). With none (the
 *   profile routes Radicle through Tor, and Tor offers no endpoint yet),
 *   nothing is spawned and nothing falls back to `direct`: the node stays
 *   as it is, `starting` or `restarting`, and tells the manager it waits
 *   (`onChange('waiting-tor')`) until the policy says one.
 * - **A change of policy is a new process** (0008, "Changing the policy
 *   restarts the process"): the setting, or Tor's endpoint moving. The
 *   generation is retired at once, so nothing more is sent to it, the
 *   process is shut down (`rad.shutdown`, and the kill 10 s after it), and
 *   once it has exited a new one is spawned under the policy then in
 *   force, with the whole start again: on a vault profile, the new process
 *   waits for an unlock, as every start does. The respawn has no back-off
 *   and counts as no crash. The setting turned on while Tor offers no
 *   endpoint ends a `direct` process too, and nothing is spawned until Tor
 *   offers one. Tor going down under `socks5` is no change: the process
 *   stays, and fails closed. Generation numbers go on across processes, so
 *   a new policy's process is never taken for an older one.
 * - **The inventory mode** (0008, `rad.start`'s `inventory`; the setting
 *   "Don't announce what I seed"): `network`'s `inventory()`, `announce`
 *   unless it says `none`, read as each client is made and fixed for its
 *   life, as the policy is, so a crash's restart starts with the same mode.
 *   Each `rad.start` sends it, and a reply that doesn't echo it is a start
 *   step's error: the node gives up, and its process goes
 *   (`INVENTORY_MISMATCH`). A change of it is a new process, as a change of
 *   policy is, by the same path; a node that is stopped, or has given up,
 *   restarts nothing.
 * - **Before the first spawn of each start**, a control socket an older
 *   build's in-process node left at `<home>/node/control.sock` is removed
 *   under the home's gate (`removeStaleControlSocket`), so the grant check
 *   doesn't refuse a home that node crashed on.
 * - **Diagnostics** (design 0010, step 5): hello's confinement is logged at
 *   each spawn, and the build info and confinement are kept for the nodes
 *   panel.
 * - **The quarantine** (0008, "The escape", Main's view; plan B13): each
 *   generation keeps its `rad.reconcile` report of the quarantine, `{ count,
 *   first }` with up to 16 entries, and the count its stats replies give
 *   (`quarantined_count`), telling `onQuarantine` when that changes.
 *   `quarantineList` is `rad.quarantine_list { page }` on the running
 *   generation, and `removeRepo` is `rad.remove_repo { rid, qid }` on the
 *   generation its caller picked, a write as `write` is: `not_quarantined`
 *   proves nothing was removed, and an answer it can't prove is
 *   `outcome_unknown`.
 */

const fs = require('fs');
const crypto = require('crypto');
const { spawn: spawnProcess } = require('child_process');
const defaultLog = require('../logger');
const { CoreError, isObject, OUT_OF_MEMORY_EXIT_CODE } = require('../core/service-client');
const { isStateUnknown } = require('../core/core-client');
const { confinementLog } = require('../ipfs/ipfsd-client');
const {
  RadicledClient,
  INVENTORY_MISMATCH: INVENTORY_MISMATCH_CODE,
} = require('./radicled-client');
const { getRadicledBinaryPath } = require('./radicled-binary');
const { removeStaleControlSocket } = require('./radicled-gate');
const { OUTCOME_UNKNOWN_MESSAGE } = require('./radicle-service-backend');
const { policySource, supersedes } = require('./radicle-network');

const HEALTH_INTERVAL_MS = 5_000;
const STATS_FRESH_MS = 15_000;
// rad.start's alias: the service sets it only on a home that has none yet.
const DEFAULT_ALIAS = 'FreedomBrowser';
const UNAVAILABLE = 'radicle_unavailable';
const DIRECT = Object.freeze({ mode: 'direct' });
// The most quarantine entries `rad.reconcile` reports (0008, Bounds).
const REPORT_ENTRIES = 16;

// The manager's error texts. None names a path.
const EXITED = 'freedom-radicled exited';
const CRASHED = 'freedom-radicled crashed three times within a minute';
const NOT_RUNNING = 'The Radicle node is not running';
const CONFINEMENT_REFUSED = 'freedom-radicled refused its confinement';
const OUT_OF_MEMORY = 'freedom-radicled ran out of memory';
const LOCK_HELD = 'The Radicle data is in use by another process. Close it and try again.';
const STORAGE = "freedom-radicled can't use the Radicle data's storage";
const USAGE = 'freedom-radicled refused how it was started';
const GRANT_REFUSED = "The Radicle data overlaps another component's directory";
const KEY_UNAVAILABLE = "Radicle couldn't get its key from the identity core";
const REPAIRING = 'Radicle is still repairing its data';
const KEY_FILE_AGAIN = 'The Radicle data still holds a key file after its switch to the service';
const START_FAILED = 'Failed to start the Radicle node';
const IDENTITY_MISMATCH = 'freedom-radicled answered with an identity main did not ask for';
const INVENTORY_MISMATCH =
  "freedom-radicled didn't start the node as Don't announce what I seed says";
// A write whose outcome is unknown (0008, Writes).
const OUTCOME_UNKNOWN = 'outcome_unknown';

/**
 * The service's answers to a write that prove it didn't start (0008, Errors
 * and Writes, "Before it, failure is definitive"): its refusals before the
 * mutation-start boundary, and `failed` and `not_found`, which the design
 * gives only to a libradicle error before a write starts. Any other answer
 * to a write the process took is `outcome_unknown`; only a success is
 * proven.
 */
const WRITE_REFUSALS = new Set([
  'invalid_argument',
  'busy',
  'needs_vault',
  'quarantined',
  'stopped',
  'deadline',
  'cancelled',
  'failed',
  'not_found',
  'unknown_method',
  // `rad.remove_repo`: no record of the repository has that `qid`, and
  // nothing was removed (0008, "The escape").
  'not_quarantined',
]);

/** A write's `outcome_unknown`, as main answers it. */
function outcomeUnknown() {
  return new CoreError(OUTCOME_UNKNOWN, OUTCOME_UNKNOWN_MESSAGE);
}

// A start step's codes whose message the manager shows (0008, Errors).
const STEP_MESSAGES = new Set([
  'recovery_failed',
  'start_failed',
  'bad_sealed_key',
  'no_identity',
  'invalid_argument',
]);

/**
 * `rad.reconcile`'s report of the quarantine (0008, Methods): `{ count,
 * first }`, `first` up to 16 entries as the service wrote them (the manager
 * checks each), or null when the reply has no count.
 */
function reconcileQuarantine(report) {
  const quarantined = report?.quarantined;
  if (!isObject(quarantined)) return null;
  const { count, first } = quarantined;
  if (!Number.isSafeInteger(count) || count < 0) return null;
  return Object.freeze({
    count,
    first: Object.freeze(Array.isArray(first) ? first.slice(0, REPORT_ENTRIES) : []),
  });
}

/** What the manager shows for a start step's error `err`. */
function stepFailure(err) {
  const code = err?.code;
  if (code === 'deadline') return REPAIRING;
  if (code === INVENTORY_MISMATCH_CODE) return INVENTORY_MISMATCH;
  if (STEP_MESSAGES.has(code)) {
    return typeof err.message === 'string' && err.message ? err.message : START_FAILED;
  }
  return START_FAILED;
}

/** What the manager shows for the client's `failed` reason, or for a
 * process's exit code as an import reads it (`exit code N`). `lastCode`:
 * the process's last exit code, which names a crash loop that ended on an
 * exit 71. */
function clientFailure(reason, lastCode = null) {
  switch (reason) {
    case 'exit code 77':
      return CONFINEMENT_REFUSED;
    case 'exit code 71':
      return OUT_OF_MEMORY;
    case 'exit code 75':
      return LOCK_HELD;
    case 'exit code 74':
      return STORAGE;
    case 'exit code 64':
      return USAGE;
    case 'three crashes within a minute':
      return lastCode === OUT_OF_MEMORY_EXIT_CODE ? OUT_OF_MEMORY : CRASHED;
    case 'spawn wait failed':
    case 'spawn deferral failed':
      return KEY_UNAVAILABLE;
    default:
      return EXITED;
  }
}

/**
 * The core, as the node uses it: the vault's state and its events, the
 * sealed release, and the switch (`vaultBackend`).
 */
function coreKeys() {
  const { vaultBackend } = require('../core/vault-backend');
  return {
    status: () => vaultBackend.status(),
    seal: (recipient) => vaultBackend.sealRadicleKey(recipient),
    switchHome: (spec) => vaultBackend.writeNodeIdentity(spec, crypto.randomUUID()),
    onVaultEvent: (listener) => vaultBackend.onVaultEvent(listener),
  };
}

/** Main's record of node identity writes (core/node-identity-guard.js). */
function identityGuard() {
  const guard = require('../core/node-identity-guard');
  return {
    blockReason: () => guard.nodeBlockReason('radicle'),
    block: (status) => guard.blockNode('radicle', status),
    unblock: () => guard.unblockNode('radicle'),
  };
}

/** The node's number for generation `number` of `client`: its own, after
 * the generations of the clients before it. */
function generationNumber(client, number) {
  return (client?.generationBase ?? 0) + number;
}

class RadicledNode {
  /**
   * @param {object} options
   * @param {string} options.home - the profile's Radicle home
   *   (`prepareRadicleDataDir()`)
   * @param {string} options.lockDir - the core's lock directory
   * @param {string} options.ownHome - the service's own `HOME`
   *   (`getRadicledHomeDir()`)
   * @param {string} [options.alias] - `rad.start`'s alias
   * @param {Function} [options.switchAlias] - () => the alias the switch
   *   writes into the home's configuration: the one it has
   * @param {object} [options.keys] - the core (`coreKeys()`): `status()`,
   *   `seal(recipient)`, `switchHome(spec)`, `onVaultEvent(listener)`
   * @param {object} [options.guard] - main's node identity guard
   *   (`identityGuard()`): `blockReason()`, `block(status)`, `unblock()`
   * @param {Function} [options.removeStaleSocket] - (home, { signal, log })
   *   (`removeStaleControlSocket`)
   * @param {object} [options.network] - the policy's source
   *   (radicle-network.js): `current()`, `subscribe(listener)` and the
   *   inventory mode, `inventory()`; or a fixed policy, `{ mode, … }`,
   *   which announces; `direct` by default
   * @param {Function} [options.onFailure] - (reason, node) once it gives up
   *   after it was running
   * @param {Function} [options.onChange] - (state, node): `restarting`,
   *   `running` again, `waiting` (for the vault's unlock) and
   *   `waiting-tor` (for Tor's endpoint)
   * @param {Function} [options.onQuarantine] - (count, node) when the
   *   running generation's stats count another number of quarantined
   *   repositories than it last did
   * @param {string} [options.command] - the binary
   * @param {Function} [options.spawn] - child_process.spawn (injectable)
   * @param {string|null} [options.serviceVersion] - the release hello must
   *   report (the client's default)
   * @param {object} [options.log]
   * @param {string} [options.shellVersion]
   * @param {Function} [options.now]
   * @param {Function} [options.setTimer]
   * @param {Function} [options.clearTimer]
   */
  constructor({
    home,
    lockDir,
    ownHome,
    alias = DEFAULT_ALIAS,
    switchAlias = null,
    keys = null,
    guard = null,
    removeStaleSocket = removeStaleControlSocket,
    network = DIRECT,
    onFailure = null,
    onChange = null,
    onQuarantine = null,
    command = null,
    spawn = spawnProcess,
    serviceVersion = undefined,
    log = defaultLog,
    shellVersion,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    this.home = home;
    this.lockDir = lockDir;
    this.ownHome = ownHome;
    this.alias = alias;
    this.switchAlias = switchAlias ?? (() => alias);
    this.keys = keys ?? coreKeys();
    this.guard = guard ?? identityGuard();
    this.removeStaleSocket = removeStaleSocket;
    this.network = policySource(network);
    this.onFailure = onFailure;
    this.onChange = onChange;
    this.onQuarantine = onQuarantine;
    this.command = command;
    this.spawn = spawn;
    this.serviceVersion = serviceVersion;
    this.log = log;
    this.shellVersion = shellVersion;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;

    this.client = null;
    // The subscription to the policy's changes; whether nothing is spawned
    // for want of a policy; a policy change's stop of the old process, and
    // the respawn after it: its promise, or null.
    this.unsubscribeNetwork = null;
    this.waitingForNetwork = false;
    this.changing = null;
    // The generations of the processes before this one's client, so the
    // node's generation numbers go on across a change of policy.
    this.generationsBefore = 0;
    // stopped → starting → running ⇄ restarting; failed, or stopping → stopped.
    this.state = 'stopped';
    this.failureReason = null;
    // The process's last exit code, for the failure's text (`clientFailure`).
    this.lastExitCode = null;
    // The code of the start step's error the node gave up on, if one did
    // (`deadline`: still repairing, so the manager's start retries).
    this.failureCode = null;
    this.serviceHello = null;
    // The generation whose `rad.start` succeeded: { gen, identity }, its
    // identity `{ did, nid, alias, ephemeral }` one frozen object for the
    // generation's life. Dropped with the generation.
    this.active = null;
    // The last stats reply, for the `active` it was asked of.
    this.stats = null;
    this.statsFlight = null;
    this.pollTimer = null;
    // The switch ran in this start (it runs once).
    this.switched = false;
    // A process shut down for the unlock or the switch, and the start
    // again after it: its promise, or null.
    this.cycling = null;
    // The wait for the vault's unlock: the deferred spawn's go-ahead, the
    // wakers of the waits under way, and whether the manager was told.
    this.spawnCleared = false;
    this.wakers = new Set();
    this.waitingForUnlock = false;
    this.prepareAbort = null;
    this.prepared = null;
    this.started = null;
    this.resolveStart = null;
    this.stopping = null;
    // The last stop rejected: the next one runs again.
    this.stopFailed = false;
    // The clones waiting for their answer whose progress main reads:
    // `${generation}:${id}` -> the callback for each event's text.
    this.progress = new Map();
  }

  /** Whether this build has the freedom-radicled binary. */
  static isAvailable() {
    return fs.existsSync(getRadicledBinaryPath());
  }

  /** The libradicle build the process links, or null. */
  get version() {
    return this.serviceHello?.libradicle.version ?? null;
  }

  /** The confinement the process got (design 0010, "Reporting"), or null. */
  get confinement() {
    return this.serviceHello?.confinement ?? null;
  }

  /** The libradicle build and the service, for the nodes panel. */
  buildInfo() {
    const hello = this.serviceHello;
    if (!hello) return null;
    return {
      name: 'libradicle',
      version: hello.libradicle.version,
      git_commit: hello.libradicle.git_commit,
      service: {
        name: 'freedom-radicled',
        version: hello.service_version,
        network: hello.network,
        confinement: hello.confinement,
      },
    };
  }

  /**
   * Starts the node. Resolves true once it is up, through any unlock wait,
   * wait for Tor, switch, restarts and policy changes on the way; false if
   * it gave up (`failureReason` says why) or was stopped first.
   */
  start() {
    if (this.started) return this.started;
    if (this.stopping) return Promise.resolve(false);
    this.state = 'starting';
    this.switched = false;
    this.started = new Promise((resolve) => {
      this.resolveStart = resolve;
    });
    this.unsubscribeNetwork = this.network.subscribe(() => this.onNetworkChange());
    this.prepareAbort = new AbortController();
    this.prepared = this.removeStaleSocket(this.home, {
      signal: this.prepareAbort.signal,
      log: this.log,
    })
      .catch(() => {})
      .then(() => {
        if (!this.stopping && this.state !== 'failed') this.spawnUnder(this.network.current());
      });
    return this.started;
  }

  /**
   * Spawns a process under `policy`, on a client of its own (0008: the
   * policy is the process's). With no policy (Radicle through Tor, and no
   * endpoint from Tor yet), nothing is spawned, and nothing falls back to
   * `direct`: the node waits for one.
   */
  spawnUnder(policy) {
    if (!policy) {
      this.waitForNetwork();
      return;
    }
    this.waitingForNetwork = false;
    this.spawnClient(policy);
  }

  spawnClient(policy) {
    this.spawnCleared = false;
    const client = new RadicledClient({
      home: this.home,
      lockDir: this.lockDir,
      ownHome: this.ownHome,
      network: policy,
      // Fixed for the client's life: a change of it is a new client.
      inventory: this.inventoryNow(),
      ...(this.command ? { command: this.command } : {}),
      ...(this.serviceVersion !== undefined ? { serviceVersion: this.serviceVersion } : {}),
      spawn: this.spawn,
      log: this.log,
      shellVersion: this.shellVersion,
      now: this.now,
      setTimer: this.setTimer,
      clearTimer: this.clearTimer,
      // Before every spawn, a crash's restart's too: none while the vault
      // is locked (0008, "When the node can start").
      deferSpawn: () => this.deferSpawn(client),
    });
    // Its generations' numbers go on from the processes before it.
    client.generationBase = this.generationsBefore;
    this.client = client;
    client.on('ready', (hello) => this.onReady(client, hello));
    client.on('exit', (exit) => this.onExit(client, exit));
    client.on('failed', (reason) => this.onClientFailed(client, reason));
    client.on('event', (name, data) => this.onEvent(client, name, data));
    this.schedulePoll();
    // Readiness is the node's: the handshake's failures arrive as events.
    client.start().catch(() => {});
  }

  /** Stops the node: its process's exit is the proof. Idempotent, but for
   * a stop that rejected: it proved nothing, so the next stop runs again.
   * The node stays stopping meanwhile, and nothing starts it again. */
  stop() {
    if (!this.stopping || this.stopFailed) {
      this.stopFailed = false;
      const stopping = this.stopNode();
      this.stopping = stopping;
      stopping.catch(() => {
        if (this.stopping === stopping) this.stopFailed = true;
      });
    }
    return this.stopping;
  }

  async stopNode() {
    this.state = 'stopping';
    const cycling = this.cycling;
    const changing = this.changing;
    this.cycling = null;
    this.stopWatchingNetwork();
    this.prepareAbort?.abort();
    this.cancelTimers();
    this.wakeWaits();
    this.retireGeneration();
    this.settleStart(false);
    // At once, so a deferred spawn's wait ends with it; a client made while
    // the stale socket was checked has none (`start`).
    const stopped = this.client?.stop();
    await this.prepared;
    // A switch's write in flight too: the core holds the home's gate for
    // it, so a later start waits for it. And a policy change's stop of the
    // old process: the node is stopped once no process of it is left.
    await Promise.all([stopped, cycling, changing]);
    this.state = 'stopped';
  }

  /** Whether the node is up (0008, Main's side, "Readiness"). */
  isUp() {
    const active = this.active;
    return Boolean(
      active &&
      this.client?.serves(active.gen) &&
      this.stats?.active === active &&
      this.stats.result.node_alive === true &&
      this.now() - this.stats.at < STATS_FRESH_MS
    );
  }

  /** The number of the process whose `rad.start` succeeded, while it
   * serves, or null: each crash's restart is a new one. */
  get generation() {
    return this.liveActive()?.number ?? null;
  }

  /** The running generation's identity, `{ did, nid, alias, ephemeral }`,
   * or null (0008, Main's side, "The active identity belongs to the
   * generation"). One frozen object for each generation, the same at every
   * call while it runs, so a value kept for it can be told from one kept for
   * another; a crash's restart has its own. */
  activeIdentity() {
    return this.liveActive()?.identity ?? null;
  }

  /** The node's connected peers, as its last stats reply counted them, or
   * null. */
  connectedPeers() {
    const peers = this.liveStats()?.connected_peers;
    return Number.isInteger(peers) ? peers : null;
  }

  /** `rad.connect_seeds { timeout_ms }` on the running generation: today's
   * report. With no generation running, `stopped`. */
  connectSeeds(timeoutMs, { signal = null } = {}) {
    const active = this.liveActive();
    if (!active) return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    return this.client.connectSeeds(active.gen, timeoutMs, { signal });
  }

  /** The running generation's `rad.reconcile` report of the quarantine
   * (0008, "The escape", Main's view): `{ count, first }`, up to 16 entries
   * as the service wrote them, or null. */
  quarantineReport() {
    return this.liveActive()?.quarantine ?? null;
  }

  /** How many repositories the quarantine record holds, by the running
   * generation's last word: its last stats reply's `quarantined_count`, or
   * else its report's count; null with none, or no generation running. */
  quarantinedCount() {
    return this.liveActive()?.quarantinedCount ?? null;
  }

  /** `rad.quarantine_list { page }` on the running generation: `{ entries,
   * next_page }`, up to 64 entries. With no generation running, `stopped`. */
  quarantineList(page, { signal = null } = {}) {
    const active = this.liveActive();
    if (!active) return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    return this.client.quarantineList(active.gen, page, { signal });
  }

  /**
   * `rad.read { op, args }` on the running generation (0008, "JSON
   * results"): `{ result, body }`, the head and its JSON body as a byte
   * stream (radicled-client.js's `read`). `signal` cancels it, before the
   * head or during the body. With no generation running, `stopped`.
   */
  read(op, args, { signal = null } = {}) {
    const active = this.liveActive();
    if (!active) return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    return this.client.read(active.gen, op, args, { signal });
  }

  /**
   * `rad.blob { rid, revision, path, range?, head_only? }` on the running
   * generation (0008, "The blob API"): `{ result, body }`, the head and, when
   * it says `body: true`, the blob's bytes as a stream (radicled-client.js's
   * `blob`). `signal` cancels it, before the head or during the body. With
   * no generation running, `stopped`.
   */
  blob(params, { signal = null } = {}) {
    const active = this.liveActive();
    if (!active) return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    return this.client.blob(active.gen, params, { signal });
  }

  /** What main holds for the running generation's streams (the client's
   * `streamStats`), or null. */
  streamStats() {
    const active = this.liveActive();
    return active ? this.client.streamStats(active.gen) : null;
  }

  /**
   * `rad.clone { rid, timeout_ms, progress }` on the running generation:
   * `{ ok: true }`, or `{ cancelled: true }` once `signal` has cancelled a
   * clone that started. With `onProgress`, `progress` is true, and each of
   * the clone's `rad.progress` events reaches it as its JSON text, in the
   * order written, until the answer: the terminal event (`done`, `failed`
   * or `cancelled`) last. With no generation running, `stopped`.
   */
  clone(rid, timeoutMs, { onProgress = null, signal = null } = {}) {
    const active = this.liveActive();
    if (!active) return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    const progress = typeof onProgress === 'function';
    const client = this.client;
    let key = null;
    const onSent = progress
      ? (id, generation) => {
          key = `${generationNumber(client, generation)}:${id}`;
          this.progress.set(key, onProgress);
        }
      : null;
    const answered = this.client.clone(
      active.gen,
      { rid, timeout_ms: timeoutMs, progress },
      { signal, onSent }
    );
    const forget = () => {
      if (key !== null && this.progress.get(key) === onProgress) this.progress.delete(key);
    };
    answered.then(forget, forget);
    return answered;
  }

  /** `rad.clone { rid, timeout_ms }` on the running generation, without
   * progress events: the manager's background clone. */
  cloneRepo(rid, timeoutMs) {
    return this.clone(rid, timeoutMs);
  }

  /**
   * The generation a write goes to, picked now: the running one, `{ gen,
   * identity }`, or null. Its caller picks it in the same run as its own
   * check of that generation's identity (cob-service.js's `needs_vault`),
   * and sends the write there with `write` or `unseed`, however long it
   * waits in between: a write admitted for one generation never reaches
   * another (0008, Main's side, "The active identity belongs to the
   * generation").
   */
  writeTarget() {
    return this.liveActive();
  }

  /**
   * `rad.write { op, args }` on `target`, the generation `writeTarget`
   * picked (0008, Writes): the service's result, or its error. Once that
   * generation no longer serves, nothing is sent, and the write fails
   * `stopped`. A write the process took is proven only by its success: an
   * answer other than the service's refusals (WRITE_REFUSALS), or the
   * process's end before it answers (a crash, a hang's kill, a stop), is
   * `outcome_unknown`. Main never sends it again.
   */
  write(target, op, args) {
    return this.mutate(target, (gen, onSent) => this.client.write(gen, op, args, { onSent }));
  }

  /** `rad.unseed { rid }` on `target`, as `write`. */
  unseed(target, rid) {
    return this.mutate(target, (gen, onSent) => this.client.unseed(gen, rid, { onSent }));
  }

  /** `rad.remove_repo { rid, qid }` on `target`, as `write` (0008, "The
   * escape"): `{ removed: true }`, or `not_quarantined` when no record of
   * `rid` has that `qid`, and nothing was removed. */
  removeRepo(target, rid, qid) {
    return this.mutate(target, (gen, onSent) => this.client.removeRepo(gen, rid, qid, { onSent }));
  }

  /** A write on `target`'s generation, `send(gen, onSent)`, its outcome as
   * `write` says. */
  mutate(target, send) {
    // No client: a change of policy is replacing the process.
    if (!target?.gen || !this.client) {
      return Promise.reject(new CoreError('stopped', NOT_RUNNING));
    }
    let sent = false;
    let request;
    try {
      request = send(target.gen, () => {
        sent = true;
      });
    } catch (err) {
      return Promise.reject(err);
    }
    return request.catch((err) => {
      if (!sent) {
        // Never written: definitive. The process's end before the send is
        // a node that doesn't run.
        throw err?.code === UNAVAILABLE ? new CoreError('stopped', NOT_RUNNING) : err;
      }
      if (err instanceof CoreError && WRITE_REFUSALS.has(err.code)) throw err;
      this.log.warn('[Radicle] a write ended with its outcome unknown', {
        code: err?.code === UNAVAILABLE ? 'exited' : err?.code || 'error',
      });
      throw outcomeUnknown();
    });
  }

  /**
   * An event of the client's current generation (the client emits no
   * other): a `rad.progress` goes to its clone's callback while the clone
   * waits for its answer. One for a request that has its answer, or that
   * asked for no progress, or that isn't one of the clones', is dropped.
   */
  onEvent(client, name, data) {
    if (client !== this.client || name !== 'rad.progress') return;
    const gen = client.current;
    const { id, event } = data ?? {};
    if (!gen || !Number.isSafeInteger(id) || typeof event !== 'string') return;
    // Progress stops at the answer (0008, Progress): the request is no
    // longer pending once its answer is read, before its caller hears it.
    if (!gen.pending?.has(id)) return;
    const onProgress = this.progress.get(`${generationNumber(client, gen.number)}:${id}`);
    if (!onProgress) return;
    try {
      onProgress(event);
    } catch (err) {
      this.log.warn('[Radicle] A clone progress callback failed', {
        code: err?.code || err?.name || 'error',
      });
    }
  }

  // ---- the network policy ----

  /**
   * Nothing is spawned for want of a policy: Radicle routes through Tor,
   * which offers no endpoint yet. The manager hears it once
   * (`onChange('waiting-tor')`), and nothing falls back to `direct`.
   */
  waitForNetwork() {
    if (this.waitingForNetwork) return;
    this.waitingForNetwork = true;
    // An unlock wait, if one was told, ended with its client.
    this.waitingForUnlock = false;
    this.log.info("[Radicle] freedom-radicled waits for Tor's SOCKS endpoint");
    this.notify('waiting-tor');
  }

  /** The inventory mode a process starts with now: `network`'s
   * `inventory()`, `announce` unless it says `none` (a source without one
   * announces). */
  inventoryNow() {
    let mode = 'announce';
    try {
      if (typeof this.network.inventory === 'function') mode = this.network.inventory();
    } catch {
      // Announcing, as the setting reads when it can't be read.
    }
    return mode === 'none' ? 'none' : 'announce';
  }

  /**
   * What makes `client`'s process another than the one the profile asks
   * for now, or null: `policy`, superseded (`supersedes`), or `inventory`,
   * the inventory mode changed.
   */
  outdated(client) {
    if (supersedes(this.network.current(), client.network)) return 'policy';
    if (client.inventory !== this.inventoryNow()) return 'inventory';
    return null;
  }

  /**
   * The policy or the inventory mode may have changed: a node waiting for
   * a policy spawns, and a process the policy now supersedes (`supersedes`),
   * or that runs with another inventory mode, is replaced by one under the
   * policy and mode in force, or by none while there is no policy. Tor
   * going down under `socks5` changes nothing: the policy stays, and
   * Radicle fails closed. A change already replacing the process, or a
   * cycle of it (the unlock, the switch), spawns under the policy and mode
   * in force once the old one has exited.
   */
  onNetworkChange() {
    if (this.stopping || this.state === 'failed' || this.changing || this.cycling) return;
    const next = this.network.current();
    if (!this.client) {
      if (next && this.waitingForNetwork) this.spawnUnder(next);
      return;
    }
    const what = this.outdated(this.client);
    if (what) this.changePolicy(what);
  }

  /**
   * 0008, "Changing the policy restarts the process", and a change of the
   * inventory mode, which takes a restart too (0008, `rad.start`'s
   * `inventory`): the generation is retired at once, so nothing more is
   * sent to it; the process is shut down (`rad.shutdown`, the kill 10 s
   * later), which also ends its spawn's wait for an unlock; and once it has
   * exited, a new one is spawned under the policy and mode then in force,
   * with no back-off and no crash counted. The old client's events reach
   * nothing from here on.
   */
  changePolicy(what = 'policy') {
    const old = this.client;
    this.log.info(
      what === 'inventory'
        ? '[Radicle] Announcing what the node seeds changed: freedom-radicled restarts'
        : '[Radicle] The network policy changed: freedom-radicled restarts'
    );
    this.retireGeneration();
    this.goDown();
    this.client = null;
    this.waitingForUnlock = false;
    const change = old.stop().then(() => {
      if (this.changing !== change) return;
      this.changing = null;
      if (this.stopping || this.state === 'failed') return;
      this.replaceClient(old);
    });
    this.changing = change;
    // The old client's unlock wait, if any, ends with it.
    this.wakeWaits();
  }

  /** A new client under the policy and inventory mode in force, in place
   * of `old`, which has exited. Its generations' numbers go on from
   * `old`'s. */
  replaceClient(old) {
    if (this.client === old) this.client = null;
    this.generationsBefore = old.generationBase + old.generations;
    this.spawnUnder(this.network.current());
  }

  stopWatchingNetwork() {
    this.unsubscribeNetwork?.();
    this.unsubscribeNetwork = null;
  }

  // ---- the vault's unlock ----

  /**
   * `client`'s deferred spawn: none while the vault is locked. A wait
   * that ends lets the client ask again, which spawns.
   */
  deferSpawn(client) {
    if (this.spawnCleared && client === this.client) {
      this.spawnCleared = false;
      return null;
    }
    return this.untilVaultUsable(client).then((usable) => {
      if (usable && client === this.client) this.spawnCleared = true;
    });
  }

  /**
   * Resolves true once `client`'s spawn may go ahead: the vault is
   * unlocked, or there is none (the seal then answers `no_vault`). While it
   * is locked, waits for the core's next vault event, then asks again.
   * False once the node stops or gives up, or a change of policy replaces
   * the client, whose stop has ended the wait. Rejects if the core can't
   * say, which fails the start: nothing falls back to a throwaway key.
   */
  async untilVaultUsable(client) {
    const ended = () => this.stopping || this.state === 'failed' || client !== this.client;
    for (;;) {
      if (ended()) return false;
      // Subscribed before asking, so an unlock meanwhile isn't missed.
      const woken = this.nextVaultEvent();
      let status;
      try {
        status = await this.keys.status();
      } catch (err) {
        woken.cancel();
        this.log.error("[Radicle] The vault's state couldn't be read", {
          code: err?.code || 'error',
        });
        throw err;
      }
      if (ended()) {
        woken.cancel();
        return false;
      }
      if (!status?.exists || status.unlocked) {
        woken.cancel();
        this.waitingForUnlock = false;
        return true;
      }
      if (!this.waitingForUnlock) {
        this.waitingForUnlock = true;
        this.log.info('[Radicle] The vault is locked: the node starts once it is unlocked');
        this.notify('waiting');
      }
      await woken.promise;
    }
  }

  /** The next vault event, or the node's stop: `{ promise, cancel }`. */
  nextVaultEvent() {
    let wake;
    const promise = new Promise((resolve) => {
      wake = resolve;
    });
    let unsubscribe = () => {};
    const done = () => {
      this.wakers.delete(done);
      unsubscribe();
      wake();
    };
    this.wakers.add(done);
    try {
      unsubscribe = this.keys.onVaultEvent(() => done()) ?? (() => {});
    } catch {
      unsubscribe = () => {};
    }
    return { promise, cancel: done };
  }

  wakeWaits() {
    for (const wake of [...this.wakers]) wake();
  }

  // ---- the start, on each generation ----

  onReady(client, hello) {
    if (client !== this.client || this.stopping || this.state === 'failed') return;
    this.serviceHello = hello;
    // What the process got (design 0010, "Reporting"): logged at each spawn.
    this.log.info('[Radicle] freedom-radicled confinement', confinementLog(hello.confinement));
    void this.runStart(client, client.current, hello);
  }

  /** Whether `gen` of `client` still carries this start. */
  carries(client, gen) {
    return (
      client === this.client &&
      client.serves(gen) &&
      !this.stopping &&
      this.state !== 'failed' &&
      !this.cycling
    );
  }

  async runStart(client, gen, hello) {
    // 3. The node key, sealed to this process (0008, "The sealed release").
    let params;
    try {
      const sealed = await this.keys.seal(hello.recipient);
      params = { sealed: { enc: sealed?.enc, ciphertext: sealed?.ciphertext } };
    } catch (err) {
      if (!this.carries(client, gen)) return;
      if (err?.code === 'no_vault') {
        // The only answer that leads to a throwaway key.
        params = { ephemeral: true };
      } else if (err?.code === 'vault_locked') {
        // Before the key's release: the process goes, and the start waits.
        this.log.info('[Radicle] The vault locked before the node key was released');
        this.cycle(client, 'unlock');
        return;
      } else {
        this.log.error("[Radicle] The core didn't release the node key", {
          code: err?.code || 'error',
        });
        this.giveUp(KEY_UNAVAILABLE);
        return;
      }
    }
    // From here on a lock stops nothing (0008: the boundary is the seal's
    // reply). A process that ended meanwhile is restarted by the client,
    // and its restart is sealed anew.
    if (!this.carries(client, gen)) return;

    // 4. rad.identity.
    let identity;
    try {
      identity = await client.identity(gen, params);
    } catch (err) {
      this.onStepError(client, gen, 'rad.identity', err);
      return;
    }
    if (!this.carries(client, gen)) return;
    const ephemeral = Boolean(params.ephemeral);
    if (
      !isObject(identity) ||
      typeof identity.did !== 'string' ||
      typeof identity.nid !== 'string' ||
      identity.ephemeral !== ephemeral
    ) {
      this.log.error('[Radicle] freedom-radicled answered rad.identity with another identity');
      this.giveUp(IDENTITY_MISMATCH);
      return;
    }

    // 5. rad.reconcile.
    let report;
    try {
      report = await client.reconcile(gen);
    } catch (err) {
      this.onStepError(client, gen, 'rad.reconcile', err);
      return;
    }
    if (!this.carries(client, gen)) return;
    const quarantine = reconcileQuarantine(report);
    this.log.info('[Radicle] freedom-radicled reconciled the Radicle data', {
      was_dirty: Boolean(report?.was_dirty),
      quarantined: quarantine?.count ?? null,
    });

    // 6. rad.start.
    let started;
    try {
      started = await client.startNode(gen, this.alias);
    } catch (err) {
      this.onStepError(client, gen, 'rad.start', err);
      return;
    }
    if (!this.carries(client, gen)) return;
    // The running node's identity is `rad.identity`'s reply (0008, Main's
    // side): its DID alone is the one main shows for the node, and its
    // `ephemeral` alone decides write admission. `rad.start` adds the alias.
    this.active = {
      gen,
      // The node's number for it, which goes on across processes.
      number: generationNumber(client, gen.number),
      identity: Object.freeze({
        did: identity.did,
        nid: identity.nid,
        alias: typeof started?.alias === 'string' ? started.alias : null,
        ephemeral,
      }),
      // Its reconciliation's report of the quarantine, and the count its
      // stats replies give from then on.
      quarantine,
      quarantinedCount: quarantine?.count ?? null,
    };
    this.log.info('[Radicle] freedom-radicled node started', { ephemeral });
    // 7. Running once a stats reply says the node is alive.
    this.refreshStats();
  }

  /** A start step's error on `gen` (0008, Errors). */
  onStepError(client, gen, method, err) {
    if (client !== this.client || this.stopping || this.state === 'failed' || this.cycling) return;
    // The process ended under it, or was killed as hung: the client's rules
    // restart it or fail it.
    if (err?.code === UNAVAILABLE) return;
    if (err?.code === 'key_file_present') {
      this.cycle(client, 'switch');
      return;
    }
    this.log.error('[Radicle] freedom-radicled start step failed', {
      method,
      code: typeof err?.code === 'string' ? err.code : 'error',
    });
    this.giveUp(stepFailure(err), err?.code ?? null);
  }

  /**
   * Shuts the process down, then starts again on the same client: after the
   * vault locked before the key's release (the spawn waits for the unlock),
   * or for the switch, which runs once the process has exited and so let
   * the home's gate go. Neither counts as a crash.
   */
  cycle(client, why) {
    if (why === 'switch' && this.switched) {
      this.log.error('[Radicle] freedom-radicled found a key file again after the switch');
      this.giveUp(KEY_FILE_AGAIN, 'key_file_present');
      return;
    }
    this.retireGeneration();
    this.goDown();
    const run = (async () => {
      await client.stop();
      if (this.cycling !== run) return;
      if (why === 'switch' && !(await this.switchHome())) return;
      if (this.cycling !== run) return;
      this.cycling = null;
      // A change of policy or inventory mode meanwhile is a new process
      // under the one in force.
      if (this.outdated(client)) {
        this.replaceClient(client);
        return;
      }
      // The deferred spawn asks the vault again.
      client.start().catch(() => {});
    })();
    this.cycling = run;
  }

  /**
   * The switch (0008, "The switch"): the core removes `keys/radicle` and
   * `keys/radicle.pub` under the home's gate and names the old identity in
   * `node/dirty`, with no wipe. True on `installed`; otherwise the node
   * gives up. An error reply wrote nothing; a lost reply may have, and so
   * may a write that didn't finish, so the node stays blocked until a write
   * is installed (node-identity-guard.js).
   */
  async switchHome() {
    const blocked = this.guard.blockReason();
    if (blocked) {
      this.giveUp(blocked);
      return false;
    }
    let alias = this.alias;
    try {
      alias = this.switchAlias() || this.alias;
    } catch {
      // The start's alias.
    }
    this.log.info('[Radicle] The Radicle data holds a key file: switching it to the service');
    let written;
    try {
      written = await this.keys.switchHome({
        node: 'radicle',
        home: this.home,
        alias,
        custody: 'sealed',
      });
    } catch (err) {
      // A lost reply, or a success too large for one frame whose state is
      // unknown (freedom-core #697): the home may be part-switched.
      if (err?.code === 'core_unavailable' || isStateUnknown(err)) {
        this.guard.block('pending_recovery');
      }
      this.log.error('[Radicle] The switch to the service failed', { code: err?.code || 'error' });
      this.giveUp(
        `The Radicle data couldn't be switched to the service: ${err?.message || 'error'}`,
        err?.code ?? null
      );
      return false;
    }
    if (written?.status !== 'installed') {
      const status = typeof written?.status === 'string' ? written.status : 'unknown';
      this.guard.block(status);
      this.giveUp(`The Radicle data's switch to the service did not finish (${status})`, status);
      return false;
    }
    this.guard.unblock();
    this.switched = true;
    this.log.info('[Radicle] The Radicle data is switched to the service: its key file is gone');
    return true;
  }

  // ---- running ----

  /** The active generation, while its process serves. */
  liveActive() {
    const active = this.active;
    return active && this.client?.serves(active.gen) ? active : null;
  }

  liveStats() {
    const active = this.liveActive();
    return active && this.stats?.active === active ? this.stats.result : null;
  }

  /** `rad.stats` on the active generation, one call at a time. */
  refreshStats() {
    if (this.statsFlight) return this.statsFlight;
    const active = this.liveActive();
    if (!active) return Promise.resolve();
    const flight = this.client
      .nodeStats(active.gen)
      .then(
        (result) => this.onStats(active, result),
        (err) => {
          if (err?.code !== UNAVAILABLE) {
            this.log.warn('[Radicle] freedom-radicled stats failed', {
              code: err?.code || 'error',
            });
          }
        }
      )
      .finally(() => {
        if (this.statsFlight === flight) this.statsFlight = null;
      });
    this.statsFlight = flight;
    return flight;
  }

  onStats(active, result) {
    if (active !== this.active || !isObject(result)) return;
    this.stats = { active, at: this.now(), result };
    this.checkUp();
    this.noteQuarantined(active, result.quarantined_count);
  }

  /** The stats' count of quarantined repositories, kept for `active`, and
   * `onQuarantine` told when it changes. */
  noteQuarantined(active, count) {
    if (!Number.isSafeInteger(count) || count < 0 || count === active.quarantinedCount) return;
    active.quarantinedCount = count;
    if (typeof this.onQuarantine !== 'function' || active !== this.liveActive()) return;
    try {
      this.onQuarantine(count, this);
    } catch (err) {
      this.log.warn('[Radicle] freedom-radicled quarantine callback failed:', err.message);
    }
  }

  /** Readiness, applied: running while up (0008, Main's side). */
  checkUp() {
    if (this.stopping || this.state === 'failed') return;
    const up = this.isUp();
    if (up && this.state === 'starting') {
      this.state = 'running';
      this.settleStart(true);
    } else if (up && this.state === 'restarting') {
      this.state = 'running';
      this.notify('running');
    } else if (!up && this.state === 'running') {
      this.goDown();
    }
  }

  schedulePoll() {
    if (this.pollTimer) return;
    this.pollTimer = this.setTimer(() => this.poll(), HEALTH_INTERVAL_MS);
    this.pollTimer?.unref?.();
  }

  /** Every 5 s: `rad.stats`, and readiness against the last reply. */
  poll() {
    this.pollTimer = null;
    if (this.stopping || this.state === 'failed') return;
    this.checkUp();
    this.refreshStats();
    this.schedulePoll();
  }

  // ---- the process ----

  onExit(client, exit) {
    if (client !== this.client) return;
    this.lastExitCode = Number.isInteger(exit?.code) ? exit.code : null;
    this.retireGeneration();
    if (this.stopping || this.state === 'failed') return;
    this.goDown();
  }

  onClientFailed(client, reason) {
    if (client !== this.client || this.stopping || this.cycling) return;
    if (reason === 'spawn refused' && client.grantRefusal) {
      this.giveUp(GRANT_REFUSED);
      return;
    }
    this.giveUp(clientFailure(reason, this.lastExitCode));
  }

  /** The generation's identity and stats go with it. */
  retireGeneration() {
    this.active = null;
    this.stats = null;
  }

  /** A running node goes down until it is up again. */
  goDown() {
    if (this.state !== 'running') return;
    this.state = 'restarting';
    this.notify('restarting');
  }

  /** Nothing more is started: the process goes, and the manager hears why. */
  giveUp(reason, code = null) {
    if (this.state === 'failed' || this.stopping) return;
    const wasStarting = this.state === 'starting';
    this.state = 'failed';
    this.failureReason = reason;
    this.failureCode = code;
    this.cycling = null;
    this.stopWatchingNetwork();
    this.retireGeneration();
    this.cancelTimers();
    this.wakeWaits();
    this.client?.stop();
    if (wasStarting) {
      this.settleStart(false);
      return;
    }
    if (typeof this.onFailure === 'function') {
      try {
        this.onFailure(reason, this);
      } catch (err) {
        this.log.warn('[Radicle] freedom-radicled failure callback failed:', err.message);
      }
    }
  }

  cancelTimers() {
    if (this.pollTimer) this.clearTimer(this.pollTimer);
    this.pollTimer = null;
  }

  settleStart(value) {
    const resolve = this.resolveStart;
    this.resolveStart = null;
    resolve?.(value);
  }

  notify(state) {
    if (typeof this.onChange !== 'function') return;
    try {
      this.onChange(state, this);
    } catch (err) {
      this.log.warn('[Radicle] freedom-radicled state callback failed:', err.message);
    }
  }
}

module.exports = {
  RadicledNode,
  coreKeys,
  identityGuard,
  stepFailure,
  clientFailure,
  DEFAULT_ALIAS,
  HEALTH_INTERVAL_MS,
  STATS_FRESH_MS,
  EXITED,
  CRASHED,
  NOT_RUNNING,
  CONFINEMENT_REFUSED,
  OUT_OF_MEMORY,
  LOCK_HELD,
  GRANT_REFUSED,
  KEY_UNAVAILABLE,
  REPAIRING,
  REPORT_ENTRIES,
  reconcileQuarantine,
  KEY_FILE_AGAIN,
  START_FAILED,
  INVENTORY_MISMATCH,
  OUTCOME_UNKNOWN,
  WRITE_REFUSALS,
};

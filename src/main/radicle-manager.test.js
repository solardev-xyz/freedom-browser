const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPrivateWindowFixture } = require('../../test/helpers/private-window-fixture');
const { fakeTorEndpoint } = require('../../test/helpers/fake-tor-endpoint');

// The node runs on freedom-radicled (freedom-core design 0008): the manager
// holds a RadicledNode (radicle/radicled-node.js), faked here;
// radicled-node.test.js runs the real one against a fake service.

const CONFINEMENT = {
  mechanism: 'landlock-4+seccomp',
  files: 'enforced',
  exec: 'enforced',
  ipc: 'partial',
  network: 'none',
  gaps: ['signals'],
};

/** A promise and its resolve, for a wait the test settles. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** radicled-node.js, faked: each node's start and stop are the test's.
 * With `autoStart`, a node comes up as it is made, as one whose vault is
 * unlocked does; otherwise the test settles its start (`resolveStart`).
 * `module.created` resolves once a node is made, and each node's
 * `stopAsked` once its stop is first asked for. As the real node's, a stop
 * after one that rejected runs again, settling as `stopped` then. */
function fakeNodeModule({ autoStart = false } = {}) {
  const module = { nodes: [], available: true, autoStart, DEFAULT_ALIAS: 'FreedomBrowser' };
  module.created = deferred();
  class FakeRadicledNode {
    constructor(options) {
      this.options = options;
      // The process whose rad.start succeeded: a crash's restart is another.
      this.generation = 1;
      this.stopAsked = deferred();
      this.failureReason = null;
      this.stopping = null;
      this.version = '0.8.0';
      this.confinement = CONFINEMENT;
      this.peers = 4;
      this.startCalls = 0;
      this.stopCalls = 0;
      // The test settles them: start(true|false), stop().
      this.started = new Promise((resolve) => {
        this.resolveStart = resolve;
      });
      this.stopped = new Promise((resolve) => {
        this.resolveStop = resolve;
      });
      this.autoStop = true;
      module.nodes.push(this);
      module.created.resolve(this);
      // A vault that is unlocked: the node comes up at once.
      if (module.autoStart) this.resolveStart(true);
    }
    static isAvailable() {
      return module.available;
    }
    start() {
      this.startCalls += 1;
      return this.started;
    }
    stop() {
      this.stopCalls += 1;
      this.stopAsked.resolve();
      if (!this.stopping || this.stopFailed) {
        this.resolveStart(false);
        this.stopFailed = false;
        const stopping = this.autoStop ? Promise.resolve() : this.stopped;
        this.stopping = stopping;
        stopping.catch(() => {
          if (this.stopping === stopping) this.stopFailed = true;
        });
      }
      return this.stopping;
    }
    connectedPeers() {
      return this.peers;
    }
    activeIdentity() {
      return {
        did: 'did:key:z6MkService',
        nid: 'z6MkService',
        alias: 'FreedomBrowser',
        ephemeral: false,
      };
    }
    buildInfo() {
      return { service: { name: 'freedom-radicled', version: '0.1.0' } };
    }
    // Plan B13: a clean quarantine record, unless a test sets one.
    quarantineReport() {
      return this.report ?? { count: 0, first: [] };
    }
    quarantinedCount() {
      return this.report?.count ?? 0;
    }
    writeTarget() {
      return { gen: { number: this.generation } };
    }
  }
  module.RadicledNode = FakeRadicledNode;
  return module;
}

/** `node`'s stop proves nothing: its process doesn't exit, and each stop
 * asked of it rejects, until the test sets `node.stopped` to one that
 * resolves (R-8). */
function stopFails(node, message = 'freedom-radicled did not exit') {
  node.autoStop = false;
  node.stopped = Promise.reject(new Error(message));
  node.stopped.catch(() => {});
}

// What the node's collected reads answer by default (radicle-embedded.js's
// callScoped, 0008 "JSON results"), each value handed to its caller's
// scope. A test's `scoped` replaces an answer; one that is a function is
// called for the value, and may wait or throw.
const SCOPED = {
  node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
  repo_info: { rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5', name: 'native' },
  seeders: { seeding: 2 },
  list_seeded_repos: [{ rid: 'rad:zRepoOne' }, { rid: 'rad:zRepoTwo' }],
};

function loadManager(options = {}) {
  jest.resetModules();
  const handlers = new Map();
  const ipcMain = { handle: jest.fn((channel, fn) => handlers.set(channel, fn)) };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-radicle-manager-'));
  // The node: a fake whose start comes up at once, unless the test gives
  // its own.
  const radicledNode = options.radicledNode ?? fakeNodeModule({ autoStart: true });
  const scoped = { ...SCOPED, ...options.scoped };
  const embedded = {
    // The node's network operations and its unseed (radicle-embedded.js).
    connectSeeds: jest.fn(async () => ({
      connected: 4,
      target: 4,
      targetReached: true,
      attempted: 6,
      elapsedMs: 250,
      failures: [],
    })),
    cloneRepo: jest.fn(async () => ({ ok: true })),
    cloneRepoWithProgress: jest.fn(async (_rid, _timeout, onProgress) => {
      onProgress({ phase: 'resolving', candidates: 2 });
      onProgress({ phase: 'done' });
      return { ok: true };
    }),
    cancelClone: jest.fn(async () => ({ cancelled: true })),
    unseedRepo: jest.fn(async () => ({ unseeded: true })),
    // The reads go to the node the manager names, and a collected result
    // is handed to its caller's scope.
    setServiceNodeSource: jest.fn(),
    setServiceImport: jest.fn(),
    callScoped: jest.fn(async (op, _args, scope) => {
      if (!Object.hasOwn(scoped, op)) throw new Error(`unexpected collected read ${op}`);
      const answer = scoped[op];
      const value = typeof answer === 'function' ? await answer() : answer;
      return scope(value, { signal: null, bytes: 1 });
    }),
    ...options.embedded,
  };
  const registry = {
    updateService: jest.fn(),
    setStatusMessage: jest.fn(),
    clearService: jest.fn(),
    MODE: { EMBEDDED: 'embedded', DISABLED: 'disabled' },
  };
  const statusSend = jest.fn();
  const windows = options.windows || [{ webContents: { send: statusSend } }];
  // The home's gate (radicle/radicled-gate.js), faked: the alias rewrite
  // holds it at once, as an uncontended holder does.
  const withRadicleGate = jest.fn(async (_home, fn) => fn({ gated: true, held: () => true }));

  // The real private-window registry decides who is private (R-9).
  const windowFixture = createPrivateWindowFixture();
  // Main's prompts (the private-window seed's): Cancel unless a test answers.
  const dialog = { showMessageBox: jest.fn(async () => ({ response: 0 })), ...options.dialog };
  jest.doMock('electron', () => ({
    app: options.app,
    ipcMain,
    dialog,
    BrowserWindow: {
      getAllWindows: jest.fn(() => windows),
      fromWebContents: windowFixture.fromWebContents,
    },
    session: { fromPartition: windowFixture.fromPartition },
  }));
  jest.doMock('./windows/mainWindow', () => ({ createMainWindow: windowFixture.createMainWindow }));
  jest.doMock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
  jest.doMock('./profile-paths', () => ({
    getRadicleDataDir: jest.fn(() => dataDir),
    getRadicledHomeDir: jest.fn(() => path.join(dataDir, 'radicled-home')),
    prepareRadicleDataDir: jest.fn(async () => {
      if (options.prepare) await options.prepare();
      return dataDir;
    }),
  }));
  jest.doMock('./profile-resolver', () => ({
    getActiveProfile: jest.fn(() => options.profile || { metadata: { nodes: {} } }),
  }));
  jest.doMock('./radicle-embedded', () => embedded);
  jest.doMock('./service-locks', () => ({ getLockDir: () => path.join(dataDir, 'locks') }));
  jest.doMock('./radicle/radicled-node', () => radicledNode);
  jest.doMock('./service-registry', () => registry);
  // The profile's settings (settings-store.js), faked: `options.settings`,
  // and `changeSettings(next)`, which tells the change listeners as a save
  // does. And Tor's endpoint, as tor-manager offers it to Radicle.
  let settings = { routeRadicleThroughTor: false, ...options.settings };
  const settingsListeners = new Set();
  // `failSettingsReads(true)` makes each read throw, as an unreadable file.
  let settingsFail = false;
  jest.doMock('./settings-store', () => ({
    loadSettings: () => {
      if (settingsFail) throw new Error('unreadable settings');
      return settings;
    },
    onSettingsChanged: (listener) => {
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
  }));
  const changeSettings = (next) => {
    const previous = settings;
    settings = { ...settings, ...next };
    for (const listener of [...settingsListeners]) listener(settings, previous);
  };
  const tor = fakeTorEndpoint();
  jest.doMock('./tor-manager', () => tor);
  jest.doMock('./radicle/radicled-gate', () => ({
    ...jest.requireActual('./radicle/radicled-gate'),
    withRadicleGate,
  }));

  const mod = require('./radicle-manager');
  // The core has started and reported no pending node recovery.
  require('./core/node-identity-guard').setStartupRecovery(null);
  const privateWindows = require('./private/private-windows');
  return {
    mod,
    embedded,
    registry,
    ipcMain,
    handlers,
    dataDir,
    statusSend,
    withRadicleGate,
    changeSettings,
    failSettingsReads: (on) => {
      settingsFail = on;
    },
    tor,
    radicledNode,
    node: (n = -1) => radicledNode.nodes.at(n),
    lookup: windowFixture.lookup,
    publicSender: windowFixture.publicSender,
    privateSender: () => windowFixture.privateSender(privateWindows),
    windowOf: windowFixture.fromWebContents,
    dialog,
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

// The state changes broadcast, in order. A node info broadcast, which
// repeats the running state once its read lands, isn't one.
const broadcastStatuses = (ctx) =>
  ctx.statusSend.mock.calls
    .filter(([channel, s]) => channel === 'radicle:statusUpdate' && !('info' in s))
    .map(([, s]) => s.status);

/** Whether `ctx`'s node was asked for the collected read `op`. */
const readScoped = (ctx, op) => ctx.embedded.callScoped.mock.calls.some(([name]) => name === op);

test('normalizes Radicle IDs without changing base58 case', () => {
  const ctx = loadManager();
  expect(ctx.mod.validateAndNormalizeRid('rad://z3gqcJUoA1n9HaHKufZs5FCSGazv5')).toBe(
    'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5'
  );
  expect(ctx.mod.validateAndNormalizeRid('rad:z0bad')).toBeNull();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('an identity block that arrives while the home is prepared stops the start', async () => {
  const ctx = loadManager({
    prepare: async () => require('./core/node-identity-guard').blockNode('radicle', 'writing'),
  });
  await expect(ctx.mod.startRadicle()).resolves.toEqual({
    status: 'error',
    error: 'Node identity is being updated',
  });
  expect(ctx.radicledNode.nodes).toHaveLength(0);
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test("a start requested during a stop waits for the stop's proof", async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  const first = ctx.node();
  first.autoStop = false;

  const stopping = ctx.mod.stopRadicle();
  const restarting = ctx.mod.startRadicle();
  await flush();
  expect(ctx.radicledNode.nodes).toHaveLength(1);
  expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopping', error: null });

  first.resolveStop();
  await expect(stopping).resolves.toEqual({ status: 'stopped', error: null });
  await expect(restarting).resolves.toEqual({ status: 'running', error: null });
  expect(ctx.radicledNode.nodes).toHaveLength(2);
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test("a seed, its fetch's status, the connections and the unseed, on the node", async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  const started = await ctx.mod.seedRepository(rid);
  expect(started).toMatchObject({ success: true, status: { rid, state: 'fetching' } });
  await started.status.done;
  await expect(ctx.mod.getSeedFetchStatus(rid)).resolves.toMatchObject({
    success: true,
    status: { rid, inStorage: true, progress: { phase: 'done' }, seedersKnown: 2 },
  });
  await expect(ctx.mod.getConnections()).resolves.toMatchObject({
    success: true,
    count: 6,
    reposCount: 2,
    version: '0.8.0',
  });
  await expect(ctx.mod.unseedRepository(rid)).resolves.toMatchObject({ success: true });
  expect(ctx.embedded.unseedRepo).toHaveBeenCalledWith(rid);
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test("unseed requests the clone's cancellation and re-applies policy after a late clone", async () => {
  let finishClone;
  const cancelClone = jest
    .fn()
    .mockResolvedValueOnce({ cancelled: false })
    .mockResolvedValueOnce({ cancelled: false })
    .mockResolvedValue({ cancelled: true });
  const cloneRepoWithProgress = jest.fn((_rid, _timeout, onProgress) => {
    onProgress({ phase: 'fetching', nid: 'z6MkSeed', index: 1, total: 1 });
    return new Promise((resolve) => { finishClone = resolve; });
  });
  const ctx = loadManager({ embedded: { cloneRepoWithProgress, cancelClone } });
  await ctx.mod.startRadicle();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';

  await ctx.mod.seedRepository(rid);
  await expect(ctx.mod.getSeedFetchStatus(rid)).resolves.toMatchObject({
    success: true,
    status: { state: 'fetching', progress: { phase: 'fetching', nid: 'z6MkSeed' } },
  });
  await expect(ctx.mod.unseedRepository(rid)).resolves.toMatchObject({ success: true });
  expect(ctx.embedded.cancelClone).toHaveBeenCalledWith(rid);
  expect(ctx.embedded.unseedRepo).toHaveBeenCalledTimes(1);

  // cancelCloneWithRetry backs off 0/10/25ms before the third attempt reports
  // `cancelled: true` and the loop stops. Poll for that instead of racing a
  // single fixed sleep, which flakes when the event loop stalls under load,
  // then settle past the next (100ms) backoff to prove it really stopped at 3.
  for (let i = 0; i < 200 && ctx.embedded.cancelClone.mock.calls.length < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(ctx.embedded.cancelClone).toHaveBeenCalledTimes(3);

  finishClone({ cancelled: true });
  await new Promise((resolve) => setImmediate(resolve));
  expect(ctx.embedded.unseedRepo).toHaveBeenCalledTimes(2);

  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});


// A page's sync (freedom-core design 0011, PRQ-8b): main's guard runs after
// the policy's read, the last wait before the fetch, and owns the fetch.
test('sync starts the fetch only through a page\'s guard, after the policy\'s read', async () => {
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  let releasePolicies;
  const policies = new Promise((resolve) => {
    releasePolicies = resolve;
  });
  const ctx = loadManager({
    scoped: {
      list_seeded_repos: async () => {
        await policies;
        return [{ rid }];
      },
    },
  });
  await ctx.mod.startRadicle();
  const order = [];
  // A guard that refuses: nothing is fetched.
  const refusing = ctx.mod.refetchRepository(rid, undefined, {
    guard: async () => {
      order.push('guard');
      return null;
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(order).toEqual([]);
  releasePolicies();
  await expect(refusing).resolves.toMatchObject({ success: false, error: { code: 'REFUSED' } });
  expect(order).toEqual(['guard']);
  expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
  // A guard that passes starts it, in its own run.
  await expect(
    ctx.mod.refetchRepository(rid, undefined, {
      guard: async (start) => {
        const started = start();
        expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
        return started;
      },
    })
  ).resolves.toMatchObject({ success: true, status: { rid, state: 'fetching' } });
  // A repository it doesn't seed never reaches the guard.
  const guard = jest.fn();
  await expect(
    ctx.mod.refetchRepository('rad:z4V1sjrXqjvFdnCUbxPFqd5p4DtH5', undefined, { guard })
  ).resolves.toMatchObject({ success: false, error: { code: 'NOT_SEEDED' } });
  expect(guard).not.toHaveBeenCalled();

  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('sync fails closed when the seeding policies cannot be read', async () => {
  const ctx = loadManager({
    scoped: {
      list_seeded_repos: async () => {
        throw new Error('node busy');
      },
    },
  });
  await ctx.mod.startRadicle();

  await expect(
    ctx.mod.refetchRepository('rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5')
  ).resolves.toMatchObject({ success: false, error: { code: 'NOT_SEEDED' } });
  expect(readScoped(ctx, 'list_seeded_repos')).toBe(true);
  expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();

  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('disabled profiles never start the node', async () => {
  const ctx = loadManager({ profile: { metadata: { nodes: { radicle: { mode: 'disabled' } } } } });
  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'stopped', error: null });
  expect(ctx.radicledNode.nodes).toHaveLength(0);
  expect(ctx.registry.updateService).toHaveBeenCalledWith('radicle', {
    api: null, gateway: null, mode: 'disabled',
  });
  expect(ctx.registry.setStatusMessage).toHaveBeenCalledWith(
    'radicle',
    'Node disabled for this profile'
  );
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('profile mode changes stop and re-enable the node', async () => {
  const profile = { metadata: { nodes: { radicle: { mode: 'managed' } } } };
  const ctx = loadManager({ profile });
  await ctx.mod.startRadicle();
  const node = ctx.node();

  profile.metadata.nodes.radicle.mode = 'disabled';
  await expect(ctx.mod.syncProfileMode()).resolves.toEqual({ status: 'stopped', error: null });
  expect(node.stopCalls).toBeGreaterThan(0);
  expect(ctx.registry.updateService).toHaveBeenLastCalledWith('radicle', {
    api: null, gateway: null, mode: 'disabled',
  });
  expect(ctx.registry.setStatusMessage).toHaveBeenLastCalledWith(
    'radicle',
    'Disabled for this profile'
  );

  profile.metadata.nodes.radicle.mode = 'managed';
  await expect(ctx.mod.syncProfileMode()).resolves.toEqual({ status: 'stopped', error: null });
  expect(ctx.registry.clearService).toHaveBeenCalledWith('radicle');
  expect(ctx.radicledNode.nodes).toHaveLength(1);
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('IPC keeps profile gating and RID validation', async () => {
  const ctx = loadManager({
    profile: { metadata: { nodes: { radicle: { mode: 'disabled' } } } },
  });
  ctx.mod.registerRadicleIpc();
  const IPC = require('../shared/ipc-channels');
  await expect(ctx.handlers.get(IPC.RADICLE_START)()).resolves.toMatchObject({ status: 'stopped' });
  const sender = ctx.publicSender();
  await expect(ctx.handlers.get(IPC.RADICLE_SEED)({ sender }, '')).resolves.toMatchObject({
    success: false, error: { code: 'RADICLE_DISABLED' },
  });
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('IPC refuses seeding and sync from private windows, failing closed (R-9)', async () => {
  const ctx = loadManager();
  const IPC = require('../shared/ipc-channels');
  await ctx.mod.startRadicle();
  ctx.mod.registerRadicleIpc();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  const privateGuest = {
    hostWebContents: ctx.privateSender(),
    isDestroyed: () => false,
    send: jest.fn(),
  };
  const publicSender = ctx.publicSender();
  const refused = {
    success: false,
    error: { code: 'RADICLE_PRIVATE_WINDOW', message: 'Seeding is not available in private windows' },
  };

  for (const event of [
    { sender: privateGuest },
    // A sender main cannot place in a known window counts as private.
    { sender: { isDestroyed: () => true } },
    { sender: { isDestroyed: () => false, hostWebContents: { isDestroyed: () => true } } },
    { sender: { isDestroyed: () => false } },
    {},
    null,
  ]) {
    expect(await ctx.handlers.get(IPC.RADICLE_SEED)(event, rid)).toEqual(refused);
    expect(await ctx.handlers.get(IPC.RADICLE_SYNC_REPO)(event, rid)).toEqual(refused);
  }
  // A public window whose lookup finds nothing, or throws (R-9 review).
  for (const mode of ['null', 'throw']) {
    ctx.lookup.mode = mode;
    expect(await ctx.handlers.get(IPC.RADICLE_SEED)({ sender: publicSender }, rid)).toEqual(refused);
    expect(await ctx.handlers.get(IPC.RADICLE_SYNC_REPO)({ sender: publicSender }, rid)).toEqual(
      refused
    );
  }
  ctx.lookup.mode = 'registry';
  expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
  expect(privateGuest.send).not.toHaveBeenCalled();

  // Reading a repository's seed status stays available.
  await expect(ctx.handlers.get(IPC.RADICLE_GET_SEED_STATUS)({ sender: privateGuest }, rid))
    .resolves.toMatchObject({ success: true });
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('IPC pushes seed progress back to the requesting internal page', async () => {
  const ctx = loadManager();
  const IPC = require('../shared/ipc-channels');
  await ctx.mod.startRadicle();
  ctx.mod.registerRadicleIpc();
  const sender = ctx.publicSender();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';

  await expect(ctx.handlers.get(IPC.RADICLE_SEED)({ sender }, rid)).resolves.toMatchObject({
    success: true,
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(sender.send).toHaveBeenCalledWith(
    IPC.RADICLE_SEED_STATUS_UPDATE,
    expect.objectContaining({ rid, progress: { phase: 'resolving', candidates: 2 } })
  );
  expect(sender.send).toHaveBeenCalledWith(
    IPC.RADICLE_SEED_STATUS_UPDATE,
    expect.objectContaining({ rid, state: 'fetched', progress: { phase: 'done' } })
  );
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

// Allow seeding from private windows (freedom-core design 0008, "Private
// windows", question 11): off, the default, a private window can't seed; on,
// a seed the user starts there is asked about in main's prompt, then works as
// a normal window's, and stays after the window closes. Sync, and so every
// clone but the seed's own fetch, stays refused in private windows either
// way. The real private-window registry decides who is private.
describe('Allow seeding from private windows (0008, question 11)', () => {
  const IPC = require('../shared/ipc-channels');
  const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  const REFUSED = {
    success: false,
    error: { code: 'RADICLE_PRIVATE_WINDOW', message: 'Seeding is not available in private windows' },
  };
  const ON = { allowPrivateRadicleSeeding: true };
  // A prompt the user answers with Seed.
  const seedAnswer = () => ({ showMessageBox: jest.fn(async () => ({ response: 1 })) });
  const ctxs = [];
  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  afterEach(async () => {
    for (const ctx of ctxs.splice(0)) {
      await ctx.mod.stopRadicle();
      fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    }
  });

  /** A running node and its IPC, with a page in a private window. */
  async function running(options = {}) {
    const ctx = loadManager(options);
    ctxs.push(ctx);
    if (options.start !== false) await ctx.mod.startRadicle();
    ctx.mod.registerRadicleIpc();
    const host = ctx.privateSender();
    const guest = { hostWebContents: host, isDestroyed: jest.fn(() => false), send: jest.fn() };
    return {
      ...ctx,
      host,
      guest,
      privateWindow: ctx.windowOf(host),
      seed: (event, rid = RID) => ctx.handlers.get(IPC.RADICLE_SEED)(event, rid),
      sync: (event, rid = RID) => ctx.handlers.get(IPC.RADICLE_SYNC_REPO)(event, rid),
      availability: (event) => ctx.handlers.get(IPC.RADICLE_GET_SEED_AVAILABILITY)(event),
    };
  }

  test('off, the default: a private window is refused before anything is asked or sent', async () => {
    for (const settings of [{}, { allowPrivateRadicleSeeding: false }]) {
      const ctx = await running({ settings });
      expect(await ctx.seed({ sender: ctx.guest })).toEqual(REFUSED);
      expect(ctx.availability({ sender: ctx.guest })).toEqual({ available: false });
      expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
      expect(ctx.guest.send).not.toHaveBeenCalled();
      // A normal window's seed is as it was: no prompt.
      const sender = ctx.publicSender();
      expect(ctx.availability({ sender })).toEqual({ available: true });
      await expect(ctx.seed({ sender })).resolves.toMatchObject({ success: true });
      expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
    }
  });

  test("on: main's prompt over the private window, and on its Seed a normal window's seed", async () => {
    const ctx = await running({ settings: ON, dialog: seedAnswer() });
    expect(ctx.availability({ sender: ctx.guest })).toEqual({ available: true });
    const started = await ctx.seed({ sender: ctx.guest }, 'rad://z3gqcJUoA1n9HaHKufZs5FCSGazv5');
    expect(started).toMatchObject({ success: true, status: { rid: RID, state: 'fetching' } });
    expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(ctx.dialog.showMessageBox).toHaveBeenCalledWith(
      ctx.privateWindow,
      ctx.mod.privateSeedPrompt(RID)
    );
    await started.status.done;
    await flush();
    // The seed's own fetch, the one clone a private window may start.
    expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
    expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledWith(
      RID,
      900_000,
      expect.any(Function)
    );
    // Its progress reaches the page that asked, as a normal window's does.
    expect(ctx.guest.send).toHaveBeenCalledWith(
      IPC.RADICLE_SEED_STATUS_UPDATE,
      expect.objectContaining({ rid: RID, state: 'fetched' })
    );
  });

  test("on: a private window's seed keeps main's private-window log redaction", async () => {
    const ctx = await running({
      settings: ON,
      dialog: seedAnswer(),
      embedded: {
        cloneRepoWithProgress: jest.fn(async () => {
          throw new Error(`no seeds found for ${RID}`);
        }),
      },
    });
    const log = require('./logger');
    const failures = () =>
      log.warn.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes('fetch failed'));
    const fromPrivate = await ctx.seed({ sender: ctx.guest });
    await fromPrivate.status.done;
    await flush();
    expect(failures()).toEqual(['[seed-status] <private> fetch failed: <private>']);
    // A normal window's names it, as before.
    const fromPublic = await ctx.seed({ sender: ctx.publicSender() });
    await fromPublic.status.done;
    await flush();
    expect(failures()[1]).toBe(`[seed-status] ${RID} fetch failed: no seeds found for ${RID}`);
  });

  test('on: the repository stays after the private window closes, with its fetch still running then', async () => {
    let finish;
    const ctx = await running({
      settings: ON,
      dialog: seedAnswer(),
      embedded: {
        cloneRepoWithProgress: jest.fn(
          (_rid, _timeout, onProgress) =>
            new Promise((resolve) => {
              onProgress({ phase: 'resolving', candidates: 2 });
              finish = () => {
                onProgress({ phase: 'done' });
                resolve({ ok: true });
              };
            })
        ),
      },
    });
    const started = await ctx.seed({ sender: ctx.guest });
    expect(started).toMatchObject({ success: true, status: { state: 'fetching' } });
    await flush();
    expect(ctx.guest.send).toHaveBeenCalledTimes(2);

    // The private window closes: its cleanup runs, and the page is gone.
    ctx.guest.isDestroyed.mockReturnValue(true);
    ctx.host.isDestroyed = () => true;
    ctx.privateWindow.isDestroyed = () => true;
    ctx.privateWindow.emit('closed');
    finish();
    await started.status.done;
    await flush();

    expect(ctx.embedded.unseedRepo).not.toHaveBeenCalled();
    expect(ctx.embedded.cancelClone).not.toHaveBeenCalled();
    // Nothing more went to the page that closed.
    expect(ctx.guest.send).toHaveBeenCalledTimes(2);
    // A normal window finds it fetched and in storage.
    await expect(
      ctx.handlers.get(IPC.RADICLE_GET_SEED_STATUS)({ sender: ctx.publicSender() }, RID)
    ).resolves.toMatchObject({ success: true, status: { rid: RID, state: 'fetched', inStorage: true } });
  });

  test('on: Cancel, a prompt that fails, or the setting turned off meanwhile, starts nothing', async () => {
    const ctx = await running({ settings: ON });
    // Cancel (the prompt's default).
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual({
      success: false,
      error: { code: 'RADICLE_SEED_CANCELLED', message: 'Seeding was cancelled' },
    });
    // A prompt that fails is no answer.
    ctx.dialog.showMessageBox.mockRejectedValueOnce(new Error('no dialog'));
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_SEED_CANCELLED' },
    });
    expect(require('./logger').warn).toHaveBeenCalledWith(
      '[Radicle] The private-window seed prompt failed:',
      'no dialog'
    );
    // The setting turned off while the prompt waits: its Seed is refused.
    ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
      ctx.changeSettings({ allowPrivateRadicleSeeding: false });
      return { response: 1 };
    });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual(REFUSED);
    expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(3);
    expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
    expect(ctx.guest.send).not.toHaveBeenCalled();
  });

  // Codex round 1 on #1339: a Seed answers the prompt's own wording. The
  // inventory setting, "Don't announce what I seed" (0008, question 12;
  // `announceRadicleSeeds`), changing while the prompt is open, from another
  // window, gets a fresh prompt with the wording that now holds, never a seed
  // the user wasn't told about.
  const STAYS = `${RID}\n\nIt stays in this profile after the private window closes`;
  const ANNOUNCED = `${STAYS}, and your Radicle node announces it to its peers.`;
  const UNANNOUNCED = `${STAYS}. Your Radicle node doesn't announce it to its peers, though the peers it fetches it from see the request.`;
  const details = (ctx) => ctx.dialog.showMessageBox.mock.calls.map(([, prompt]) => prompt.detail);

  test.each([
    ['off to on', false, UNANNOUNCED, ANNOUNCED],
    ['on to off', true, ANNOUNCED, UNANNOUNCED],
  ])('on: announcing turned %s while the prompt is open is asked about again, then seeded', async (_label, before, first, second) => {
    const ctx = await running({ settings: { ...ON, announceRadicleSeeds: before } });
    ctx.dialog.showMessageBox
      .mockImplementationOnce(async () => {
        // Another window switches announcing while this prompt waits.
        ctx.changeSettings({ announceRadicleSeeds: !before });
        expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
        return { response: 1 };
      })
      .mockImplementationOnce(async () => ({ response: 1 }));
    const started = await ctx.seed({ sender: ctx.guest });
    expect(started).toMatchObject({ success: true, status: { rid: RID } });
    expect(details(ctx)).toEqual([first, second]);
    // Both prompts are over the same private window.
    for (const [win] of ctx.dialog.showMessageBox.mock.calls) expect(win).toBe(ctx.privateWindow);
    await started.status.done;
    expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
  });

  test('on: the fresh prompt can be cancelled, and changes again are asked about again', async () => {
    const ctx = await running({ settings: { ...ON, announceRadicleSeeds: false } });
    let announced = false;
    const flip = async () => {
      announced = !announced;
      ctx.changeSettings({ announceRadicleSeeds: announced });
      return { response: 1 };
    };
    // Two changes, each answered with Seed, then Cancel on the third prompt.
    // While it asks again, it is still the window's one open prompt.
    ctx.dialog.showMessageBox
      .mockImplementationOnce(flip)
      .mockImplementationOnce(async () => {
        await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({
          error: { code: 'RADICLE_SEED_PENDING' },
        });
        return flip();
      })
      .mockImplementationOnce(async () => ({ response: 0 }));
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual({
      success: false,
      error: { code: 'RADICLE_SEED_CANCELLED', message: 'Seeding was cancelled' },
    });
    expect(details(ctx)).toEqual([UNANNOUNCED, ANNOUNCED, UNANNOUNCED]);
    expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
    // Answered, the window may ask again.
    ctx.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({ success: true });
  });

  test('on: the seeding setting turned off while the prompt is open refuses, announcing changed or not', async () => {
    for (const announcingChanges of [false, true]) {
      const ctx = await running({ settings: ON });
      ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
        ctx.changeSettings({ allowPrivateRadicleSeeding: false });
        if (announcingChanges) ctx.changeSettings({ announceRadicleSeeds: false });
        return { response: 1 };
      });
      await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual(REFUSED);
      // Refused as when it's off: no fresh prompt, nothing fetched.
      expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
      expect(ctx.guest.send).not.toHaveBeenCalled();
    }
  });

  test('on: announcing changed and the window gone by the answer: refused, with no one to ask again', async () => {
    const ctx = await running({ settings: ON });
    ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
      ctx.changeSettings({ announceRadicleSeeds: false });
      ctx.privateWindow.isDestroyed = () => true;
      return { response: 1 };
    });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual(REFUSED);
    expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
  });

  // Codex round 2 on #1339: the window is checked first after every answer,
  // so one destroyed while the prompt waits authorizes nothing, announcing
  // changed or not.
  test('on: the window destroyed while the prompt is open, announcing unchanged: refused, nothing seeded', async () => {
    for (const response of [1, 0]) {
      const ctx = await running({ settings: ON });
      ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
        ctx.privateWindow.isDestroyed = () => true;
        return { response };
      });
      await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual(REFUSED);
      expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
      expect(ctx.guest.send).not.toHaveBeenCalled();
    }
  });

  // Codex round 2: at most three prompts for one seed. Announcing that keeps
  // changing after every answer is refused after the third, the window's
  // prompt is released, and a fresh seed can start.
  test('on: announcing changed after every answer: three prompts, then refused, and a fresh seed works', async () => {
    const ctx = await running({ settings: { ...ON, announceRadicleSeeds: false } });
    let announced = false;
    ctx.dialog.showMessageBox.mockImplementation(async () => {
      announced = !announced;
      ctx.changeSettings({ announceRadicleSeeds: announced });
      return { response: 1 };
    });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual({
      success: false,
      error: {
        code: 'RADICLE_PRIVATE_WINDOW',
        message:
          'Seeding was not started: whether Radicle announces what it seeds kept changing. Try again.',
      },
    });
    expect(details(ctx)).toEqual([UNANNOUNCED, ANNOUNCED, UNANNOUNCED]);
    expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
    expect(ctx.guest.send).not.toHaveBeenCalled();

    // The setting settles (announcing, after the third flip): a fresh seed
    // is asked about once, and starts.
    ctx.dialog.showMessageBox.mockReset();
    ctx.dialog.showMessageBox.mockResolvedValue({ response: 1 });
    const started = await ctx.seed({ sender: ctx.guest });
    expect(started).toMatchObject({ success: true, status: { rid: RID } });
    expect(details(ctx)).toEqual([ANNOUNCED]);
    await started.status.done;
    expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
  });

  test("the prompt reads Don't announce what I seed: worded as announced unless announceRadicleSeeds is false, or when the read fails", async () => {
    const ctx = await running({ settings: ON, dialog: seedAnswer() });
    expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(ANNOUNCED);
    for (const value of [true, undefined, null, 'false', 0]) {
      ctx.changeSettings({ announceRadicleSeeds: value });
      expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(ANNOUNCED);
    }
    ctx.changeSettings({ announceRadicleSeeds: false });
    expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(UNANNOUNCED);
    // The node's own mode reads the same setting the same way.
    expect(ctx.node().options.network.inventory()).toBe('none');
    ctx.failSettingsReads(true);
    expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(ANNOUNCED);
    expect(ctx.node().options.network.inventory()).toBe('announce');
    ctx.failSettingsReads(false);
    ctx.changeSettings({ announceRadicleSeeds: true });
    expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(ANNOUNCED);
  });

  test('on: nothing is asked for a seed that cannot start, nor where there is no window to ask in', async () => {
    const ctx = await running({ settings: ON, dialog: seedAnswer() });
    await expect(ctx.seed({ sender: ctx.guest }, 'rad:z0bad')).resolves.toMatchObject({
      success: false,
      error: { code: 'INVALID_RID' },
    });
    await expect(ctx.seed({ sender: ctx.guest }, '')).resolves.toMatchObject({
      success: false,
      error: { code: 'INVALID_RID', message: 'Missing repository ID' },
    });
    // A sender main can't place in a known window counts as private, and
    // has no window to ask in.
    for (const event of [
      { sender: { isDestroyed: () => true } },
      { sender: { isDestroyed: () => false, hostWebContents: { isDestroyed: () => true } } },
      { sender: { isDestroyed: () => false } },
      {},
      null,
    ]) {
      expect(await ctx.seed(event)).toEqual(REFUSED);
      expect(ctx.availability(event)).toEqual({ available: false });
    }
    for (const mode of ['null', 'throw']) {
      ctx.lookup.mode = mode;
      expect(await ctx.seed({ sender: ctx.guest })).toEqual(REFUSED);
      expect(ctx.availability({ sender: ctx.guest })).toEqual({ available: false });
    }
    ctx.lookup.mode = 'registry';
    await ctx.mod.stopRadicle();
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NOT_RUNNING' },
    });
    expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
  });

  test('on: a profile with Radicle disabled is refused as before, with nothing asked', async () => {
    const ctx = await running({
      settings: ON,
      dialog: seedAnswer(),
      start: false,
      profile: { metadata: { nodes: { radicle: { mode: 'disabled' } } } },
    });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_DISABLED' },
    });
    expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  test('on: one prompt at a time per private window', async () => {
    let answer;
    const ctx = await running({
      settings: ON,
      dialog: {
        showMessageBox: jest.fn(
          () =>
            new Promise((resolve) => {
              answer = resolve;
            })
        ),
      },
    });
    const first = ctx.seed({ sender: ctx.guest });
    await flush();
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toEqual({
      success: false,
      error: {
        code: 'RADICLE_SEED_PENDING',
        message: 'A seed in this window is waiting for your answer',
      },
    });
    answer({ response: 1 });
    await expect(first).resolves.toMatchObject({ success: true });
    expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
    // Answered, the window may ask again.
    ctx.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 });
    await expect(ctx.seed({ sender: ctx.guest })).resolves.toMatchObject({
      error: { code: 'RADICLE_SEED_CANCELLED' },
    });
  });

  test('sync stays refused from a private window, with the setting off and on', async () => {
    for (const settings of [{ allowPrivateRadicleSeeding: false }, ON]) {
      const ctx = await running({ settings, dialog: seedAnswer() });
      expect(await ctx.sync({ sender: ctx.guest })).toEqual(REFUSED);
      expect(readScoped(ctx, 'list_seeded_repos')).toBe(false);
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
      expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();
      expect(ctx.guest.send).not.toHaveBeenCalled();
    }
  });

  test('the prompt names the repository, says it stays, and while the node announces what it seeds, that it is announced', () => {
    const ctx = loadManager();
    ctxs.push(ctx);
    expect(ctx.mod.privateSeedPrompt(RID)).toEqual({
      type: 'question',
      title: 'Seed from a private window',
      message: 'Seed this repository from a private window?',
      detail: `${RID}\n\nIt stays in this profile after the private window closes, and your Radicle node announces it to its peers.`,
      buttons: ['Cancel', 'Seed'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    // The wording for a node that announces nothing ("Don't announce what I
    // seed" on, 0008 question 12): not announced, though the peers it
    // fetches from see the request.
    expect(ctx.mod.privateSeedPrompt(RID, { announced: false }).detail).toBe(
      `${RID}\n\nIt stays in this profile after the private window closes. Your Radicle node doesn't announce it to its peers, though the peers it fetches it from see the request.`
    );
  });
});


// The re-key's critical section (R-8): withRadicleStopped stops the node,
// with its process's exit as the proof, runs the work, and starts the node
// again if it was up. The section's stop takeovers are below, with the
// freedom-radicled node's own tests.
describe('re-key critical section (R-8)', () => {
  test('a work that fails still restarts the node, and its error reaches the caller', async () => {
    const ctx = loadManager();
    await ctx.mod.startRadicle();
    const first = ctx.node();
    await expect(
      ctx.mod.createRadicleLifecycle().withStopped(async () => {
        expect(first.stopCalls).toBeGreaterThan(0);
        expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
        throw new Error('vault locked during the re-key');
      })
    ).rejects.toThrow('vault locked during the re-key');
    // A fresh node, the only one started after the work.
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Review repro 1: the lifecycle queue was released before the wipe.
  test('a start, and a second re-key, requested during the work wait for it', async () => {
    const ctx = loadManager();
    await ctx.mod.startRadicle();
    const lifecycle = ctx.mod.createRadicleLifecycle();
    const steps = [];
    const nodeState = () =>
      `${ctx.mod.getCurrentStatus().status}, ${ctx.radicledNode.nodes.length} node(s)`;
    let release;
    const first = lifecycle.withStopped(
      () =>
        new Promise((resolve) => {
          steps.push(`first work (${nodeState()})`);
          release = resolve;
        })
    );
    await flush();
    expect(release).toBeDefined();

    // While the first re-key's work runs: a start, and another re-key.
    const starting = ctx.mod.startRadicle();
    const second = lifecycle.withStopped(async () => {
      steps.push(`second work (${nodeState()})`);
      return 'second';
    });
    await flush();
    expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
    // Nothing was started while the work runs.
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    expect(steps).toEqual(['first work (stopped, 1 node(s))']);

    release('first');
    await expect(first).resolves.toBe('first');
    await starting;
    await expect(second).resolves.toBe('second');
    expect(steps).toEqual(['first work (stopped, 1 node(s))', 'second work (stopped, 1 node(s))']);
    // Then one node started, after the second work.
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Review repro 2: a stop that rejected was taken as proof.
  test('a stop that proves nothing: the work never runs, and nothing starts over the node', async () => {
    const ctx = loadManager();
    await ctx.mod.startRadicle();
    stopFails(ctx.node());
    const work = jest.fn(async () => 'did');

    await expect(ctx.mod.createRadicleLifecycle().withStopped(work)).rejects.toThrow(
      'freedom-radicled did not exit'
    );
    expect(work).not.toHaveBeenCalled();
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'freedom-radicled did not exit',
    });
    // Not restarted on top of a node that may still be running.
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Round-2 review: a start queued behind a re-key whose stop was never
  // proved must not start a node over the one that may still run.
  test('a start queued behind a re-key whose stop failed is refused until a later stop proves it', async () => {
    const ctx = loadManager();
    await ctx.mod.startRadicle();
    const first = ctx.node();
    stopFails(first);
    const IPC = require('../shared/ipc-channels');
    ctx.mod.registerRadicleIpc();
    const work = jest.fn(async () => 'did');

    const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
    const starting = ctx.mod.startRadicle();
    await expect(rekey).rejects.toThrow('freedom-radicled did not exit');
    // The start asks the node to stop again first, and that proves nothing
    // either.
    await expect(starting).resolves.toEqual({
      status: 'error',
      error: 'freedom-radicled did not exit',
    });
    // RADICLE_START, onboarding and the lifecycle controller all queue this
    // same start; an alias change neither writes nor restarts.
    await expect(ctx.handlers.get(IPC.RADICLE_START)()).resolves.toMatchObject({ status: 'error' });
    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NOT_STOPPED' },
    });
    expect(fs.existsSync(path.join(ctx.dataDir, 'config.json'))).toBe(false);
    expect(work).not.toHaveBeenCalled();
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'freedom-radicled did not exit',
    });

    // The next stop proves it, its process exited: a start may run again.
    first.stopped = Promise.resolve();
    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Round-3 review: disabling the profile after an unproved stop must not
  // publish it stopped, and a later stop must still try to stop it.
  test('disabling the profile after an unproved stop keeps it recoverable', async () => {
    const profile = { metadata: { nodes: { radicle: { mode: 'managed' } } } };
    const ctx = loadManager({ profile });
    await ctx.mod.startRadicle();
    const first = ctx.node();
    stopFails(first);
    await expect(
      ctx.mod.createRadicleLifecycle().withStopped(async () => 'did')
    ).rejects.toThrow('freedom-radicled did not exit');

    profile.metadata.nodes.radicle.mode = 'disabled';
    await expect(ctx.mod.syncProfileMode()).resolves.toEqual({
      status: 'error',
      error: 'freedom-radicled did not exit',
    });
    expect(ctx.registry.updateService).not.toHaveBeenCalledWith('radicle', {
      api: null,
      gateway: null,
      mode: 'disabled',
    });

    // The recovery: a stop whose process now exits.
    first.stopped = Promise.resolve();
    const stops = first.stopCalls;
    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(first.stopCalls).toBe(stops + 1);

    // Now proved stopped, disabling publishes it as disabled.
    await expect(ctx.mod.syncProfileMode()).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.registry.updateService).toHaveBeenLastCalledWith('radicle', {
      api: null,
      gateway: null,
      mode: 'disabled',
    });
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });
});

// Plan B6 (freedom-core design 0008, step 6): the node on freedom-radicled,
// its start and stop, and each wait a stop takes over.
describe('the freedom-radicled node', () => {
  const FREEDOM_BROWSER_RID = 'rad:z3QXuMvMmSeEX3ZgoUidZC1v5MkKE';
  const ctxs = [];

  afterEach(() => {
    for (const ctx of ctxs.splice(0)) fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  /** The manager on a fake node whose start the test settles. */
  function load(options = {}) {
    const ctx = loadManager({ radicledNode: fakeNodeModule(), ...options });
    ctxs.push(ctx);
    return ctx;
  }

  test('start: the node on the home, the lock directory and its own HOME; running once it is up; then the background network start', async () => {
    const ctx = load();
    fs.writeFileSync(
      path.join(ctx.dataDir, 'config.json'),
      JSON.stringify({ node: { alias: 'mine' } })
    );
    const started = ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    expect(node.options).toMatchObject({
      home: ctx.dataDir,
      lockDir: path.join(ctx.dataDir, 'locks'),
      ownHome: path.join(ctx.dataDir, 'radicled-home'),
      alias: 'FreedomBrowser',
    });
    // The switch keeps the alias the home has.
    expect(node.options.switchAlias()).toBe('mine');
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'starting', error: null });

    node.resolveStart(true);
    await expect(started).resolves.toEqual({ status: 'running', error: null });
    expect(ctx.registry.updateService).toHaveBeenCalledWith('radicle', {
      api: 'radapi://local',
      gateway: 'radapi://local',
      mode: 'embedded',
    });
    expect(ctx.registry.setStatusMessage).toHaveBeenCalledWith('radicle', null);
    await flush();
    // Through radicle-embedded.js's network operations, the service's there.
    expect(ctx.embedded.connectSeeds).toHaveBeenCalledWith(15000);
    expect(ctx.embedded.cloneRepo).toHaveBeenCalledWith(FREEDOM_BROWSER_RID, 120000);

    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(node.stopCalls).toBeGreaterThan(0);
  });

  // Main's #959 (R1-M1): a re-key over a node that failed to start runs, and
  // leaves its error on screen.
  test("a re-key over a start that failed keeps the node's error, and starts nothing", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const first = ctx.node();
    first.failureReason = 'Radicle is still repairing its data';
    first.resolveStart(false);
    await started;
    const work = jest.fn(async () => 'rekeyed');
    await expect(ctx.mod.createRadicleLifecycle().withStopped(work)).resolves.toBe('rekeyed');
    expect(work).toHaveBeenCalled();
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'Radicle is still repairing its data',
    });
    expect(ctx.radicledNode.nodes).toHaveLength(1);
  });

  test("a start that fails: the error state, with the node's reason; the Retry is a fresh node, after the last one stopped", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const first = ctx.node();
    first.failureReason = 'Radicle is still repairing its data';
    first.autoStop = false;
    first.resolveStart(false);
    await expect(started).resolves.toEqual({
      status: 'error',
      error: 'Radicle is still repairing its data',
    });

    const retry = ctx.mod.startRadicle();
    await flush();
    // Not before the failed node's process is gone.
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    first.resolveStop();
    await flush();
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    ctx.node().resolveStart(true);
    await expect(retry).resolves.toEqual({ status: 'running', error: null });
    await ctx.mod.stopRadicle();
  });

  // Plan B13 (0008, "The deadline"): "still repairing" is the repair
  // state's, with Retry, the manager's start; radicle-quarantine.test.js
  // and radicle-service-quarantine.test.js hold the quarantine.
  test('a start that ends on the deadline shows "still repairing"; a stop or the next start clears it', async () => {
    const ctx = load();
    ctx.mod.registerRadicleIpc();
    const repairUpdates = () =>
      ctx.statusSend.mock.calls
        .filter(([channel]) => channel === 'radicle:repairUpdate')
        .map(([, snapshot]) => snapshot.repairing);
    const started = ctx.mod.startRadicle();
    await flush();
    const first = ctx.node();
    first.failureReason = 'Radicle is still repairing its data';
    first.failureCode = 'deadline';
    first.resolveStart(false);
    await started;
    expect(ctx.handlers.get('radicle:getRepair')()).toEqual({
      repairing: true,
      count: 0,
      entries: [],
    });
    expect(repairUpdates()).toEqual([true]);

    // Retry: the next start clears it as it begins.
    const retry = ctx.mod.startRadicle();
    await flush();
    expect(ctx.mod.getRadicleRepair().repairing).toBe(false);
    ctx.node().resolveStart(true);
    await retry;
    expect(repairUpdates()).toEqual([true, false]);

    // Another start step's error shows no repair.
    await ctx.mod.stopRadicle();
    const again = ctx.mod.startRadicle();
    await flush();
    ctx.node().failureReason = 'failed to bind';
    ctx.node().failureCode = 'start_failed';
    ctx.node().resolveStart(false);
    await again;
    expect(ctx.mod.getRadicleRepair().repairing).toBe(false);
  });

  test('a node that gives up on the deadline after it ran shows "still repairing" too', async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    node.resolveStart(true);
    await started;
    node.failureCode = 'deadline';
    node.options.onFailure('Radicle is still repairing its data', node);
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'Radicle is still repairing its data',
    });
    expect(ctx.mod.getRadicleRepair().repairing).toBe(true);
    await ctx.mod.stopRadicle();
    expect(ctx.mod.getRadicleRepair().repairing).toBe(false);
  });

  test('a stop takes a start over at once, whatever it waits for (an unlock): no error on the way', async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    const stopped = ctx.mod.stopRadicle();
    // At once, not behind the start in the lifecycle queue.
    expect(node.stopCalls).toBeGreaterThan(0);
    await expect(started).resolves.toEqual({ status: 'starting', error: null });
    await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
    expect(broadcastStatuses(ctx)).not.toContain('error');
  });

  // Review round 1: a stop takes a start over at once in every window, so
  // it never queues behind one (which could wait for a locked vault). None
  // of these lets the start run on before the stop.
  describe("a stop takes the start over at once, in each of the start's waits", () => {
    test('asked for in the same turn as the start: no node is made, and it stops', async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      const stopped = ctx.mod.stopRadicle();
      await expect(started).resolves.toEqual({ status: 'stopped', error: null });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(0);
      expect(broadcastStatuses(ctx)).not.toContain('error');
    });

    test('a start queued behind another op, stopped before it runs: it never makes a node', async () => {
      const ctx = load();
      const work = deferred();
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(() => work.promise);
      const started = ctx.mod.startRadicle();
      const stopped = ctx.mod.stopRadicle();
      work.resolve('done');
      await expect(rekey).resolves.toBe('done');
      await expect(started).resolves.toEqual({ status: 'stopped', error: null });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(0);
    });

    test("while the last node's process ends: the start gives up; the stop waits for that end", async () => {
      const ctx = load();
      const first = ctx.mod.startRadicle();
      const failed = await ctx.radicledNode.created.promise;
      failed.failureReason = 'freedom-radicled exited';
      failed.autoStop = false;
      failed.resolveStart(false);
      await expect(first).resolves.toMatchObject({ status: 'error' });

      const started = ctx.mod.startRadicle();
      await failed.stopAsked.promise;
      let stoppedYet = false;
      const stopped = ctx.mod.stopRadicle().then((status) => {
        stoppedYet = true;
        return status;
      });
      await expect(started).resolves.toEqual({ status: 'starting', error: null });
      await flush();
      // The stop's proof is that process's end, which hasn't come.
      expect(stoppedYet).toBe(false);
      failed.resolveStop();
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(1);
    });

    test('while the home is prepared: the start gives up, and the stop needs no preparation', async () => {
      const asked = deferred();
      const preparing = deferred();
      const ctx = load({
        prepare: async () => {
          asked.resolve();
          await preparing.promise;
        },
      });
      const started = ctx.mod.startRadicle();
      await asked.promise;
      const stopped = ctx.mod.stopRadicle();
      await expect(started).resolves.toEqual({ status: 'starting', error: null });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      preparing.resolve();
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(0);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });

    test('as the node is made, while it waits for the vault: the node stops in the same turn', async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      const node = await ctx.radicledNode.created.promise;
      const stopped = ctx.mod.stopRadicle();
      expect(node.stopCalls).toBeGreaterThan(0);
      await expect(started).resolves.toEqual({ status: 'starting', error: null });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      expect(ctx.radicledNode.nodes).toHaveLength(1);
    });

    test('a re-key while a start prepares the home: the start gives up, the work runs, then a node starts', async () => {
      const asked = deferred();
      const preparing = deferred();
      let prepares = 0;
      const ctx = load({
        prepare: async () => {
          prepares += 1;
          if (prepares === 1) {
            asked.resolve();
            await preparing.promise;
          }
        },
      });
      const started = ctx.mod.startRadicle();
      await asked.promise;
      const work = jest.fn(async () => 'written');
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
      await expect(started).resolves.toEqual({ status: 'starting', error: null });
      const node = await ctx.radicledNode.created.promise;
      // The work ran first, with no node; the restart made the only one.
      expect(work).toHaveBeenCalledTimes(1);
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      node.resolveStart(true);
      await expect(rekey).resolves.toBe('written');
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
      preparing.resolve();
      await ctx.mod.stopRadicle();
    });

    test("a re-key while the node waits for the vault: it stops at once, and the work doesn't wait", async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      const waiting = await ctx.radicledNode.created.promise;
      const work = jest.fn(async () => 'written');
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
      expect(waiting.stopCalls).toBeGreaterThan(0);
      await expect(started).resolves.toEqual({ status: 'starting', error: null });
      await flush();
      expect(work).toHaveBeenCalledTimes(1);
      expect(ctx.radicledNode.nodes).toHaveLength(2);
      ctx.node().resolveStart(true);
      await expect(rekey).resolves.toBe('written');
      await ctx.mod.stopRadicle();
    });

    test("a stop during a re-key's restart gives the restart up", async () => {
      const ctx = load();
      const work = jest.fn(async () => 'written');
      const first = ctx.mod.startRadicle();
      (await ctx.radicledNode.created.promise).resolveStart(true);
      await first;
      ctx.radicledNode.created = deferred();
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
      const restarting = await ctx.radicledNode.created.promise;
      const stopped = ctx.mod.stopRadicle();
      expect(restarting.stopCalls).toBeGreaterThan(0);
      await expect(rekey).resolves.toBe('written');
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      expect(ctx.radicledNode.nodes).toHaveLength(2);
    });
  });

  // Review round 2: the re-key's restart is cancellable from the moment the
  // re-key is asked for, so a stop during its work suppresses it.
  describe("a stop during a re-key's work, before its replacement node exists", () => {
    async function runningThenRekey(ctx) {
      const started = ctx.mod.startRadicle();
      (await ctx.radicledNode.created.promise).resolveStart(true);
      await started;
      const working = deferred();
      const finish = deferred();
      const work = jest.fn(async () => {
        working.resolve();
        await finish.promise;
        return 'written';
      });
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
      await working.promise;
      return { rekey, finish };
    }

    test('vault unlocked: the restart is given up, and no node is made after the work', async () => {
      const ctx = load();
      const { rekey, finish } = await runningThenRekey(ctx);
      // Any replacement would come up at once.
      ctx.radicledNode.autoStart = true;
      const before = broadcastStatuses(ctx).length;
      const stopped = ctx.mod.stopRadicle();
      finish.resolve();
      await expect(rekey).resolves.toBe('written');
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      // Nothing started after the stop was asked for.
      const after = broadcastStatuses(ctx).slice(before);
      expect(after).not.toContain('starting');
      expect(after).not.toContain('running');
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });

    test('vault locked: the stop completes, with no restart left waiting for an unlock', async () => {
      const ctx = load();
      const { rekey, finish } = await runningThenRekey(ctx);
      // Any replacement would wait for the vault: its start never settles.
      const stopped = ctx.mod.stopRadicle();
      finish.resolve();
      await expect(rekey).resolves.toBe('written');
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });

    test('a stop asked for after the re-key, before its op runs: no restart either', async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      (await ctx.radicledNode.created.promise).resolveStart(true);
      await started;
      ctx.radicledNode.autoStart = true;
      const work = jest.fn(async () => 'written');
      const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
      const stopped = ctx.mod.stopRadicle();
      await expect(rekey).resolves.toBe('written');
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      expect(work).toHaveBeenCalledTimes(1);
      expect(ctx.radicledNode.nodes).toHaveLength(1);
    });

    test('a re-key of a stopped node starts nothing, and leaves no start for a later re-key', async () => {
      const ctx = load();
      ctx.radicledNode.autoStart = true;
      const lifecycle = ctx.mod.createRadicleLifecycle();
      const first = lifecycle.withStopped(async () => 'one');
      const second = lifecycle.withStopped(async () => 'two');
      await expect(first).resolves.toBe('one');
      await expect(second).resolves.toBe('two');
      expect(ctx.radicledNode.nodes).toHaveLength(0);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });
  });

  // Review round 1: each process that comes up gets today's background
  // network start, a crash's restart included, once.
  test("the seeds and the default repository's clone run once for each process that comes up", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    const node = await ctx.radicledNode.created.promise;
    node.resolveStart(true);
    await started;
    await flush();
    const { connectSeeds, cloneRepo } = ctx.embedded;
    expect(connectSeeds).toHaveBeenCalledTimes(1);
    expect(cloneRepo).toHaveBeenCalledTimes(1);

    // Down by its stats and up again, the same process: nothing more.
    node.options.onChange('restarting', node);
    node.options.onChange('running', node);
    await flush();
    expect(connectSeeds).toHaveBeenCalledTimes(1);

    // A crash's restart: a new process, which seeds again.
    node.options.onChange('restarting', node);
    node.generation = 2;
    node.options.onChange('running', node);
    await flush();
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
    expect(connectSeeds).toHaveBeenCalledTimes(2);
    expect(connectSeeds).toHaveBeenLastCalledWith(15000);
    expect(cloneRepo).toHaveBeenCalledTimes(2);
    expect(cloneRepo).toHaveBeenLastCalledWith(FREEDOM_BROWSER_RID, 120000);
    await ctx.mod.stopRadicle();
  });

  test('a start while the node restarts, or waits for the unlock, makes no second node', async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    node.resolveStart(true);
    await started;
    node.options.onChange('restarting', node);
    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'starting', error: null });
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    await ctx.mod.stopRadicle();
  });

  test("a home that can't be prepared: the error state, and no node", async () => {
    const ctx = load({
      prepare: async () => {
        throw new Error('The Radicle data is in use by another process. Close it and try again.');
      },
    });
    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: 'The Radicle data is in use by another process. Close it and try again.',
    });
    expect(ctx.radicledNode.nodes).toHaveLength(0);
  });

  test("the node's own changes: restarting, running again, waiting for the unlock, and giving up", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    node.options.onChange('waiting', node);
    expect(ctx.registry.setStatusMessage).toHaveBeenLastCalledWith(
      'radicle',
      'Waiting for the vault to be unlocked'
    );
    node.resolveStart(true);
    await started;

    node.options.onChange('restarting', node);
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'starting', error: null });
    expect(ctx.registry.setStatusMessage).toHaveBeenLastCalledWith('radicle', 'Node restarting');
    node.options.onChange('running', node);
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });

    node.options.onFailure('freedom-radicled crashed three times within a minute', node);
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'freedom-radicled crashed three times within a minute',
    });
    // A stale node's callbacks change nothing.
    node.options.onChange('running', node);
    expect(ctx.mod.getCurrentStatus().status).toBe('error');
    await ctx.mod.stopRadicle();
  });

  // Plan B18 (0008, "Modes" and "The setting").
  test("the node runs under the profile's network policy: direct by default, the same source for every node", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const network = ctx.node().options.network;
    expect(network.current()).toEqual({ mode: 'direct' });
    ctx.node().resolveStart(true);
    await started;
    await ctx.mod.stopRadicle();
    ctx.mod.startRadicle();
    await flush();
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    expect(ctx.node().options.network).toBe(network);
    await ctx.mod.stopRadicle();
  });

  test("Route Radicle through Tor: the policy is Tor's endpoint offered Radicle, and the setting moving is a change", async () => {
    const ctx = load({ settings: { routeRadicleThroughTor: true } });
    const started = ctx.mod.startRadicle();
    await flush();
    const network = ctx.node().options.network;
    // No endpoint yet: no policy, so the node spawns nothing.
    expect(network.current()).toBeNull();
    const heard = [];
    const stop = network.subscribe((policy) => heard.push(policy));
    ctx.tor.offer({ ip: '127.0.0.1', port: 9150 });
    expect(heard).toEqual([{ mode: 'socks5', ip: '127.0.0.1', port: 9150 }]);
    // IPFS's setting is another switch: no change of Radicle's policy.
    ctx.changeSettings({ routeIpfsThroughTor: true });
    expect(heard).toHaveLength(1);
    ctx.changeSettings({ routeRadicleThroughTor: false });
    expect(heard.at(-1)).toEqual({ mode: 'direct' });
    // Direct: Tor is no longer watched.
    expect(ctx.tor.listeners.size).toBe(0);
    stop();
    ctx.node().resolveStart(true);
    await started;
    await ctx.mod.stopRadicle();
  });

  // Don't announce what I seed (freedom-core design 0008, question 12): the
  // node's inventory mode comes from its network source, and the setting
  // moving is a change its listeners hear, as the Tor setting's is, so the
  // running node's process restarts (radicled-node.test.js).
  test("Don't announce what I seed: the node's inventory mode is announceRadicleSeeds', and the setting moving is a change", async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const network = ctx.node().options.network;
    expect(network.inventory()).toBe('announce');
    const heard = [];
    const stop = network.subscribe((policy) => heard.push(policy));
    // Another setting, or the same value again, is no change.
    ctx.changeSettings({ routeIpfsThroughTor: true, allowPrivateRadicleSeeding: true });
    ctx.changeSettings({ announceRadicleSeeds: true });
    expect(heard).toEqual([]);
    ctx.changeSettings({ announceRadicleSeeds: false });
    expect(heard).toEqual([{ mode: 'direct' }]);
    expect(network.inventory()).toBe('none');
    ctx.changeSettings({ announceRadicleSeeds: false });
    expect(heard).toHaveLength(1);
    ctx.changeSettings({ announceRadicleSeeds: true });
    expect(heard).toHaveLength(2);
    expect(network.inventory()).toBe('announce');
    stop();
    ctx.node().resolveStart(true);
    await started;
    await ctx.mod.stopRadicle();
  });

  test("Don't announce what I seed changed while no node runs: nothing starts, and the next start reads it", async () => {
    const ctx = load({ settings: { announceRadicleSeeds: false } });
    // Before any start: no node, and nothing to hear it.
    ctx.changeSettings({ announceRadicleSeeds: true });
    ctx.changeSettings({ announceRadicleSeeds: false });
    expect(ctx.radicledNode.nodes).toHaveLength(0);
    const started = ctx.mod.startRadicle();
    await flush();
    ctx.node().resolveStart(true);
    await started;
    expect(ctx.node().options.network.inventory()).toBe('none');
    await ctx.mod.stopRadicle();
    // Stopped: a change starts nothing.
    ctx.changeSettings({ announceRadicleSeeds: true });
    await flush();
    expect(ctx.radicledNode.nodes).toHaveLength(1);
    expect(ctx.node().startCalls).toBe(1);
    expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
    expect(ctx.node().options.network.inventory()).toBe('announce');
  });

  test('a node waiting for Tor says so, and stays starting', async () => {
    const ctx = load({ settings: { routeRadicleThroughTor: true } });
    ctx.mod.startRadicle();
    await flush();
    const node = ctx.node();
    node.options.onChange('waiting-tor', node);
    expect(ctx.registry.setStatusMessage).toHaveBeenLastCalledWith('radicle', 'Waiting for Tor');
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'starting', error: null });
    await ctx.mod.stopRadicle();
  });

  test("getConnections: node_info's counts, collected, with the libradicle build and the sandbox", async () => {
    const ctx = load();
    await expect(ctx.mod.getConnections()).resolves.toMatchObject({
      success: false,
      count: 0,
      reposCount: null,
      version: null,
      confinement: null,
    });
    expect(ctx.embedded.callScoped).not.toHaveBeenCalled();
    const started = ctx.mod.startRadicle();
    await flush();
    ctx.node().resolveStart(true);
    await started;
    // The reads go to the node the manager holds.
    const [source] = ctx.embedded.setServiceNodeSource.mock.calls.at(-1);
    expect(source()).toBe(ctx.node());
    await expect(ctx.mod.getConnections()).resolves.toEqual({
      success: true,
      count: 6,
      reposCount: 2,
      version: '0.8.0',
      confinement: CONFINEMENT,
      service: '0.1.0',
    });
    expect(ctx.embedded.callScoped).toHaveBeenCalledWith('node_info', {}, expect.any(Function));
    await flush();
    expect(ctx.statusSend).toHaveBeenCalledWith(
      'radicle:statusUpdate',
      expect.objectContaining({
        status: 'running',
        info: expect.objectContaining({ count: 6, reposCount: 2, confinement: CONFINEMENT }),
      })
    );
    await ctx.mod.stopRadicle();
    expect(source()).toBeNull();
  });

  test("the seed paths' reads are collected, each value used in its scope: repoExists, getSeederCount, isSeeded", async () => {
    const answers = {
      repo_info: { rid: 'rad:zRepoOne', name: 'one' },
      seeders: { seeding: 5 },
      list_seeded_repos: [{ rid: 'rad:zRepoOne' }, { rid: 'rad:zRepoTwo' }],
    };
    const results = [];
    const ctx = load({
      embedded: {
        callScoped: jest.fn(async (op, _args, scope) => {
          if (!answers[op]) throw Object.assign(new Error('not found'), { code: 'not_found' });
          const value = answers[op];
          const result = await scope(value, { signal: null, bytes: 1 });
          // What leaves the scope is the caller's own answer, not the value.
          results.push(result);
          expect(result).not.toBe(value);
          return result;
        }),
      },
    });
    await expect(ctx.mod.repoExists('rad:zRepoOne')).resolves.toBe(true);
    await expect(ctx.mod.getSeederCount('rad:zRepoOne')).resolves.toBe(5);
    await expect(ctx.mod.isSeeded('rad:zRepoTwo')).resolves.toBe(true);
    await expect(ctx.mod.isSeeded('rad:zRepoThree')).resolves.toBe(false);
    expect(ctx.embedded.callScoped.mock.calls.map(([op, args]) => [op, args])).toEqual([
      ['repo_info', { rid: 'rad:zRepoOne' }],
      ['seeders', { rid: 'rad:zRepoOne' }],
      ['list_seeded_repos', {}],
      ['list_seeded_repos', {}],
    ]);
    expect(results).toEqual([undefined, 5, true, false]);
    // A read that fails: no repository, and not seeded.
    delete answers.repo_info;
    delete answers.list_seeded_repos;
    await expect(ctx.mod.repoExists('rad:zRepoOne')).resolves.toBe(false);
    await expect(ctx.mod.isSeeded('rad:zRepoOne')).resolves.toBe(false);
  });

  test("getConnections: node_info's three contracts (0008, Tests first)", async () => {
    const answers = [];
    const ctx = load({
      embedded: {
        callScoped: jest.fn(async (_op, _args, scope) => {
          const next = answers.shift();
          if (next instanceof Error) throw next;
          return scope(next, { signal: null });
        }),
      },
    });
    const started = ctx.mod.startRadicle();
    await flush();
    ctx.node().resolveStart(true);
    await started;
    await flush();
    const log = require('./logger');
    log.warn.mockClear();
    const diagnostics = { version: '0.8.0', confinement: CONFINEMENT, service: '0.1.0' };

    // Both succeed.
    answers.push({ connected_peers: 3, repos_total: 3, repos_error: null });
    await expect(ctx.mod.getConnections()).resolves.toEqual({
      success: true,
      count: 3,
      reposCount: 3,
      ...diagnostics,
    });
    expect(log.warn).not.toHaveBeenCalled();

    // status succeeds, enumeration fails: no count, and today's warning.
    answers.push({ connected_peers: 2, repos_total: null, repos_error: 'listing failed' });
    await expect(ctx.mod.getConnections()).resolves.toEqual({
      success: true,
      count: 2,
      reposCount: null,
      ...diagnostics,
    });
    expect(log.warn).toHaveBeenCalledWith(
      '[Radicle] Could not read seeded repository count:',
      'listing failed'
    );

    // status fails: the read fails, and so does the manager's answer.
    answers.push(
      Object.assign(new Error('node thread: the node is not running'), { code: 'failed' })
    );
    await expect(ctx.mod.getConnections()).resolves.toEqual({
      success: false,
      error: { code: 'GET_CONNECTIONS_FAILED', message: 'node thread: the node is not running' },
      count: 0,
      reposCount: null,
      ...diagnostics,
    });
    await ctx.mod.stopRadicle();
  });

  // The alias on the service (freedom-core design 0008, "Identity changes"
  // and the parity table's `alias`): config.json's `node.alias`, rewritten
  // under the home's gate alone with the service stopped, then the node
  // started again, which reads it from the file.
  describe('the alias on the service: stopped, written under the gate, started again', () => {
    const configPath = (ctx) => path.join(ctx.dataDir, 'config.json');
    const writtenAlias = (ctx) => {
      try {
        return JSON.parse(fs.readFileSync(configPath(ctx), 'utf8')).node.alias;
      } catch {
        return null;
      }
    };

    async function running(ctx) {
      const started = ctx.mod.startRadicle();
      (await ctx.radicledNode.created.promise).resolveStart(true);
      await expect(started).resolves.toEqual({ status: 'running', error: null });
      // The node started again comes up at once.
      ctx.radicledNode.autoStart = true;
      return ctx.node();
    }

    test("a running node stops, its process's exit proved, before the gate is taken; the alias is written under it; a new node starts and reads it", async () => {
      const ctx = load();
      fs.writeFileSync(configPath(ctx), JSON.stringify({ preferredSeeds: [], node: { alias: 'old', connect: [] } }));
      const first = await running(ctx);
      const order = [];
      first.autoStop = false;
      const stopping = jest.spyOn(first, 'stop');
      ctx.withRadicleGate.mockImplementationOnce(async (home, fn) => {
        order.push('gate');
        expect(home).toBe(ctx.dataDir);
        // The old process has exited, and no other has been spawned.
        expect(first.stopCalls).toBe(1);
        expect(ctx.radicledNode.nodes).toHaveLength(1);
        const result = await fn({ gated: true, held: () => true });
        order.push('written');
        return result;
      });

      const renamed = ctx.mod.setNodeAlias('renamed');
      await first.stopAsked.promise;
      order.push('stop asked');
      await flush();
      // The write waits for the exit.
      expect(order).toEqual(['stop asked']);
      first.resolveStop();
      await expect(renamed).resolves.toEqual({ success: true, alias: 'renamed', restarted: true });

      expect(order).toEqual(['stop asked', 'gate', 'written']);
      expect(stopping).toHaveBeenCalledTimes(1);
      // The rest of the file is kept.
      expect(JSON.parse(fs.readFileSync(configPath(ctx), 'utf8'))).toEqual({
        preferredSeeds: [],
        node: { alias: 'renamed', connect: [] },
      });
      expect(ctx.mod.getNodeAlias()).toBe('renamed');
      // A new process, on the same home, whose switch keeps the new alias.
      expect(ctx.radicledNode.nodes).toHaveLength(2);
      const second = ctx.node();
      expect(second.startCalls).toBe(1);
      expect(second.options.home).toBe(ctx.dataDir);
      expect(second.options.switchAlias()).toBe('renamed');
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
      expect(broadcastStatuses(ctx).slice(-4)).toEqual(['stopping', 'stopped', 'starting', 'running']);
      await ctx.mod.stopRadicle();
    });

    test('a stopped node: the alias is written under the gate, and nothing starts', async () => {
      const ctx = load();
      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: true,
        alias: 'renamed',
        restarted: false,
      });
      expect(ctx.withRadicleGate).toHaveBeenCalledWith(ctx.dataDir, expect.any(Function));
      expect(writtenAlias(ctx)).toBe('renamed');
      expect(ctx.radicledNode.nodes).toHaveLength(0);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });

    test("a node that failed may still be ending: the write waits for its process's exit, and starts nothing", async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      const failed = await ctx.radicledNode.created.promise;
      failed.failureReason = 'freedom-radicled exited';
      failed.autoStop = false;
      failed.resolveStart(false);
      await expect(started).resolves.toEqual({ status: 'error', error: 'freedom-radicled exited' });

      const renamed = ctx.mod.setNodeAlias('renamed');
      await failed.stopAsked.promise;
      await flush();
      expect(ctx.withRadicleGate).not.toHaveBeenCalled();
      failed.resolveStop();
      await expect(renamed).resolves.toEqual({ success: true, alias: 'renamed', restarted: false });
      expect(writtenAlias(ctx)).toBe('renamed');
      expect(ctx.radicledNode.nodes).toHaveLength(1);
    });

    test('a gate lost before the write: nothing is written, the error says so, and the node starts again', async () => {
      const ctx = load();
      await running(ctx);
      ctx.withRadicleGate.mockImplementationOnce(async (_home, fn) =>
        fn({ gated: true, held: () => false })
      );

      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: false,
        error: {
          code: 'ALIAS_WRITE_FAILED',
          message: "The Radicle home's lock was lost; the alias was not written",
        },
      });
      expect(fs.existsSync(configPath(ctx))).toBe(false);
      expect(ctx.radicledNode.nodes).toHaveLength(2);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
      await ctx.mod.stopRadicle();
    });

    test('a gate another writer holds: nothing is written, and the node starts again', async () => {
      const ctx = load();
      await running(ctx);
      const held = 'The Radicle data is in use by another process. Close it and try again.';
      ctx.withRadicleGate.mockImplementationOnce(async () => {
        throw Object.assign(new Error(held), { name: 'RadicleGateError', code: 'lock_held' });
      });

      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: false,
        error: { code: 'ALIAS_WRITE_FAILED', message: held },
      });
      expect(fs.existsSync(configPath(ctx))).toBe(false);
      expect(ctx.radicledNode.nodes).toHaveLength(2);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
      await ctx.mod.stopRadicle();
    });

    test('a write that fails before the replacement leaves the old config.json whole, and the node starts again on it', async () => {
      const ctx = load();
      const old = { preferredSeeds: [], node: { alias: 'old', connect: [] } };
      fs.writeFileSync(configPath(ctx), JSON.stringify(old));
      await running(ctx);
      // The disk fills mid-write: part of the new text lands, then the
      // write throws.
      const realWrite = fs.writeFileSync;
      const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((target, data, ...rest) => {
        if (typeof data === 'string' && data.includes('"renamed"')) {
          realWrite(target, data.slice(0, 12), ...rest);
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), {
            code: 'ENOSPC',
          });
        }
        return realWrite(target, data, ...rest);
      });
      let renamed;
      try {
        renamed = await ctx.mod.setNodeAlias('renamed');
      } finally {
        write.mockRestore();
      }

      expect(renamed).toEqual({
        success: false,
        error: { code: 'ALIAS_WRITE_FAILED', message: 'ENOSPC: no space left on device, write' },
      });
      // The old file, complete, and nothing left beside it.
      expect(JSON.parse(fs.readFileSync(configPath(ctx), 'utf8'))).toEqual(old);
      expect(fs.readdirSync(ctx.dataDir).filter((name) => name.startsWith('config.json'))).toEqual([
        'config.json',
      ]);
      // The node started again, on the old file: its alias is the old one.
      expect(ctx.radicledNode.nodes).toHaveLength(2);
      expect(ctx.node().options.switchAlias()).toBe('old');
      expect(ctx.mod.getNodeAlias()).toBe('old');
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
      await ctx.mod.stopRadicle();
    });

    test('a stop that proves nothing: nothing is written or started, and the error stays', async () => {
      const ctx = load();
      const first = await running(ctx);
      first.autoStop = false;
      first.stopped = Promise.reject(new Error('freedom-radicled did not exit'));
      first.stopped.catch(() => {});

      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: false,
        error: { code: 'RADICLE_NOT_STOPPED', message: 'freedom-radicled did not exit' },
      });
      expect(ctx.withRadicleGate).not.toHaveBeenCalled();
      expect(fs.existsSync(configPath(ctx))).toBe(false);
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      expect(ctx.mod.getCurrentStatus()).toEqual({
        status: 'error',
        error: 'freedom-radicled did not exit',
      });
    });

    test('a stop that proved nothing keeps its node: a later stop asks it again, and only its proof publishes stopped', async () => {
      const profile = { metadata: { nodes: { radicle: { mode: 'managed' } } } };
      const ctx = load({ profile });
      const first = await running(ctx);
      first.autoStop = false;
      first.stopped = Promise.reject(new Error('freedom-radicled did not exit'));
      first.stopped.catch(() => {});
      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: false,
        error: { code: 'RADICLE_NOT_STOPPED', message: 'freedom-radicled did not exit' },
      });
      expect(first.stopCalls).toBe(1);

      // Disabling the profile asks the same node again; that stop proves
      // nothing either, so it is published neither stopped nor disabled.
      profile.metadata.nodes.radicle.mode = 'disabled';
      await expect(ctx.mod.syncProfileMode()).resolves.toEqual({
        status: 'error',
        error: 'freedom-radicled did not exit',
      });
      expect(first.stopCalls).toBe(2);
      expect(ctx.registry.updateService).not.toHaveBeenCalledWith('radicle', {
        api: null,
        gateway: null,
        mode: 'disabled',
      });
      profile.metadata.nodes.radicle.mode = 'managed';

      // The retried stop asks the same node again, and waits for its exit.
      first.stopped = new Promise((resolve) => {
        first.resolveStop = resolve;
      });
      const retried = ctx.mod.stopRadicle();
      await flush();
      expect(first.stopCalls).toBe(3);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopping', error: null });
      first.resolveStop();
      await expect(retried).resolves.toEqual({ status: 'stopped', error: null });

      // Proved: the alias is written, nothing asks the old node again, and a
      // new node starts.
      await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual({
        success: true,
        alias: 'renamed',
        restarted: false,
      });
      expect(writtenAlias(ctx)).toBe('renamed');
      await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
      expect(first.stopCalls).toBe(3);
      expect(ctx.radicledNode.nodes).toHaveLength(2);
    });

    test('a stop asked for during the write gives up the start after it', async () => {
      const ctx = load();
      await running(ctx);
      const writing = deferred();
      const finish = deferred();
      ctx.withRadicleGate.mockImplementationOnce(async (_home, fn) => {
        writing.resolve();
        await finish.promise;
        return fn({ gated: true, held: () => true });
      });

      const renamed = ctx.mod.setNodeAlias('renamed');
      await writing.promise;
      const stopped = ctx.mod.stopRadicle();
      finish.resolve();
      await expect(renamed).resolves.toEqual({ success: true, alias: 'renamed', restarted: false });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      expect(writtenAlias(ctx)).toBe('renamed');
      expect(ctx.radicledNode.nodes).toHaveLength(1);
    });

    test('a stop asked for while the alias change waits in the queue, behind a start: nothing starts after it, and nothing seeds', async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      // The start waits (for the vault's unlock, say); a node started from
      // here on would come up at once.
      const waiting = await ctx.radicledNode.created.promise;
      ctx.radicledNode.autoStart = true;
      const renamed = ctx.mod.setNodeAlias('renamed');
      const stopped = ctx.mod.stopRadicle();
      await started;

      await expect(renamed).resolves.toEqual({ success: true, alias: 'renamed', restarted: false });
      await expect(stopped).resolves.toEqual({ status: 'stopped', error: null });
      await flush();
      expect(waiting.stopCalls).toBeGreaterThan(0);
      expect(writtenAlias(ctx)).toBe('renamed');
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      expect(broadcastStatuses(ctx)).not.toContain('running');
      expect(ctx.embedded.connectSeeds).not.toHaveBeenCalled();
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
    });

    test.each([
      ['empty', ''],
      ['with a space', 'two words'],
      ['with a control character', 'tab\there'],
      ['over 32 bytes', 'x'.repeat(33)],
      ['not a string', 42],
    ])('an invalid alias (%s) is refused, with nothing stopped or written', async (_label, alias) => {
      const ctx = load();
      const first = await running(ctx);
      await expect(ctx.mod.setNodeAlias(alias)).resolves.toEqual({
        success: false,
        error: {
          code: 'INVALID_ALIAS',
          message: 'Alias must be 1–32 bytes with no whitespace or control characters',
        },
      });
      expect(first.stopCalls).toBe(0);
      expect(ctx.withRadicleGate).not.toHaveBeenCalled();
      expect(fs.existsSync(configPath(ctx))).toBe(false);
      await ctx.mod.stopRadicle();
    });
  });

  describe('the seed paths on the service: rad.clone with progress, and the collected reads', () => {
    const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
    /** callScoped answering each op's value in its scope. */
    const scoped = (answers) =>
      jest.fn(async (op, _args, scope) => {
        if (!Object.hasOwn(answers, op)) {
          throw Object.assign(new Error('not found'), { code: 'not_found' });
        }
        return scope(answers[op], { signal: null, bytes: 1 });
      });

    async function runningService(options = {}) {
      const ctx = load(options);
      const started = ctx.mod.startRadicle();
      const node = await ctx.radicledNode.created.promise;
      node.resolveStart(true);
      await started;
      await flush();
      return ctx;
    }

    test("a seed: the fetch is radicle-embedded's cloneRepoWithProgress, its statuses published, the seeder count collected", async () => {
      const ctx = await runningService({
        embedded: {
          cloneRepoWithProgress: jest.fn(async (_rid, _timeout, onProgress) => {
            onProgress({ phase: 'resolving', candidates: 21 });
            onProgress({ phase: 'peer-failed', summary: { count: 13, reasons: ['r20'] } });
            onProgress({ phase: 'done' });
            return { ok: true };
          }),
          callScoped: scoped({
            seeders: { seeding: 3 },
            node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
          }),
        },
      });
      const statuses = [];
      const started = await ctx.mod.seedRepository(RID, (status) => statuses.push(status));
      expect(started).toMatchObject({ success: true, status: { rid: RID, state: 'fetching' } });
      await started.status.done;
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledWith(
        RID,
        900_000,
        expect.any(Function)
      );
      expect(statuses.map((s) => s.progress)).toEqual([
        { phase: 'starting' },
        { candidates: 21, phase: 'resolving' },
        { phase: 'peer-failed', count: 13, reason: 'r20' },
        { phase: 'done' },
        { phase: 'done' },
      ]);
      expect(statuses.at(-1)).toMatchObject({ state: 'fetched', seedersKnown: 3 });
      await ctx.mod.stopRadicle();
    });

    test('a sync: the seeding policies collected, then the same fetch; an unseeded repository fetches nothing', async () => {
      const ctx = await runningService({
        embedded: {
          callScoped: scoped({
            list_seeded_repos: [{ rid: RID }],
            seeders: { seeding: 1 },
            node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
          }),
        },
      });
      const synced = await ctx.mod.refetchRepository(RID);
      expect(synced).toMatchObject({ success: true });
      await synced.status.done;
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
      await expect(
        ctx.mod.refetchRepository('rad:z3QXuMvMmSeEX3ZgoUidZC1v5MkKE')
      ).resolves.toMatchObject({ success: false, error: { code: 'NOT_SEEDED' } });
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
      await ctx.mod.stopRadicle();
    });

    test("a seed status read: the repository's info and its seeders, collected", async () => {
      const ctx = await runningService({
        embedded: { callScoped: scoped({ repo_info: { rid: RID }, seeders: { seeding: 4 } }) },
      });
      await expect(ctx.mod.getSeedFetchStatus(RID)).resolves.toMatchObject({
        success: true,
        status: { rid: RID, state: 'fetched', inStorage: true, seedersKnown: 4 },
      });
      expect(ctx.embedded.callScoped.mock.calls.map(([op, args]) => [op, args])).toEqual(
        expect.arrayContaining([
          ['repo_info', { rid: RID }],
          ['seeders', { rid: RID }],
        ])
      );
      await ctx.mod.stopRadicle();
    });

    // #1448: a large repository's fetch from one seed takes about 5 minutes,
    // and can't be cancelled past its bound. A user's seed and sync get 15
    // minutes; the background clone of Freedom's own repository keeps 120 s.
    test("a user's seed and sync get SEED_FETCH_TIMEOUT_MS, 15 minutes; the background clone keeps 120 s", async () => {
      const ctx = await runningService({
        embedded: {
          callScoped: scoped({
            list_seeded_repos: [{ rid: RID }],
            seeders: { seeding: 1 },
            node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
          }),
        },
      });
      expect(ctx.mod.SEED_FETCH_TIMEOUT_MS).toBe(900_000);
      expect(ctx.embedded.cloneRepo).toHaveBeenCalledWith(FREEDOM_BROWSER_RID, 120000);

      const seeded = await ctx.mod.seedRepository(RID);
      expect(seeded).toMatchObject({ success: true });
      await seeded.status.done;
      const synced = await ctx.mod.refetchRepository(RID);
      expect(synced).toMatchObject({ success: true });
      await synced.status.done;

      expect(ctx.embedded.cloneRepoWithProgress.mock.calls.map(([rid, ms]) => [rid, ms])).toEqual([
        [RID, ctx.mod.SEED_FETCH_TIMEOUT_MS],
        [RID, ctx.mod.SEED_FETCH_TIMEOUT_MS],
      ]);
      expect(ctx.embedded.cloneRepo.mock.calls).toEqual([[FREEDOM_BROWSER_RID, 120000]]);
      await ctx.mod.stopRadicle();
    });

    // #1448: a fetch past its deadline goes on in the service and lands in
    // storage later. The status read asks storage again (`repo_info`), so
    // the repository shows as fetched once it is there.
    test('a seed that failed past its deadline, whose fetch lands later: the status read shows it fetched, in storage', async () => {
      const answers = {
        seeders: { seeding: 1 },
        node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
      };
      const ctx = await runningService({
        embedded: {
          cloneRepoWithProgress: jest.fn(async (_rid, _timeout, onProgress) => {
            onProgress({ phase: 'resolving', candidates: 1 });
            throw Object.assign(new Error('rad.clone is past its deadline'), { code: 'deadline' });
          }),
          callScoped: scoped(answers),
        },
      });
      const started = await ctx.mod.seedRepository(RID);
      await started.status.done;
      await expect(ctx.mod.getSeedFetchStatus(RID)).resolves.toMatchObject({
        success: true,
        status: {
          rid: RID,
          state: 'failed',
          inStorage: false,
          lastError: 'rad.clone is past its deadline',
        },
      });

      // The service's fetch lands: storage has the repository.
      answers.repo_info = { rid: RID };
      await expect(ctx.mod.getSeedFetchStatus(RID)).resolves.toMatchObject({
        success: true,
        status: { rid: RID, state: 'fetched', inStorage: true },
      });
      // Nothing was fetched again for it.
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
      await ctx.mod.stopRadicle();
    });

    test('a node that is not running: refused, and nothing is fetched', async () => {
      const ctx = load();
      await expect(ctx.mod.seedRepository(RID)).resolves.toMatchObject({
        success: false,
        error: { code: 'RADICLE_NOT_RUNNING' },
      });
      await expect(ctx.mod.refetchRepository(RID)).resolves.toMatchObject({
        success: false,
        error: { code: 'RADICLE_NOT_RUNNING' },
      });
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
    });

    describe("the unseed: radicle-embedded's unseedRepo, the service's rad.unseed (plan B11)", () => {
      const UNSEED_READS = {
        seeders: { seeding: 0 },
        node_info: { connected_peers: 1, repos_total: 0, repos_error: null },
      };
      /** A fetch in flight for RID, held until `finish`, and cancelled at
       * once on the service (`cancelClone` answers `{ cancelled: true }`). */
      async function fetching(ctx) {
        let finish;
        ctx.embedded.cloneRepoWithProgress.mockImplementation(
          (_rid, _timeout, onProgress) =>
            new Promise((resolve) => {
              onProgress({ phase: 'fetching', nid: 'z6MkSeed', index: 1, total: 1 });
              finish = resolve;
            })
        );
        ctx.embedded.cancelClone.mockResolvedValue({ cancelled: true });
        await ctx.mod.seedRepository(RID);
        return () => finish({ cancelled: true });
      }

      test('unseeded on the service', async () => {
        const ctx = await runningService({
          embedded: { callScoped: scoped(UNSEED_READS) },
        });
        await expect(ctx.mod.unseedRepository(RID)).resolves.toMatchObject({ success: true });
        expect(ctx.embedded.unseedRepo).toHaveBeenCalledWith(RID);
        await ctx.mod.stopRadicle();
      });

      test('an unseed whose outcome is unknown answers OUTCOME_UNKNOWN, and is never sent again, not even after the fetch', async () => {
        const ctx = await runningService({
          embedded: {
            callScoped: scoped(UNSEED_READS),
          },
        });
        const finish = await fetching(ctx);
        ctx.embedded.unseedRepo.mockRejectedValueOnce(
          Object.assign(new Error('The Radicle node stopped before confirming this write'), {
            code: 'outcome_unknown',
          })
        );
        await expect(ctx.mod.unseedRepository(RID)).resolves.toEqual({
          success: false,
          error: {
            code: 'OUTCOME_UNKNOWN',
            message:
              'The Radicle node stopped before confirming this write; it may have been recorded.',
            details: { rid: RID },
          },
        });
        finish();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ctx.embedded.unseedRepo).toHaveBeenCalledTimes(1);
        await ctx.mod.stopRadicle();
      });

      test('an unseed the service refused (nothing changed) is re-applied after the fetch, as today', async () => {
        const ctx = await runningService({
          embedded: {
            callScoped: scoped(UNSEED_READS),
          },
        });
        const finish = await fetching(ctx);
        ctx.embedded.unseedRepo.mockRejectedValueOnce(
          Object.assign(new Error('the write queue is full'), { code: 'busy' })
        );
        await expect(ctx.mod.unseedRepository(RID)).resolves.toMatchObject({
          success: false,
          error: { code: 'UNSEED_FAILED' },
        });
        finish();
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(ctx.embedded.unseedRepo).toHaveBeenCalledTimes(2);
        await ctx.mod.stopRadicle();
      });
    });

    test('private windows stay refused before anything is sent (R-9, #953)', async () => {
      const ctx = await runningService();
      const IPC = require('../shared/ipc-channels');
      ctx.mod.registerRadicleIpc();
      const privateGuest = {
        hostWebContents: ctx.privateSender(),
        isDestroyed: () => false,
        send: jest.fn(),
      };
      const refused = {
        success: false,
        error: {
          code: 'RADICLE_PRIVATE_WINDOW',
          message: 'Seeding is not available in private windows',
        },
      };
      for (const event of [
        { sender: privateGuest },
        { sender: { isDestroyed: () => true } },
        null,
      ]) {
        expect(await ctx.handlers.get(IPC.RADICLE_SEED)(event, RID)).toEqual(refused);
        expect(await ctx.handlers.get(IPC.RADICLE_SYNC_REPO)(event, RID)).toEqual(refused);
      }
      expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();
      expect(ctx.embedded.callScoped).not.toHaveBeenCalledWith(
        'list_seeded_repos',
        expect.anything(),
        expect.anything()
      );
      expect(privateGuest.send).not.toHaveBeenCalled();
      // A public window's seed goes to the service.
      const sender = ctx.publicSender();
      await expect(ctx.handlers.get(IPC.RADICLE_SEED)({ sender }, RID)).resolves.toMatchObject({
        success: true,
      });
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
      await ctx.mod.stopRadicle();
    });

    // Allow seeding from private windows (0008, question 11): on, a private
    // window's seed, once confirmed, is the service's rad.clone, as a normal
    // window's is; its sync stays refused before anything is sent.
    test('with Allow seeding from private windows on, a confirmed private seed goes to the service; sync stays refused', async () => {
      const ctx = await runningService({
        settings: { allowPrivateRadicleSeeding: true },
        dialog: { showMessageBox: jest.fn(async () => ({ response: 1 })) },
        embedded: {
          callScoped: scoped({
            seeders: { seeding: 1 },
            node_info: { connected_peers: 6, repos_total: 2, repos_error: null },
          }),
        },
      });
      const IPC = require('../shared/ipc-channels');
      ctx.mod.registerRadicleIpc();
      const privateGuest = {
        hostWebContents: ctx.privateSender(),
        isDestroyed: () => false,
        send: jest.fn(),
      };
      expect(
        await ctx.handlers.get(IPC.RADICLE_SYNC_REPO)({ sender: privateGuest }, RID)
      ).toEqual({
        success: false,
        error: {
          code: 'RADICLE_PRIVATE_WINDOW',
          message: 'Seeding is not available in private windows',
        },
      });
      expect(ctx.embedded.callScoped).not.toHaveBeenCalledWith(
        'list_seeded_repos',
        expect.anything(),
        expect.anything()
      );
      expect(ctx.dialog.showMessageBox).not.toHaveBeenCalled();

      const started = await ctx.handlers.get(IPC.RADICLE_SEED)({ sender: privateGuest }, RID);
      expect(started).toMatchObject({ success: true, status: { rid: RID } });
      expect(ctx.dialog.showMessageBox).toHaveBeenCalledTimes(1);
      await started.status.done;
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
      expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledWith(
        RID,
        900_000,
        expect.any(Function)
      );
      expect(privateGuest.send).toHaveBeenCalledWith(
        IPC.RADICLE_SEED_STATUS_UPDATE,
        expect.objectContaining({ rid: RID, state: 'fetched' })
      );
      await ctx.mod.stopRadicle();
    });
  });

  test("the binary check is freedom-radicled's; without it the start fails", async () => {
    const ctx = load();
    expect(ctx.mod.registerRadicleIpc()).toBeUndefined();
    expect(await ctx.handlers.get('radicle:checkBinary')()).toEqual({ available: true });
    ctx.radicledNode.available = false;
    expect(await ctx.handlers.get('radicle:checkBinary')()).toEqual({ available: false });
    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: 'freedom-radicled binary not found',
    });
    expect(ctx.radicledNode.nodes).toHaveLength(0);
  });

  test("main's identity guard holds the start back before the home is prepared", async () => {
    const ctx = load();
    require('./core/node-identity-guard').blockNode('radicle', 'writing');
    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: 'Node identity is being updated',
    });
    expect(ctx.radicledNode.nodes).toHaveLength(0);
  });

  test('a re-key stops the node, its exit proved, runs the work, and starts a fresh one', async () => {
    const ctx = load();
    const started = ctx.mod.startRadicle();
    await flush();
    const first = ctx.node();
    first.resolveStart(true);
    await started;
    first.autoStop = false;
    let stoppedAtWork = null;
    const rekeyed = ctx.mod.createRadicleLifecycle().withStopped(async () => {
      stoppedAtWork = first.stopCalls > 0 && ctx.mod.getCurrentStatus().status === 'stopped';
      return 'written';
    });
    await flush();
    expect(stoppedAtWork).toBeNull();
    first.resolveStop();
    await flush();
    expect(stoppedAtWork).toBe(true);
    expect(ctx.radicledNode.nodes).toHaveLength(2);
    ctx.node().resolveStart(true);
    await expect(rekeyed).resolves.toBe('written');
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'running', error: null });
    await ctx.mod.stopRadicle();
  });

  describe("the quit's Radicle leg (0008: 10 s, under SHUTDOWN_WATCHDOG_MS's 20 s)", () => {
    function timers() {
      const set = [];
      return {
        set,
        setTimer: jest.fn((fn, ms) => {
          const timer = { fn, ms };
          set.push(timer);
          return timer;
        }),
        clearTimer: jest.fn((timer) => {
          const i = set.indexOf(timer);
          if (i >= 0) set.splice(i, 1);
        }),
      };
    }

    test("a stop that never ends: the leg ends 1 s after the service's 10 s kill", async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      await flush();
      const node = ctx.node();
      node.resolveStart(true);
      await started;
      node.autoStop = false;
      const clock = timers();
      let done = false;
      const leg = ctx.mod.stopRadicleAtQuit(clock).then((status) => {
        done = true;
        return status;
      });
      // rad.shutdown goes at once.
      expect(node.stopCalls).toBeGreaterThan(0);
      expect(clock.set.map((t) => t.ms)).toEqual([11_000]);
      await flush();
      expect(done).toBe(false);
      clock.set[0].fn();
      await expect(leg).resolves.toEqual({ status: 'stopping', error: null });
      const { SHUTDOWN_GRACE_MS } = jest.requireActual('./radicle/radicled-client');
      expect(SHUTDOWN_GRACE_MS + ctx.mod.QUIT_REAP_MS).toBe(11_000);
      expect(SHUTDOWN_GRACE_MS + ctx.mod.QUIT_REAP_MS).toBeLessThan(20_000);
    });

    test('a stop that ends: the leg ends with it, its timer cleared', async () => {
      const ctx = load();
      const started = ctx.mod.startRadicle();
      await flush();
      ctx.node().resolveStart(true);
      await started;
      const clock = timers();
      await expect(ctx.mod.stopRadicleAtQuit(clock)).resolves.toEqual({
        status: 'stopped',
        error: null,
      });
      expect(clock.set).toHaveLength(0);
      expect(clock.clearTimer).toHaveBeenCalledTimes(1);
    });
  });
});

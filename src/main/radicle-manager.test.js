const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPrivateWindowFixture } = require('../../test/helpers/private-window-fixture');
const { fakeTorEndpoint } = require('../../test/helpers/fake-tor-endpoint');

// The add-on's tests select it (FREEDOM_RADICLE_BACKEND=addon, development
// builds' rollback): freedom-radicled is the default (freedom-core design
// 0008, step 7; the radicled step-5 plan's B16). The service's tests select
// it themselves.
const originalBackend = process.env.FREEDOM_RADICLE_BACKEND;
beforeEach(() => {
  process.env.FREEDOM_RADICLE_BACKEND = 'addon';
});
afterAll(() => {
  if (originalBackend === undefined) delete process.env.FREEDOM_RADICLE_BACKEND;
  else process.env.FREEDOM_RADICLE_BACKEND = originalBackend;
});

// The key file the core writes for a vault, which the add-on needs on its
// home (radicle/radicled-gate.js, addonHomeRefusal): owner-only, in an
// owner-only keys/, unless the test made keys/ itself.
function writeKeyFile(home) {
  const keysDir = path.join(home, 'keys');
  try {
    fs.lstatSync(keysDir);
    return;
  } catch {
    // None yet.
  }
  fs.mkdirSync(keysDir, { mode: 0o700 });
  fs.writeFileSync(path.join(keysDir, 'radicle'), 'core-written key', { mode: 0o600 });
}

function loadManager(options = {}) {
  jest.resetModules();
  const handlers = new Map();
  const ipcMain = { handle: jest.fn((channel, fn) => handlers.set(channel, fn)) };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-radicle-manager-'));
  const embedded = {
    isAvailable: jest.fn(() => options.available !== false),
    isStarted: jest.fn(() => false),
    start: jest.fn(async () => ({ did: 'did:key:z6MkNative' })),
    shutdown: jest.fn(async () => ({ ok: true })),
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
    repoInfo: jest.fn(async () => ({
      name: 'native', description: 'repo', defaultBranch: 'main',
    })),
    seeders: jest.fn(async () => ({ seeding: 2 })),
    status: jest.fn(async () => ({ connectedPeers: 3 })),
    listRepos: jest.fn(async () => [{ rid: 'rad:zRepoOne' }, { rid: 'rad:zRepoTwo' }]),
    listSeededRepos: jest.fn(async () => [{ rid: 'rad:zRepoOne' }, { rid: 'rad:zRepoTwo' }]),
    getVersion: jest.fn(() => '0.4.0'),
    // The service's reads (radicle-embedded.js under the service): its node,
    // and a collected result handed to its scope.
    setServiceNodeSource: jest.fn(),
    callScoped: jest.fn(async (op, _args, scope) => {
      if (op !== 'node_info') throw new Error(`unexpected collected read ${op}`);
      return scope({ connected_peers: 6, repos_total: 2, repos_error: null }, { signal: null });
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
  // freedom-radicled's hold-lock on the home (radicle/radicled-gate.js),
  // faked: a take resolves to a hold at once, as an uncontended holder's
  // does, after `options.gateTake({ home, signal })` if given (which may
  // wait, or throw another writer's refusal); an aborted signal gives it up,
  // as hold-lock.js's does. `gate.holds` is every hold taken, and
  // `gate.events` each take and release, in order.
  const gate = { holds: [], events: [] };
  const gateError = (code, message) =>
    Object.assign(new Error(message), { name: 'RadicleGateError', code });
  const takeRadicleGate = jest.fn(async (home, { signal = null, onLost = null } = {}) => {
    if (signal?.aborted) throw gateError('cancelled', "Taking the Radicle home's lock was cancelled");
    if (options.gateTake) await options.gateTake({ home, signal, gateError });
    const hold = {
      home,
      released: false,
      lost: false,
      release: jest.fn(async () => {
        if (!hold.released) gate.events.push('release');
        hold.released = true;
      }),
      // Its holder ends unreleased (killed).
      lose: () => {
        hold.lost = true;
        onLost?.({ code: null, signal: 'SIGKILL' });
      },
    };
    gate.holds.push(hold);
    gate.events.push('take');
    return hold;
  });
  const withRadicleGate = jest.fn(async (home, fn) => {
    const hold = await takeRadicleGate(home);
    try {
      return await fn({ gated: true, held: () => !hold.lost });
    } finally {
      await hold.release();
    }
  });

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
      // Under the add-on, the home has the key file the core wrote, unless
      // the test says it has none (`keyFile: false`).
      if (options.keyFile !== false && process.env.FREEDOM_RADICLE_BACKEND === 'addon') {
        writeKeyFile(dataDir);
      }
      return dataDir;
    }),
  }));
  jest.doMock('./profile-resolver', () => ({
    getActiveProfile: jest.fn(() => options.profile || { metadata: { nodes: {} } }),
  }));
  jest.doMock('./radicle-embedded', () => embedded);
  jest.doMock('./service-locks', () => ({ getLockDir: () => path.join(dataDir, 'locks') }));
  if (options.radicledNode) jest.doMock('./radicle/radicled-node', () => options.radicledNode);
  jest.doMock('./service-registry', () => registry);
  // The profile's settings (settings-store.js), faked: `options.settings`,
  // and `changeSettings(next)`, which tells the change listeners as a save
  // does. And Tor's endpoint, as tor-manager offers it to Radicle.
  let settings = { routeRadicleThroughTor: false, ...options.settings };
  const settingsListeners = new Set();
  jest.doMock('./settings-store', () => ({
    loadSettings: () => settings,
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
    takeRadicleGate,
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
    gate,
    takeRadicleGate,
    withRadicleGate,
    changeSettings,
    tor,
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

test('normalizes Radicle IDs without changing base58 case', () => {
  const ctx = loadManager();
  expect(ctx.mod.validateAndNormalizeRid('rad://z3gqcJUoA1n9HaHKufZs5FCSGazv5')).toBe(
    'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5'
  );
  expect(ctx.mod.validateAndNormalizeRid('rad:z0bad')).toBeNull();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('the add-on, the rollback, ignores Route Radicle through Tor: it connects directly, and says so', async () => {
  const ctx = loadManager({ settings: { routeRadicleThroughTor: true } });
  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
  expect(ctx.embedded.start).toHaveBeenCalledWith(ctx.dataDir, 'FreedomBrowser');
  expect(require('./logger').warn).toHaveBeenCalledWith(
    '[Radicle] The add-on backend connects directly: Route Radicle through Tor applies to freedom-radicled only'
  );
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('the add-on with the setting off says nothing of it', async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  expect(require('./logger').warn).not.toHaveBeenCalledWith(
    expect.stringContaining('Route Radicle through Tor')
  );
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('starts and stops only the native addon', async () => {
  const ctx = loadManager();
  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
  expect(ctx.embedded.start).toHaveBeenCalledWith(ctx.dataDir, 'FreedomBrowser');
  expect(ctx.registry.updateService).toHaveBeenCalledWith('radicle', {
    api: 'radapi://local', gateway: 'radapi://local', mode: 'embedded',
  });
  expect(ctx.registry.setStatusMessage).toHaveBeenCalledWith('radicle', null);
  await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
  expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('pushes connection and repository metrics after native state changes', async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  await new Promise((resolve) => setImmediate(resolve));

  expect(ctx.statusSend).toHaveBeenCalledWith(
    'radicle:statusUpdate',
    expect.objectContaining({
      status: 'running',
      info: expect.objectContaining({ success: true, count: 3, reposCount: 2 }),
    })
  );
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

const posixTest = process.platform === 'win32' ? test.skip : test;

posixTest('narrows keys an older build left readable before the node starts (K-3)', async () => {
  const ctx = loadManager();
  const keysDir = path.join(ctx.dataDir, 'keys');
  fs.mkdirSync(keysDir, { mode: 0o755 });
  fs.chmodSync(keysDir, 0o755);
  fs.writeFileSync(path.join(keysDir, 'radicle'), 'secret');
  fs.chmodSync(path.join(keysDir, 'radicle'), 0o644);

  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
  expect(fs.statSync(keysDir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(keysDir, 'radicle')).mode & 0o777).toBe(0o600);
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

// K-3 on integration: the core writes keys/radicle (0600) through its
// journal, but core.hello sends no node_roots, so a keys/ an older build
// created stays as it was until main's repair. The repair narrows modes
// only: the key the core wrote is the same file, byte for byte.
posixTest('the node starts only after keys/ is narrowed; the core-written key is kept as is (K-3)', async () => {
  const ctx = loadManager();
  const keysDir = path.join(ctx.dataDir, 'keys');
  fs.mkdirSync(keysDir, { mode: 0o755 });
  fs.chmodSync(keysDir, 0o755);
  const keyPath = path.join(keysDir, 'radicle');
  fs.writeFileSync(keyPath, 'core-written key', { mode: 0o600 });
  fs.writeFileSync(path.join(keysDir, 'radicle.pub'), 'public key');
  const before = fs.statSync(keyPath);
  let modesAtStart = null;
  ctx.embedded.start.mockImplementation(async () => {
    modesAtStart = {
      keys: fs.statSync(keysDir).mode & 0o777,
      key: fs.statSync(keyPath).mode & 0o777,
    };
    return { did: 'did:key:z6MkNative' };
  });

  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
  expect(modesAtStart).toEqual({ keys: 0o700, key: 0o600 });
  expect(fs.statSync(keyPath).ino).toBe(before.ino);
  expect(fs.readFileSync(keyPath, 'utf8')).toBe('core-written key');
  expect(fs.readFileSync(path.join(keysDir, 'radicle.pub'), 'utf8')).toBe('public key');
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

posixTest('a keys/ that is a link stops the start, nothing opened through it (K-3)', async () => {
  const ctx = loadManager();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'radicle-outside-'));
  fs.writeFileSync(path.join(outside, 'radicle'), 'not yours');
  fs.chmodSync(path.join(outside, 'radicle'), 0o644);
  fs.symlinkSync(outside, path.join(ctx.dataDir, 'keys'));

  await expect(ctx.mod.startRadicle()).resolves.toEqual({
    status: 'error',
    error: expect.stringContaining('symbolic link'),
  });
  expect(ctx.embedded.start).not.toHaveBeenCalled();
  expect(fs.statSync(path.join(outside, 'radicle')).mode & 0o777).toBe(0o644);
  expect(fs.readFileSync(path.join(outside, 'radicle'), 'utf8')).toBe('not yours');
  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

// Review #1029 R1: the node opens keys/radicle by its path, following a
// link there. A key that is there but unsafe, or a home, keys/ or key that
// cannot be made owner-only, stops the start: embedded.start never runs.
describe('what the node is handed (K-3)', () => {
  let ctx;
  let keysDir;
  let keyPath;
  let outside;
  beforeEach(() => {
    ctx = loadManager();
    keysDir = path.join(ctx.dataDir, 'keys');
    keyPath = path.join(keysDir, 'radicle');
    fs.mkdirSync(keysDir, { mode: 0o700 });
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'radicle-outside-'));
    fs.writeFileSync(path.join(outside, 'radicle'), 'not yours');
    fs.chmodSync(path.join(outside, 'radicle'), 0o644);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });
  const startRefused = async (why) => {
    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: expect.stringContaining(why),
    });
    expect(ctx.embedded.start).not.toHaveBeenCalled();
  };

  test.each([
    ['a link to a key elsewhere', () => path.join(outside, 'radicle')],
    ['a dangling link', () => path.join(outside, 'nothing')],
  ])('a keys/radicle that is %s stops the start', async (_label, linkTarget) => {
    fs.symlinkSync(linkTarget(), keyPath, 'file');
    await startRefused('symbolic link');
    expect(fs.lstatSync(keyPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'radicle'), 'utf8')).toBe('not yours');
    expect(fs.statSync(path.join(outside, 'radicle')).mode & 0o777).toBe(0o644);
  });

  describe.each([
    ['the home', () => ctx.dataDir, 0o755],
    ['keys/', () => keysDir, 0o755],
    ['keys/radicle', () => keyPath, 0o644],
  ])('%s cannot be made owner-only', (_label, target, mode) => {
    posixTest('the start stops before the node gets it', async () => {
      fs.writeFileSync(keyPath, 'core-written key', { mode: 0o600 });
      fs.chmodSync(target(), mode);
      jest.spyOn(fs, 'fchmodSync').mockImplementation(() => {
        throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
      });
      await startRefused('could not make it owner-only');
      expect(fs.statSync(target()).mode & 0o777).toBe(mode);
      expect(fs.readFileSync(keyPath, 'utf8')).toBe('core-written key');
    });
  });
});

test('fails closed when the addon is unavailable', async () => {
  const ctx = loadManager({ available: false });
  await expect(ctx.mod.startRadicle()).resolves.toEqual({
    status: 'error', error: 'libradicle addon is not installed',
  });
  expect(ctx.embedded.start).not.toHaveBeenCalled();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('an identity block that arrives while the home is prepared stops the start', async () => {
  const ctx = loadManager({
    prepare: async () => require('./core/node-identity-guard').blockNode('radicle', 'writing'),
  });
  await expect(ctx.mod.startRadicle()).resolves.toMatchObject({ status: 'error' });
  expect(ctx.embedded.start).not.toHaveBeenCalled();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('a stop during native startup shuts the completed runtime down once', async () => {
  let finishStart;
  const start = jest.fn(() => new Promise((resolve) => { finishStart = resolve; }));
  const ctx = loadManager({ embedded: { start } });
  const starting = ctx.mod.startRadicle();
  // Startup awaits the Radicle home first (prepareRadicleDataDir), then its
  // gate, so give it a few microtask turns to reach embedded.start. A stop
  // asked for before then gives the start up instead (below).
  for (let i = 0; i < 20 && !finishStart; i += 1) await Promise.resolve();
  const stopping = ctx.mod.stopRadicle();
  finishStart({ did: 'did:key:z6MkNative' });
  await Promise.all([starting, stopping]);
  expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
  expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'stopped', error: null });
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('a start requested during shutdown waits for shutdown to complete', async () => {
  let finishShutdown;
  const shutdown = jest.fn(() => new Promise((resolve) => { finishShutdown = resolve; }));
  const ctx = loadManager({ embedded: { shutdown } });
  await ctx.mod.startRadicle();

  const stopping = ctx.mod.stopRadicle();
  const restarting = ctx.mod.startRadicle();
  await Promise.resolve();
  expect(ctx.embedded.start).toHaveBeenCalledTimes(1);

  finishShutdown({ ok: true });
  await expect(stopping).resolves.toEqual({ status: 'stopped', error: null });
  await expect(restarting).resolves.toEqual({ status: 'running', error: null });
  expect(ctx.embedded.start).toHaveBeenCalledTimes(2);
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('window.radicle operations use native calls and expose fetch status', async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  await expect(ctx.mod.seedRepository(rid)).resolves.toMatchObject({
    success: true, status: { rid, state: 'fetching' },
  });
  await Promise.resolve();
  await Promise.resolve();
  await expect(ctx.mod.getSeedFetchStatus(rid)).resolves.toMatchObject({
    success: true,
    status: { rid, inStorage: true, progress: { phase: 'done' }, seedersKnown: 2 },
  });
  await expect(ctx.mod.getConnections()).resolves.toMatchObject({
    success: true,
    count: 3,
    reposCount: 2,
    version: '0.4.0',
  });
  await expect(ctx.mod.unseedRepository(rid)).resolves.toMatchObject({ success: true });
  expect(ctx.embedded.unseedRepo).toHaveBeenCalledWith(rid);
  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('unseed requests native cancellation and re-applies policy after a late clone', async () => {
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

// The native fetch writes a seeding policy as it replicates, so sync must
// stay a retry path for repos the user already committed to — it carries no
// per-repo consent prompt of its own.
test('sync refuses a repository the node is not already seeding', async () => {
  const ctx = loadManager();
  await ctx.mod.startRadicle();
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';

  await expect(ctx.mod.refetchRepository(rid)).resolves.toMatchObject({
    success: false,
    error: { code: 'NOT_SEEDED' },
  });
  expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();

  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('sync restarts the fetch for an already-seeded repository', async () => {
  const rid = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  const ctx = loadManager({
    embedded: { listSeededRepos: jest.fn(async () => [{ rid }]) },
  });
  await ctx.mod.startRadicle();

  await expect(ctx.mod.refetchRepository(rid)).resolves.toMatchObject({
    success: true,
    status: { rid, state: 'fetching' },
  });
  expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledWith(
    rid,
    expect.any(Number),
    expect.any(Function)
  );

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
    embedded: {
      listSeededRepos: jest.fn(async () => {
        await policies;
        return [{ rid }];
      }),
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
    embedded: {
      listSeededRepos: jest.fn(async () => {
        throw new Error('node busy');
      }),
    },
  });
  await ctx.mod.startRadicle();

  await expect(
    ctx.mod.refetchRepository('rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5')
  ).resolves.toMatchObject({ success: false, error: { code: 'NOT_SEEDED' } });
  expect(ctx.embedded.cloneRepoWithProgress).not.toHaveBeenCalled();

  await ctx.mod.stopRadicle();
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('disabled profiles never start the addon', async () => {
  const ctx = loadManager({ profile: { metadata: { nodes: { radicle: { mode: 'disabled' } } } } });
  await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'stopped', error: null });
  expect(ctx.embedded.start).not.toHaveBeenCalled();
  expect(ctx.registry.updateService).toHaveBeenCalledWith('radicle', {
    api: null, gateway: null, mode: 'disabled',
  });
  fs.rmSync(ctx.dataDir, { recursive: true, force: true });
});

test('profile mode changes stop and re-enable the embedded node', async () => {
  const profile = { metadata: { nodes: { radicle: { mode: 'managed' } } } };
  const ctx = loadManager({ profile });
  await ctx.mod.startRadicle();

  profile.metadata.nodes.radicle.mode = 'disabled';
  await expect(ctx.mod.syncProfileMode()).resolves.toEqual({ status: 'stopped', error: null });
  expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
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

test('under the add-on, the repair state is empty and Remove is refused, sending nothing (plan B13)', async () => {
  const ctx = loadManager();
  const IPC = require('../shared/ipc-channels');
  await ctx.mod.startRadicle();
  ctx.mod.registerRadicleIpc();
  expect(ctx.handlers.get(IPC.RADICLE_GET_REPAIR)()).toEqual({
    repairing: false,
    count: 0,
    entries: [],
  });
  await expect(
    ctx.handlers.get(IPC.RADICLE_REMOVE_QUARANTINED)(
      {},
      'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5',
      '0'.repeat(32)
    )
  ).resolves.toMatchObject({ success: false, error: { code: 'QUARANTINE_NOT_SHOWN' } });
  expect(
    ctx.statusSend.mock.calls.filter(([channel]) => channel === IPC.RADICLE_REPAIR_UPDATE)
  ).toEqual([]);
  await ctx.mod.stopRadicle();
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

test('IPC pushes native seed progress back to the requesting internal page', async () => {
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

  /** A running add-on node and its IPC, with a page in a private window. */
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
      120000,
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
  // inventory setting (0008, question 12) changing while the prompt is open,
  // from another window, gets a fresh prompt with the wording that now holds,
  // never a seed the user wasn't told about. Until that setting exists, its
  // read is the test hook's.
  const STAYS = `${RID}\n\nIt stays in this profile after the private window closes`;
  const ANNOUNCED = `${STAYS}, and your Radicle node announces it to its peers.`;
  const UNANNOUNCED = `${STAYS}.`;
  const details = (ctx) => ctx.dialog.showMessageBox.mock.calls.map(([, prompt]) => prompt.detail);

  test.each([
    ['off to on', false, UNANNOUNCED, ANNOUNCED],
    ['on to off', true, ANNOUNCED, UNANNOUNCED],
  ])('on: announcing turned %s while the prompt is open is asked about again, then seeded', async (_label, before, first, second) => {
    const ctx = await running({ settings: ON });
    let announced = before;
    ctx.mod._setSeedsAnnouncedForTests(() => announced);
    ctx.dialog.showMessageBox
      .mockImplementationOnce(async () => {
        // Another window switches announcing while this prompt waits.
        announced = !before;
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
    const ctx = await running({ settings: ON });
    let announced = false;
    ctx.mod._setSeedsAnnouncedForTests(() => announced);
    const flip = async () => {
      announced = !announced;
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
      let announced = true;
      ctx.mod._setSeedsAnnouncedForTests(() => announced);
      ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
        ctx.changeSettings({ allowPrivateRadicleSeeding: false });
        if (announcingChanges) announced = false;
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
    let announced = true;
    ctx.mod._setSeedsAnnouncedForTests(() => announced);
    ctx.dialog.showMessageBox.mockImplementationOnce(async () => {
      announced = false;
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
      ctx.mod._setSeedsAnnouncedForTests(() => true);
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
    const ctx = await running({ settings: ON });
    let announced = false;
    ctx.mod._setSeedsAnnouncedForTests(() => announced);
    ctx.dialog.showMessageBox.mockImplementation(async () => {
      announced = !announced;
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

    // The setting settles: a fresh seed is asked about once, and starts.
    ctx.dialog.showMessageBox.mockReset();
    ctx.dialog.showMessageBox.mockResolvedValue({ response: 1 });
    const started = await ctx.seed({ sender: ctx.guest });
    expect(started).toMatchObject({ success: true, status: { rid: RID } });
    expect(details(ctx)).toEqual([ANNOUNCED]);
    await started.status.done;
    expect(ctx.embedded.cloneRepoWithProgress).toHaveBeenCalledTimes(1);
  });

  test('a read of the announcing state that fails, or answers anything but false, words the prompt as announced', async () => {
    const ctx = await running({ settings: ON, dialog: seedAnswer() });
    for (const read of [
      () => {
        throw new Error('unreadable');
      },
      () => undefined,
      () => 'no',
    ]) {
      ctx.mod._setSeedsAnnouncedForTests(read);
      expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(ANNOUNCED);
    }
    ctx.mod._setSeedsAnnouncedForTests(() => false);
    expect(ctx.mod.privateSeedPrompt(RID).detail).toBe(UNANNOUNCED);
    ctx.mod._setSeedsAnnouncedForTests();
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
      expect(ctx.embedded.listSeededRepos).not.toHaveBeenCalled();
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
    // The wording for a node that announces nothing (the inventory
    // setting, 0008 question 12, a later step).
    expect(ctx.mod.privateSeedPrompt(RID, { announced: false }).detail).toBe(
      `${RID}\n\nIt stays in this profile after the private window closes.`
    );
  });
});

describe('re-key critical section (R-8)', () => {
  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  // The wrapper's real ordering (radicle-embedded.js): `started` is set
  // once the add-on's start resolves and cleared only once its shutdown
  // resolves. `nativeAlive` is the add-on's own node. With
  // `clearsBeforeProof`, the wrapper clears `started` before the add-on
  // answers, as it did before this fix.
  function modelNode(ctx, { shutdownFails = false, clearsBeforeProof = false } = {}) {
    const node = { wrapperStarted: false, nativeAlive: false };
    ctx.embedded.isStarted.mockImplementation(() => node.wrapperStarted);
    ctx.embedded.start.mockImplementation(async () => {
      node.nativeAlive = true;
      node.wrapperStarted = true;
      return { did: 'did:key:z6MkNative' };
    });
    ctx.embedded.shutdown.mockImplementation(async () => {
      if (!node.wrapperStarted) return { ok: true };
      if (clearsBeforeProof) node.wrapperStarted = false;
      if (shutdownFails) throw new Error('shutdown failed');
      node.nativeAlive = false;
      node.wrapperStarted = false;
      return { ok: true };
    });
    return node;
  }

  test('stops the node with proof, runs the work, and restarts it', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx);
    await ctx.mod.startRadicle();

    const work = jest.fn(async () => {
      expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
      expect(node.nativeAlive).toBe(false);
      return 'did:key:z6MkNew';
    });
    await expect(ctx.mod.createRadicleLifecycle().withStopped(work)).resolves.toBe(
      'did:key:z6MkNew'
    );
    expect(work).toHaveBeenCalledTimes(1);
    expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
    expect(ctx.embedded.start).toHaveBeenCalledTimes(2);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a node that was not running stays stopped', async () => {
    const ctx = loadManager();
    modelNode(ctx);
    const work = jest.fn(async () => 'did');
    await expect(ctx.mod.createRadicleLifecycle().withStopped(work)).resolves.toBe('did');
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a work that fails still restarts the node, and its error reaches the caller', async () => {
    const ctx = loadManager();
    modelNode(ctx);
    await ctx.mod.startRadicle();
    await expect(
      ctx.mod.createRadicleLifecycle().withStopped(async () => {
        throw new Error('vault locked during the re-key');
      })
    ).rejects.toThrow('vault locked during the re-key');
    expect(ctx.embedded.start).toHaveBeenCalledTimes(2);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Review repro 1: the lifecycle queue was released before the wipe.
  test('a start, and a second re-key, requested during the work wait for it', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx);
    await ctx.mod.startRadicle();
    const lifecycle = ctx.mod.createRadicleLifecycle();
    const steps = [];
    let release;
    const first = lifecycle.withStopped(
      () =>
        new Promise((resolve) => {
          steps.push('first work');
          release = resolve;
        })
    );
    await flush();
    expect(release).toBeDefined();

    // While the first re-key is wiping: a start, and another re-key.
    const starting = ctx.mod.startRadicle();
    const second = lifecycle.withStopped(async () => {
      steps.push(`second work (node ${node.nativeAlive ? 'up' : 'down'})`);
      return 'second';
    });
    await flush();
    expect(ctx.mod.getCurrentStatus().status).toBe('stopped');
    expect(node.nativeAlive).toBe(false);
    expect(ctx.embedded.start).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['first work']);

    release('first');
    await expect(first).resolves.toBe('first');
    await starting;
    await expect(second).resolves.toBe('second');
    expect(steps).toEqual(['first work', 'second work (node down)']);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Review repro 2: a rejected native shutdown was taken as proof.
  for (const clearsBeforeProof of [true, false]) {
    test(`a rejected shutdown is no proof: the work never runs (wrapper clears started ${
      clearsBeforeProof ? 'before' : 'after'
    } the add-on answers)`, async () => {
      const ctx = loadManager();
      const node = modelNode(ctx, { shutdownFails: true, clearsBeforeProof });
      await ctx.mod.startRadicle();
      const work = jest.fn(async () => 'did');

      await expect(ctx.mod.createRadicleLifecycle().withStopped(work)).rejects.toThrow(
        'shutdown failed'
      );
      expect(work).not.toHaveBeenCalled();
      expect(node.nativeAlive).toBe(true);
      expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'error', error: 'shutdown failed' });
      // Not restarted on top of a node that may still be running.
      expect(ctx.embedded.start).toHaveBeenCalledTimes(1);
      fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    });
  }

  // Round-2 review: a start queued behind a re-key whose stop was never
  // proved must not start the add-on over the node that may still run.
  test('a start queued behind a re-key whose stop failed is refused', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx, { shutdownFails: true });
    await ctx.mod.startRadicle();
    const IPC = require('../shared/ipc-channels');
    ctx.mod.registerRadicleIpc();
    const work = jest.fn(async () => 'did');

    const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
    const starting = ctx.mod.startRadicle();
    await expect(rekey).rejects.toThrow('shutdown failed');
    await expect(starting).resolves.toEqual({ status: 'error', error: 'shutdown failed' });
    // RADICLE_START, onboarding and the lifecycle controller all queue this
    // same start; an alias change neither writes nor restarts.
    await expect(ctx.handlers.get(IPC.RADICLE_START)()).resolves.toMatchObject({ status: 'error' });
    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NOT_STOPPED' },
    });
    expect(fs.existsSync(path.join(ctx.dataDir, 'config.json'))).toBe(false);
    expect(work).not.toHaveBeenCalled();
    expect(node.nativeAlive).toBe(true);
    expect(ctx.embedded.start).toHaveBeenCalledTimes(1);
    expect(ctx.mod.getCurrentStatus()).toEqual({ status: 'error', error: 'shutdown failed' });
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('an alias change whose stop fails writes nothing and restarts nothing', async () => {
    const ctx = loadManager();
    modelNode(ctx, { shutdownFails: true });
    await ctx.mod.startRadicle();

    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toMatchObject({
      success: false,
      error: { code: 'RADICLE_NOT_STOPPED', message: 'shutdown failed' },
    });
    expect(fs.existsSync(path.join(ctx.dataDir, 'config.json'))).toBe(false);
    expect(ctx.embedded.start).toHaveBeenCalledTimes(1);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a later stop that proves the node stopped allows a start again', async () => {
    const ctx = loadManager();
    const failing = { shutdownFails: true };
    const node = modelNode(ctx, failing);
    await ctx.mod.startRadicle();
    await expect(
      ctx.mod.createRadicleLifecycle().withStopped(async () => 'did')
    ).rejects.toThrow('shutdown failed');
    await expect(ctx.mod.startRadicle()).resolves.toMatchObject({ status: 'error' });

    // The next shutdown succeeds: the node is proved stopped, and may start.
    ctx.embedded.shutdown.mockImplementation(async () => {
      node.nativeAlive = false;
      node.wrapperStarted = false;
      return { ok: true };
    });
    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
    expect(ctx.embedded.start).toHaveBeenCalledTimes(2);
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Round-3 review: disabling the profile after an unproved stop must not
  // publish it stopped, and a later stop must still try to shut it down.
  test('disabling the profile after an unproved stop keeps it recoverable', async () => {
    const profile = { metadata: { nodes: { radicle: { mode: 'managed' } } } };
    const ctx = loadManager({ profile });
    const node = modelNode(ctx, { shutdownFails: true });
    await ctx.mod.startRadicle();
    await expect(
      ctx.mod.createRadicleLifecycle().withStopped(async () => 'did')
    ).rejects.toThrow('shutdown failed');
    expect(node.nativeAlive).toBe(true);

    profile.metadata.nodes.radicle.mode = 'disabled';
    await expect(ctx.mod.syncProfileMode()).resolves.toEqual({
      status: 'error',
      error: 'shutdown failed',
    });
    expect(ctx.registry.updateService).not.toHaveBeenCalledWith('radicle', {
      api: null,
      gateway: null,
      mode: 'disabled',
    });

    // The recovery: a stop whose shutdown now succeeds shuts the node down.
    ctx.embedded.shutdown.mockImplementation(async () => {
      node.nativeAlive = false;
      node.wrapperStarted = false;
      return { ok: true };
    });
    const shutdowns = ctx.embedded.shutdown.mock.calls.length;
    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.embedded.shutdown.mock.calls.length).toBe(shutdowns + 1);
    expect(node.nativeAlive).toBe(false);

    // Now proved stopped, disabling publishes it as disabled.
    await expect(ctx.mod.syncProfileMode()).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.registry.updateService).toHaveBeenLastCalledWith('radicle', {
      api: null,
      gateway: null,
      mode: 'disabled',
    });
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // Review repro 3: a start queued just before the re-key was stopped and
  // then forgotten.
  test('a start queued just before the re-key is stopped for it, then restarted', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx);
    let finishStart;
    ctx.embedded.start.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStart = () => {
            node.nativeAlive = true;
            node.wrapperStarted = true;
            resolve({ did: 'did:key:z6MkNative' });
          };
        })
    );
    const starting = ctx.mod.startRadicle();
    const work = jest.fn(async () => {
      expect(node.nativeAlive).toBe(false);
      return 'did';
    });
    const rekey = ctx.mod.createRadicleLifecycle().withStopped(work);
    await flush();
    finishStart();

    await starting;
    await expect(rekey).resolves.toBe('did');
    expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
    expect(ctx.embedded.start).toHaveBeenCalledTimes(2);
    expect(ctx.mod.getCurrentStatus().status).toBe('running');
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });
});

// freedom-core design 0008, "Spawn and lock" and Rollback: the add-on is a
// writer the home's gate excludes, as the service is. It holds the gate from
// before its start until its shutdown proves it stopped; the alias rewrite
// holds it with the node stopped; and the add-on never starts on a home the
// service has switched.
describe("the Radicle home's gate", () => {
  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  // The wrapper's ordering (radicle-embedded.js), with each call recorded in
  // `ctx.gate.events` beside the gate's takes and releases.
  function modelNode(ctx, { shutdownFails = false } = {}) {
    const node = { started: false };
    ctx.embedded.isStarted.mockImplementation(() => node.started);
    ctx.embedded.start.mockImplementation(async () => {
      ctx.gate.events.push('start');
      node.started = true;
      return { did: 'did:key:z6MkNative' };
    });
    ctx.embedded.shutdown.mockImplementation(async () => {
      if (!node.started) return { ok: true };
      ctx.gate.events.push('shutdown');
      if (node.shutdownFails ?? shutdownFails) throw new Error('shutdown failed');
      node.started = false;
      return { ok: true };
    });
    return node;
  }

  test('the add-on holds it on its home from before its start until its proved shutdown', async () => {
    const ctx = loadManager();
    modelNode(ctx);

    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
    expect(ctx.takeRadicleGate).toHaveBeenCalledWith(ctx.dataDir, expect.any(Object));
    expect(ctx.gate.events).toEqual(['take', 'start']);

    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.gate.events).toEqual(['take', 'start', 'shutdown', 'release']);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a shutdown that proves nothing keeps the gate; a later proved one lets it go', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx, { shutdownFails: true });
    await ctx.mod.startRadicle();

    await expect(ctx.mod.stopRadicle()).resolves.toEqual({
      status: 'error',
      error: 'shutdown failed',
    });
    expect(ctx.gate.holds[0].released).toBe(false);

    node.shutdownFails = false;
    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.gate.holds[0].released).toBe(true);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('the add-on is refused while another writer (a service) holds the home', async () => {
    const held = 'The Radicle data is in use by another process. Close it and try again.';
    const ctx = loadManager({
      gateTake: async ({ gateError }) => {
        throw gateError('lock_held', held);
      },
    });
    modelNode(ctx);

    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'error', error: held });
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    expect(ctx.registry.updateService).not.toHaveBeenCalledWith(
      'radicle',
      expect.objectContaining({ mode: 'embedded' })
    );
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test("a stop gives up a start waiting out another writer's gate, at once", async () => {
    let waiting = null;
    const ctx = loadManager({
      // hold-lock retrying against another holder, until the signal.
      gateTake: ({ signal, gateError }) =>
        new Promise((_resolve, reject) => {
          waiting = true;
          signal.addEventListener('abort', () =>
            reject(gateError('cancelled', "Taking the Radicle home's lock was cancelled"))
          );
        }),
    });
    modelNode(ctx);

    const starting = ctx.mod.startRadicle();
    await flush();
    expect(waiting).toBe(true);
    const stopping = ctx.mod.stopRadicle();

    await expect(starting).resolves.toEqual({ status: 'stopped', error: null });
    await expect(stopping).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    expect(ctx.gate.holds).toEqual([]);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a stop asked for in the same turn as a start gives the start up before its gate wait', async () => {
    const ctx = loadManager();
    modelNode(ctx);

    const starting = ctx.mod.startRadicle();
    const stopping = ctx.mod.stopRadicle();

    await expect(starting).resolves.toEqual({ status: 'stopped', error: null });
    await expect(stopping).resolves.toEqual({ status: 'stopped', error: null });
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    expect(ctx.gate.holds).toEqual([]);
    // A start asked for after the stop runs.
    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a start that fails lets its gate go', async () => {
    const ctx = loadManager();
    modelNode(ctx);
    ctx.embedded.start.mockRejectedValueOnce(new Error('storage is locked'));

    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: 'storage is locked',
    });
    expect(ctx.gate.events).toEqual(['take', 'release']);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test("a gate lost under the running node stops it, with the loss as its error", async () => {
    const ctx = loadManager();
    modelNode(ctx);
    await ctx.mod.startRadicle();

    ctx.gate.holds[0].lose();
    await flush();

    expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
    expect(ctx.mod.getCurrentStatus()).toEqual({
      status: 'error',
      error: 'freedom-radicled hold-lock exited',
    });
    // A start takes the gate again.
    await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
    expect(ctx.gate.holds).toHaveLength(2);
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('a gate lost while the node starts: it never runs ungated', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx);
    ctx.embedded.start.mockImplementationOnce(async () => {
      ctx.gate.holds[0].lose();
      node.started = true;
      return { did: 'did:key:z6MkNative' };
    });

    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error: 'freedom-radicled hold-lock exited',
    });
    expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
    expect(node.started).toBe(false);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('the alias is written under the gate, with the node stopped, and the node restarts', async () => {
    const ctx = loadManager();
    const node = modelNode(ctx);
    await ctx.mod.startRadicle();
    const configPath = path.join(ctx.dataDir, 'config.json');
    ctx.withRadicleGate.mockImplementationOnce(async (home, fn) => {
      // The node has stopped, and let its own gate go, before this is taken.
      expect(home).toBe(ctx.dataDir);
      expect(node.started).toBe(false);
      expect(ctx.gate.holds.every((hold) => hold.released)).toBe(true);
      ctx.gate.events.push('alias gate');
      const result = await fn({ gated: true, held: () => true });
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).node.alias).toBe('renamed');
      ctx.gate.events.push('alias released');
      return result;
    });

    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toEqual(
      expect.objectContaining({ success: true })
    );
    expect(ctx.gate.events).toEqual([
      'take',
      'start',
      'shutdown',
      'release',
      'alias gate',
      'alias released',
      'take',
      'start',
    ]);
    await ctx.mod.stopRadicle();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test('an alias rewrite refused by another holder of the gate writes nothing', async () => {
    const ctx = loadManager();
    modelNode(ctx);
    const held = 'The Radicle data is in use by another process. Close it and try again.';
    ctx.withRadicleGate.mockImplementationOnce(async () => {
      throw Object.assign(new Error(held), { name: 'RadicleGateError', code: 'lock_held' });
    });

    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toMatchObject({
      success: false,
      error: { code: 'ALIAS_WRITE_FAILED', message: held },
    });
    expect(fs.existsSync(path.join(ctx.dataDir, 'config.json'))).toBe(false);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  test("an alias rewrite whose gate is lost before the write doesn't write", async () => {
    const ctx = loadManager();
    modelNode(ctx);
    ctx.withRadicleGate.mockImplementationOnce(async (_home, fn) =>
      fn({ gated: true, held: () => false })
    );

    await expect(ctx.mod.setNodeAlias('renamed')).resolves.toMatchObject({
      success: false,
      error: {
        code: 'ALIAS_WRITE_FAILED',
        message: "The Radicle home's lock was lost; the alias was not written",
      },
    });
    expect(fs.existsSync(path.join(ctx.dataDir, 'config.json'))).toBe(false);
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  // The rollback starts only on a home that still has keys/radicle (0008,
  // Rollback; plan B16): without one, the add-on would generate a key, a
  // new identity, whether the service switched the home or never ran there.
  describe('a home without keys/radicle', () => {
    const { ADDON_HOME_MESSAGE } = jest.requireActual('./radicle/radicled-gate');
    const write = (home, rel, content = '') => {
      fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      fs.writeFileSync(path.join(home, rel), content);
    };

    test.each([
      ['its reconciliation record (the service ran there)', ['node/reconcile.db']],
      ['the dirty marker the switch leaves', ['node/dirty']],
      ['nothing (a profile without a vault, the service never ran)', []],
      ['only keys/radicle.pub', ['keys/radicle.pub']],
    ])('and with %s: the add-on is refused, under the gate', async (_what, files) => {
      const ctx = loadManager({ keyFile: false });
      modelNode(ctx);
      for (const rel of files) write(ctx.dataDir, rel);

      await expect(ctx.mod.startRadicle()).resolves.toEqual({
        status: 'error',
        error: ADDON_HOME_MESSAGE,
      });
      expect(ctx.embedded.start).not.toHaveBeenCalled();
      expect(ctx.gate.events).toEqual(['take', 'release']);
      expect(fs.existsSync(path.join(ctx.dataDir, 'keys', 'radicle'))).toBe(false);
      fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    });

    test('the key file read under the gate: one removed while the gate is awaited refuses the start', async () => {
      const ctx = loadManager({
        // The service's switch, by another holder, before this one gets it.
        gateTake: async ({ home }) => fs.rmSync(path.join(home, 'keys', 'radicle')),
      });
      modelNode(ctx);

      await expect(ctx.mod.startRadicle()).resolves.toEqual({
        status: 'error',
        error: ADDON_HOME_MESSAGE,
      });
      expect(ctx.embedded.start).not.toHaveBeenCalled();
      fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    });

    test('a home with keys/radicle, where the service has run: the add-on starts', async () => {
      const ctx = loadManager();
      modelNode(ctx);
      write(ctx.dataDir, 'node/reconcile.db', 'x');

      await expect(ctx.mod.startRadicle()).resolves.toEqual({ status: 'running', error: null });
      await ctx.mod.stopRadicle();
      fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    });
  });

  // The rollback runs only under the gate (0008, Rollback; plan B16): a
  // development build without freedom-radicled doesn't start the add-on.
  test("without freedom-radicled, the add-on doesn't start, ungated or otherwise", async () => {
    const ctx = loadManager();
    modelNode(ctx);
    const actual = jest.requireActual('./radicle/radicled-gate');
    ctx.takeRadicleGate.mockImplementationOnce(async (_home, options) => {
      expect(options.required).toBe(true);
      throw new actual.RadicleGateError(
        'missing',
        "The Radicle add-on runs only under freedom-radicled's hold-lock: run npm run radicled:download"
      );
    });

    await expect(ctx.mod.startRadicle()).resolves.toEqual({
      status: 'error',
      error:
        "The Radicle add-on runs only under freedom-radicled's hold-lock: run npm run radicled:download",
    });
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });
});

// Plan B6 (freedom-core design 0008, step 6), the default since plan B16
// (step 7): the node on freedom-radicled (radicle/radicled-node.js, faked
// here: radicled-node.test.js runs the real one against a fake service).
describe('the freedom-radicled backend (FREEDOM_RADICLE_BACKEND)', () => {
  const FREEDOM_BROWSER_RID = 'rad:z3QXuMvMmSeEX3ZgoUidZC1v5MkKE';
  const CONFINEMENT = {
    mechanism: 'landlock-4+seccomp',
    files: 'enforced',
    exec: 'enforced',
    ipc: 'partial',
    network: 'none',
    gaps: ['signals'],
  };
  const saved = process.env.FREEDOM_RADICLE_BACKEND;
  const ctxs = [];

  beforeEach(() => {
    process.env.FREEDOM_RADICLE_BACKEND = 'service';
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.FREEDOM_RADICLE_BACKEND;
    else process.env.FREEDOM_RADICLE_BACKEND = saved;
    for (const ctx of ctxs.splice(0)) fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  });

  /** A promise and its resolve, for a wait the test settles. */
  function deferred() {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  /** radicled-node.js, faked: each node's start and stop are the test's.
   * `module.created` resolves once a node is made, and each node's
   * `stopAsked` once its stop is first asked for. As the real node's, a
   * stop after one that rejected runs again, settling as `stopped` then. */
  function fakeNodeModule() {
    const module = { nodes: [], available: true, DEFAULT_ALIAS: 'FreedomBrowser' };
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

  function load(options = {}) {
    const radicledNode = fakeNodeModule();
    const ctx = loadManager({ radicledNode, ...options });
    ctxs.push(ctx);
    return { ...ctx, radicledNode, node: (n = -1) => radicledNode.nodes.at(n) };
  }

  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const broadcastStatuses = (ctx) =>
    ctx.statusSend.mock.calls
      .filter(([channel]) => channel === 'radicle:statusUpdate')
      .map(([, s]) => s.status);

  // Plan B16 (0008, step 7 and Rollback): packaged builds always run the
  // service; development builds run it unless FREEDOM_RADICLE_BACKEND=addon
  // selects the add-on, the rollback.
  describe('radicleBackendKind', () => {
    test.each([
      ['a development build, by default', 'service', false, undefined],
      ['a development build, the service named', 'service', false, 'service'],
      ['a development build, the add-on named', 'addon', false, 'addon'],
      ['a development build, an unknown value', 'service', false, 'radicled'],
      ['a packaged build, by default', 'service', true, undefined],
      ['a packaged build, the add-on named', 'service', true, 'addon'],
    ])('%s: runs the %s', (_label, runs, packaged, value) => {
      const { mod } = load();
      const log = require('./logger');
      const env = value === undefined ? {} : { FREEDOM_RADICLE_BACKEND: value };
      expect(mod.radicleBackendKind({ packaged, env })).toBe(runs);
      if (value === 'radicled') {
        expect(log.warn).toHaveBeenCalledWith(
          '[Radicle] Unknown FREEDOM_RADICLE_BACKEND=radicled; using freedom-radicled'
        );
      } else {
        expect(log.warn).not.toHaveBeenCalled();
      }
    });

    test('an unknown value is warned of once', () => {
      const { mod } = load();
      const log = require('./logger');
      const env = { FREEDOM_RADICLE_BACKEND: 'libradicle' };
      expect(mod.radicleBackendKind({ packaged: false, env })).toBe('service');
      expect(mod.radicleBackendKind({ packaged: false, env })).toBe('service');
      expect(log.warn).toHaveBeenCalledTimes(1);
    });

    test('the variable unset: a development build starts the node on the service', async () => {
      delete process.env.FREEDOM_RADICLE_BACKEND;
      const ctx = load();
      expect(ctx.mod.radicleBackendKind()).toBe('service');
      const started = ctx.mod.startRadicle();
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      ctx.node().resolveStart(true);
      await expect(started).resolves.toEqual({ status: 'running', error: null });
      expect(ctx.embedded.start).not.toHaveBeenCalled();
      await ctx.mod.stopRadicle();
    });

    test('packaged builds ignore the variable: the add-on named, the node starts on the service', async () => {
      process.env.FREEDOM_RADICLE_BACKEND = 'addon';
      const ctx = load({ app: { isPackaged: true, getVersion: () => '1.0.0' } });
      expect(ctx.mod.radicleBackendKind()).toBe('service');
      const started = ctx.mod.startRadicle();
      await flush();
      expect(ctx.radicledNode.nodes).toHaveLength(1);
      ctx.node().resolveStart(true);
      await expect(started).resolves.toEqual({ status: 'running', error: null });
      expect(ctx.embedded.start).not.toHaveBeenCalled();
      expect(ctx.takeRadicleGate).not.toHaveBeenCalled();
      await ctx.mod.stopRadicle();
    });
  });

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
    await flush();
    // Through radicle-embedded.js's network operations, the service's there.
    expect(ctx.embedded.connectSeeds).toHaveBeenCalledWith(15000);
    expect(ctx.embedded.cloneRepo).toHaveBeenCalledWith(FREEDOM_BROWSER_RID, 120000);
    // The add-on is never touched.
    expect(ctx.embedded.start).not.toHaveBeenCalled();
    expect(ctx.takeRadicleGate).not.toHaveBeenCalled();

    await expect(ctx.mod.stopRadicle()).resolves.toEqual({ status: 'stopped', error: null });
    expect(node.stopCalls).toBeGreaterThan(0);
    expect(ctx.embedded.shutdown).not.toHaveBeenCalled();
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
    // Nothing of the add-on's.
    expect(ctx.embedded.status).not.toHaveBeenCalled();
    expect(ctx.embedded.listRepos).not.toHaveBeenCalled();
    await ctx.mod.stopRadicle();
    expect(source()).toBeNull();
  });

  test("the seed paths' reads are collected, each value used in its scope: repoInfo, seeders, listSeededRepos", async () => {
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
    // Nothing of the add-on's.
    for (const name of ['repoInfo', 'seeders', 'listSeededRepos']) {
      expect(ctx.embedded[name]).not.toHaveBeenCalled();
    }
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
        120000,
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
      // Nothing of the add-on's.
      expect(ctx.embedded.seeders).not.toHaveBeenCalled();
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
      expect(ctx.embedded.repoInfo).not.toHaveBeenCalled();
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

      test('unseeded on the service, with no "not available" answer', async () => {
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
        120000,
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

  test("main's identity guard holds the start back, as for the add-on", async () => {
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

    test("the add-on's leg is today's stop, with no bound of its own", async () => {
      process.env.FREEDOM_RADICLE_BACKEND = 'addon';
      const ctx = load();
      await ctx.mod.startRadicle();
      const clock = timers();
      await expect(ctx.mod.stopRadicleAtQuit(clock)).resolves.toEqual({
        status: 'stopped',
        error: null,
      });
      expect(clock.setTimer).not.toHaveBeenCalled();
      expect(ctx.embedded.shutdown).toHaveBeenCalledTimes(1);
    });
  });
});

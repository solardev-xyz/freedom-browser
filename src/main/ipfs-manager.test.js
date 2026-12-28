const path = require('path');
const IPC = require('../shared/ipc-channels');
const {
  createAppMock,
  createIpcMainMock,
  loadMainModule,
} = require('../../test/helpers/main-process-test-utils');
const {
  createNetMock,
  emitRedirect,
  emitResponse,
} = require('../../test/helpers/fake-electron-net');

const PROFILE_IPFS_DATA_DIR = '/tmp/freedom-user-data/ipfs-data';
const NATIVE_IPFS_DATA_DIR = path.join(PROFILE_IPFS_DATA_DIR, 'freedom-ipfs');
const loadedContexts = [];

const GATEWAY_PROBE_PATH = '/ipfs/bafkqaaa';
// The trustless probe that follows it at activation (freedom-core design
// 0009, Modes), for the same identity CID.
const RAW_PROBE_PATH = `${GATEWAY_PROBE_PATH}?format=raw`;
const CAR_PROBE_PATH = `${GATEWAY_PROBE_PATH}?format=car&dag-scope=entity`;
const RAW_TYPE = 'application/vnd.ipld.raw';
const CAR_TYPE = 'application/vnd.ipld.car; version=1; order=dfs; dups=y';

// What a real gateway answers the probe CID with: an empty 200 carrying the
// `X-Ipfs-Path` header every IPFS gateway sets. A plain 200 with a body is
// explicitly NOT a gateway (see the dev-server test below), so every external
// mode test has to answer the probe like a gateway before it can proxy.
function gatewayProbeResponse() {
  return new Response(null, { status: 200, headers: { 'x-ipfs-path': GATEWAY_PROBE_PATH } });
}

// What a gateway serving trustless responses answers the trustless probe
// with: raw blocks, and ordered CARs with duplicates. Null for any other URL.
function trustlessProbeResponse(url) {
  if (String(url).endsWith(RAW_PROBE_PATH)) {
    return new Response(null, { status: 200, headers: { 'content-type': RAW_TYPE } });
  }
  if (String(url).endsWith(CAR_PROBE_PATH)) {
    return new Response(null, { status: 200, headers: { 'content-type': CAR_TYPE } });
  }
  return null;
}

function mockGatewayFetch(handler) {
  return jest.fn(async (url, init) => {
    if (String(url).endsWith(GATEWAY_PROBE_PATH)) return gatewayProbeResponse();
    const probed = trustlessProbeResponse(url);
    if (probed) return probed;
    if (handler) return handler(url, init);
    return new Response('external-body', { status: 200 });
  });
}

// What the `ipfs:` handler does with the backend the manager reports
// (freedom-core design 0006): a backend that isn't up gets the core's 503 for
// its mode; otherwise the plan's fetch, with its table for the mode, runs on
// the bound backend through main's executor, response operations and all.
const NOT_RUNNING = {
  native: 'freedom-ipfs node is not running',
  gateway: 'external IPFS gateway is not running',
};
async function serve(mod, { path: gatewayPath, method = 'GET', headers = new Headers(), signal }) {
  const backend = mod.ipfsBackend();
  const mode = backend.ref.ipfs;
  if (!backend.ref.up) {
    return new Response(JSON.stringify({ code: 503, message: NOT_RUNNING[mode] }), {
      status: 503,
    });
  }
  const { executeFetch } = require('./dweb/plan-executor');
  const { redactUrlForLog } = require('./private/private-log-context');
  const native = mode === 'native';
  const fetch = {
    node: 'ipfs',
    path: gatewayPath,
    headers: [...headers],
    retry: { statuses: [], on_error: false, attempts: 1, delays_ms: [] },
    timers: native
      ? { queue_ms: 15000, headers_ms: 30000, body_idle_ms: 60000 }
      : { queue_ms: null, headers_ms: null, body_idle_ms: 60000 },
    response: native
      ? ['strip_page_state']
      : ['strip_decoded_encoding', 'strip_page_state', 'canonicalize_redirect'],
    trust: { name: null, content: native ? 'node_asserted' : 'unverified' },
  };
  return executeFetch(fetch, {
    backend,
    method,
    signal,
    log: require('./logger'),
    tag: '[ipfs-protocol]',
    redactUrl: redactUrlForLog,
  });
}

function createWindowMock() {
  return {
    webContents: {
      send: jest.fn(),
    },
  };
}

function loadIpfsManagerModule(options = {}) {
  const ipcMain = options.ipcMain || createIpcMainMock();
  const app =
    options.app ||
    createAppMock({
      isPackaged: options.isPackaged ?? false,
      userDataDir: options.userDataDir || '/tmp/freedom-user-data',
    });
  const windows = options.windows || [];
  const BrowserWindow = {
    getAllWindows: jest.fn(() => windows),
  };
  const log = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const updateService = jest.fn();
  const setStatusMessage = jest.fn();
  const setErrorState = jest.fn();
  const clearErrorState = jest.fn();
  const clearService = jest.fn();
  const fsMock = {
    mkdirSync: jest.fn(),
  };

  // freedom-ipfsd's node, the only one: it supervises its own process, and
  // binds the generation and instance a backend captures.
  const serviceInstances = [];
  class MockFreedomIpfsdNode {
    constructor(config) {
      this.config = config;
      this.pair = { instance: 'p-1' };
      // With serviceStartPending, start() waits as the real node's does for
      // its instance's first stats reply, and a stop settles it false.
      // FreedomIpfsdNode.start() is async: resolve rather than return the
      // boolean, so a caller that forgets to await it sees a truthy Promise
      // and fails here.
      this.settleStart = null;
      this.start = jest.fn(async () => {
        if (options.startImpl) return options.startImpl(this);
        if (options.startError) throw options.startError;
        if (options.serviceStartPending) {
          return new Promise((resolve) => {
            this.settleStart = resolve;
          });
        }
        return options.serviceStartOk !== false;
      });
      this.shutdown = Promise.resolve();
      this.stop = jest.fn(() => {
        this.settleStart?.(false);
        return this.shutdown;
      });
      // Why a start failed, when the node knows (design 0010's refusals).
      this.failureReason = options.serviceFailureReason ?? null;
      this.capture = jest.fn(() => this.pair);
      this.request = jest.fn(async () => new Response('service-body', { status: 200 }));
      this.isHealthy = jest.fn(() => options.isHealthy !== false);
      this.refreshStats = jest.fn(async () => {});
      this.version = options.nativeVersion || '0.4.6';
      this.buildInfoJson = jest.fn(
        () =>
          options.nativeBuildInfoJson ||
          JSON.stringify({
            name: 'freedom-ipfs',
            version: this.version,
            service: { version: '0.1.0' },
          })
      );
      this.progressSnapshotJson = jest.fn(() => '{"active":[],"events":[]}');
      this.nativeGatewayStatsJson = jest.fn(() => '{"active_native_handles":2}');
      this.serviceStatsJson = jest.fn(() => '{"store":{"block_count":3},"budget":{}}');
      serviceInstances.push(this);
    }

    static isAvailable() {
      return options.serviceAvailable !== false;
    }
  }
  // Private windows' instances beside the service node (design 0007, step
  // 7): each lease they hand out, and the partitions they were told closed.
  const privateInstances = [];
  class MockPrivateInstances {
    constructor(config) {
      this.config = config;
      this.up = options.privatesUp !== false;
      this.leases = [];
      this.closed = [];
      this.lease = jest.fn((partition) => {
        if (options.privatesFull) {
          throw Object.assign(new Error('Too many private windows are loading IPFS content'), {
            name: 'BackendBusy',
          });
        }
        const lease = {
          partition,
          request: jest.fn(async () => new Response('private-body', { status: 200 })),
          release: jest.fn(),
        };
        this.leases.push(lease);
        return lease;
      });
      this.close = jest.fn((partition) => this.closed.push(partition));
      this.stop = jest.fn(async () => {
        this.up = false;
      });
      privateInstances.push(this);
    }
  }
  // fetch-admission's session-close listeners, called by `closeSession`.
  const closeListeners = [];
  // The profile's settings, and their main-process change listeners
  // (settings-store's onSettingsChanged), which `changeSettings` calls.
  let settings = { routeIpfsThroughTor: false, ...options.settings };
  const settingsListeners = [];
  // tor-manager's endpoint for IPFS, which `offerTor` changes.
  let torEndpoint = null;
  const torListeners = new Set();
  app.getVersion = () => '0.9.0-test';
  // Main's grant check (freedom-core design 0010), which the service node
  // calls before each spawn: here it records the path it was asked about.
  const ipfsGrantRefusal = jest.fn(() => null);
  // The core's verifier (core/dweb-verify.js), attached when the core
  // speaks protocol 2, as the app's does: none unless a test asks for one.
  const verifier = { attached: options.verifierAttached === true };

  const { mod } = loadMainModule(require.resolve('./ipfs-manager'), {
    app,
    ipcMain,
    BrowserWindow,
    electronOverrides: options.electronOverrides,
    extraMocks: {
      fs: () => fsMock,
      [require.resolve('./logger')]: () => log,
      [require.resolve('./service-registry')]: () => ({
        MODE: {
          BUNDLED: 'bundled',
          EXTERNAL: 'external',
          DISABLED: 'disabled',
          NONE: 'none',
        },
        updateService,
        setStatusMessage,
        setErrorState,
        clearErrorState,
        clearService,
      }),
      [require.resolve('./ipfs/freedom-ipfsd-node')]: () => ({
        FreedomIpfsdNode: MockFreedomIpfsdNode,
      }),
      [require.resolve('./ipfs/freedom-ipfsd-private')]: () => ({
        PrivateInstances: MockPrivateInstances,
      }),
      [require.resolve('./dweb/fetch-admission')]: () => ({
        onDwebSessionClosed: (listener) => closeListeners.push(listener),
      }),
      [require.resolve('./core/dweb-verify')]: () => ({
        dwebVerifier: () => (verifier.attached ? {} : null),
      }),
      [require.resolve('./service-locks')]: () => ({ getLockDir: () => '/tmp/freedom-locks' }),
      [require.resolve('./service-grant')]: () => ({ ipfsGrantRefusal }),
      [require.resolve('./profile-paths')]: () => ({
        getIpfsDataDir: jest.fn(() => options.ipfsDataDir || PROFILE_IPFS_DATA_DIR),
      }),
      // The gateway transport dials a loopback gateway with Node's `fetch` and
      // a remote one through Chromium, so the session proxy (the Tor proxy)
      // applies — see ipfs/gateway-transport.js and its own suite. Tests here
      // drive one mocked `global.fetch` whatever the endpoint looks like;
      // `realGatewayTransport: true` opts into the real dispatcher for the
      // tests that assert which transport an endpoint actually reaches.
      // Registered either way: a `jest.doMock` from an earlier load survives
      // `jest.resetModules()`, so the opt-in has to re-register the real module
      // rather than simply skip mocking it.
      [require.resolve('./ipfs/gateway-transport')]: () => {
        const actual = jest.requireActual('./ipfs/gateway-transport');
        if (options.realGatewayTransport) return actual;
        return { ...actual, gatewayFetch: (url, init) => fetch(url, init) };
      },
      [require.resolve('./profile-resolver')]: () => ({
        getActiveProfile: jest.fn(() => options.activeProfile || null),
      }),
      [require.resolve('./settings-store')]: () => ({
        loadSettings: () => settings,
        onSettingsChanged: (listener) => {
          settingsListeners.push(listener);
          return () => {};
        },
      }),
      [require.resolve('./tor-manager')]: () => ({
        getIpfsSocksEndpoint: () => ({ endpoint: torEndpoint, refused: null }),
        onIpfsSocksEndpointChange: (listener) => {
          torListeners.add(listener);
          return () => torListeners.delete(listener);
        },
      }),
    },
  });

  const context = {
    app,
    BrowserWindow,
    clearService,
    fsMock,
    ipcMain,
    log,
    mod,
    serviceInstances,
    privateInstances,
    closeSession: (partition) => closeListeners.forEach((listener) => listener(partition)),
    /** Saves `changes` as settings-store does: every listener hears the
     * merged settings and the previous ones. */
    changeSettings: (changes) => {
      const previous = settings;
      settings = { ...settings, ...changes };
      settingsListeners.forEach((listener) => listener(settings, previous));
    },
    offerTor: (endpoint) => {
      torEndpoint = endpoint;
      torListeners.forEach((listener) => listener({ endpoint, refused: null }));
    },
    torListeners,
    ipfsGrantRefusal,
    verifier,
    setStatusMessage,
    setErrorState,
    clearErrorState,
    updateService,
    windows,
  };
  loadedContexts.push(context);
  return context;
}

// The bundled node runs on freedom-ipfsd (freedom-core design 0007): the
// suite at the end covers what is the service's own.
describe('ipfs-manager', () => {
  afterEach(async () => {
    for (const ctx of loadedContexts.splice(0)) {
      await ctx.mod.stopIpfs();
    }
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  test('registers IPC handlers and reports native availability plus initial status', async () => {
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
    });

    ctx.mod.registerIpfsIpc();

    expect([...ctx.ipcMain.handlers.keys()].sort()).toEqual(
      [IPC.IPFS_START, IPC.IPFS_STOP, IPC.IPFS_GET_STATUS, IPC.IPFS_CHECK_BINARY].sort()
    );

    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toEqual({
      status: 'stopped',
      error: null,
      diagnostics: {
        progress: '{"active":[],"events":[]}',
        nativeGatewayStats: '{}',
        nativeVersion: null,
        nativeBuildInfo: null,
      },
    });
    await expect(ctx.ipcMain.invoke(IPC.IPFS_CHECK_BINARY)).resolves.toEqual({
      available: false,
    });
  });

  test('starts the bundled freedom-ipfs native node', async () => {
    const window = createWindowMock();
    const ctx = loadIpfsManagerModule({ windows: [window] });

    await ctx.mod.startIpfs();

    expect(ctx.fsMock.mkdirSync).toHaveBeenCalledWith(NATIVE_IPFS_DATA_DIR, { recursive: true });
    expect(ctx.serviceInstances).toHaveLength(1);
    expect(ctx.serviceInstances[0].config).toEqual({
      dataDir: NATIVE_IPFS_DATA_DIR,
      lockDir: '/tmp/freedom-locks',
      shellVersion: '0.9.0-test',
      network: expect.any(Object),
      checkGrant: expect.any(Function),
      onFailure: expect.any(Function),
      onChange: expect.any(Function),
    });
    expect(ctx.serviceInstances[0].start).toHaveBeenCalled();
    expect(ctx.updateService).toHaveBeenCalledWith('ipfs', {
      api: null,
      gateway: null,
      mode: 'bundled',
      backend: 'freedom-ipfs',
      cacheOnly: false,
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node: freedom-ipfs 0.4.6');
    expect(window.webContents.send).toHaveBeenCalledWith(IPC.IPFS_STATUS_UPDATE, {
      status: 'starting',
      error: null,
    });
    expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.IPFS_STATUS_UPDATE, {
      status: 'running',
      error: null,
    });
  });

  test('does not start native IPFS when the active profile disables it', async () => {
    const ctx = loadIpfsManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            ipfs: { mode: 'disabled', backend: 'freedom-ipfs' },
          },
        },
      },
    });

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(0);
    expect(ctx.clearService).toHaveBeenCalledWith('ipfs');
    expect(ctx.updateService).toHaveBeenCalledWith('ipfs', {
      api: null,
      gateway: null,
      mode: 'disabled',
      backend: 'freedom-ipfs',
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node disabled for this profile');
  });

  test('reports the native node as up, and serves on it, while running', async () => {
    const ctx = loadIpfsManagerModule();

    await ctx.mod.startIpfs();
    expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
    const response = await serve(ctx.mod, {
      path: '/ipfs/bafy',
      method: 'GET',
      headers: new Headers(),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('service-body');
    // On the instance captured at admission; the plan's header deadline goes
    // to the node, which runs it.
    expect(ctx.serviceInstances[0].request).toHaveBeenCalledWith(
      { instance: 'p-1' },
      {
        method: 'GET',
        path: '/ipfs/bafy',
        headers: expect.any(Headers),
        signal: null,
        headersTimeoutMs: 30000,
      }
    );
  });

  describe('IPFS off serves saved content (#30)', () => {
    const request = (ctx) =>
      ctx.mod.serveNativeGatewayRequest({
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const CACHE_ONLY_CONFIG = {
      dataDir: NATIVE_IPFS_DATA_DIR,
      lockDir: '/tmp/freedom-locks',
      shellVersion: '0.9.0-test',
      cacheOnly: true,
      checkGrant: expect.any(Function),
      onFailure: expect.any(Function),
    };

    test('nothing starts at launch or at a capture; the first request starts a cache-only node on the same store', async () => {
      const ctx = loadIpfsManagerModule();
      // Launch, IPFS not started (index.js syncs the profile's mode instead).
      await ctx.mod.syncProfileMode();
      const backend = ctx.mod.ipfsBackend();
      expect(backend.ref).toEqual({ ipfs: 'native', up: true });
      expect(ctx.serviceInstances).toHaveLength(0);

      const response = await request(ctx);

      expect(ctx.serviceInstances).toHaveLength(1);
      // Not the profile's network policy: a cache-only node's own is `none`
      // (freedom-ipfsd-node.test.js, ipfs-network.js OFFLINE).
      expect(ctx.serviceInstances[0].config).toEqual(CACHE_ONLY_CONFIG);
      ctx.serviceInstances[0].config.checkGrant();
      expect(ctx.ipfsGrantRefusal).toHaveBeenCalledWith(NATIVE_IPFS_DATA_DIR);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('service-body');
      // Off stays off: the status the switch and automation read doesn't move.
      expect(ctx.mod.getStatus().status).toBe('stopped');

      await request(ctx);
      expect(ctx.serviceInstances).toHaveLength(1);
      expect(ctx.serviceInstances[0].start).toHaveBeenCalledTimes(1);
      // The capture taken before it started serves on it too.
      await backend.request({ path: '/ipfs/bafy', method: 'GET', headers: new Headers() });
      expect(ctx.serviceInstances[0].request).toHaveBeenCalledTimes(3);
    });

    test('switching IPFS on stops the cache-only node before the managed one opens the store', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);
      const [cacheNode] = ctx.serviceInstances;

      await ctx.mod.startIpfs();

      expect(ctx.serviceInstances).toHaveLength(2);
      const managed = ctx.serviceInstances[1];
      expect(managed.config.cacheOnly).toBeUndefined();
      expect(cacheNode.stop).toHaveBeenCalledTimes(1);
      expect(cacheNode.stop.mock.invocationCallOrder[0]).toBeLessThan(
        managed.start.mock.invocationCallOrder[0]
      );
      expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
      await request(ctx);
      expect(managed.request).toHaveBeenCalledTimes(1);
      expect(cacheNode.request).toHaveBeenCalledTimes(1);
    });

    test('switching IPFS on mid-start takes the cache-only node down at once, and the managed one waits for its exit', async () => {
      let exited;
      // The first cache-only node's start waits, as one whose process is
      // slow to come up.
      let held = 0;
      const ctx = loadIpfsManagerModule({
        startImpl: (node) =>
          node.config.cacheOnly && held++ === 0
            ? new Promise((resolve) => (node.settleStart = resolve))
            : true,
      });
      const pending = request(ctx);
      await flush();
      const [cacheNode] = ctx.serviceInstances;
      expect(cacheNode.start).toHaveBeenCalledTimes(1);
      // Its process takes a moment to exit, and the store's lock with it.
      cacheNode.shutdown = new Promise((resolve) => (exited = resolve));

      const started = ctx.mod.startIpfs();
      expect(cacheNode.stop).toHaveBeenCalledTimes(1);
      // Its start settled false: the request gets the 503 of a node that
      // isn't running, and no back-off is armed for a start the switch ended.
      expect((await pending).status).toBe(503);
      await flush();
      expect(ctx.serviceInstances).toHaveLength(1);

      exited();
      await started;
      expect(ctx.serviceInstances).toHaveLength(2);
      expect(ctx.mod.getStatus().status).toBe('running');
      await ctx.mod.stopIpfs();
      expect((await request(ctx)).status).toBe(200);
      expect(ctx.serviceInstances).toHaveLength(3);
    });

    test('while a start of the managed node is pending, nothing is served from the store', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      const started = ctx.mod.startIpfs();

      expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
      expect(ctx.mod.ipfsBackend().ref).toEqual({ ipfs: 'native', up: false });

      await flush();
      ctx.serviceInstances[0].settleStart(true);
      await started;
    });

    test('stopping (also at quit) takes the cache-only node down', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);

      await ctx.mod.stopIpfs();

      expect(ctx.serviceInstances[0].stop).toHaveBeenCalledTimes(1);
    });

    test('after the final stop at quit, a late request does not reopen the store', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);

      await ctx.mod.stopIpfs({ final: true });
      const late = await request(ctx);

      expect(late.status).toBe(503);
      expect(await late.json()).toEqual({ code: 503, message: 'freedom-ipfs node is not running' });
      expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
      expect(ctx.serviceInstances).toHaveLength(1);
    });

    test('a request cancelled while it waited starts no cache-only node', async () => {
      const ctx = loadIpfsManagerModule();
      const aborted = new AbortController();
      aborted.abort();

      const response = await ctx.mod.serveNativeGatewayRequest({
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
        signal: aborted.signal,
      });

      expect(response.status).toBe(503);
      expect(ctx.serviceInstances).toHaveLength(0);
    });

    test('a request cancelled while queued behind another op starts no cache-only node', async () => {
      const ctx = loadIpfsManagerModule();
      const controller = new AbortController();
      // Held in the op queue behind a stop, then cancelled before its turn.
      const stopping = ctx.mod.stopIpfs();
      const pending = ctx.mod.serveNativeGatewayRequest({
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
        signal: controller.signal,
      });
      controller.abort();
      await stopping;

      expect((await pending).status).toBe(503);
      expect(ctx.serviceInstances).toHaveLength(0);
    });

    test('a private window gets nothing from the store: its backend is down while IPFS is off', async () => {
      const ctx = loadIpfsManagerModule();

      const backend = ctx.mod.ipfsBackend({ partition: 'private-1' });

      expect(backend.ref).toEqual({ ipfs: 'native', up: false });
      expect(backend.saved).toBeUndefined();
      await expect(backend.request({ path: '/ipfs/bafy' })).rejects.toThrow(
        'freedom-ipfs native node is not running'
      );
      expect(ctx.serviceInstances).toHaveLength(0);
    });

    test('a stop publishes that saved content is still served', async () => {
      const ctx = loadIpfsManagerModule();
      await ctx.mod.startIpfs();
      ctx.updateService.mockClear();

      await ctx.mod.stopIpfs();

      expect(ctx.clearService).toHaveBeenCalledWith('ipfs');
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', { cacheOnly: true });
    });

    test('a profile that never starts IPFS publishes it at launch too', async () => {
      const ctx = loadIpfsManagerModule();

      await ctx.mod.syncProfileMode();

      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', { cacheOnly: true });
      expect(ctx.serviceInstances).toHaveLength(0);
    });

    test('a start that fails stops saying so: nothing is served from the store in error', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartOk: false });
      await ctx.mod.syncProfileMode();

      await ctx.mod.startIpfs();

      expect(ctx.mod.getStatus().status).toBe('error');
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', { cacheOnly: false });
      expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
    });

    test.each([
      ['IPFS is disabled for the profile', { mode: 'disabled', backend: 'freedom-ipfs' }, {}],
      [
        'the profile uses an external gateway',
        { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
        {},
      ],
      ['the freedom-ipfsd binary is missing', null, { serviceAvailable: false }],
    ])('nothing is served from the store when %s', async (_label, ipfsConfig, options) => {
      const realFetch = global.fetch;
      // An external gateway that isn't there: nothing is served from it either.
      global.fetch = jest.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      });
      try {
        const ctx = loadIpfsManagerModule({
          ...options,
          activeProfile: ipfsConfig ? { metadata: { nodes: { ipfs: ipfsConfig } } } : null,
        });
        await ctx.mod.syncProfileMode();

        const response = await request(ctx);

        expect(response.status).toBe(503);
        expect(ctx.mod.ipfsBackend().saved).toBeUndefined();
        expect(ctx.serviceInstances).toHaveLength(0);
        expect(ctx.updateService).not.toHaveBeenCalledWith('ipfs', { cacheOnly: true });
      } finally {
        global.fetch = realFetch;
      }
    });

    test('a profile switched to disabled stops the cache-only node', async () => {
      const profile = { metadata: { nodes: { ipfs: { mode: 'managed' } } } };
      const ctx = loadIpfsManagerModule({ activeProfile: profile });
      await request(ctx);

      profile.metadata.nodes.ipfs = { mode: 'disabled', backend: 'freedom-ipfs' };
      await ctx.mod.syncProfileMode();

      expect(ctx.serviceInstances[0].stop).toHaveBeenCalledTimes(1);
      expect((await request(ctx)).status).toBe(503);
      expect(ctx.serviceInstances).toHaveLength(1);
    });

    test('a cache-only node that fails to start answers 503, says it was unavailable, and is not retried on every request', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartOk: false });

      const backend = ctx.mod.ipfsBackend();
      const first = await backend.request({ path: '/ipfs/bafy', method: 'GET' });
      const second = await request(ctx);

      expect(first.status).toBe(503);
      expect(await first.json()).toEqual({
        code: 503,
        message: 'freedom-ipfs node is not running',
      });
      expect(second.status).toBe(503);
      // For ipfs-protocol.js, which shows a page instead of the raw JSON: the
      // renderer let the load through, so its own "unavailable" page didn't.
      expect(backend.saved).toEqual({ path: '/ipfs/bafy', unavailable: true });
      expect(ctx.serviceInstances).toHaveLength(1);
      expect(ctx.serviceInstances[0].stop).toHaveBeenCalledTimes(1);
    });

    test('a request the cache-only node fails says it was unavailable; one cancelled does not', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);
      const [node] = ctx.serviceInstances;

      node.request.mockRejectedValueOnce(
        Object.assign(new Error('freedom-ipfs service exited'), { code: 'ipfs_unavailable' })
      );
      const failed = ctx.mod.ipfsBackend();
      await expect(failed.request({ path: '/ipfs/bafy' })).rejects.toThrow(
        'freedom-ipfs service exited'
      );
      expect(failed.saved.unavailable).toBe(true);

      node.request.mockRejectedValueOnce(
        Object.assign(new Error('freedom-ipfs native request aborted'), { code: 'cancelled' })
      );
      const cancelled = ctx.mod.ipfsBackend();
      await expect(cancelled.request({ path: '/ipfs/bafy' })).rejects.toThrow('aborted');
      expect(cancelled.saved.unavailable).toBe(false);
    });

    test('a cache-only node that fails later is dropped, and the next request starts a fresh one', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);
      const [failed] = ctx.serviceInstances;
      const now = performance.now();
      const clock = jest.spyOn(performance, 'now').mockReturnValue(now);

      try {
        failed.config.onFailure('freedom-ipfs service exited', failed);
        await flush();
        expect(failed.stop).toHaveBeenCalledTimes(1);
        expect((await request(ctx)).status).toBe(503);

        clock.mockReturnValue(now + 10_001);
        expect((await request(ctx)).status).toBe(200);
        expect(ctx.serviceInstances).toHaveLength(2);
        expect(ctx.serviceInstances[1].config).toEqual(CACHE_ONLY_CONFIG);
      } finally {
        clock.mockRestore();
      }
    });

    test('the retry back-off runs on a monotonic clock: a wall clock stepped back does not stretch it', async () => {
      const ctx = loadIpfsManagerModule();
      await request(ctx);
      const [failed] = ctx.serviceInstances;
      const mono = performance.now();
      const monoClock = jest.spyOn(performance, 'now').mockReturnValue(mono);
      const wall = Date.now();
      const wallClock = jest.spyOn(Date, 'now').mockReturnValue(wall);

      try {
        failed.config.onFailure('freedom-ipfs service exited', failed);
        await flush();

        // The wall clock steps back an hour; 10 s of real time pass.
        wallClock.mockReturnValue(wall - 3_600_000);
        monoClock.mockReturnValue(mono + 10_001);

        expect((await request(ctx)).status).toBe(200);
        expect(ctx.serviceInstances).toHaveLength(2);
      } finally {
        monoClock.mockRestore();
        wallClock.mockRestore();
      }
    });
  });

  test('reports native version and build metadata in diagnostics', async () => {
    const ctx = loadIpfsManagerModule({
      nativeVersion: '0.4.1',
      nativeBuildInfoJson: JSON.stringify({
        name: 'freedom-ipfs',
        version: '0.4.1',
        release_tag: 'v0.4.1',
        target: 'linux-x64',
      }),
    });

    await ctx.mod.startIpfs();

    expect(ctx.mod.getNativeDiagnostics()).toEqual({
      progress: '{"active":[],"events":[]}',
      nativeGatewayStats: '{"active_native_handles":2}',
      nativeVersion: '0.4.1',
      nativeBuildInfo: JSON.stringify({
        name: 'freedom-ipfs',
        version: '0.4.1',
        release_tag: 'v0.4.1',
        target: 'linux-x64',
      }),
      nativeServiceStats: '{"store":{"block_count":3},"budget":{}}',
    });
  });

  test('stops the native node and clears registry state', async () => {
    const ctx = loadIpfsManagerModule();

    await ctx.mod.startIpfs();
    await ctx.mod.stopIpfs();

    expect(ctx.serviceInstances[0].stop).toHaveBeenCalled();
    expect(ctx.clearService).toHaveBeenCalledWith('ipfs');
    expect(ctx.clearErrorState).toHaveBeenCalledWith('ipfs');
  });

  test('a start requested mid-stop queues behind the stop and resolves once running', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const ctx = loadIpfsManagerModule();
    ctx.mod.registerIpfsIpc();

    // Bring the node up.
    await ctx.ipcMain.invoke(IPC.IPFS_START);
    expect(ctx.serviceInstances).toHaveLength(1);

    // Make the stop hang so a start can be requested while the node is STOPPING.
    let releaseStop;
    ctx.serviceInstances[0].stop.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseStop = resolve;
        })
    );

    const stopResult = ctx.ipcMain.invoke(IPC.IPFS_STOP);
    await flush();

    // Mid-stop the user flips back on. The start must queue behind the in-flight
    // stop rather than be dropped or run concurrently.
    const startResult = ctx.ipcMain.invoke(IPC.IPFS_START);
    await flush();

    // Still stopping: the queued start hasn't spun up a new node yet, and the
    // reported status is the live transitional state.
    expect(ctx.serviceInstances).toHaveLength(1);
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'stopping',
    });

    // Let the stop finish; the queued start then runs to completion.
    releaseStop();

    // The stop IPC settles to 'stopped', and crucially the start IPC resolves
    // only once the node is actually back up — not with the transient 'stopping'.
    expect((await stopResult).status).toBe('stopped');
    expect((await startResult).status).toBe('running');
    expect(ctx.serviceInstances).toHaveLength(2);
  });

  test('a native start that resolves false lands in ERROR, not RUNNING', async () => {
    const ctx = loadIpfsManagerModule({ serviceStartOk: false });
    ctx.mod.registerIpfsIpc();

    const result = await ctx.ipcMain.invoke(IPC.IPFS_START);

    expect(result).toEqual({ status: 'error', error: 'Failed to start freedom-ipfs native node' });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node failed to start');
    expect(ctx.updateService).not.toHaveBeenCalledWith(
      'ipfs',
      expect.objectContaining({ mode: 'bundled' })
    );
  });

  test('a native start that rejects lands in ERROR with its message', async () => {
    const ctx = loadIpfsManagerModule({ startError: new Error('cache database is locked') });
    ctx.mod.registerIpfsIpc();

    const result = await ctx.ipcMain.invoke(IPC.IPFS_START);

    expect(result).toEqual({ status: 'error', error: 'cache database is locked' });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node failed to start');
  });

  // The service node's start waits on its instance's first stats reply
  // (freedom-core design 0007, "Startup and shutdown"): quit or a toggle-off
  // mid-start takes the node over at once. A start that still resolves true
  // after the takeover publishes nothing.
  test('a stop requested while the start is still pending takes that node over', async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    let finishStart;
    const ctx = loadIpfsManagerModule({
      startImpl: () =>
        new Promise((resolve) => {
          finishStart = resolve;
        }),
    });
    ctx.mod.registerIpfsIpc();

    const startResult = ctx.ipcMain.invoke(IPC.IPFS_START);
    await flush();
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'starting',
    });

    const stopResult = ctx.ipcMain.invoke(IPC.IPFS_STOP);
    await flush();
    expect(ctx.serviceInstances[0].stop).toHaveBeenCalledTimes(1);

    finishStart(true);
    await startResult;
    expect((await stopResult).status).toBe('stopped');
    expect(ctx.serviceInstances[0].stop).toHaveBeenCalledTimes(1);
    // The start published nothing: no node is serving, and RUNNING never
    // came. IPFS is off, so what is saved is served (#30), by no node yet.
    expect(ctx.mod.checkHealth()).toBe(false);
    expect(ctx.mod.ipfsBackend().saved).toEqual({ path: null, unavailable: false });
    expect(ctx.serviceInstances).toHaveLength(1);
    expect(ctx.setStatusMessage).not.toHaveBeenCalledWith('ipfs', 'Node: freedom-ipfs 0.4.6');
  });

  test("a start after a node's failure waits for that node's stop", async () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    let finishCleanup;
    const ctx = loadIpfsManagerModule();
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    const failed = ctx.serviceInstances[0];
    failed.stop.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishCleanup = resolve;
        })
    );

    failed.config.onFailure('freedom-ipfs service exited', failed);
    const restart = ctx.mod.startIpfs();
    await flush();
    // Its process may still hold the data directory's lock: no new node
    // takes it yet.
    expect(ctx.serviceInstances).toHaveLength(1);

    finishCleanup();
    await restart;
    expect(ctx.serviceInstances).toHaveLength(2);
    expect(ctx.serviceInstances[1].start).toHaveBeenCalled();
  });

  test('moves to error and cleans up when the native node reports failure', async () => {
    const window = createWindowMock();
    const ctx = loadIpfsManagerModule({ windows: [window] });

    await ctx.mod.startIpfs();
    ctx.serviceInstances[0].config.onFailure(
      'freedom-ipfs service exited',
      ctx.serviceInstances[0]
    );
    await Promise.resolve();

    expect(ctx.serviceInstances[0].stop).toHaveBeenCalled();
    expect(ctx.clearService).toHaveBeenCalledWith('ipfs');
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node unavailable');
    expect(ctx.setErrorState).toHaveBeenCalledWith(
      'ipfs',
      'Node unavailable. Restart IPFS from the nodes menu.'
    );
    expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.IPFS_STATUS_UPDATE, {
      status: 'error',
      error: 'freedom-ipfs service exited',
    });

    const response = await serve(ctx.mod, {
      path: '/ipfs/bafy',
      method: 'GET',
      headers: new Headers(),
    });
    expect(response.status).toBe(503);
  });

  test("the health check is the service node's own verdict", async () => {
    const unhealthy = loadIpfsManagerModule({ isHealthy: false });
    await unhealthy.mod.startIpfs();
    expect(unhealthy.mod.checkHealth()).toBe(false);
    expect(unhealthy.mod.ipfsBackend().ref).toEqual({ ipfs: 'native', up: false });

    const healthy = loadIpfsManagerModule();
    await healthy.mod.startIpfs();
    expect(healthy.mod.checkHealth()).toBe(true);
  });

  test('fails startup when the freedom-ipfsd binary is missing', async () => {
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
    });

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(0);
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Native node unavailable');
    await expect(
      serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      })
    ).resolves.toMatchObject({ status: 503 });
  });

  test('starts in external mode and proxies gateway requests even when the freedom-ipfsd binary is missing', async () => {
    const window = createWindowMock();
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      const ctx = loadIpfsManagerModule({
        windows: [window],
        // The bundled node cannot run: external mode must work regardless.
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();

      expect(ctx.serviceInstances).toHaveLength(0);
      // A running external node is the one case where `gateway` is published:
      // it means "ipfs:// is being served here right now".
      expect(ctx.updateService).toHaveBeenCalledWith('ipfs', {
        api: null,
        gateway: 'http://127.0.0.1:8080',
        externalGateway: 'http://127.0.0.1:8080',
        mode: 'external',
        backend: 'external-gateway',
        cacheOnly: false,
      });
      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node: 127.0.0.1:8080');
      expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.IPFS_STATUS_UPDATE, {
        status: 'running',
        error: null,
      });

      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('external-body');
      expect(global.fetch).toHaveBeenCalledWith(
        'http://127.0.0.1:8080/ipfs/bafy',
        expect.objectContaining({ method: 'GET', redirect: 'manual' })
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  // freedom-core design 0007, "Main's side": every backend carries a lease,
  // idempotent. The profile's node's holds nothing, and so does the external
  // gateway's, which serves a private partition as it serves the profile.
  test("the profile node's and the external gateway's backends carry a lease that holds nothing", async () => {
    const bundled = loadIpfsManagerModule();
    await bundled.mod.startIpfs();
    const native = bundled.mod.ipfsBackend();
    expect(native.ref).toEqual({ ipfs: 'native', up: true });
    native.release();
    native.release();
    await native.request({ path: '/ipfs/bafy', method: 'GET', headers: new Headers() });
    expect(bundled.serviceInstances[0].request).toHaveBeenCalledTimes(1);

    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      const external = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: { ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' } },
          },
        },
      });
      await external.mod.startIpfs();
      const gateway = external.mod.ipfsBackend({ partition: 'private-lease' });
      expect(gateway.ref).toEqual({ ipfs: 'gateway', up: true });
      gateway.release();
      gateway.release();
      const res = await gateway.request({
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
      expect(await res.text()).toBe('external-body');
    } finally {
      global.fetch = realFetch;
    }
  });

  test('external mode reports the gateway unreachable when the probe fails', async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => new Response('bad gateway', { status: 502 }));
    try {
      const ctx = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      ctx.mod.registerIpfsIpc();

      await ctx.mod.startIpfs();

      expect(ctx.serviceInstances).toHaveLength(0);
      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node unreachable');
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
      });
    } finally {
      global.fetch = realFetch;
    }
  });

  // A stock Kubo subdomain-redirects `localhost` (301 to `<cid>.ipfs.localhost`)
  // and the probe never follows a redirect, so a perfectly healthy default Kubo
  // typed in as `localhost:8080` reads unreachable. The same node answers
  // path-style on `127.0.0.1` — say so instead of leaving the user guessing.
  test('an unreachable localhost gateway points at 127.0.0.1 in its status', async () => {
    const realFetch = global.fetch;
    // What Kubo actually answers on `Host: localhost:<port>`.
    global.fetch = jest.fn(
      async () =>
        new Response(null, {
          status: 301,
          headers: { location: 'http://bafkqaaa.ipfs.localhost:8080/' },
        })
    );
    try {
      const ctx = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://localhost:8080' },
            },
          },
        },
      });
      ctx.mod.registerIpfsIpc();

      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenCalledWith(
        'ipfs',
        'External node unreachable — for Kubo, use 127.0.0.1 instead of localhost'
      );
      // The retry notice overlays that status message in the UI, so it has to
      // carry the hint too — otherwise arming the retry (R2-F1) would hide the
      // one line that names the cause.
      expect(ctx.setErrorState).toHaveBeenCalledWith(
        'ipfs',
        'External node unreachable — for Kubo, use 127.0.0.1 instead of localhost. Retrying…'
      );
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
        error:
          'External IPFS gateway is unreachable — for Kubo, use 127.0.0.1 instead of localhost',
      });
    } finally {
      global.fetch = realFetch;
    }
  });

  test('a non-localhost gateway keeps the plain unreachable status', async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => new Response('bad gateway', { status: 502 }));
    try {
      const ctx = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'https://gw.example.test' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'External node unreachable');
    } finally {
      global.fetch = realFetch;
    }
  });

  // R3-F2: losing the route mid-session reads exactly like never having had it
  // (Tor toggled off, every probe refused by the transport), so the soft health
  // check's notice has to name the cause the same way the failed-start branch
  // does — otherwise the nodes menu shows a bare "unreachable" for the same
  // condition it explains at launch.
  test('a serving gateway that goes unreachable keeps the endpoint hint', async () => {
    jest.useFakeTimers();
    const realFetch = global.fetch;
    const gateway = 'http://freedomgatewayprobe.onion:8080';
    try {
      global.fetch = mockGatewayFetch();
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
        },
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'running',
      });

      // Tor stops: the route is gone and the gateway stops answering.
      global.fetch = jest.fn(async () => {
        throw new Error('.onion gateway is not routed through a proxy');
      });
      jest.advanceTimersByTime(5000);
      for (let i = 0; i < 50; i += 1) await Promise.resolve();

      expect(ctx.setErrorState).toHaveBeenLastCalledWith(
        'ipfs',
        'External node unreachable — .onion gateways need Tor running. Retrying…'
      );
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
        error: 'External IPFS gateway is unreachable — .onion gateways need Tor running',
      });
    } finally {
      global.fetch = realFetch;
      jest.useRealTimers();
    }
  });

  // The user configures a gateway, never an RPC API. `:5001` on a remote or LAN
  // host is somebody else's port (and Kubo's own :5001 is its admin RPC), so
  // version detection is loopback-only.
  test('never probes the RPC API port of a non-loopback gateway', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'https://gw.example.test' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining(':5001'),
        expect.anything()
      );
      // The endpoint is still shown as the gateway's identity.
      expect(ctx.mod.getNativeDiagnostics()).toMatchObject({
        externalGateway: 'https://gw.example.test',
        externalVersion: null,
      });
    } finally {
      global.fetch = realFetch;
    }
  });

  // R1-F2/R2-F1: the external probe can hang for its full 2s timeout, during
  // which the user can restart the node onto the native backend. A verdict about
  // an endpoint that is no longer being served must not be applied — a stale
  // `false` would set an ERROR the native health path never clears, 503-ing
  // every ipfs:// load against a healthy native node.
  test('a stale external health probe cannot wedge a node that switched to native', async () => {
    jest.useFakeTimers();
    const realFetch = global.fetch;
    let releaseProbe = null;
    const activeProfile = {
      metadata: {
        nodes: { ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' } },
      },
    };
    try {
      global.fetch = mockGatewayFetch();
      const ctx = loadIpfsManagerModule({ activeProfile });
      ctx.mod.registerIpfsIpc();

      await ctx.mod.startIpfs();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'running',
      });

      // The gateway stops answering: the next health probe hangs rather than
      // refusing (LAN gateway down, firewall drop).
      global.fetch = jest.fn(
        () =>
          new Promise((resolve) => {
            releaseProbe = resolve;
          })
      );
      jest.advanceTimersByTime(5000);
      await Promise.resolve();
      expect(releaseProbe).toBeInstanceOf(Function);

      // Meanwhile the user switches the profile to managed and restarts IPFS.
      activeProfile.metadata.nodes.ipfs = { mode: 'bundled' };
      await ctx.mod.stopIpfs();
      await ctx.mod.startIpfs();
      expect(ctx.serviceInstances).toHaveLength(1);

      // Only now does the stale probe settle, with an unhealthy verdict.
      releaseProbe(new Response('bad gateway', { status: 502 }));
      // Drain far past the probe's own read/settle chain, so a missing guard
      // wedges the state *before* the assertions rather than between them.
      for (let i = 0; i < 50; i += 1) {
        await Promise.resolve();
      }

      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'running',
        error: null,
      });
      expect(ctx.setErrorState).not.toHaveBeenCalled();
      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('service-body');
    } finally {
      global.fetch = realFetch;
      jest.useRealTimers();
    }
  });

  test('stopping an external node keeps external mode in the registry so it can be re-enabled', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      const ctx = loadIpfsManagerModule({
        // The freedom-ipfsd binary missing: the only way back on is that the registry still
        // advertises external mode after a stop.
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();
      ctx.updateService.mockClear();
      ctx.clearService.mockClear();
      await ctx.mod.stopIpfs();

      // On stop the registry is NOT cleared to 'none'. It keeps external mode +
      // the configured endpoint so the renderer can offer to switch it back on.
      // `gateway` (the "serving here right now" field ens-prefetch and
      // state.ipfsBase act on) is dropped: IPFS off means no gateway traffic.
      expect(ctx.clearService).not.toHaveBeenCalled();
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
        api: null,
        gateway: null,
        externalGateway: 'http://127.0.0.1:8080',
        mode: 'external',
        backend: 'external-gateway',
        cacheOnly: false,
      });
      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'External node stopped');
    } finally {
      global.fetch = realFetch;
    }
  });

  test('external mode without a gateway URL is reported as not configured', async () => {
    const ctx = loadIpfsManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            ipfs: { mode: 'external' },
          },
        },
      },
    });

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(0);
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node not configured');
    // The endpoint this state can inherit a "…unreachable. Retrying…" error
    // from is gone, so nothing may be left overlaying the new status.
    expect(ctx.clearErrorState).toHaveBeenCalledWith('ipfs');
    expect(ctx.setErrorState).not.toHaveBeenCalled();
  });

  // #350: the registry mode is what tells the renderer the backend is one
  // Freedom can control without the bundled node's binary. A start that never reached a
  // running node still has to publish it, or the nodes-menu toggle stays
  // disabled and the user can never retry without relaunching the app.
  test('a failed external start still publishes external mode so the user can retry', async () => {
    const realFetch = global.fetch;
    let gatewayUp = false;
    global.fetch = jest.fn(async (url, init) => {
      if (!gatewayUp) return new Response('bad gateway', { status: 502 });
      return mockGatewayFetch()(url, init);
    });
    try {
      const ctx = loadIpfsManagerModule({
        // The freedom-ipfsd binary missing: external mode is the only backend available.
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node unreachable');
      // Mode yes (the toggle needs it), serving endpoint no (nothing is served).
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
        api: null,
        gateway: null,
        externalGateway: 'http://127.0.0.1:8080',
        mode: 'external',
        backend: 'external-gateway',
        cacheOnly: false,
      });

      // The user starts their gateway and hits the toggle again — no relaunch.
      gatewayUp = true;
      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
        'ipfs',
        'External node: 127.0.0.1:8080'
      );
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
        api: null,
        gateway: 'http://127.0.0.1:8080',
        externalGateway: 'http://127.0.0.1:8080',
        mode: 'external',
        backend: 'external-gateway',
        cacheOnly: false,
      });
    } finally {
      global.fetch = realFetch;
    }
  });

  test('an unconfigured external gateway still publishes external mode', async () => {
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile: {
        metadata: {
          nodes: {
            ipfs: { mode: 'external' },
          },
        },
      },
    });

    await ctx.mod.startIpfs();

    expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
      api: null,
      gateway: null,
      externalGateway: null,
      mode: 'external',
      backend: 'external-gateway',
      cacheOnly: false,
    });
  });

  test('syncProfileMode publishes a newly configured external mode without a relaunch', async () => {
    const activeProfile = {
      metadata: { nodes: { ipfs: { mode: 'bundled', externalGateway: null } } },
    };
    const ctx = loadIpfsManagerModule({ serviceAvailable: false, activeProfile });

    // Launch: freedom-ipfsd is missing, so the registry says nothing usable.
    await ctx.mod.startIpfs();
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Native node unavailable');
    expect(ctx.updateService).not.toHaveBeenCalled();

    // The user switches the profile to an external gateway in Settings.
    activeProfile.metadata.nodes.ipfs = {
      mode: 'external',
      externalGateway: 'http://127.0.0.1:8080',
    };
    await ctx.mod.syncProfileMode();

    expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
      api: null,
      // Configured but never started: no serving endpoint yet.
      gateway: null,
      externalGateway: 'http://127.0.0.1:8080',
      mode: 'external',
      backend: 'external-gateway',
      cacheOnly: false,
    });
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'External node stopped');
    // The failure recorded against the old config no longer describes this one.
    expect(ctx.clearErrorState).toHaveBeenCalledWith('ipfs');

    // And the toggle's start now reaches the configured gateway.
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      await ctx.mod.startIpfs();
      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
        'ipfs',
        'External node: 127.0.0.1:8080'
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  test('syncProfileMode publishes disabled mode and stops a running node', async () => {
    const activeProfile = { metadata: { nodes: { ipfs: { mode: 'bundled' } } } };
    const ctx = loadIpfsManagerModule({ activeProfile });

    await ctx.mod.startIpfs();
    expect(ctx.serviceInstances).toHaveLength(1);

    activeProfile.metadata.nodes.ipfs = { mode: 'disabled' };
    await ctx.mod.syncProfileMode();

    expect(ctx.serviceInstances[0].stop).toHaveBeenCalled();
    expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
      api: null,
      gateway: null,
      mode: 'disabled',
      backend: 'freedom-ipfs',
    });
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Node disabled for this profile');
  });

  test('syncProfileMode leaves a running node on the backend it actually started with', async () => {
    const activeProfile = { metadata: { nodes: { ipfs: { mode: 'bundled' } } } };
    const ctx = loadIpfsManagerModule({ activeProfile });

    await ctx.mod.startIpfs();
    ctx.updateService.mockClear();
    ctx.setStatusMessage.mockClear();

    // Settings' own save hint says a mode change needs a node restart, so the
    // live bundled node must keep serving — and the registry must keep
    // describing it — until the user restarts it.
    activeProfile.metadata.nodes.ipfs = {
      mode: 'external',
      externalGateway: 'http://127.0.0.1:8080',
    };
    await ctx.mod.syncProfileMode();

    expect(ctx.serviceInstances[0].stop).not.toHaveBeenCalled();
    expect(ctx.updateService).not.toHaveBeenCalled();
    expect(ctx.setStatusMessage).not.toHaveBeenCalled();
  });

  // R4-F2: the external health check is deliberately *soft* — it keeps probing
  // an unreachable gateway so the node can recover on its own. That means a
  // node left in ERROR still has a live 5s interval armed against the endpoint
  // the profile no longer names, so every non-running sync path has to tear it
  // down or Freedom keeps GETting the old gateway forever while the UI says
  // stopped (and a late healthy probe could flip it back to RUNNING).
  describe('leaving external mode stops probing the old gateway', () => {
    const drainMicrotasks = async () => {
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    };

    const probeCallsTo = (fetchMock, gateway) =>
      fetchMock.mock.calls.filter((call) => String(call[0]) === `${gateway}${GATEWAY_PROBE_PATH}`)
        .length;

    // Start external, then knock the gateway over so the node sits in the soft
    // ERROR state with its health check still running.
    const startThenFailExternal = async (activeProfile) => {
      const gateway = activeProfile.metadata.nodes.ipfs.externalGateway;
      global.fetch = mockGatewayFetch();
      const ctx = loadIpfsManagerModule({ serviceAvailable: false, activeProfile });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();

      global.fetch = jest.fn(async () => new Response('bad gateway', { status: 502 }));
      jest.advanceTimersByTime(5000);
      await drainMicrotasks();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
      });
      // The soft check is provably still armed against the old endpoint.
      expect(probeCallsTo(global.fetch, gateway)).toBe(1);
      return ctx;
    };

    test.each([
      ['managed', { mode: 'bundled' }],
      ['disabled', { mode: 'disabled' }],
      ['another external endpoint', { mode: 'external', externalGateway: 'http://127.0.0.1:9090' }],
    ])('sync to %s stops the probe against the old gateway', async (_label, nextConfig) => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const gateway = 'http://127.0.0.1:8080';
      const activeProfile = {
        metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
      };
      try {
        const ctx = await startThenFailExternal(activeProfile);

        // The user changes the node config in Settings.
        activeProfile.metadata.nodes.ipfs = nextConfig;
        await ctx.mod.syncProfileMode();
        global.fetch.mockClear();

        // Three full health-check intervals later, nothing has been sent to the
        // endpoint the profile no longer names.
        jest.advanceTimersByTime(15000);
        await drainMicrotasks();

        expect(probeCallsTo(global.fetch, gateway)).toBe(0);
        expect(global.fetch).not.toHaveBeenCalled();
        // The interval itself is disarmed, not merely quiet: the disabled path
        // would stop dialling anyway (the callback's external branch is gated on
        // the mode), so without this a revert of `stopHealthCheck()` there would
        // leave a live 5s timer for the rest of the session and still pass.
        expect(jest.getTimerCount()).toBe(0);
        // And the stale endpoint is gone from the diagnostics with it.
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBeUndefined();
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // R1-F1, the complement: Settings saves node config unconditionally, so a
    // user troubleshooting a downed gateway can land in doSyncIpfsProfileMode
    // with *nothing* changed. The probe is then still armed for the endpoint the
    // profile names, and tearing it down there would settle the node to STOPPED
    // with nothing left to notice the gateway coming back.
    test('a no-change save keeps the soft retry armed and still auto-recovers', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const gateway = 'http://127.0.0.1:8080';
      const activeProfile = {
        metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
      };
      try {
        const ctx = await startThenFailExternal(activeProfile);

        // Settings > Nodes > IPFS, Save, with the same external endpoint —
        // spelled the way the user typed it rather than the normalized form the
        // manager dialled, because that round-trips through Settings too.
        activeProfile.metadata.nodes.ipfs = { mode: 'external', externalGateway: '127.0.0.1:8080' };
        await ctx.mod.syncProfileMode();

        // Still in soft ERROR, still external, still describing the endpoint.
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
        });
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBe(gateway);

        // The gateway comes back, and the still-armed probe finds it.
        global.fetch = mockGatewayFetch();
        jest.advanceTimersByTime(5000);
        await drainMicrotasks();

        expect(probeCallsTo(global.fetch, gateway)).toBe(1);
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'running',
        });
        expect(ctx.clearErrorState).toHaveBeenLastCalledWith('ipfs');
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // R3-F3: the not-configured branch is an external teardown too. Today every
    // route to it runs a sync first, which tears the old probe down; this drives
    // doStartIpfs straight from an armed-external state so the branch has to
    // enforce its own state rather than inherit one.
    test('starting into a not-configured external profile drops the armed probe', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const gateway = 'http://127.0.0.1:8080';
      const activeProfile = {
        metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
      };
      try {
        const ctx = await startThenFailExternal(activeProfile);

        // The endpoint is cleared out of the profile, and the node is started
        // again with no sync in between.
        activeProfile.metadata.nodes.ipfs = { mode: 'external' };
        await ctx.mod.startIpfs();
        global.fetch.mockClear();

        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node not configured'
        );
        // Nothing is left probing the endpoint the profile no longer names — so
        // the health check's recovery branch cannot resurrect it either.
        jest.advanceTimersByTime(15000);
        await drainMicrotasks();
        expect(probeCallsTo(global.fetch, gateway)).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
        // And the endpoint is gone from the diagnostics: an unconfigured
        // standby is not on the external backend as far as they are concerned
        // (#356 keeps `currentMode`/`externalGatewayUrl` meaning "serving right
        // now"), so they describe no external node at all rather than a null one.
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBeUndefined();
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });
  });

  // #356: the sibling of the state above, reached the other way round. A
  // gateway that is already down when Freedom starts never reaches RUNNING, so
  // before this it armed no probe at all: "start Freedom before Kubo" stayed
  // unreachable until the user toggled the node by hand. The failed start now
  // enters an explicit standby state — external mode configured, the endpoint
  // recorded, the same 5s probe armed, and nothing served — which recovers on
  // its own and survives a no-change Settings save.
  describe('an external gateway that is down at launch', () => {
    const GATEWAY = 'http://127.0.0.1:8080';

    const drainMicrotasks = async () => {
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    };

    const probeCallsTo = (fetchMock, gateway) =>
      fetchMock.mock.calls.filter((call) => String(call[0]) === `${gateway}${GATEWAY_PROBE_PATH}`)
        .length;

    const externalProfile = (ipfs) => ({ metadata: { nodes: { ipfs } } });

    // Launch with the gateway refusing the probe: the manager settles into
    // standby (ERROR + the configured endpoint, nothing serving).
    const startWithGatewayDown = async (activeProfile) => {
      global.fetch = jest.fn(async () => new Response('bad gateway', { status: 502 }));
      const ctx = loadIpfsManagerModule({ serviceAvailable: false, activeProfile });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
      });
      return ctx;
    };

    test('recovers within one probe interval once the gateway answers', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      try {
        const ctx = await startWithGatewayDown(
          externalProfile({ mode: 'external', externalGateway: GATEWAY })
        );

        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'External node unreachable');
        // Standby is not a serving node. The registry carries the configured
        // endpoint only (no `gateway`), `ipfs://` still 503s, and the
        // diagnostics describe no external node at all.
        expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
          api: null,
          gateway: null,
          externalGateway: GATEWAY,
          mode: 'external',
          backend: 'external-gateway',
          cacheOnly: false,
        });
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBeUndefined();
        const beforeRecovery = await serve(ctx.mod, {
          path: '/ipfs/bafy',
          method: 'GET',
          headers: new Headers(),
        });
        expect(beforeRecovery.status).toBe(503);
        // The retry is armed — the whole point of the state. Before #356 the
        // failed start returned with no timer and this was 0.
        expect(jest.getTimerCount()).toBe(1);

        // The user starts their Kubo.
        global.fetch = mockGatewayFetch();
        jest.advanceTimersByTime(5000);
        await drainMicrotasks();

        expect(probeCallsTo(global.fetch, GATEWAY)).toBe(1);
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'running',
          error: null,
        });
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node: 127.0.0.1:8080'
        );
        // Fully activated, not just a status flip: the serving endpoint is
        // published and real gateway requests are proxied to it.
        expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
          api: null,
          gateway: GATEWAY,
          externalGateway: GATEWAY,
          mode: 'external',
          backend: 'external-gateway',
          cacheOnly: false,
        });
        const served = await serve(ctx.mod, {
          path: '/ipfs/bafy',
          method: 'GET',
          headers: new Headers(),
        });
        expect(served.status).toBe(200);
        expect(await served.text()).toBe('external-body');
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBe(GATEWAY);
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // The R1-F1 rule, extended to the state a *failed* start leaves behind: the
    // Settings save is unconditional, so the user troubleshooting the downed
    // gateway who clicks Save without editing must keep the diagnosis that told
    // them what to fix — including the localhost hint only the start path emits.
    test('a no-change save keeps the ERROR and the localhost hint, and still recovers', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const gateway = 'http://localhost:8080';
      const unreachable =
        'External IPFS gateway is unreachable — for Kubo, use 127.0.0.1 instead of localhost';
      const activeProfile = externalProfile({ mode: 'external', externalGateway: gateway });
      try {
        const ctx = await startWithGatewayDown(activeProfile);

        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: unreachable,
        });
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node unreachable — for Kubo, use 127.0.0.1 instead of localhost'
        );
        ctx.setStatusMessage.mockClear();

        // Settings > Nodes > IPFS, Save, nothing edited — spelled the way the
        // user typed it rather than the normalized form the start dialled,
        // because that round-trips through Settings too.
        activeProfile.metadata.nodes.ipfs = { mode: 'external', externalGateway: 'localhost:8080' };
        await ctx.mod.syncProfileMode();

        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: unreachable,
        });
        expect(ctx.setStatusMessage).not.toHaveBeenCalled();
        expect(ctx.clearErrorState).not.toHaveBeenCalled();
        // And the retry the save must not disarm is provably still armed.
        expect(jest.getTimerCount()).toBe(1);

        global.fetch = mockGatewayFetch();
        jest.advanceTimersByTime(5000);
        await drainMicrotasks();

        expect(probeCallsTo(global.fetch, gateway)).toBe(1);
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'running',
        });
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node: localhost:8080'
        );
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // The other failure path of startExternalIpfs: external mode with no
    // endpoint at all. Same rule (a no-change save keeps the diagnosis), no
    // retry — there is nothing to dial until the config itself changes, which
    // arrives as a *changed* save.
    test('an unconfigured endpoint keeps its diagnosis across a no-change save and arms no probe', async () => {
      jest.useFakeTimers();
      const activeProfile = externalProfile({ mode: 'external' });
      try {
        const ctx = loadIpfsManagerModule({ serviceAvailable: false, activeProfile });
        ctx.mod.registerIpfsIpc();
        await ctx.mod.startIpfs();

        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node not configured'
        );
        expect(jest.getTimerCount()).toBe(0);
        ctx.setStatusMessage.mockClear();

        await ctx.mod.syncProfileMode();

        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: 'External IPFS gateway is not configured',
        });
        expect(ctx.setStatusMessage).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    // R4-F2's rule applied to the new state: the standby retry must not outlive
    // the config it was armed for either.
    test.each([
      ['managed', { mode: 'bundled' }],
      ['disabled', { mode: 'disabled' }],
      ['another external endpoint', { mode: 'external', externalGateway: 'http://127.0.0.1:9090' }],
    ])('sync to %s stops the standby probe against the old gateway', async (_label, nextConfig) => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const activeProfile = externalProfile({ mode: 'external', externalGateway: GATEWAY });
      try {
        const ctx = await startWithGatewayDown(activeProfile);
        expect(jest.getTimerCount()).toBe(1);

        activeProfile.metadata.nodes.ipfs = nextConfig;
        await ctx.mod.syncProfileMode();
        global.fetch.mockClear();

        jest.advanceTimersByTime(15000);
        await drainMicrotasks();

        expect(probeCallsTo(global.fetch, GATEWAY)).toBe(0);
        expect(global.fetch).not.toHaveBeenCalled();
        // Disarmed, not merely quiet.
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // The R2-F1 stale-probe guard, on the standby side: a probe held in flight
    // across a stop must not promote a node the user has switched off.
    test('a stale healthy probe cannot bring a stopped standby node back up', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const activeProfile = externalProfile({ mode: 'external', externalGateway: GATEWAY });
      try {
        const ctx = await startWithGatewayDown(activeProfile);

        // The next retry hangs rather than refusing (gateway host firewalled).
        let releaseProbe = null;
        global.fetch = jest.fn(
          () =>
            new Promise((resolve) => {
              releaseProbe = resolve;
            })
        );
        jest.advanceTimersByTime(5000);
        await Promise.resolve();
        expect(releaseProbe).toBeInstanceOf(Function);

        // The user gives up and switches the node off.
        await ctx.mod.stopIpfs();
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'stopped',
        });

        // Only now does the stale probe settle — as a healthy gateway.
        releaseProbe(gatewayProbeResponse());
        await drainMicrotasks();

        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'stopped',
        });
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'External node stopped');
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });

    // R1-M1: the same guard one step further, and the case only the generation
    // counter covers. The user does not just switch the node off, they toggle it
    // straight back on against the *same* endpoint while it is still down. The
    // endpoint comparison and the serving-ness comparison both match the state
    // the stale probe was issued against, so without the generation counter a
    // verdict about the previous standby activates a gateway that is refusing
    // connections — and the next interval demotes it to the generic soft-ERROR,
    // losing the start path's diagnosis (localhost hint included).
    test('a stale healthy probe cannot activate a restarted standby on the same endpoint', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      const activeProfile = externalProfile({ mode: 'external', externalGateway: GATEWAY });
      try {
        const ctx = await startWithGatewayDown(activeProfile);

        // The next retry hangs rather than refusing (gateway host firewalled).
        // Everything dialled after it still refuses — the gateway is still down.
        let releaseProbe = null;
        global.fetch = jest.fn(() => {
          if (!releaseProbe) {
            return new Promise((resolve) => {
              releaseProbe = resolve;
            });
          }
          return Promise.resolve(new Response('bad gateway', { status: 502 }));
        });
        jest.advanceTimersByTime(5000);
        await Promise.resolve();
        expect(releaseProbe).toBeInstanceOf(Function);

        // The user toggles the node off and straight back on, same endpoint.
        await ctx.mod.stopIpfs();
        await ctx.mod.startIpfs();
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: 'External IPFS gateway is unreachable',
        });

        // Only now does the probe from the *previous* standby settle — healthy.
        releaseProbe(gatewayProbeResponse());
        await drainMicrotasks();

        // Still standby: nothing is served, and the new start's diagnosis stands.
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: 'External IPFS gateway is unreachable',
        });
        expect(ctx.mod.getNativeDiagnostics().externalGateway).toBeUndefined();
        const served = await serve(ctx.mod, {
          path: '/ipfs/bafy',
          method: 'GET',
          headers: new Headers(),
        });
        expect(served.status).toBe(503);

        // And the restarted standby's own retry still brings it up, so the guard
        // drops the stale verdict rather than the state's ability to recover.
        global.fetch = mockGatewayFetch();
        jest.advanceTimersByTime(5000);
        await drainMicrotasks();
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'running',
        });
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });
  });

  test('external mode reports gateway telemetry (bytes streamed + active handles) via diagnostics', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      await ctx.mod.startIpfs();

      // External-shaped stats, zeroed before any request is served.
      expect(JSON.parse(ctx.mod.getNativeDiagnostics().nativeGatewayStats)).toEqual({
        active_native_handles: 0,
        bytes_read: 0,
      });

      const res = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
      // Draining the response is what advances the byte tally (counted as bytes
      // stream through, like the native drain loop) and releases the handle.
      expect(await res.text()).toBe('external-body');

      const stats = JSON.parse(ctx.mod.getNativeDiagnostics().nativeGatewayStats);
      expect(stats.bytes_read).toBe(Buffer.byteLength('external-body'));
      expect(stats.active_native_handles).toBe(0);
    } finally {
      global.fetch = realFetch;
    }
  });

  test('external mode detects the Kubo version from the RPC API and reports it as identity', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch(async (url) => {
      if (String(url).includes('/api/v0/version')) {
        return new Response(JSON.stringify({ Version: '0.30.0' }), { status: 200 });
      }
      return new Response('external-body', { status: 200 });
    });
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      await ctx.mod.startIpfs();
      // The version detection is fire-and-forget; let its microtasks settle.
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      const diag = ctx.mod.getNativeDiagnostics();
      expect(diag.externalGateway).toBe('http://127.0.0.1:8080');
      expect(diag.externalVersion).toBe('Kubo 0.30.0');
      // The version probe targets the RPC API port (:5001)
      expect(global.fetch).toHaveBeenCalledWith(
        'http://127.0.0.1:5001/api/v0/version',
        expect.objectContaining({ method: 'POST' })
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  // R2-M1 on #462: a non-ok version answer's body is never read, so it has to
  // be cancelled — otherwise the gateway transport's request stays open,
  // paused behind a stream nobody pulls.
  test('a non-ok version answer has its unread body cancelled', async () => {
    const realFetch = global.fetch;
    const cancel = jest.fn();
    global.fetch = mockGatewayFetch(async (url) => {
      if (String(url).includes('/api/v0/version')) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('first chunk'));
            // …and never closed: only a cancel ends it.
          },
          cancel,
        });
        return new Response(body, { status: 500 });
      }
      return new Response('external-body', { status: 200 });
    });
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: { ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' } },
          },
        },
      });
      await ctx.mod.startIpfs();
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(ctx.mod.getNativeDiagnostics().externalVersion).toBeNull();
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = realFetch;
    }
  });

  // R1-M2: the activation guard's own stale-landing case, the sibling of the
  // health probe's. A stop and a restart onto the same endpoint leaves mode and
  // endpoint identical, so only the generation counter separates the previous
  // activation's in-flight version detect from the new one's.
  test('a version detect from a previous activation cannot land on a restarted node', async () => {
    const realFetch = global.fetch;
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    let releaseVersion = null;
    global.fetch = jest.fn((url) => {
      if (String(url).endsWith(GATEWAY_PROBE_PATH)) return Promise.resolve(gatewayProbeResponse());
      if (String(url).includes('/api/v0/version')) {
        // The first activation's detect hangs; every later one fails, so any
        // version that shows up can only have come from the stale detect.
        if (!releaseVersion) {
          return new Promise((resolve) => {
            releaseVersion = resolve;
          });
        }
        return Promise.resolve(new Response('unavailable', { status: 503 }));
      }
      return Promise.resolve(new Response('external-body', { status: 200 }));
    });
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: { ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' } },
          },
        },
      });
      await ctx.mod.startIpfs();
      await settle();
      expect(releaseVersion).toBeInstanceOf(Function);

      // Toggled off and straight back on against the same gateway.
      await ctx.mod.stopIpfs();
      await ctx.mod.startIpfs();
      await settle();
      expect(ctx.mod.getNativeDiagnostics().externalVersion).toBeNull();

      // The previous activation's detect only settles now.
      releaseVersion(new Response(JSON.stringify({ Version: '0.30.0' }), { status: 200 }));
      await settle();

      expect(ctx.mod.getNativeDiagnostics().externalGateway).toBe('http://127.0.0.1:8080');
      expect(ctx.mod.getNativeDiagnostics().externalVersion).toBeNull();
    } finally {
      global.fetch = realFetch;
    }
  });

  // #417: an external Kubo node's menu stats come from its RPC API.
  describe('external node stats for the nodes menu', () => {
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const externalProfile = (gateway) => ({
      metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
    });
    const kuboRpc = (overrides = {}) =>
      mockGatewayFetch(async (url) => {
        const u = String(url);
        for (const [suffix, body] of Object.entries(overrides)) {
          if (u.endsWith(suffix)) return typeof body === 'function' ? body() : body;
        }
        if (u.endsWith('/api/v0/swarm/peers')) {
          return new Response(JSON.stringify({ Peers: [{ Peer: 'a' }, { Peer: 'b' }] }));
        }
        if (u.endsWith('/api/v0/stats/bw')) {
          return new Response(JSON.stringify({ RateIn: 1536.5, RateOut: 42 }));
        }
        if (u.endsWith('/api/v0/version')) {
          return new Response(JSON.stringify({ Version: '0.30.0' }));
        }
        return new Response('external-body', { status: 200 });
      });
    let realFetch;
    beforeEach(() => {
      realFetch = global.fetch;
    });
    afterEach(() => {
      global.fetch = realFetch;
    });

    test('reads peer count and bandwidth off the Kubo RPC when the menu asks', async () => {
      global.fetch = kuboRpc();
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(result.diagnostics.externalNodeStats).toEqual({
        peers: 2,
        rateIn: 1536.5,
        rateOut: 42,
      });
      for (const rpc of ['/api/v0/swarm/peers', '/api/v0/stats/bw']) {
        expect(global.fetch).toHaveBeenCalledWith(
          `http://127.0.0.1:5001${rpc}`,
          expect.objectContaining({ method: 'POST' })
        );
      }
    });

    test('plain status checks never dial the RPC for stats', async () => {
      global.fetch = kuboRpc();
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS);
      expect(result.diagnostics.externalNodeStats).toBeNull();
      const statsCalls = global.fetch.mock.calls.filter(([url]) =>
        /swarm\/peers|stats\/bw/.test(String(url))
      );
      expect(statsCalls).toEqual([]);
    });

    test('Kubo answering Peers: null is zero peers, not unknown', async () => {
      global.fetch = kuboRpc({
        '/api/v0/swarm/peers': () => new Response(JSON.stringify({ Peers: null })),
      });
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(result.diagnostics.externalNodeStats.peers).toBe(0);
    });

    test('a failing RPC yields null stats rather than zeros', async () => {
      global.fetch = kuboRpc({
        '/api/v0/swarm/peers': () => new Response('nope', { status: 500 }),
        '/api/v0/stats/bw': () => new Response('nope', { status: 500 }),
      });
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(result.diagnostics.externalNodeStats).toBeNull();
    });

    test('a remote gateway is never dialled on :5001 for stats', async () => {
      global.fetch = kuboRpc();
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://192.168.1.20:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(result.diagnostics.externalNodeStats).toBeNull();
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes(':5001'))).toBe(false);
    });

    test('the managed node reports no external stats', async () => {
      global.fetch = kuboRpc();
      const ctx = loadIpfsManagerModule();
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();

      const result = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(result.diagnostics.externalNodeStats).toBeUndefined();
      expect(global.fetch.mock.calls.some(([url]) => String(url).includes(':5001'))).toBe(false);
    });

    // Same blind spot as the version detect: a stop and a restart onto the
    // same endpoint leave mode and endpoint identical, so only the generation
    // separates the old activation's in-flight read from the new one.
    test('a stats read from a previous activation cannot land on a restarted node', async () => {
      let releasePeers = null;
      let peersCalls = 0;
      global.fetch = kuboRpc({
        '/api/v0/swarm/peers': () => {
          peersCalls += 1;
          if (peersCalls === 1) {
            return new Promise((resolve) => {
              releasePeers = resolve;
            });
          }
          return new Response(JSON.stringify({ Peers: [{ Peer: 'new' }] }));
        },
      });
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const stale = ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      await settle();
      expect(releasePeers).toBeInstanceOf(Function);

      await ctx.mod.stopIpfs();
      await ctx.mod.startIpfs();
      await settle();

      // The restarted node gets its own read, not the old in-flight one.
      const fresh = await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      expect(fresh.diagnostics.externalNodeStats.peers).toBe(1);

      releasePeers(new Response(JSON.stringify({ Peers: [{ Peer: 'a' }, { Peer: 'b' }] })));
      const staleResult = await stale;
      expect(staleResult.diagnostics.externalNodeStats).toBeNull();
    });

    // R1-M2: the menu polls every second; a :5001 that doesn't answer as Kubo
    // must not be POSTed twice a second for as long as the menu stays open.
    test('backs off the RPC after a read that learned nothing, and recovers', async () => {
      let now = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let kuboUp = false;
      global.fetch = kuboRpc({
        // Not Kubo: something answers 200 with unrelated JSON, or 500s.
        '/api/v0/swarm/peers': () =>
          kuboUp
            ? new Response(JSON.stringify({ Peers: [{ Peer: 'a' }] }))
            : new Response(JSON.stringify({ hello: 'world' })),
        '/api/v0/stats/bw': () =>
          kuboUp
            ? new Response(JSON.stringify({ RateIn: 1, RateOut: 2 }))
            : new Response('nope', { status: 500 }),
      });
      try {
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          activeProfile: externalProfile('http://127.0.0.1:8080'),
        });
        ctx.mod.registerIpfsIpc();
        await ctx.mod.startIpfs();
        await settle();
        const statsCalls = () =>
          global.fetch.mock.calls.filter(([url]) => /swarm\/peers|stats\/bw/.test(String(url)))
            .length;
        const poll = async () =>
          (await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true })).diagnostics
            .externalNodeStats;

        expect(await poll()).toBeNull();
        expect(statsCalls()).toBe(2);

        // Menu keeps polling once a second: no further dials inside the window.
        for (let i = 0; i < 4; i += 1) {
          now += 1000;
          expect(await poll()).toBeNull();
        }
        expect(statsCalls()).toBe(2);

        // Window (5s) elapses: one retry, which misses again and doubles it.
        now += 1000;
        expect(await poll()).toBeNull();
        expect(statsCalls()).toBe(4);
        now += 9000;
        expect(await poll()).toBeNull();
        expect(statsCalls()).toBe(4);

        // Kubo comes up; the next retry after the 10s window reads it and
        // resets the back-off, so the following poll dials again right away.
        kuboUp = true;
        now += 1000;
        expect(await poll()).toEqual({ peers: 1, rateIn: 1, rateOut: 2 });
        expect(statsCalls()).toBe(6);
        now += 1000;
        expect(await poll()).toEqual({ peers: 1, rateIn: 1, rateOut: 2 });
        expect(statsCalls()).toBe(8);

        // The success reset the miss count: a new miss waits 5s again, not 20s.
        kuboUp = false;
        now += 1000;
        expect(await poll()).toBeNull();
        expect(statsCalls()).toBe(10);
        now += 5000;
        expect(await poll()).toBeNull();
        expect(statsCalls()).toBe(12);

        // A new activation starts without the old one's back-off.
        await ctx.mod.stopIpfs();
        await ctx.mod.startIpfs();
        await settle();
        kuboUp = true;
        expect(await poll()).toEqual({ peers: 1, rateIn: 1, rateOut: 2 });
        expect(statsCalls()).toBe(14);
      } finally {
        nowSpy.mockRestore();
      }
    });

    test("a previous activation's late miss does not clobber the new one's back-off", async () => {
      let now = 1_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      let releaseStale = null;
      let peersCalls = 0;
      global.fetch = kuboRpc({
        '/api/v0/swarm/peers': () => {
          peersCalls += 1;
          if (peersCalls === 1) {
            return new Promise((resolve) => {
              releaseStale = resolve;
            });
          }
          return new Response('nope', { status: 500 });
        },
        '/api/v0/stats/bw': () => new Response('nope', { status: 500 }),
      });
      try {
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          activeProfile: externalProfile('http://127.0.0.1:8080'),
        });
        ctx.mod.registerIpfsIpc();
        await ctx.mod.startIpfs();
        await settle();
        const poll = () => ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });

        const stale = poll();
        await settle();
        await ctx.mod.stopIpfs();
        await ctx.mod.startIpfs();
        await settle();

        await poll(); // new activation misses: backs off for 5s
        expect(peersCalls).toBe(2);
        releaseStale(new Response('nope', { status: 500 }));
        await stale;

        now += 1000;
        await poll();
        expect(peersCalls).toBe(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    test('overlapping menu polls share one in-flight RPC read', async () => {
      let releasePeers = null;
      let peersCalls = 0;
      global.fetch = kuboRpc({
        '/api/v0/swarm/peers': () => {
          peersCalls += 1;
          return new Promise((resolve) => {
            releasePeers = resolve;
          });
        },
      });
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: externalProfile('http://127.0.0.1:8080'),
      });
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      await settle();

      const first = ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      const second = ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true });
      await settle();
      expect(peersCalls).toBe(1);
      releasePeers(new Response(JSON.stringify({ Peers: [] })));
      expect((await first).diagnostics.externalNodeStats.peers).toBe(0);
      expect((await second).diagnostics.externalNodeStats.peers).toBe(0);
    });
  });

  // R4-F3: the loopback gate is what keeps that unsolicited RPC POST on the
  // user's own machine, so it must only accept *literal* loopback addresses. A
  // `127.` prefix test also accepts a resolvable DNS name whose owner points it
  // anywhere they like, and the POST goes there instead.
  test.each([
    ['127.evil.example', false],
    ['127.0.0.1.evil.example', false],
    ['127x0x0x1', false],
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['localhost', true],
  ])(
    'version detection dials :5001 only for a literal loopback host (%s)',
    async (hostname, expectProbe) => {
      const realFetch = global.fetch;
      global.fetch = mockGatewayFetch(async (url) => {
        if (String(url).includes('/api/v0/version')) {
          return new Response(JSON.stringify({ Version: '0.30.0' }), { status: 200 });
        }
        return new Response('external-body', { status: 200 });
      });
      try {
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          activeProfile: {
            metadata: {
              nodes: {
                ipfs: { mode: 'external', externalGateway: `http://${hostname}:8080` },
              },
            },
          },
        });
        await ctx.mod.startIpfs();
        // The version detection is fire-and-forget; let its microtasks settle.
        for (let i = 0; i < 5; i += 1) {
          await new Promise((resolve) => setImmediate(resolve));
        }

        const dialled5001 = global.fetch.mock.calls.some((call) =>
          String(call[0]).includes(':5001')
        );
        expect(dialled5001).toBe(expectProbe);
        expect(ctx.mod.getNativeDiagnostics().externalVersion).toBe(
          expectProbe ? 'Kubo 0.30.0' : null
        );
      } finally {
        global.fetch = realFetch;
      }
    }
  );

  test('does not treat a dev server answering 200 for every path as a gateway', async () => {
    const realFetch = global.fetch;
    // A Vite/CRA-style dev server on :8080: 200 + index.html for any path,
    // including the probe CID. Accepting it would route every ipfs:// load
    // through a server that has never heard of IPFS.
    global.fetch = jest.fn(
      async () =>
        new Response('<!doctype html><html><body>dev server</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    );
    try {
      const ctx = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node unreachable');
      expect(global.fetch).toHaveBeenCalledWith(
        'http://127.0.0.1:8080/ipfs/bafkqaaa',
        expect.objectContaining({ method: 'GET', redirect: 'manual' })
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  test('the probe does not follow a gateway redirect into another local service', async () => {
    const realFetch = global.fetch;
    const requested = [];
    global.fetch = jest.fn(async (url, init) => {
      requested.push(String(url));
      // `redirect: 'manual'` is what keeps undici from fetching the Location
      // target itself; assert the flag and mimic the 3xx it then surfaces.
      expect(init.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1633/' } });
    });
    try {
      const ctx = loadIpfsManagerModule({
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });

      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node unreachable');
      expect(requested).toEqual(['http://127.0.0.1:8080/ipfs/bafkqaaa']);
    } finally {
      global.fetch = realFetch;
    }
  });

  test('a proxied gateway redirect is passed through, never followed', async () => {
    const realFetch = global.fetch;
    const requested = [];
    global.fetch = mockGatewayFetch(async (url, init) => {
      requested.push(String(url));
      expect(init.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:1633/bzz/secret' },
      });
    });
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      await ctx.mod.startIpfs();

      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });

      // The 3xx reaches Chromium as-is; Freedom never fetches the loopback
      // service the hostile gateway pointed at.
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('http://127.0.0.1:1633/bzz/secret');
      // The version detection also talks to :5001; nothing else is dialled,
      // and in particular not the redirect's target.
      expect(requested.filter((url) => !url.includes('/api/v0/version'))).toEqual([
        'http://127.0.0.1:8080/ipfs/bafy',
      ]);
    } finally {
      global.fetch = realFetch;
    }
  });

  // Kubo's canonical trailing-slash redirect for a directory is written in the
  // gateway's URL space (`Location: /ipfs/<cid>/docs/`), but Chromium resolves
  // it against the `ipfs://` request URL it actually issued. Passing it through
  // verbatim lands the tab on `ipfs://<cid>/ipfs/<cid>/docs/`, which 404s — so
  // every directory URL without a trailing slash breaks in external mode.
  // Rewriting it as a relative reference resolves to the same bytes whatever
  // the `/<ns>/<ref>` prefix the ipfs:// host mapped to.
  describe('gateway redirects that stay inside the requested path', () => {
    const redirectCase = async ({ path, status = 301, location }) => {
      const realFetch = global.fetch;
      global.fetch = mockGatewayFetch(
        async () => new Response(null, { status, headers: { location } })
      );
      try {
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          activeProfile: {
            metadata: {
              nodes: {
                ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
              },
            },
          },
        });
        await ctx.mod.startIpfs();
        const response = await serve(ctx.mod, {
          path,
          method: 'GET',
          headers: new Headers(),
        });
        return { status: response.status, location: response.headers.get('location') };
      } finally {
        global.fetch = realFetch;
      }
    };

    test("rewrites Kubo's directory 301 to a relative reference", async () => {
      expect(
        await redirectCase({
          path: '/ipfs/bafybeidirectory/docs',
          location: '/ipfs/bafybeidirectory/docs/',
        })
      ).toEqual({ status: 301, location: './docs/' });
    });

    test('keeps the query string on the rewritten Location', async () => {
      expect(
        await redirectCase({
          path: '/ipfs/bafybeidirectory/docs?page=2',
          location: '/ipfs/bafybeidirectory/docs/?page=2',
        })
      ).toEqual({ status: 301, location: './docs/?page=2' });
    });

    // R4-F1: a relative reference whose first segment contains a `:` is parsed
    // as an absolute URL with that segment as its scheme, and `:` is a legal
    // UnixFS directory name — so the reference has to be `./`-prefixed or
    // Chromium reads `re:port/` as the (unknown) `re:` scheme and the
    // navigation fails instead of opening the directory.
    test('rewrites a directory name containing a colon so it stays a relative path', async () => {
      const { location } = await redirectCase({
        path: '/ipfs/bafybeidirectory/re:port',
        location: '/ipfs/bafybeidirectory/re:port/',
      });

      expect(location).toBe('./re:port/');
      // What Chromium does with it: resolved against the ipfs:// request URL it
      // must land inside the ipfs:// origin, not on a `re:` scheme.
      const resolved = new URL(location, 'ipfs://bafybeidirectory/re:port');
      expect(resolved.protocol).toBe('ipfs:');
      expect(resolved.href).toBe('ipfs://bafybeidirectory/re:port/');
      // The bare form this replaced does exactly the thing the `./` prevents.
      expect(new URL('re:port/', 'ipfs://bafybeidirectory/re:port').protocol).toBe('re:');
    });

    // Every shape still resolves back to the bytes the gateway pointed at.
    test('the everyday directory rewrite resolves under the ipfs:// origin', () => {
      expect(new URL('./docs/', 'ipfs://bafybeidirectory/docs').href).toBe(
        'ipfs://bafybeidirectory/docs/'
      );
      expect(new URL('./', 'ipfs://bafybeidirectory/a/b').href).toBe('ipfs://bafybeidirectory/a/');
    });

    // An Ethereum name whose contenthash carries a base path resolves to
    // `/ipfs/<cid>/<base>/<path>`; the relative form is prefix-agnostic, so it
    // is right for this shape without this layer knowing the base path exists.
    test('rewrites correctly when the gateway path carries a published base path', async () => {
      expect(
        await redirectCase({
          path: '/ipfs/bafybeidirectory/site/docs',
          location: '/ipfs/bafybeidirectory/site/docs/',
        })
      ).toEqual({ status: 301, location: './docs/' });
    });

    test('rewrites a same-origin absolute Location too', async () => {
      expect(
        await redirectCase({
          status: 302,
          path: '/ipfs/bafybeidirectory/docs',
          location: 'http://127.0.0.1:8080/ipfs/bafybeidirectory/docs/',
        })
      ).toEqual({ status: 302, location: './docs/' });
    });

    // Outside the requested directory the prefix depth would have to be known
    // to translate the target, so the Location is left exactly as the gateway
    // wrote it rather than guessed at.
    test('leaves a Location that climbs out of the requested path untouched', async () => {
      expect(
        await redirectCase({
          path: '/ipfs/bafybeidirectory/docs',
          location: '/ipfs/bafyotherroot/docs/',
        })
      ).toEqual({ status: 301, location: '/ipfs/bafyotherroot/docs/' });
    });

    test('only rewrites redirect statuses', async () => {
      expect(
        await redirectCase({
          status: 200,
          path: '/ipfs/bafybeidirectory/docs',
          location: '/ipfs/bafybeidirectory/docs/',
        })
      ).toEqual({ status: 200, location: '/ipfs/bafybeidirectory/docs/' });
    });
  });

  // Security audit O-12 (#439): a user-configured external gateway may not
  // plant cookies or widen a service worker's scope on the ipfs:// origin.
  test.each([200, 301])(
    'drops Set-Cookie and Service-Worker-Allowed from a proxied %s',
    async (status) => {
      const realFetch = global.fetch;
      global.fetch = mockGatewayFetch(async () => {
        const headers = new Headers({
          'content-type': 'text/html',
          'service-worker-allowed': '/',
          'x-ipfs-path': '/ipfs/bafy',
        });
        headers.append('set-cookie', 'track=1; Path=/');
        headers.append('set-cookie', 'other=2');
        if (status === 301) headers.set('location', '/ipfs/bafy/');
        return new Response(status === 200 ? 'external-body' : null, { status, headers });
      });
      try {
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          activeProfile: {
            metadata: {
              nodes: {
                ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
              },
            },
          },
        });
        await ctx.mod.startIpfs();

        const response = await serve(ctx.mod, {
          path: '/ipfs/bafy',
          method: 'GET',
          headers: new Headers(),
        });

        expect(response.status).toBe(status);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(response.headers.get('service-worker-allowed')).toBeNull();
        expect(response.headers.get('x-ipfs-path')).toBe('/ipfs/bafy');
      } finally {
        global.fetch = realFetch;
      }
    }
  );

  test('drops content-encoding, content-length and hop-by-hop headers from the proxied response', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch(
      async () =>
        // undici has already decoded this body; forwarding the upstream
        // content-encoding would have Chromium decode it a second time.
        new Response('external-body', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'content-encoding': 'gzip',
            'content-length': '42',
            'transfer-encoding': 'chunked',
            connection: 'keep-alive',
            'keep-alive': 'timeout=5',
            'x-ipfs-path': '/ipfs/bafy',
          },
        })
    );
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      await ctx.mod.startIpfs();

      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });

      expect([...response.headers.keys()].sort()).toEqual(['content-type', 'x-ipfs-path']);
      expect(await response.text()).toBe('external-body');
    } finally {
      global.fetch = realFetch;
    }
  });

  test('a failed external request logs the redacted path in a private window', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch(async () => {
      throw new Error('socket hang up');
    });
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: {
            nodes: {
              ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
            },
          },
        },
      });
      await ctx.mod.startIpfs();

      // Same module instance the manager under test loaded, so the async
      // context it sets is the one redactForLog reads.
      const { runWithPrivateLogContext } = require('./private/private-log-context');
      const response = await runWithPrivateLogContext(true, () =>
        serve(ctx.mod, {
          path: '/ipfs/bafysecret/where-the-user-went',
          method: 'GET',
          headers: new Headers(),
        })
      );

      expect(response.status).toBe(502);
      const warning = ctx.log.warn.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(warning).toContain('<private>');
      expect(warning).not.toContain('bafysecret');
    } finally {
      global.fetch = realFetch;
    }
  });

  test('normalizeExternalGatewayUrl canonicalizes hosts and rejects unusable values', () => {
    const ctx = loadIpfsManagerModule();
    expect(ctx.mod.normalizeExternalGatewayUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(ctx.mod.normalizeExternalGatewayUrl('http://localhost:8080/')).toBe(
      'http://localhost:8080'
    );
    expect(ctx.mod.normalizeExternalGatewayUrl('   ')).toBeNull();
    expect(ctx.mod.normalizeExternalGatewayUrl('ftp://example.test')).toBeNull();
    expect(ctx.mod.normalizeExternalGatewayUrl(null)).toBeNull();
    // undici's fetch refuses a credentialed URL, so a gateway that carries
    // userinfo is rejected here instead of failing every request later.
    expect(ctx.mod.normalizeExternalGatewayUrl('http://user:pass@127.0.0.1:8080')).toBeNull();
    expect(ctx.mod.normalizeExternalGatewayUrl('http://user@127.0.0.1:8080')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #355 — which transport dials the configured gateway.
//
// `serveExternalGatewayRequest` and the probes used Node's global `fetch`
// (undici), which has its own socket stack and never sees `session.setProxy` —
// the proxy `src/main/tor-proxy.js` installs. A remote gateway now goes through
// Chromium (`ipfs/gateway-transport.js`), so the session's proxy policy
// applies; a loopback gateway keeps the transport it always had. These tests
// use the *real* dispatcher (`realGatewayTransport: true`) with a fake
// Electron `net`, so they fail if the split regresses in either direction.
//
// Everything #351 hardened on this path is asserted again here *through the
// new transport*: `redirect: 'manual'` plus the `./`-prefixed gateway-namespace
// `Location` rewrite, hop-by-hop / content-encoding / content-length stripping,
// the byte-counting stream and its in-flight handle, abort/cancel semantics,
// and the private-window log redaction.
// ---------------------------------------------------------------------------
describe('external gateway transport', () => {
  const REMOTE_GATEWAY = 'http://gateway.example:8080';
  const LOOPBACK_GATEWAY = 'http://127.0.0.1:8080';

  afterEach(async () => {
    for (const ctx of loadedContexts.splice(0)) {
      await ctx.mod.stopIpfs();
    }
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  // A fake Electron `net` that answers the gateway probe like a real gateway
  // and delegates every other request to `handler`.
  function gatewayNetMock(handler) {
    return createNetMock((request, options) => {
      if (String(options.url).endsWith(GATEWAY_PROBE_PATH)) {
        emitResponse(request, { status: 200, headers: { 'x-ipfs-path': GATEWAY_PROBE_PATH } });
        return;
      }
      if (handler) {
        handler(request, options);
        return;
      }
      emitResponse(request, { status: 200, chunks: ['external-body'] });
    });
  }

  function loadWithRemoteGateway({ net, gateway = REMOTE_GATEWAY } = {}) {
    return loadIpfsManagerModule({
      serviceAvailable: false,
      realGatewayTransport: true,
      electronOverrides: { net },
      activeProfile: {
        metadata: { nodes: { ipfs: { mode: 'external', externalGateway: gateway } } },
      },
    });
  }

  test('a remote gateway is probed and served through Chromium, never Node fetch', async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn();
    const net = gatewayNetMock();
    try {
      const ctx = loadWithRemoteGateway({ net });
      await ctx.mod.startIpfs();

      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers({ range: 'bytes=0-5' }),
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('external-body');
      // The trustless probe goes the same way as the reachability probe.
      expect(net.urls()).toEqual([
        `${REMOTE_GATEWAY}${GATEWAY_PROBE_PATH}`,
        `${REMOTE_GATEWAY}${RAW_PROBE_PATH}`,
        `${REMOTE_GATEWAY}${CAR_PROBE_PATH}`,
        `${REMOTE_GATEWAY}/ipfs/bafy`,
      ]);
      // The probe asks with its `Accept`, and the request headers the
      // protocol handler sanitized still travel.
      expect(net.requests[1].sentHeaders).toEqual({ Accept: RAW_TYPE });
      expect(net.requests[2].sentHeaders).toEqual({ Accept: CAR_TYPE });
      expect(net.requests[3].sentHeaders).toEqual({ range: 'bytes=0-5' });
      // Neither the probe nor the content fetch may touch Chromium's HTTP
      // cache: a cached probe answer (Kubo serves `/ipfs/<cid>` `immutable,
      // max-age=29030400`) would report a dead gateway healthy forever, and a
      // stored body would leave private-window CIDs and page bytes in the
      // default profile's on-disk cache. undici cached neither.
      for (const request of net.requests) {
        expect(request.options.cache).toBe('no-store');
      }
      // undici — the transport that ignores the session proxy — is untouched.
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });

  test('a loopback gateway is unaffected and stays on Node fetch', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    const net = gatewayNetMock();
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        realGatewayTransport: true,
        electronOverrides: { net },
        activeProfile: {
          metadata: {
            nodes: { ipfs: { mode: 'external', externalGateway: LOOPBACK_GATEWAY } },
          },
        },
      });
      await ctx.mod.startIpfs();

      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });

      expect(await response.text()).toBe('external-body');
      expect(global.fetch).toHaveBeenCalledWith(
        `${LOOPBACK_GATEWAY}/ipfs/bafy`,
        expect.objectContaining({ method: 'GET', redirect: 'manual' })
      );
      expect(net.request).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });

  test('a remote gateway request fails closed when Electron net is unavailable', async () => {
    const realFetch = global.fetch;
    global.fetch = mockGatewayFetch();
    try {
      // No `net` on the electron mock at all — the transport must not quietly
      // fall back to the socket stack that bypasses the proxy.
      const ctx = loadWithRemoteGateway({ net: undefined });
      await ctx.mod.startIpfs();

      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'External node unreachable');
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });

  test('keeps redirect: manual and the ./-prefixed Location rewrite over Chromium', async () => {
    const net = gatewayNetMock((request, options) => {
      // Kubo's canonical directory redirect, written in the gateway's own path
      // space. Chromium resolves it against `ipfs://…`, so it has to come back
      // as a relative reference or the navigation doubles the path.
      if (String(options.url).endsWith('/ipfs/bafydir/docs')) {
        emitRedirect(request, { status: 301, location: '/ipfs/bafydir/docs/' });
        return;
      }
      emitResponse(request, { status: 200, chunks: ['not-followed'] });
    });
    const ctx = loadWithRemoteGateway({ net });
    await ctx.mod.startIpfs();

    const response = await serve(ctx.mod, {
      path: '/ipfs/bafydir/docs',
      method: 'GET',
      headers: new Headers(),
    });

    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('./docs/');
    // The hop is reported, never taken: no second request, and the first one
    // was torn down rather than left following the redirect.
    expect(net.urls()).toEqual([
      `${REMOTE_GATEWAY}${GATEWAY_PROBE_PATH}`,
      `${REMOTE_GATEWAY}${RAW_PROBE_PATH}`,
      `${REMOTE_GATEWAY}${CAR_PROBE_PATH}`,
      `${REMOTE_GATEWAY}/ipfs/bafydir/docs`,
    ]);
    expect(net.requests[3].aborted).toBe(true);
  });

  test('strips content-encoding/content-length and hop-by-hop headers over Chromium', async () => {
    const net = gatewayNetMock((request) =>
      emitResponse(request, {
        status: 200,
        headers: {
          // Chromium decodes the body but still reports the upstream encoding
          // and its compressed length (measured) — forwarding either would have
          // Chromium decode the plaintext a second time.
          'content-encoding': 'gzip',
          'content-length': '41',
          'transfer-encoding': 'chunked',
          connection: 'keep-alive',
          'keep-alive': 'timeout=5',
          'content-type': 'text/plain',
          'x-ipfs-path': '/ipfs/bafy',
        },
        chunks: ['plaintext'],
      })
    );
    const ctx = loadWithRemoteGateway({ net });
    await ctx.mod.startIpfs();

    const response = await serve(ctx.mod, {
      path: '/ipfs/bafy',
      method: 'GET',
      headers: new Headers(),
    });

    expect(await response.text()).toBe('plaintext');
    for (const dropped of [
      'content-encoding',
      'content-length',
      'transfer-encoding',
      'connection',
      'keep-alive',
    ]) {
      expect(response.headers.get(dropped)).toBeNull();
    }
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('x-ipfs-path')).toBe('/ipfs/bafy');
  });

  test('counts the bytes it streams from a remote gateway and releases the handle', async () => {
    const net = gatewayNetMock((request) =>
      emitResponse(request, { status: 200, chunks: ['abcde', 'fghij', 'klm'] })
    );
    const ctx = loadWithRemoteGateway({ net });
    await ctx.mod.startIpfs();

    const response = await serve(ctx.mod, {
      path: '/ipfs/bafy',
      method: 'GET',
      headers: new Headers(),
    });
    expect(await response.text()).toBe('abcdefghijklm');

    const stats = JSON.parse(ctx.mod.getNativeDiagnostics().nativeGatewayStats);
    expect(stats).toEqual({ active_native_handles: 0, bytes_read: 13 });
    expect(ctx.mod.getNativeDiagnostics().externalGateway).toBe(REMOTE_GATEWAY);
  });

  test('an aborted ipfs:// load tears down the Chromium request and releases the handle', async () => {
    const net = gatewayNetMock((request) =>
      // Headers, one chunk, then nothing — a transfer still in flight.
      emitResponse(request, { status: 200, chunks: ['first'], end: false })
    );
    const ctx = loadWithRemoteGateway({ net });
    await ctx.mod.startIpfs();

    const controller = new AbortController();
    const response = await serve(ctx.mod, {
      path: '/ipfs/bafy',
      method: 'GET',
      headers: new Headers(),
      signal: controller.signal,
    });
    const reader = response.body.getReader();
    expect(Buffer.from((await reader.read()).value).toString()).toBe('first');
    expect(
      JSON.parse(ctx.mod.getNativeDiagnostics().nativeGatewayStats).active_native_handles
    ).toBe(1);

    controller.abort();

    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    expect(net.requests[1].aborted).toBe(true);
    expect(
      JSON.parse(ctx.mod.getNativeDiagnostics().nativeGatewayStats).active_native_handles
    ).toBe(0);
  });

  test('a remote gateway that never answers is abandoned when the probe times out', async () => {
    const net = createNetMock(); // answers nothing, ever
    const ctx = loadWithRemoteGateway({ net });

    await expect(ctx.mod.probeExternalGateway(REMOTE_GATEWAY, { timeoutMs: 20 })).resolves.toBe(
      false
    );
    expect(net.requests[0].aborted).toBe(true);
  });

  test('redacts the requested path in a private window when a remote request fails', async () => {
    const net = gatewayNetMock((request) =>
      request.emit('error', new Error('net::ERR_CONNECTION_REFUSED'))
    );
    const ctx = loadWithRemoteGateway({ net });
    await ctx.mod.startIpfs();

    // Required after the module load: `loadMainModule` resets the registry, so
    // the manager's own instance of the context is the one that counts.
    const { runWithPrivateLogContext } = require('./private/private-log-context');
    const response = await runWithPrivateLogContext(true, () =>
      serve(ctx.mod, {
        path: '/ipfs/bafysecret',
        method: 'GET',
        headers: new Headers(),
      })
    );

    expect(response.status).toBe(502);
    const warning = ctx.log.warn.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(warning).toContain('<private>');
    expect(warning).not.toContain('bafysecret');
  });

  // R2-F1: dialling through Chromium only closes the onion-hostname leak once
  // the session carries the Tor proxy, and at launch it does not — `startIpfs()`
  // runs within ~1s of the window opening while `tor-manager` is still waiting
  // for Arti's SOCKS bootstrap (seconds to ~120s). Two halves, both asserted
  // here end to end through the real transport: nothing is dialled while the
  // session would send the onion name DIRECT, and the node completes its own
  // start once the route lands, instead of sitting at "unreachable" (and 503ing
  // every `ipfs://` load) for the rest of the session.
  describe('an .onion gateway configured while Tor is still bootstrapping', () => {
    const ONION_GATEWAY = 'http://freedomgatewayprobe.onion:8080';
    const drainMicrotasks = async () => {
      for (let i = 0; i < 50; i += 1) await Promise.resolve();
    };

    test('is not dialled before the Tor proxy lands, then starts itself when it does', async () => {
      jest.useFakeTimers();
      const realFetch = global.fetch;
      // Node's fetch is the transport this path must never fall back to: it
      // ignores the session entirely, so a call here is a leak.
      global.fetch = jest.fn();
      try {
        // What Chromium answers for the onion URL: DIRECT until Arti has
        // bootstrapped and `applyOnionProxy` has installed the proxy.
        let resolvedProxy = 'DIRECT';
        const net = gatewayNetMock();
        const ctx = loadIpfsManagerModule({
          serviceAvailable: false,
          realGatewayTransport: true,
          electronOverrides: {
            net,
            session: { defaultSession: { resolveProxy: jest.fn(async () => resolvedProxy) } },
          },
          activeProfile: {
            metadata: { nodes: { ipfs: { mode: 'external', externalGateway: ONION_GATEWAY } } },
          },
        });
        ctx.mod.registerIpfsIpc();

        await ctx.mod.startIpfs();

        // The leak: no request exists, so the onion hostname never reached
        // Chromium's resolver (nor undici's).
        expect(net.requests).toEqual([]);
        expect(global.fetch).not.toHaveBeenCalled();
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'error',
          error: 'External IPFS gateway is unreachable — .onion gateways need Tor running',
        });
        // The endpoint is published (the toggle stays controllable) but not as
        // one serving traffic, and the retry is armed.
        expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
          api: null,
          gateway: null,
          externalGateway: ONION_GATEWAY,
          mode: 'external',
          backend: 'external-gateway',
          cacheOnly: false,
        });
        // The retry notice carries the hint: the error state overlays the
        // status message, so a bare "Retrying…" would hide the one line saying
        // what the node is waiting for.
        expect(ctx.setErrorState).toHaveBeenCalledWith(
          'ipfs',
          'External node unreachable — .onion gateways need Tor running. Retrying…'
        );
        expect(jest.getTimerCount()).toBeGreaterThan(0);

        // Arti finishes bootstrapping and tor-manager installs the proxy.
        resolvedProxy = 'SOCKS5 127.0.0.1:9150';
        // Async advance, then one more tick: the fake `net` answers on a
        // `setImmediate` scheduled *by* the probe this advance fires, and fake
        // timers only run an immediate on a subsequent tick.
        await jest.advanceTimersByTimeAsync(5000);
        await jest.advanceTimersByTimeAsync(1);
        await drainMicrotasks();
        // The same again for the trustless probe the activation waits for.
        await jest.advanceTimersByTimeAsync(1);
        await drainMicrotasks();

        // The armed probe dials the onion name itself (remote DNS at the
        // proxy) and the start completes with no user action.
        // Its trustless probe follows, over the same route, before it serves.
        expect(net.urls()).toEqual([
          `${ONION_GATEWAY}${GATEWAY_PROBE_PATH}`,
          `${ONION_GATEWAY}${RAW_PROBE_PATH}`,
          `${ONION_GATEWAY}${CAR_PROBE_PATH}`,
        ]);
        await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
          status: 'running',
        });
        expect(ctx.clearErrorState).toHaveBeenCalledWith('ipfs');
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'External node: freedomgatewayprobe.onion:8080'
        );
        expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
          api: null,
          gateway: ONION_GATEWAY,
          externalGateway: ONION_GATEWAY,
          mode: 'external',
          backend: 'external-gateway',
          cacheOnly: false,
        });

        // And it really serves: before the fix this 503'd until the user
        // toggled the node by hand. (Same one-tick dance as the probe — the
        // fake `net` answers on an immediate.)
        const responsePromise = serve(ctx.mod, {
          path: '/ipfs/bafy',
          method: 'GET',
          headers: new Headers(),
        });
        await jest.advanceTimersByTimeAsync(1);
        const response = await responsePromise;
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('external-body');
      } finally {
        global.fetch = realFetch;
        jest.useRealTimers();
      }
    });
  });

  // The same never-came-up recovery for the everyday case the `.onion` one is
  // an instance of: a gateway that is simply not up yet at launch (Kubo still
  // booting). The failed start records the endpoint it attempted and keeps
  // probing it, so the node starts itself when the gateway answers.
  test('a gateway that is down at launch completes its start when it comes back', async () => {
    jest.useFakeTimers();
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => new Response('bad gateway', { status: 502 }));
    try {
      const ctx = loadIpfsManagerModule({
        serviceAvailable: false,
        activeProfile: {
          metadata: { nodes: { ipfs: { mode: 'external', externalGateway: LOOPBACK_GATEWAY } } },
        },
      });
      ctx.mod.registerIpfsIpc();

      await ctx.mod.startIpfs();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'error',
      });

      // The user starts their Kubo. Nothing is clicked in Freedom.
      global.fetch = mockGatewayFetch();
      jest.advanceTimersByTime(5000);
      for (let i = 0; i < 50; i += 1) await Promise.resolve();

      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'running',
      });
      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
        'ipfs',
        'External node: 127.0.0.1:8080'
      );
      expect(ctx.updateService).toHaveBeenLastCalledWith('ipfs', {
        api: null,
        gateway: LOOPBACK_GATEWAY,
        externalGateway: LOOPBACK_GATEWAY,
        mode: 'external',
        backend: 'external-gateway',
        cacheOnly: false,
      });
      const response = await serve(ctx.mod, {
        path: '/ipfs/bafy',
        method: 'GET',
        headers: new Headers(),
      });
      expect(response.status).toBe(200);
    } finally {
      global.fetch = realFetch;
      jest.useRealTimers();
    }
  });
});

// freedom-core design 0007: the bundled node on the freedom-ipfsd service
// process, the only one in every build (step 9 removed the add-on).
describe('the freedom-ipfsd backend', () => {
  afterEach(async () => {
    for (const ctx of loadedContexts.splice(0)) {
      await ctx.mod.stopIpfs();
    }
    jest.useRealTimers();
  });

  test('a development build runs the node on freedom-ipfsd, in its data and lock directories', async () => {
    const ctx = loadIpfsManagerModule();

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(1);
    expect(ctx.serviceInstances[0].config).toMatchObject({
      dataDir: NATIVE_IPFS_DATA_DIR,
      lockDir: '/tmp/freedom-locks',
      shellVersion: '0.9.0-test',
    });
    // The network policy every instance starts under: `direct` until the
    // Tor setting exists, the same object the private instances get.
    expect(ctx.serviceInstances[0].config.network.current()).toEqual({ mode: 'direct' });
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Node: freedom-ipfs 0.4.6');
    expect(ctx.mod.checkHealth()).toBe(true);
  });

  // No backend switch: a development build and a packaged one run the same
  // node, with nothing to warn about.
  test.each([
    ['a development build', false],
    ['a packaged build', true],
  ])('%s runs the node on freedom-ipfsd', async (_label, isPackaged) => {
    const ctx = loadIpfsManagerModule({ isPackaged });

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(1);
    expect(ctx.serviceInstances[0].start).toHaveBeenCalledTimes(1);
    expect(ctx.log.warn).not.toHaveBeenCalled();
  });

  // freedom-core design 0010: main checks the data directory before the
  // spawn, and a refusal says why.
  test('the node gets the grant check, and a start it fails shows its reason', async () => {
    const reason = "freedom-ipfs data directory overlaps another component's directory";
    const ctx = loadIpfsManagerModule({ serviceStartOk: false, serviceFailureReason: reason });
    ctx.mod.registerIpfsIpc();

    const result = await ctx.ipcMain.invoke(IPC.IPFS_START);

    expect(typeof ctx.serviceInstances[0].config.checkGrant).toBe('function');
    expect(result).toEqual({ status: 'error', error: reason });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ipfs', 'Node failed to start');
  });

  // Design 0010, "Main's check": a relative data directory (an override as
  // written) is resolved once, and that one absolute path is both what the
  // check compares and what freedom-ipfsd gets.
  test('the service gets the very absolute path the grant check is asked about', async () => {
    const ctx = loadIpfsManagerModule({ ipfsDataDir: path.join('relative', 'ipfs-data') });

    await ctx.mod.startIpfs();

    const resolved = path.resolve('relative', 'ipfs-data', 'freedom-ipfs');
    expect(ctx.fsMock.mkdirSync).toHaveBeenCalledWith(resolved, { recursive: true });
    const { config } = ctx.serviceInstances[0];
    expect(config.dataDir).toBe(resolved);
    expect(config.checkGrant()).toBeNull();
    expect(ctx.ipfsGrantRefusal).toHaveBeenCalledWith(resolved);
  });

  test("a node waiting for Tor's endpoint stays starting, and says so", async () => {
    const ctx = loadIpfsManagerModule({
      serviceStartPending: true,
      settings: { routeIpfsThroughTor: true },
    });
    ctx.mod.registerIpfsIpc();

    ctx.mod.startIpfs();
    await new Promise((resolve) => setImmediate(resolve));
    const node = ctx.serviceInstances[0];
    node.config.onChange('waiting', node);

    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Waiting for Tor');
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'starting',
    });
    // A node that is neither starting nor serving says nothing.
    ctx.setStatusMessage.mockClear();
    node.config.onChange('waiting', {});
    expect(ctx.setStatusMessage).not.toHaveBeenCalled();
  });

  test('no binary: an error, and nothing spawned', async () => {
    const ctx = loadIpfsManagerModule({ serviceAvailable: false });
    ctx.mod.registerIpfsIpc();

    await ctx.mod.startIpfs();

    expect(ctx.serviceInstances).toHaveLength(0);
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'error',
      error: 'freedom-ipfsd binary not found',
    });
    await expect(ctx.ipcMain.invoke(IPC.IPFS_CHECK_BINARY)).resolves.toEqual({
      available: false,
    });
  });

  // Step 8, B1: the profile's "Route IPFS through Tor" setting is the policy's
  // predicate, and its change is a change of policy (B3).
  describe('Route IPFS through Tor', () => {
    test('off, the default: direct, and Tor is never asked', async () => {
      const ctx = loadIpfsManagerModule();
      await ctx.mod.startIpfs();
      const network = ctx.serviceInstances[0].config.network;
      const heard = jest.fn();
      network.subscribe(heard);
      ctx.offerTor({ ip: '127.0.0.1', port: 9150 });
      expect(network.current()).toEqual({ mode: 'direct' });
      expect(heard).not.toHaveBeenCalled();
      expect(ctx.torListeners.size).toBe(0);
    });

    test("on: socks5 to Tor's endpoint, the same policy for the profile and private windows", async () => {
      const ctx = loadIpfsManagerModule({ settings: { routeIpfsThroughTor: true } });
      await ctx.mod.startIpfs();
      const network = ctx.serviceInstances[0].config.network;
      // No endpoint yet: no policy, and nothing falls back to direct.
      expect(network.current()).toBeNull();
      ctx.offerTor({ ip: '127.0.0.1', port: 9150 });
      expect(network.current()).toEqual({ mode: 'socks5', ip: '127.0.0.1', port: 9150 });
      expect(ctx.privateInstances[0].config.network).toBe(network);
    });

    test('switching it is a change of policy that every instance hears; other settings are none', async () => {
      const ctx = loadIpfsManagerModule();
      await ctx.mod.startIpfs();
      const network = ctx.serviceInstances[0].config.network;
      const heard = jest.fn();
      network.subscribe(heard);
      ctx.offerTor({ ip: '127.0.0.1', port: 9150 });

      ctx.changeSettings({ showIpfsProgressStatus: true });
      expect(heard).not.toHaveBeenCalled();

      ctx.changeSettings({ routeIpfsThroughTor: true });
      expect(heard).toHaveBeenLastCalledWith({ mode: 'socks5', ip: '127.0.0.1', port: 9150 });
      // Watched now: Tor's endpoint moving is heard too.
      ctx.offerTor({ ip: '127.0.0.1', port: 9151 });
      expect(heard).toHaveBeenLastCalledWith({ mode: 'socks5', ip: '127.0.0.1', port: 9151 });

      ctx.changeSettings({ routeIpfsThroughTor: false });
      expect(heard).toHaveBeenLastCalledWith({ mode: 'direct' });
      expect(heard).toHaveBeenCalledTimes(3);
      expect(ctx.torListeners.size).toBe(0);
    });
  });

  test('ipfsBackend() binds the pair serving at admission; its lease holds nothing', async () => {
    const ctx = loadIpfsManagerModule();
    await ctx.mod.startIpfs();
    const node = ctx.serviceInstances[0];
    const captured = node.pair;

    const backend = ctx.mod.ipfsBackend({ partition: null });
    expect(backend.ref).toEqual({ ipfs: 'native', up: true });
    expect(backend.url).toBeNull();
    expect(() => backend.release()).not.toThrow();
    // A later pair (a restart) doesn't redirect the captured backend.
    node.pair = { instance: 'p-2' };
    const init = { path: '/ipfs/bafy', method: 'GET', headers: new Headers() };
    await backend.request(init);
    expect(node.request).toHaveBeenCalledWith(captured, init);
  });

  // Step 7, "Private windows": a private partition is served by an instance of
  // its own, pinned by the capture's lease; the profile's partition by the
  // profile's instance, as before.
  test("a private partition's capture leases its own instance, which serves it, and its release gives the pin back", async () => {
    const ctx = loadIpfsManagerModule();
    await ctx.mod.startIpfs();
    const [privates] = ctx.privateInstances;
    // The profile's network policy: `direct` until the Tor setting exists.
    expect(privates.config).toEqual({
      shellVersion: '0.9.0-test',
      network: expect.objectContaining({ current: expect.any(Function) }),
    });
    expect(privates.config.network.current()).toEqual({ mode: 'direct' });

    const backend = ctx.mod.ipfsBackend({ partition: 'private-a' });
    expect(backend.ref).toEqual({ ipfs: 'native', up: true });
    expect(privates.lease).toHaveBeenCalledWith('private-a');
    const init = { path: '/ipfs/bafy', method: 'GET', headers: new Headers() };
    const res = await backend.request(init);
    expect(await res.text()).toBe('private-body');
    expect(privates.leases[0].request).toHaveBeenCalledWith(init);
    expect(ctx.serviceInstances[0].request).not.toHaveBeenCalled();
    backend.release();
    expect(privates.leases[0].release).toHaveBeenCalledTimes(1);

    // The profile's partition takes no lease of them.
    await ctx.mod.ipfsBackend({ partition: null }).request(init);
    expect(ctx.serviceInstances[0].request).toHaveBeenCalledTimes(1);
    expect(privates.lease).toHaveBeenCalledTimes(1);
  });

  test("capacity is BackendBusy from the capture; readiness is the profile's node's, and the instances' own", async () => {
    const full = loadIpfsManagerModule({ privatesFull: true });
    await full.mod.startIpfs();
    expect(() => full.mod.ipfsBackend({ partition: 'private-ninth' })).toThrow(
      expect.objectContaining({ name: 'BackendBusy' })
    );

    for (const options of [{ isHealthy: false }, { privatesUp: false }]) {
      const ctx = loadIpfsManagerModule(options);
      await ctx.mod.startIpfs();
      const backend = ctx.mod.ipfsBackend({ partition: 'private-a' });
      expect(backend.ref).toEqual({ ipfs: 'native', up: false });
      await expect(backend.request({ path: '/ipfs/bafy' })).rejects.toThrow(
        'freedom-ipfs native node is not running'
      );
      expect(() => backend.release()).not.toThrow();
      expect(ctx.privateInstances[0].lease).not.toHaveBeenCalled();
    }
  });

  test("a closed private session closes its partition's instance", async () => {
    const ctx = loadIpfsManagerModule();
    ctx.closeSession('private-early');
    await ctx.mod.startIpfs();
    ctx.closeSession('private-a');
    expect(ctx.privateInstances[0].closed).toEqual(['private-a']);
  });

  test('the private instances are made with the service node, and stopped with it, on a stop and on a failure', async () => {
    const ctx = loadIpfsManagerModule();
    await ctx.mod.startIpfs();
    await ctx.mod.stopIpfs();
    expect(ctx.privateInstances[0].stop).toHaveBeenCalledTimes(1);

    await ctx.mod.startIpfs();
    expect(ctx.privateInstances).toHaveLength(2);
    ctx.serviceInstances[1].config.onFailure(
      'freedom-ipfs service exited',
      ctx.serviceInstances[1]
    );
    expect(ctx.privateInstances[1].stop).toHaveBeenCalledTimes(1);
    // Down with its node: nothing more is leased.
    const backend = ctx.mod.ipfsBackend({ partition: 'private-a' });
    expect(backend.ref.up).toBe(false);
    expect(ctx.privateInstances[1].lease).not.toHaveBeenCalled();
    ctx.closeSession('private-a');
    expect(ctx.privateInstances[1].closed).toEqual([]);
  });

  test("a node that isn't healthy: down, and a request rejects as not running", async () => {
    const ctx = loadIpfsManagerModule({ isHealthy: false });
    await ctx.mod.startIpfs();

    const backend = ctx.mod.ipfsBackend();
    expect(backend.ref).toEqual({ ipfs: 'native', up: false });
    await expect(backend.request({ path: '/ipfs/bafy' })).rejects.toThrow(
      'freedom-ipfs native node is not running'
    );
    expect(ctx.serviceInstances[0].request).not.toHaveBeenCalled();
  });

  test('the service supervises itself: no manager check fails it, however long it is down', async () => {
    jest.useFakeTimers();
    const ctx = loadIpfsManagerModule({ isHealthy: false });
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();

    jest.advanceTimersByTime(30_000);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();

    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'running',
    });
    expect(ctx.serviceInstances[0].stop).not.toHaveBeenCalled();
  });

  test('a restart: STARTING while the service is down, RUNNING once it is back', async () => {
    const window = createWindowMock();
    const ctx = loadIpfsManagerModule({ windows: [window] });
    await ctx.mod.startIpfs();
    const { onChange } = ctx.serviceInstances[0].config;

    onChange('restarting', ctx.serviceInstances[0]);
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Node restarting');
    expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.IPFS_STATUS_UPDATE, {
      status: 'starting',
      error: null,
    });
    onChange('running', ctx.serviceInstances[0]);
    expect(ctx.setStatusMessage).toHaveBeenLastCalledWith('ipfs', 'Node: freedom-ipfs 0.4.6');
    expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.IPFS_STATUS_UPDATE, {
      status: 'running',
      error: null,
    });
  });

  test("giving up shows today's text, and the node is stopped", async () => {
    const ctx = loadIpfsManagerModule();
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    const node = ctx.serviceInstances[0];

    node.config.onFailure('freedom-ipfs service exited', node);

    expect(ctx.setErrorState).toHaveBeenLastCalledWith(
      'ipfs',
      'Node unavailable. Restart IPFS from the nodes menu.'
    );
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'error',
      error: 'freedom-ipfs service exited',
    });
    expect(node.stop).toHaveBeenCalled();
  });

  // 0007, "Startup and shutdown": the start lasts until the first stats
  // reply, which a wedged service may never give; a stop mustn't queue behind
  // it, or quit outlasts IPFS's 5 s.
  describe('a stop while the start is pending', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    test('stops the node at once; STOPPED waits for its shutdown, and RUNNING never comes', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      ctx.mod.registerIpfsIpc();
      const starting = ctx.mod.startIpfs();
      await flush();
      const node = ctx.serviceInstances[0];
      expect(node.start).toHaveBeenCalledTimes(1);
      const shutdown = deferred();
      node.shutdown = shutdown.promise;

      const stopping = ctx.mod.stopIpfs();
      expect(node.stop).toHaveBeenCalledTimes(1);
      await starting;
      await flush();
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'stopping',
      });

      shutdown.resolve();
      await stopping;
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'stopped',
        error: null,
      });
      expect(ctx.setStatusMessage).not.toHaveBeenCalledWith('ipfs', 'Node failed to start');
      expect(ctx.setStatusMessage).not.toHaveBeenCalledWith('ipfs', 'Node: freedom-ipfs 0.4.6');
      expect(ctx.mod.checkHealth()).toBe(false);
    });

    test('a start requested after it waits for the shutdown, then starts a new node', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      ctx.mod.startIpfs();
      await flush();
      const first = ctx.serviceInstances[0];
      const shutdown = deferred();
      first.shutdown = shutdown.promise;

      const stopping = ctx.mod.stopIpfs();
      const restarting = ctx.mod.startIpfs();
      await flush();
      expect(ctx.serviceInstances).toHaveLength(1);

      shutdown.resolve();
      await stopping;
      await flush();
      expect(ctx.serviceInstances).toHaveLength(2);
      ctx.serviceInstances[1].settleStart(true);
      await restarting;
      expect(ctx.mod.checkHealth()).toBe(true);
      expect(first.stop).toHaveBeenCalledTimes(1);
    });

    test('a start and a stop in one turn: the start is cancelled, and no process is spawned', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      ctx.mod.registerIpfsIpc();

      const starting = ctx.mod.startIpfs();
      const stopping = ctx.mod.stopIpfs();
      await Promise.all([starting, stopping]);

      expect(ctx.serviceInstances).toHaveLength(0);
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'stopped',
        error: null,
      });
    });

    test('stop, start, stop during the first shutdown: the queued start is cancelled', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      ctx.mod.startIpfs();
      await flush();
      const first = ctx.serviceInstances[0];
      const shutdown = deferred();
      first.shutdown = shutdown.promise;

      const stopped = ctx.mod.stopIpfs();
      await flush();
      ctx.mod.startIpfs();
      // In a later turn, as a user's clicks are.
      await flush();
      const stoppedAgain = ctx.mod.stopIpfs();
      await flush();
      expect(ctx.serviceInstances).toHaveLength(1);
      shutdown.resolve();
      await Promise.all([stopped, stoppedAgain]);

      expect(ctx.serviceInstances).toHaveLength(1);
      expect(first.stop).toHaveBeenCalledTimes(1);
      expect(ctx.mod.checkHealth()).toBe(false);
    });

    // A start queued before a stop is cancelled before it makes its node.
    test('a start and stop in one turn: the start is cancelled, and no node is made', async () => {
      const ctx = loadIpfsManagerModule();
      ctx.mod.registerIpfsIpc();

      await Promise.all([ctx.mod.startIpfs(), ctx.mod.stopIpfs()]);

      expect(ctx.serviceInstances).toHaveLength(0);
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'stopped',
        error: null,
      });
    });

    test("a stop while a start waits for a failed node's stop cancels that start", async () => {
      const ctx = loadIpfsManagerModule();
      ctx.mod.registerIpfsIpc();
      await ctx.mod.startIpfs();
      const failed = ctx.serviceInstances[0];
      const cleanup = deferred();
      failed.shutdown = cleanup.promise;
      failed.config.onFailure('freedom-ipfs service exited', failed);
      expect(failed.stop).toHaveBeenCalledTimes(1);

      const restarting = ctx.mod.startIpfs();
      await flush();
      const stopping = ctx.mod.stopIpfs();
      await flush();
      cleanup.resolve();
      await Promise.all([restarting, stopping]);

      expect(ctx.serviceInstances).toHaveLength(1);
      await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
        status: 'stopped',
      });
    });

    // A profile switched to disabled stops its node (syncProfileMode): it
    // takes a pending start over as stopIpfs() does, not after it.
    test.each([
      ['a packaged build', true],
      ['a development build', false],
    ])(
      '%s: a profile switched to disabled takes a pending start over at once',
      async (_label, isPackaged) => {
        const activeProfile = { metadata: { nodes: { ipfs: { mode: 'bundled' } } } };
        const ctx = loadIpfsManagerModule({ serviceStartPending: true, isPackaged, activeProfile });
        ctx.mod.startIpfs();
        await flush();
        const node = ctx.serviceInstances[0];
        const shutdown = deferred();
        node.shutdown = shutdown.promise;

        activeProfile.metadata.nodes.ipfs = { mode: 'disabled' };
        const syncing = ctx.mod.syncProfileMode();
        expect(node.stop).toHaveBeenCalledTimes(1);
        shutdown.resolve();
        await syncing;

        expect(ctx.serviceInstances).toHaveLength(1);
        expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
          'ipfs',
          'Node disabled for this profile'
        );
        expect(ctx.mod.checkHealth()).toBe(false);
      }
    );

    test("a profile switched to disabled while a start waits for a failed node's stop: no new node", async () => {
      const activeProfile = { metadata: { nodes: { ipfs: { mode: 'bundled' } } } };
      const ctx = loadIpfsManagerModule({ activeProfile });
      await ctx.mod.startIpfs();
      const failed = ctx.serviceInstances[0];
      const cleanup = deferred();
      failed.shutdown = cleanup.promise;
      failed.config.onFailure('freedom-ipfs service exited', failed);

      const restarting = ctx.mod.startIpfs();
      await flush();
      activeProfile.metadata.nodes.ipfs = { mode: 'disabled' };
      const syncing = ctx.mod.syncProfileMode();
      cleanup.resolve();
      await Promise.all([restarting, syncing]);

      expect(ctx.serviceInstances).toHaveLength(1);
      expect(ctx.setStatusMessage).toHaveBeenLastCalledWith(
        'ipfs',
        'Node disabled for this profile'
      );
    });

    test('a second stop meanwhile stops the node once', async () => {
      const ctx = loadIpfsManagerModule({ serviceStartPending: true });
      ctx.mod.startIpfs();
      await flush();
      const node = ctx.serviceInstances[0];

      await Promise.all([ctx.mod.stopIpfs(), ctx.mod.stopIpfs()]);
      expect(node.stop).toHaveBeenCalledTimes(1);
    });
  });

  test("the diagnostics are the service's stats, store and budgets with them, asked again", async () => {
    const ctx = loadIpfsManagerModule();
    await ctx.mod.startIpfs();
    const node = ctx.serviceInstances[0];
    node.refreshStats.mockClear();

    expect(ctx.mod.getNativeDiagnostics()).toEqual({
      progress: '{"active":[],"events":[]}',
      nativeGatewayStats: '{"active_native_handles":2}',
      nativeVersion: '0.4.6',
      nativeBuildInfo: JSON.stringify({
        name: 'freedom-ipfs',
        version: '0.4.6',
        service: { version: '0.1.0' },
      }),
      nativeServiceStats: '{"store":{"block_count":3},"budget":{}}',
    });
    expect(node.refreshStats).toHaveBeenCalledTimes(1);
  });
});

// freedom-core design 0009: "Verify content from this node", the gateway's
// trustless probe at activation, and both in the backend each request
// captures (Modes, Verify plans; step 6, amendment 2's `car`).
describe('verification of an external gateway', () => {
  const GATEWAY = 'http://127.0.0.1:8080';
  const realFetch = global.fetch;

  afterEach(async () => {
    for (const ctx of loadedContexts.splice(0)) {
      await ctx.mod.stopIpfs();
    }
    global.fetch = realFetch;
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  const drainMicrotasks = async () => {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  };

  // A gateway answering the probes as `answers` says: `raw` and `car` are the
  // trustless probe's responses (a Response, or a function of the request
  // init), and everything else is content.
  function gatewayAnswering({ up = () => true, raw, car } = {}) {
    return jest.fn(async (url, init) => {
      const target = String(url);
      if (!up()) return new Response('bad gateway', { status: 502 });
      if (target.endsWith(GATEWAY_PROBE_PATH)) return gatewayProbeResponse();
      if (target.endsWith(RAW_PROBE_PATH)) {
        return typeof raw === 'function'
          ? raw(init)
          : (raw ?? new Response(null, { status: 200, headers: { 'content-type': RAW_TYPE } }));
      }
      if (target.endsWith(CAR_PROBE_PATH)) {
        return typeof car === 'function'
          ? car(init)
          : (car ?? new Response(null, { status: 200, headers: { 'content-type': CAR_TYPE } }));
      }
      return new Response('external-body', { status: 200 });
    });
  }

  const probesOf = (fetchMock) =>
    fetchMock.mock.calls
      .map(([url]) => String(url).slice(GATEWAY.length))
      .filter((target) => target === RAW_PROBE_PATH || target === CAR_PROBE_PATH);

  function profileWith(ipfs) {
    return {
      metadata: { nodes: { ipfs: { mode: 'external', externalGateway: GATEWAY, ...ipfs } } },
    };
  }

  async function startExternal({ ipfs = {}, attached = true, settings, ...answers } = {}) {
    global.fetch = gatewayAnswering(answers);
    const activeProfile = profileWith(ipfs);
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile,
      verifierAttached: attached,
      settings,
    });
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    return { ctx, activeProfile };
  }

  const backendOf = (ctx) => {
    const { ref, car } = ctx.mod.ipfsBackend();
    return { ref, car };
  };

  test('on by default: a gateway with raw blocks and ordered CARs verifies, with `car`', async () => {
    const { ctx } = await startExternal();
    expect(backendOf(ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true, verify: true },
      car: true,
    });
    expect(ctx.mod.getExternalGatewaySupport()).toEqual({ raw: true, car: true });
    expect(ctx.mod.getNativeDiagnostics().externalSupport).toEqual({ raw: true, car: true });
  });

  test('the probe: two requests after bafkqaaa, each with its Accept, never following', async () => {
    const { ctx } = await startExternal();
    const calls = global.fetch.mock.calls.map(([url, init]) => [String(url), init]);
    const targets = calls.map(([url]) => url.slice(GATEWAY.length));
    // The reachability probe first, then the trustless one, before anything
    // is served (the Kubo version probe goes elsewhere).
    expect(targets.filter((t) => t.startsWith('/ipfs/'))).toEqual([
      GATEWAY_PROBE_PATH,
      RAW_PROBE_PATH,
      CAR_PROBE_PATH,
    ]);
    const init = (target) => calls.find(([url]) => url === `${GATEWAY}${target}`)[1];
    expect(init(RAW_PROBE_PATH)).toMatchObject({
      method: 'GET',
      headers: { Accept: RAW_TYPE },
      redirect: 'manual',
    });
    expect(init(CAR_PROBE_PATH)).toMatchObject({
      method: 'GET',
      headers: { Accept: CAR_TYPE },
      redirect: 'manual',
    });
    expect(ctx.log.info).toHaveBeenCalledWith(
      '[IPFS] External gateway serves raw blocks: yes, ordered CARs: yes'
    );
  });

  test('raw blocks without ordered CARs: verified, every block fetched raw', async () => {
    for (const car of [
      new Response(null, {
        status: 200,
        headers: { 'content-type': 'application/vnd.ipld.car; version=1' },
      }),
      new Response('nope', { status: 400 }),
      () => Promise.reject(new TypeError('fetch failed')),
    ]) {
      const { ctx } = await startExternal({ car });
      expect(backendOf(ctx)).toEqual({
        ref: { ipfs: 'gateway', up: true, verify: true },
        car: false,
      });
      expect(ctx.mod.getExternalGatewaySupport()).toEqual({ raw: true, car: false });
      await ctx.mod.stopIpfs();
    }
  });

  test('a gateway without raw blocks is `unsupported`, with no `verify` and no `car`', async () => {
    for (const raw of [
      // A gateway that ignores `format`, a dev server, a refusal, a
      // redirect (not followed), a network failure.
      new Response('', { status: 200, headers: { 'content-type': 'text/plain' } }),
      new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      new Response('not acceptable', { status: 406 }),
      new Response(null, { status: 301, headers: { location: '/elsewhere' } }),
      () => Promise.reject(new TypeError('fetch failed')),
    ]) {
      // Its CAR answer counts for nothing without raw blocks.
      const { ctx } = await startExternal({ raw });
      expect(backendOf(ctx)).toEqual({
        ref: { ipfs: 'gateway', up: true, unsupported: true },
        car: false,
      });
      expect(ctx.mod.getExternalGatewaySupport()).toEqual({ raw: false, car: false });
      await ctx.mod.stopIpfs();
    }
  });

  test('a probe that never answers is bounded, and reads as no raw blocks', async () => {
    jest.useFakeTimers();
    const hang = (init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        );
      });
    global.fetch = gatewayAnswering({ raw: hang, car: hang });
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile: profileWith({}),
      verifierAttached: true,
    });
    ctx.mod.registerIpfsIpc();
    const started = ctx.mod.startIpfs();
    await drainMicrotasks();
    // Not serving until the probe is over.
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'starting',
    });
    await jest.advanceTimersByTimeAsync(2000);
    await started;
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'running',
    });
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true, unsupported: true });
  });

  test('with the setting off, the two-key reference and no `car`, the probe still asked', async () => {
    const { ctx } = await startExternal({ ipfs: { verify: false } });
    expect(backendOf(ctx)).toEqual({ ref: { ipfs: 'gateway', up: true }, car: false });
    // Probed all the same, so turning the setting on needs no restart.
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);
    expect(ctx.mod.getExternalGatewaySupport()).toEqual({ raw: true, car: true });

    // Off on an unsupported gateway: nothing either.
    await ctx.mod.stopIpfs();
    const unsupported = await startExternal({
      ipfs: { verify: false },
      raw: new Response('', { status: 404 }),
    });
    expect(backendOf(unsupported.ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true },
      car: false,
    });
  });

  // The nodes panel's "This gateway doesn't serve verifiable responses" reads
  // both off the status its stats poll already asks for.
  test("the nodes panel's poll carries the probe's result and the setting", async () => {
    const { ctx, activeProfile } = await startExternal({
      raw: new Response('', { status: 404 }),
    });
    const polled = async () =>
      (await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true })).diagnostics;

    expect(await polled()).toMatchObject({
      externalSupport: { raw: false, car: false },
      externalVerify: true,
    });
    // The switch is read at each poll, as a capture reads it: no restart and
    // no new probe.
    activeProfile.metadata.nodes.ipfs.verify = false;
    expect(await polled()).toMatchObject({
      externalSupport: { raw: false, car: false },
      externalVerify: false,
    });
    activeProfile.metadata.nodes.ipfs.verify = true;
    expect((await polled()).externalVerify).toBe(true);
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);

    // No gateway serving: no probe's result, and nothing about the setting.
    await ctx.mod.stopIpfs();
    const stopped = await polled();
    expect(stopped.externalSupport).toBeUndefined();
    expect(stopped.externalVerify).toBeUndefined();
  });

  // The nodes panel's "Your external node served content that failed
  // verification" (0009, Failures) reads main's count off the same poll.
  test("the nodes panel's poll carries the serving gateway's verification failures", async () => {
    const { ctx } = await startExternal();
    const failures = require('./dweb/verify-failures');
    failures._resetVerificationFailures();
    const polled = async () =>
      (await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS, { nodeStats: true })).diagnostics
        .externalVerifyFailures;

    expect(await polled()).toBe(0);
    // A request that captured this gateway, and failed verification twice.
    const captured = ctx.mod.ipfsBackend();
    expect(captured.url).toBe(GATEWAY);
    failures.noteVerificationFailure(captured);
    failures.noteVerificationFailure(captured);
    expect(await polled()).toBe(2);
    // Another gateway's failure (a request captured before a switch) isn't
    // this one's, and leaves its count.
    failures.noteVerificationFailure({ ...captured, url: 'https://other.example' });
    expect(await polled()).toBe(2);

    // 10 minutes after the last failure, the notice goes (counted afresh on
    // the fake clock).
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      failures._resetVerificationFailures();
      failures.noteVerificationFailure(captured);
      expect(await polled()).toBe(1);
      jest.advanceTimersByTime(failures.FAILURE_WINDOW_MS);
      expect(await polled()).toBe(0);
    } finally {
      jest.useRealTimers();
    }

    // No gateway serving: nothing about one.
    failures.noteVerificationFailure(captured);
    await ctx.mod.stopIpfs();
    expect((await ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).diagnostics.externalVerifyFailures)
      .toBeUndefined();
  });

  test('without the verifier attached, the count stays 0', async () => {
    const { ctx } = await startExternal({ attached: false });
    const failures = require('./dweb/verify-failures');
    failures._resetVerificationFailures();
    // Its capture keeps the two-key reference: no verify plan, so no
    // failure can be counted against it.
    const captured = ctx.mod.ipfsBackend();
    expect(captured.ref).toEqual({ ipfs: 'gateway', up: true });
    failures.noteVerificationFailure(captured);
    expect(ctx.mod.getNativeDiagnostics().externalVerifyFailures).toBe(0);
  });

  test('a change of the setting applies to the backends captured after it (Binding)', async () => {
    const { ctx, activeProfile } = await startExternal();
    const before = ctx.mod.ipfsBackend();
    activeProfile.metadata.nodes.ipfs.verify = false;
    const off = ctx.mod.ipfsBackend();
    activeProfile.metadata.nodes.ipfs.verify = true;
    const on = ctx.mod.ipfsBackend();

    // A captured backend keeps what it was captured with.
    expect(before.ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
    expect(before.car).toBe(true);
    expect(off.ref).toEqual({ ipfs: 'gateway', up: true });
    expect(off.car).toBe(false);
    expect(on.ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
    // No probe for either change: the result is the activation's.
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);
  });

  test('without the verifier attached, the two-key reference', async () => {
    const { ctx } = await startExternal({ attached: false });
    expect(backendOf(ctx)).toEqual({ ref: { ipfs: 'gateway', up: true }, car: false });
    // The probe's result is kept all the same.
    expect(ctx.mod.getExternalGatewaySupport()).toEqual({ raw: true, car: true });
    ctx.verifier.attached = true;
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
    ctx.verifier.attached = false;
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true });
  });

  test('the result is fixed for the activation: a gateway that stops serving raw blocks fails, not falls back', async () => {
    jest.useFakeTimers();
    let serving = true;
    global.fetch = gatewayAnswering({
      raw: () =>
        serving
          ? new Response(null, { status: 200, headers: { 'content-type': RAW_TYPE } })
          : new Response('gone', { status: 404 }),
    });
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile: profileWith({}),
      verifierAttached: true,
    });
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    serving = false;
    // The 5 s health checks go on probing bafkqaaa, never the trustless forms.
    await jest.advanceTimersByTimeAsync(15000);
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true, verify: true });

    // A new activation probes again.
    await ctx.mod.stopIpfs();
    expect(ctx.mod.getExternalGatewaySupport()).toBeNull();
    await ctx.mod.startIpfs();
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true, unsupported: true });
  });

  test('a gateway that was down at start is probed when it comes up, before it serves', async () => {
    jest.useFakeTimers();
    let up = false;
    global.fetch = gatewayAnswering({ up: () => up });
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile: profileWith({}),
      verifierAttached: true,
    });
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'error',
    });
    // Standing by: the native node's absence, and no probe's result.
    expect(backendOf(ctx).ref).toEqual({ ipfs: 'native', up: false });
    expect(ctx.mod.getExternalGatewaySupport()).toBeNull();
    expect(probesOf(global.fetch)).toEqual([]);

    up = true;
    await jest.advanceTimersByTimeAsync(5000);
    await drainMicrotasks();
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'running',
    });
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);
    expect(backendOf(ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true, verify: true },
      car: true,
    });
  });

  test('a standby whose state moves on while its probe is out does not activate', async () => {
    jest.useFakeTimers();
    let up = false;
    let releaseRaw;
    global.fetch = gatewayAnswering({
      up: () => up,
      raw: () =>
        new Promise((resolve) => {
          releaseRaw = () =>
            resolve(new Response(null, { status: 200, headers: { 'content-type': RAW_TYPE } }));
        }),
    });
    const ctx = loadIpfsManagerModule({
      serviceAvailable: false,
      activeProfile: profileWith({}),
      verifierAttached: true,
    });
    ctx.mod.registerIpfsIpc();
    await ctx.mod.startIpfs();
    up = true;
    await jest.advanceTimersByTimeAsync(5000);
    await drainMicrotasks();
    expect(releaseRaw).toBeDefined();
    // The user stops the node while the trustless probe is out.
    await ctx.mod.stopIpfs();
    releaseRaw();
    await drainMicrotasks();
    await expect(ctx.ipcMain.invoke(IPC.IPFS_GET_STATUS)).resolves.toMatchObject({
      status: 'stopped',
    });
    expect(ctx.mod.getExternalGatewaySupport()).toBeNull();
    expect(ctx.mod.ipfsBackend().ref).toEqual({ ipfs: 'native', up: false });
  });

  // Strict mode (0009, Strict mode): the profile's "Load only verified
  // content from external nodes", read when the backend is captured.
  const STRICT = { loadOnlyVerifiedContent: true };

  test('strict mode adds `strict` to the gateway, whatever its verification', async () => {
    const verified = await startExternal({ settings: STRICT });
    expect(backendOf(verified.ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true, verify: true, strict: true },
      car: true,
    });
    await verified.ctx.mod.stopIpfs();
    // A gateway without raw blocks: the core refuses its content with
    // strict mode's second message.
    const unsupported = await startExternal({
      settings: STRICT,
      raw: new Response('', { status: 404 }),
    });
    expect(backendOf(unsupported.ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true, unsupported: true, strict: true },
      car: false,
    });
    await unsupported.ctx.mod.stopIpfs();
    // Verification off: its first.
    const off = await startExternal({ settings: STRICT, ipfs: { verify: false } });
    expect(backendOf(off.ctx)).toEqual({
      ref: { ipfs: 'gateway', up: true, strict: true },
      car: false,
    });
  });

  test('strict mode is off by default, and on only for `true`', async () => {
    for (const value of [undefined, false, 'true', 1, null]) {
      const { ctx } = await startExternal({ settings: { loadOnlyVerifiedContent: value } });
      expect(backendOf(ctx).ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
      await ctx.mod.stopIpfs();
    }
  });

  test('a change of strict mode applies to the backends captured after it (Binding)', async () => {
    const { ctx } = await startExternal();
    const before = ctx.mod.ipfsBackend();
    ctx.changeSettings(STRICT);
    const on = ctx.mod.ipfsBackend();
    ctx.changeSettings({ loadOnlyVerifiedContent: false });
    const off = ctx.mod.ipfsBackend();
    expect(before.ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
    expect(on.ref).toEqual({ ipfs: 'gateway', up: true, verify: true, strict: true });
    expect(off.ref).toEqual({ ipfs: 'gateway', up: true, verify: true });
    // Nothing restarts or probes again for it.
    expect(probesOf(global.fetch)).toEqual([RAW_PROBE_PATH, CAR_PROBE_PATH]);
  });

  test('strict mode without the verifier attached: the two-key reference', async () => {
    const { ctx } = await startExternal({ settings: STRICT, attached: false });
    expect(backendOf(ctx)).toEqual({ ref: { ipfs: 'gateway', up: true }, car: false });
    const off = await startExternal({
      settings: STRICT,
      attached: false,
      ipfs: { verify: false },
    });
    expect(backendOf(off.ctx).ref).toEqual({ ipfs: 'gateway', up: true });
    off.ctx.verifier.attached = true;
    expect(backendOf(off.ctx).ref).toEqual({ ipfs: 'gateway', up: true, strict: true });
  });

  test('strict mode leaves the bundled node, and a private instance, untouched', async () => {
    const ctx = loadIpfsManagerModule({
      activeProfile: { metadata: { nodes: { ipfs: { mode: 'managed' } } } },
      verifierAttached: true,
      settings: STRICT,
    });
    await ctx.mod.startIpfs();
    expect(ctx.mod.ipfsBackend().ref).toEqual({ ipfs: 'native', up: true });
    const priv = ctx.mod.ipfsBackend({ partition: 'private-1' });
    expect(priv.ref).toEqual({ ipfs: 'native', up: true });
    priv.release();
  });

  test('the bundled node keeps its two-key reference, with the setting and the verifier', async () => {
    const ctx = loadIpfsManagerModule({
      activeProfile: { metadata: { nodes: { ipfs: { mode: 'managed', verify: true } } } },
      verifierAttached: true,
    });
    await ctx.mod.startIpfs();
    expect(ctx.mod.ipfsBackend().ref).toEqual({ ipfs: 'native', up: true });
    expect(ctx.mod.ipfsBackend().car).toBeUndefined();
    expect(ctx.mod.getExternalGatewaySupport()).toBeNull();
  });
});

const path = require('path');
const IPC = require('../shared/ipc-channels');
// The real fs and private-files.js, loaded before any test mocks fs: the
// tests with `realPrivateFiles` hand the data directory's handles to them,
// over a real temporary directory.
const realFs = require('fs');
const os = require('os');
const realPrivateFiles = require('./private-files');
const {
  createAppMock,
  createIpcMainMock,
  loadMainModule,
} = require('../../test/helpers/main-process-test-utils');

const PROJECT_ROOT = path.join(__dirname, '..', '..');
const DEFAULT_USER_DATA_DIR = '/tmp/freedom-user-data';

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve());
}

function createProcessMock(binary, options = {}) {
  const listeners = new Map();
  const onceListeners = new Map();
  const stdoutListeners = new Map();
  const stderrListeners = new Map();

  const emitAll = (store, event, args) => {
    for (const handler of store.get(event) || []) {
      handler(...args);
    }
  };

  const proc = {
    binary,
    kills: [],
    stdout: {
      on: jest.fn((event, handler) => {
        if (!stdoutListeners.has(event)) {
          stdoutListeners.set(event, []);
        }
        stdoutListeners.get(event).push(handler);
      }),
    },
    stderr: {
      on: jest.fn((event, handler) => {
        if (!stderrListeners.has(event)) {
          stderrListeners.set(event, []);
        }
        stderrListeners.get(event).push(handler);
      }),
    },
    on: jest.fn((event, handler) => {
      if (!listeners.has(event)) {
        listeners.set(event, []);
      }
      listeners.get(event).push(handler);
    }),
    once: jest.fn((event, handler) => {
      if (!onceListeners.has(event)) {
        onceListeners.set(event, []);
      }
      onceListeners.get(event).push(handler);
    }),
    emit(event, ...args) {
      emitAll(listeners, event, args);
      const oneTimeHandlers = onceListeners.get(event) || [];
      onceListeners.delete(event);
      oneTimeHandlers.forEach((handler) => handler(...args));
    },
    kill: jest.fn((signal) => {
      proc.kills.push(signal);
      if (options.autoCloseOnKill !== false) {
        setTimeout(() => {
          proc.emit('close', options.closeCode ?? 0);
        }, 0);
      }
      return true;
    }),
  };

  return proc;
}

function createSocketClass(portResolver) {
  const queue = Array.isArray(portResolver) ? [...portResolver] : null;

  return class MockSocket {
    constructor() {
      this.handlers = {};
    }

    setTimeout() {}

    on(event, handler) {
      this.handlers[event] = handler;
    }

    destroy() {}

    connect(port, host) {
      const result =
        typeof portResolver === 'function'
          ? portResolver(port, host)
          : queue && queue.length > 0
            ? queue.shift()
            : false;

      if (result === true) {
        this.handlers.connect?.();
        return;
      }

      if (result === 'timeout') {
        this.handlers.timeout?.();
        return;
      }

      this.handlers.error?.(new Error('closed'));
    }
  };
}

function createHttpGetMock(responseResolver) {
  const resolveResponse = responseResolver || (() => ({ statusCode: 500, body: '' }));

  return jest.fn((url, options, callback) => {
    let handler = callback;
    if (typeof options === 'function') {
      handler = options;
    }

    const requestHandlers = new Map();
    const request = {
      on: jest.fn((event, fn) => {
        requestHandlers.set(event, fn);
        return request;
      }),
      destroy: jest.fn(),
      end: jest.fn(),
    };

    const responseConfig = resolveResponse(url);

    if (responseConfig?.error) {
      requestHandlers.get('error')?.(responseConfig.error);
      return request;
    }

    if (responseConfig?.timeout) {
      requestHandlers.get('timeout')?.();
      return request;
    }

    const responseHandlers = new Map();
    const response = {
      statusCode: responseConfig?.statusCode ?? 200,
      resume: jest.fn(),
      on: jest.fn((event, fn) => {
        if (!responseHandlers.has(event)) {
          responseHandlers.set(event, []);
        }
        responseHandlers.get(event).push(fn);
      }),
    };

    handler(response);

    const chunks = (() => {
      if (responseConfig?.body === undefined || responseConfig?.body === null) {
        return [];
      }
      if (typeof responseConfig.body === 'string') {
        return [responseConfig.body];
      }
      return [JSON.stringify(responseConfig.body)];
    })();

    chunks.forEach((chunk) => {
      for (const fn of responseHandlers.get('data') || []) {
        fn(chunk);
      }
    });
    for (const fn of responseHandlers.get('end') || []) {
      fn();
    }

    return request;
  });
}

/**
 * A stand-in for the core's Bee requests (core/vault-backend.js): with no
 * script, every one answers a definitive `unavailable` (no executor), the
 * no-key-store branch, where #946's path stays (freedom-core design 0013,
 * T12). `script` overrides a method, and the calls are recorded in order.
 */
function createCoreMock(script = {}) {
  const calls = [];
  const readyListeners = new Set();
  const unavailable = () =>
    Promise.reject(
      Object.assign(new Error('The key store is unavailable'), {
        code: 'key_store_unavailable',
        data: { reason: 'no_executor' },
      })
    );
  const recorded = (name, fallback) =>
    jest.fn((...args) => {
      calls.push([name, ...args]);
      return (script[name] || fallback)(...args);
    });
  return {
    calls,
    adoptBeePassword: recorded('adoptBeePassword', unavailable),
    beeHandoff: recorded('beeHandoff', unavailable),
    beeHandoffDone: recorded('beeHandoffDone', async () => {}),
    onCoreReady: jest.fn((listener) => {
      readyListeners.add(listener);
      return () => readyListeners.delete(listener);
    }),
    // The next core's `ready`.
    ready: () => [...readyListeners].forEach((listener) => listener({})),
  };
}

/** A core error as vault-backend throws it. */
function coreError(code, data) {
  return Object.assign(new Error(code), { code, data });
}

function createWindowMock() {
  return {
    webContents: {
      send: jest.fn(),
    },
  };
}

function loadAntManagerModule(options = {}) {
  const ipcMain = options.ipcMain || createIpcMainMock();
  const app = options.app || createAppMock({
    isPackaged: options.isPackaged ?? false,
    userDataDir: options.userDataDir || DEFAULT_USER_DATA_DIR,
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
  const updateActiveProfileNodeConfig = options.updateActiveProfileNodeConfig || jest.fn();
  const spawnedProcesses = [];
  const bridge = { url: 'http://127.0.0.1:43210/ant-chain/test-capability',
    close: jest.fn().mockResolvedValue(), pipeLog: jest.fn() };
  const startBridge = options.startBridge || jest.fn().mockResolvedValue(bridge);
  const execSync = options.execSync || jest.fn();
  const spawn = jest.fn((binary, args = [], spawnOptions = {}) => {
    const proc = (options.createProcess || createProcessMock)(binary, options.processOptions || {});
    proc.args = args;
    proc.spawnOptions = spawnOptions;
    spawnedProcesses.push(proc);
    return proc;
  });
  const gnosisRpcUrls = options.rpcUrls || ['https://rpc.gnosischain.com'];
  const ethereumRpcUrls = options.ethereumRpcUrls || ['https://ethereum-rpc.publicnode.com'];
  const registry = options.registry || {
    getEndpointSources: jest.fn((chainId) => {
      const urls = Number(chainId) === 1 ? ethereumRpcUrls : gnosisRpcUrls;
      return options.endpointSources || urls.map((url, index) => ({
        id: `${Number(chainId) === 1 ? 'eth' : 'gno'}-test-${index + 1}`,
        role: 'rpc',
        keyed: false,
        coverage: { [chainId]: url },
      }));
    }),
    getEndpoints: jest.fn((chainId) => (Number(chainId) === 1 ? ethereumRpcUrls : gnosisRpcUrls)),
  };

  const platformMap = {
    darwin: 'mac',
    linux: 'linux',
    win32: 'win',
  };
  const platform = platformMap[process.platform] || process.platform;
  const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
  const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
  const dataDir = path.join(options.userDataDir || DEFAULT_USER_DATA_DIR, 'ant-data');
  const configPath = path.join(dataDir, 'config.yaml');
  const keysPath = path.join(dataDir, 'keys');

  const fsMock = {
    existsSync: jest.fn((target) => {
      if (typeof options.existsSync === 'function') {
        return options.existsSync(target);
      }

      if (target === antBinPath) return options.binExists !== false;
      if (target === dataDir) return options.dataDirExists === true;
      if (target === configPath) return options.configExists === true;
      if (target === keysPath) return options.keysExist === true;
      return false;
    }),
    mkdirSync: jest.fn(),
    readFileSync: jest.fn(() => options.configContents || ''),
    writeFileSync: jest.fn(),
    lstatSync: jest.fn((target, opts) => {
      if (fsMock.existsSync(target)) return { isSymbolicLink: () => false };
      if (opts?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
    }),
    readdirSync: jest.fn(() => []),
    rmSync: jest.fn(),
  };
  // private-files.js over the same fake fs: directory handles whose reads
  // and writes land on fsMock, with key checks recorded. `unsafeKeysDir`
  // makes opening keys/ refuse, as a keys/ that is a link would.
  // `realPrivateFiles` uses the real module over the real file system.
  const handles = [];
  const fakeDir = (dir) => {
    const handle = {
      path: dir,
      read: jest.fn((name) => {
        const target = path.join(dir, name);
        return fsMock.existsSync(target)
          ? Buffer.from(String(fsMock.readFileSync(target, 'utf-8')))
          : null;
      }),
      write: jest.fn((name, data) =>
        fsMock.writeFileSync(path.join(dir, name), data, { mode: 0o600 })
      ),
      requirePrivate: jest.fn((name) => fsMock.existsSync(path.join(dir, name))),
      remove: jest.fn((name) => fsMock.rmSync(path.join(dir, name), { force: true })),
      verify: jest.fn(),
      entry: (name) => path.join(dir, name),
      bound: false,
      openDir: jest.fn((name) => {
        if (options.unsafeKeysDir) {
          const err = new Error(`Refusing ${path.join(dir, name)}: it is a symbolic link`);
          err.code = 'UNSAFE_PRIVATE_PATH';
          throw err;
        }
        return fakeDir(path.join(dir, name));
      }),
      close: jest.fn(),
    };
    handles.push(handle);
    return handle;
  };
  const privateFiles = options.realPrivateFiles
    ? {
        openPrivateDir: jest.fn((dir) => realPrivateFiles.openPrivateDir(dir)),
        withPrivateDir: jest.fn((...args) => realPrivateFiles.withPrivateDir(...args)),
        ensurePrivateDir: jest.fn((dir) => realPrivateFiles.ensurePrivateDir(dir)),
        UnsafePrivatePathError: realPrivateFiles.UnsafePrivatePathError,
      }
    : {
        openPrivateDir: jest.fn((dir) => fakeDir(dir)),
        withPrivateDir: jest.fn((dir, use) => {
          const handle = fakeDir(dir);
          let result;
          try {
            result = use(handle);
          } catch (err) {
            handle.close();
            throw err;
          }
          if (result && typeof result.then === 'function') {
            return result.finally(() => handle.close());
          }
          handle.close();
          return result;
        }),
        // profile-paths creates the data directory through this.
        ensurePrivateDir: jest.fn((dir) => {
          // A data directory that is a symbolic link: private-files' refusal
          // (its real wording is pinned in profile-paths.test.js).
          if (options.linkedDataDirError && dir === dataDir) throw options.linkedDataDirError;
          if (!fsMock.existsSync(dir)) fsMock.mkdirSync(dir, { recursive: true, mode: 0o700 });
          return dir;
        }),
        handleFor: (dir) => handles.find((handle) => handle.path === dir),
        handlesFor: (dir) => handles.filter((handle) => handle.path === dir),
      };
  const httpGet = createHttpGetMock(options.httpResponse);
  const noteAntApiUrl = jest.fn();
  const saveSettings = jest.fn(() => true);
  const Socket = createSocketClass(options.portSequence || options.portResolver || false);
  const randomBytes = options.randomBytes || jest.fn(() => Buffer.from('ab'.repeat(32), 'hex'));

  const processMarker = {
    writeAntProcessMarker: jest.fn(() => options.markerWritten),
    clearAntProcessMarker: jest.fn(),
    findOwnLiveAntd: jest.fn(async () => options.ownLiveAntd || null),
    fetchNodeOverlay: jest.fn(async () => (typeof options.nodeOverlay === 'function'
      ? options.nodeOverlay()
      : options.nodeOverlay || null)),
    recordAntProcessOverlay: jest.fn(() => options.markerWritten),
  };

  const core = options.core || createCoreMock();
  const { mod } = loadMainModule(require.resolve('./ant-manager'), {
    app,
    ipcMain,
    BrowserWindow,
    extraMocks: {
      [require.resolve('./core/vault-backend')]: () => ({ vaultBackend: core }),
      [require.resolve('./swarm/ant-chain-bridge')]: () => ({ startAntChainBridge: startBridge }),
      child_process: () => ({
        spawn,
        execSync,
      }),
      [require.resolve('./settings-store')]: () => ({
        loadSettings: jest.fn(() => options.settings || {}),
        saveSettings,
      }),
      crypto: () => ({
        // Hashing as it is (the keystore pin's digest); random bytes chosen.
        ...jest.requireActual('crypto'),
        randomBytes,
      }),
      fs: () => fsMock,
      [require.resolve('./private-files')]: () => privateFiles,
      http: () => ({
        get: httpGet,
      }),
      net: () => ({
        Socket,
      }),
      [require.resolve('./logger')]: () => log,
      [require.resolve('./swarm/ant-api-guard')]: () => ({ noteAntApiUrl }),
      [require.resolve('./profile-external-candidates')]: () => ({
        getLegacyExternalCandidateChoice: jest.fn(() => options.legacyExternalChoice || null),
      }),
      [require.resolve('./ant-process-marker')]: () => processMarker,
      [require.resolve('./migrate-user-data')]: () => ({
        isBeeDataMigrationPending: options.isBeeDataMigrationPending || jest.fn(() => false),
      }),
      [require.resolve('./networks/network-registry')]: () => registry,
      // Always registered: a doMock outlives resetModules, so a test's own
      // keystore mock would otherwise leak into the next test.
      [require.resolve('./swarm/ant-keystore-password')]: () =>
        options.keystorePassword || jest.requireActual('./swarm/ant-keystore-password'),
      [require.resolve('./swarm/ant-config-password')]: () =>
        options.configPasswordModule || jest.requireActual('./swarm/ant-config-password'),
      [require.resolve('./profile-resolver')]: () => ({
        getActiveProfile: jest.fn(() => options.activeProfile || null),
        getReservedProfilePorts: jest.fn(() => new Set(options.reservedPorts || [])),
        updateActiveProfileNodeConfig,
        updateActiveProfileNodeConfigWhenIdle: jest.fn(async (...args) =>
          updateActiveProfileNodeConfig(...args)),
      }),
      [require.resolve('./profile-manager')]: () => ({
        getReservedPorts: jest.fn(async () => new Set(options.reservedPorts || [])),
        updateNodeConfigWhenIdle: jest.fn(async (...args) => updateActiveProfileNodeConfig(...args)),
      }),
      [require.resolve('./service-registry')]: () => ({
        MODE: {
          BUNDLED: 'bundled',
          REUSED: 'reused',
          EXTERNAL: 'external',
          DISABLED: 'disabled',
          NONE: 'none',
        },
        DEFAULTS: {
          ant: {
            apiPort: 1633,
            p2pPort: 1634,
            fallbackRange: 10,
          },
        },
        updateService,
        setStatusMessage,
        setErrorState,
        clearErrorState,
        clearService,
        getRegistry: () => ({ ant: { mode: 'bundled' } }),
        getService: (service) => (service === 'ant' ? options.antService || null : null),
        getAntApiUrl: () => options.antService?.api ?? null,
      }),
    },
  });  // The core has started and reported no pending node recovery.
  require('./core/node-identity-guard').setStartupRecovery(null);


  return {
    antBinPath,
    bridge,
    core,
    startBridge,
    BrowserWindow,
    clearErrorState,
    clearService,
    configPath,
    dataDir,
    execSync,
    fsMock,
    privateFiles,
    registry,
    httpGet,
    ipcMain,
    keysPath,
    log,
    mod,
    noteAntApiUrl,
    processMarker,
    randomBytes,
    saveSettings,
    setErrorState,
    setStatusMessage,
    spawn,
    spawnedProcesses,
    updateService,
    updateActiveProfileNodeConfig,
    windows,
  };
}

describe('ant-manager', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('registers IPC handlers and reports binary availability plus initial status', async () => {
    const ctx = loadAntManagerModule({
      binExists: false,
    });

    ctx.mod.registerAntIpc();

    expect([...ctx.ipcMain.handlers.keys()].sort()).toEqual(
      [
        IPC.ANT_START,
        IPC.ANT_STOP,
        IPC.ANT_GET_STATUS,
        IPC.ANT_CHECK_BINARY,
        IPC.ANT_API_GET,
        IPC.ANT_CACHE_STATUS,
        IPC.ANT_CACHE_GET_SETTINGS,
        IPC.ANT_CACHE_SET_SIZE,
        IPC.ANT_CACHE_CLEAR,
      ].sort()
    );

    // #579: with the node stopped, Clear cache is off with the reason, and a
    // clear sent anyway is refused here without reaching any node.
    await expect(ctx.ipcMain.invoke(IPC.ANT_CACHE_STATUS)).resolves.toMatchObject({
      state: 'not-running',
      canClear: false,
      clearReason: 'Available while the Swarm node is running.',
    });
    await expect(ctx.ipcMain.invoke(IPC.ANT_CACHE_CLEAR)).resolves.toEqual({
      ok: false,
      error: 'Available while the Swarm node is running.',
    });

    await expect(ctx.ipcMain.invoke(IPC.ANT_GET_STATUS)).resolves.toEqual({
      status: 'stopped',
      error: null,
      externalVerifyFailures: 0,
    });
    await expect(ctx.ipcMain.invoke(IPC.ANT_CHECK_BINARY)).resolves.toEqual({
      available: false,
    });
  });

  // The nodes panel's "Your external node served content that failed
  // verification" (freedom-core design 0009, Failures) reads main's count off
  // the Swarm section's status poll.
  test("the status poll carries the external node's verification failures", async () => {
    const api = 'http://127.0.0.1:1633';
    const backend = { ref: { ant: 'reused', up: true, verify: true }, url: api };
    const ctx = loadAntManagerModule({ antService: { mode: 'reused', api } });
    ctx.mod.registerAntIpc();
    const failures = require('./dweb/verify-failures');
    failures._resetVerificationFailures();
    const polled = async () =>
      (await ctx.ipcMain.invoke(IPC.ANT_GET_STATUS)).externalVerifyFailures;

    expect(await polled()).toBe(0);
    failures.noteVerificationFailure(backend);
    expect(await polled()).toBe(1);
    // Another node's failure isn't this one's, and leaves its count.
    failures.noteVerificationFailure({ ...backend, url: 'http://192.0.2.7:1633' });
    expect(await polled()).toBe(1);
    failures.noteVerificationFailure(backend);
    expect(await polled()).toBe(2);

    // The bundled node, even at the same address: never.
    const bundled = loadAntManagerModule({ antService: { mode: 'bundled', api } });
    bundled.mod.registerAntIpc();
    const again = require('./dweb/verify-failures');
    again.noteVerificationFailure(backend);
    expect((await bundled.ipcMain.invoke(IPC.ANT_GET_STATUS)).externalVerifyFailures).toBe(0);
  });

  test('refuses to spawn the bundled node while the bee-data migration is pending', async () => {
    const isBeeDataMigrationPending = jest.fn(() => true);
    const ctx = loadAntManagerModule({
      isBeeDataMigrationPending,
      portSequence: [false],
    });

    await ctx.mod.startAnt();

    expect(isBeeDataMigrationPending).toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus()).toEqual({
      status: 'error',
      error: expect.stringContaining('identity migration has not completed'),
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith(
      'ant',
      'Node start deferred (identity migration pending)'
    );
  });

  test('defers the bundled node start in injected-identity mode until a key is injected', async () => {
    const ctx = loadAntManagerModule({
      portSequence: [false],
    });

    ctx.mod.setUseInjectedIdentity(true);
    await ctx.mod.startAnt();

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.fsMock.writeFileSync).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus()).toEqual({
      status: 'error',
      error: expect.stringContaining('no node key injected'),
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith(
      'ant',
      'Node start deferred (waiting for identity injection)'
    );
  });

  test('starts the bundled node in injected-identity mode once keys/swarm.key exists', async () => {
    jest.useFakeTimers();

    // Injection always writes keys/swarm.key and config.yaml (with the
    // keystore password) together, so the realistic injected state has both;
    // a keystore without a readable password is the loud-failure case tested
    // separately below.
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
    const configPath = path.join(dataDir, 'config.yaml');
    const platformMap = {
      darwin: 'mac',
      linux: 'linux',
      win32: 'win',
    };
    const platform = platformMap[process.platform] || process.platform;
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const ctx = loadAntManagerModule({
      existsSync: (target) =>
        target === antBinPath || target === swarmKeyPath || target === configPath,
      configContents: 'api-addr: 127.0.0.1:1633\npassword: injected-keystore-password\n',
      portSequence: [false],
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:1633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return { statusCode: 500, body: '' };
      },
    });

    ctx.mod.setUseInjectedIdentity(true);
    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(ctx.spawnedProcesses).toHaveLength(1);
    expect(ctx.spawnedProcesses[0].binary).toBe(ctx.antBinPath);
    expect(ctx.mod.getStatus()).toEqual({ status: 'running', error: null });
    // Publish setup's fallback rediscovery hold runs from the spawn (#510).
    expect(ctx.mod.getSpawnedAt()).toEqual(expect.any(Number));
    expect(ctx.mod.getSpawnedAt()).toBeLessThanOrEqual(Date.now());

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stopPromise;
    expect(jest.getTimerCount()).toBe(0);
    expect(ctx.mod.getSpawnedAt()).toBeNull();
  });

  test("restartAnt reports the bundled node's URL from the stop until the start settles", async () => {
    jest.useFakeTimers();
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
    const configPath = path.join(dataDir, 'config.yaml');
    const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const ctx = loadAntManagerModule({
      existsSync: (target) =>
        target === antBinPath || target === swarmKeyPath || target === configPath,
      configContents: 'api-addr: 127.0.0.1:1633\npassword: injected-keystore-password\n',
      portSequence: [false, false],
      httpResponse: (url) =>
        url === 'http://127.0.0.1:1633/health'
          ? { statusCode: 200, body: { version: '2.1.0' } }
          : { statusCode: 500, body: '' },
    });
    ctx.mod.setUseInjectedIdentity(true);
    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(ctx.mod.getStatus().status).toBe('running');
    expect(ctx.mod.restartingUrl()).toBeNull();

    const restart = ctx.mod.restartAnt();
    // From the stop: the subscriptions on it wait (subscription-registry.js).
    expect(ctx.mod.restartingUrl()).toBe('http://127.0.0.1:1633');
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await restart;
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(ctx.spawnedProcesses).toHaveLength(2);
    expect(ctx.mod.getStatus().status).toBe('running');
    expect(ctx.mod.restartingUrl()).toBeNull();
    // A plain stop is no restart.
    const stop = ctx.mod.stopAnt();
    expect(ctx.mod.restartingUrl()).toBeNull();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stop;
  });

  test('narrows keys an older build left readable to other users (K-3)', async () => {
    jest.useFakeTimers();
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const keysDir = path.join(dataDir, 'keys');
    const swarmKeyPath = path.join(keysDir, 'swarm.key');
    const configPath = path.join(dataDir, 'config.yaml');
    const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const ctx = loadAntManagerModule({
      existsSync: (target) =>
        target === antBinPath || target === swarmKeyPath || target === configPath,
      configContents: 'api-addr: 127.0.0.1:1633\npassword: injected-keystore-password\n',
      portSequence: [false],
      httpResponse: (url) =>
        url === 'http://127.0.0.1:1633/health'
          ? { statusCode: 200, body: { version: '2.1.0' } }
          : { statusCode: 500, body: '' },
    });

    ctx.mod.setUseInjectedIdentity(true);
    await ctx.mod.startAnt();
    await flushMicrotasks();

    // The data directory and its keys/ are opened as handles; the keys an
    // older build left are repaired, and the config is read and written
    // through the data directory's handle, which is closed after.
    expect(ctx.privateFiles.openPrivateDir).toHaveBeenCalledWith(dataDir);
    const data = ctx.privateFiles.handleFor(dataDir);
    expect(data.openDir).toHaveBeenCalledWith('keys', { create: false });
    expect(
      ctx.privateFiles
        .handlesFor(keysDir)
        .some((keys) => keys.requirePrivate.mock.calls.some(([name]) => name === 'swarm.key'))
    ).toBe(true);
    expect(data.read).toHaveBeenCalledWith('config.yaml');
    expect(data.write).toHaveBeenCalledWith('config.yaml', expect.any(String));
    expect(data.close).toHaveBeenCalled();
    expect(ctx.fsMock.writeFileSync).toHaveBeenCalledWith(configPath, expect.any(String), {
      mode: 0o600,
    });

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stopPromise;
  });

  test('hands a sealed keystore password to antd as a file it removes once up (K-3)', async () => {
    jest.useFakeTimers();
    const real = jest.requireActual('./swarm/ant-keystore-password');
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
    const configPath = path.join(dataDir, 'config.yaml');
    const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const remove = jest.fn();
    const keystorePassword = {
      ...real,
      hasSealedPassword: jest.fn(() => false),
      unsealPassword: jest.fn(() => null),
      // An older build's password in config.yaml moves into the keychain.
      sealPassword: jest.fn(() => true),
      forgetSealedPassword: jest.fn(),
      writePasswordFile: jest.fn(() => ({ path: '/tmp/freedom-ant-test/password', remove })),
    };
    const ctx = loadAntManagerModule({
      existsSync: (target) =>
        target === antBinPath || target === swarmKeyPath || target === configPath,
      configContents: 'api-addr: 127.0.0.1:1633\npassword: legacy-keystore-password\n',
      keystorePassword,
      portSequence: [false],
      httpResponse: (url) =>
        url === 'http://127.0.0.1:1633/health'
          ? { statusCode: 200, body: { version: '2.1.0' } }
          : { statusCode: 500, body: '' },
    });

    ctx.mod.setUseInjectedIdentity(true);
    await ctx.mod.startAnt();
    await flushMicrotasks();

    // Through the data directory's held handle.
    expect(keystorePassword.sealPassword).toHaveBeenCalledWith(
      expect.objectContaining({ path: dataDir }),
      'legacy-keystore-password',
      // The password must open the pinned keystore before it is sealed.
      { verifyKeystore: true, pin: expect.objectContaining({ expected: expect.any(String) }) }
    );
    const config = ctx.fsMock.writeFileSync.mock.calls.find(([file]) => file === configPath)[1];
    expect(config).not.toMatch(/^password:/m);
    // In the profile's own handoff directory, never the shared temp dir,
    // named for main's run (the no-key-store branch's own hand-off).
    expect(keystorePassword.writePasswordFile).toHaveBeenCalledWith(
      'legacy-keystore-password',
      DEFAULT_USER_DATA_DIR,
      require('./wallet/intent-store').RUN_ID
    );
    expect(ctx.spawnedProcesses[0].args).toContain('--password-file=/tmp/freedom-ant-test/password');
    expect(ctx.log.info.mock.calls.flat().join(' ')).not.toContain('legacy-keystore-password');
    expect(remove).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(ctx.mod.getStatus()).toEqual({ status: 'running', error: null });
    expect(remove).toHaveBeenCalled();

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stopPromise;
  });

  test('a sealed password that will not decrypt stops the start for re-injection (K-3)', async () => {
    const real = jest.requireActual('./swarm/ant-keystore-password');
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
    const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const keystorePassword = {
      ...real,
      hasSealedPassword: jest.fn(() => true),
      unsealPassword: jest.fn(() => {
        throw new real.KeystorePasswordUnavailableError(new Error('keychain reset'));
      }),
      sealPassword: jest.fn(() => true),
      forgetSealedPassword: jest.fn(),
      writePasswordFile: jest.fn(),
    };
    const ctx = loadAntManagerModule({
      existsSync: (target) => target === antBinPath || target === swarmKeyPath,
      keystorePassword,
      portSequence: [false],
      httpResponse: () => ({ statusCode: 500, body: '' }),
    });
    // identity-manager subscribes, so an unlocked vault recovers at once.
    const reinjectionNeeded = jest.fn(() => {
      expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: real.REINJECT_MESSAGE });
    });
    ctx.mod.createAntLifecycle().onKeyReinjectionNeeded(reinjectionNeeded);

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.fsMock.writeFileSync).not.toHaveBeenCalled();
    expect(ctx.randomBytes).not.toHaveBeenCalled();
    expect(keystorePassword.forgetSealedPassword).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: real.REINJECT_MESSAGE });
    expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(true);
    expect(reinjectionNeeded).toHaveBeenCalledTimes(1);
  });

  test('a keys/ that is a link stops the start before anything is written (K-3)', async () => {
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const ctx = loadAntManagerModule({
      unsafeKeysDir: true,
      portSequence: [false],
    });
    const reinjectionNeeded = jest.fn();
    ctx.mod.createAntLifecycle().onKeyReinjectionNeeded(reinjectionNeeded);

    await ctx.mod.startAnt();

    const data = ctx.privateFiles.handleFor(dataDir);
    expect(data.openDir).toHaveBeenCalledWith('keys', { create: false });
    expect(data.write).not.toHaveBeenCalled();
    expect(data.close).toHaveBeenCalled();
    expect(ctx.fsMock.writeFileSync).not.toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus()).toEqual({
      status: 'error',
      error: expect.stringContaining('symbolic link'),
    });
    // A refusal to show, never a reason to re-inject the key.
    expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(false);
    expect(reinjectionNeeded).not.toHaveBeenCalled();
  });

  describe('an ant-data that is a symbolic link (K-3)', () => {
    const linkedDataDirError = () => {
      const dir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
      const err = new Error(`Freedom will not use ${dir} because it is a symbolic link.`);
      err.name = 'UnsafePrivatePathError';
      err.code = 'UNSAFE_PRIVATE_PATH';
      return err;
    };

    test('ends the start in the error state with the refusal, not stuck starting', async () => {
      const err = linkedDataDirError();
      const ctx = loadAntManagerModule({ linkedDataDirError: err, portSequence: [false] });

      await ctx.mod.startAnt();

      expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: err.message });
      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.hasInjectedKeys()).toBe(false);
    });

    test('Settings gets the cache view with the refusal as its reason, not a throw', async () => {
      const err = linkedDataDirError();
      const ctx = loadAntManagerModule({ linkedDataDirError: err });
      ctx.mod.registerAntIpc();

      await expect(ctx.ipcMain.invoke(IPC.ANT_CACHE_GET_SETTINGS)).resolves.toMatchObject({
        managed: false,
        reason: err.message,
        clearReason: err.message,
      });
      // A size change is refused with the same message rather than saved.
      await expect(ctx.ipcMain.invoke(IPC.ANT_CACHE_SET_SIZE, 2 * 1024 ** 3)).resolves.toEqual({
        ok: false,
        error: err.message,
      });
      expect(ctx.saveSettings).not.toHaveBeenCalled();
    });
  });

  // Review #1029 R1: antd opens keys/swarm.key by its path, following a link
  // there, and is handed the data directory by path. A key that is there
  // but unsafe, or a directory or key that cannot be made owner-only, stops
  // the start: antd never runs. Over the real file system.
  describe('what antd is handed (K-3)', () => {
    const posixTest = process.platform === 'win32' ? test.skip : test;
    const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(
      PROJECT_ROOT,
      'ant-bin',
      `${platform}-${process.arch}`,
      binaryName
    );
    let root;
    let dataDir;
    let keysDir;
    let swarmKey;
    let outside;
    beforeEach(() => {
      jest.useFakeTimers();
      root = realFs.mkdtempSync(path.join(os.tmpdir(), 'ant-keys-'));
      dataDir = path.join(root, 'ant-data');
      keysDir = path.join(dataDir, 'keys');
      swarmKey = path.join(keysDir, 'swarm.key');
      realFs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
      realFs.writeFileSync(path.join(dataDir, 'config.yaml'), 'password: keystore-password\n', {
        mode: 0o600,
      });
      outside = path.join(root, 'outside.key');
      realFs.writeFileSync(outside, 'not yours');
      realFs.chmodSync(outside, 0o644);
      jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      realFs.rmSync(root, { recursive: true, force: true });
    });
    const load = () =>
      loadAntManagerModule({
        realPrivateFiles: true,
        userDataDir: root,
        existsSync: (target) => target === antBinPath || realFs.existsSync(target),
        portSequence: [false],
        httpResponse: (url) =>
          url === 'http://127.0.0.1:1633/health'
            ? { statusCode: 200, body: { version: '2.1.0' } }
            : { statusCode: 500, body: '' },
      });
    const startRefused = async (ctx, why) => {
      await ctx.mod.startAnt();
      await flushMicrotasks();
      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: expect.stringContaining(why) });
    };
    const configUntouched = () =>
      expect(realFs.readFileSync(path.join(dataDir, 'config.yaml'), 'utf8')).toBe(
        'password: keystore-password\n'
      );

    test('the real modules start antd on a regular key (control)', async () => {
      realFs.writeFileSync(swarmKey, 'keystore', { mode: 0o600 });
      const ctx = load();
      ctx.mod.setUseInjectedIdentity(true);
      await ctx.mod.startAnt();
      await flushMicrotasks();
      expect(ctx.spawn).toHaveBeenCalledTimes(1);
      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      await stopPromise;
    });

    test.each([
      ['a link to a key elsewhere', () => outside, true],
      ['a dangling link', () => path.join(root, 'nothing'), false],
    ])('a keys/swarm.key that is %s stops the start', async (_label, linkTarget, injected) => {
      realFs.symlinkSync(linkTarget(), swarmKey, 'file');
      const ctx = load();
      // A dangling link reads as no key, which defers an injected start.
      ctx.mod.setUseInjectedIdentity(injected);
      await startRefused(ctx, 'symbolic link');
      expect(realFs.lstatSync(swarmKey).isSymbolicLink()).toBe(true);
      expect(realFs.readFileSync(outside, 'utf8')).toBe('not yours');
      expect(realFs.statSync(outside).mode & 0o777).toBe(0o644);
      configUntouched();
    });

    describe.each([
      ['the data directory', () => dataDir, 0o755],
      ['keys/', () => keysDir, 0o755],
      ['keys/swarm.key', () => swarmKey, 0o644],
    ])('%s cannot be made owner-only', (_label, target, mode) => {
      posixTest('the start stops before antd runs', async () => {
        if (!realFs.existsSync(swarmKey)) {
          realFs.writeFileSync(swarmKey, 'keystore', { mode: 0o600 });
        }
        realFs.chmodSync(target(), mode);
        jest.spyOn(realFs, 'fchmodSync').mockImplementation(() => {
          throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), {
            code: 'EPERM',
          });
        });
        const ctx = load();
        ctx.mod.setUseInjectedIdentity(true);
        await startRefused(ctx, 'could not make it owner-only');
        expect(realFs.statSync(target()).mode & 0o777).toBe(mode);
        configUntouched();
      });
    });
  });

  test('reuses an existing daemon and clears the health-check interval on stop', async () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockReturnValue(123);
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
    const window = createWindowMock();
    const ctx = loadAntManagerModule({
      windows: [window],
      portSequence: [true],
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:1633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }

        return { statusCode: 500, body: '' };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.mod.getActivePort()).toBe(1633);
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: 'http://127.0.0.1:1633',
      gateway: 'http://127.0.0.1:1633',
      mode: 'reused',
    });
    // Not spawned by Freedom: its start time is unknown.
    expect(ctx.mod.getSpawnedAt()).toBeNull();
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'Node: localhost:1633');
    expect(setIntervalSpy).toHaveBeenCalled();
    expect(window.webContents.send).toHaveBeenCalledWith(IPC.ANT_STATUS_UPDATE, {
      status: 'starting',
      error: null,
    });
    expect(window.webContents.send).toHaveBeenLastCalledWith(IPC.ANT_STATUS_UPDATE, {
      status: 'running',
      error: null,
    });

    await ctx.mod.stopAnt();

    expect(clearIntervalSpy).toHaveBeenCalledWith(123);
    expect(ctx.clearService).toHaveBeenCalledWith('ant');
  });

  describe('legacy profile with a Swarm node on the default port (#218)', () => {
    const nodeOnDefaultPorts = (port) => port === 1633 || port === 1634;
    const healthyOnDefaultPort = (url) => (
      url === 'http://127.0.0.1:1633/health' || url === 'http://127.0.0.1:1635/health'
        ? { statusCode: 200, body: { version: '2.8.2' } }
        : { statusCode: 500, body: '' }
    );

    test('starts the bundled node beside it when the profile chose to keep its own', async () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', metadata: null },
        legacyExternalChoice: 'managed',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();

      expect(ctx.spawnedProcesses).toHaveLength(1);
      expect(ctx.mod.getActivePort()).toBe(1635);
      expect(ctx.updateService).not.toHaveBeenCalledWith('ant', expect.objectContaining({
        mode: 'reused',
      }));
      const configContent = ctx.fsMock.writeFileSync.mock.calls[0][1];
      expect(configContent).toContain('api-addr: 127.0.0.1:1635');
      expect(configContent).toContain('p2p-addr: :1636');
      // Nothing to persist: a legacy profile has no catalog entry.
      expect(ctx.updateActiveProfileNodeConfig).not.toHaveBeenCalled();

      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stopPromise;
    });

    test('records the antd it spawns and forgets it once it exits', async () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
        nodeOverlay: 'ab'.repeat(32),
        createProcess: (binary, processOptions) =>
          Object.assign(createProcessMock(binary, processOptions), { pid: 4242 }),
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.processMarker.writeAntProcessMarker).toHaveBeenCalledWith('/profile', {
        pid: 4242,
        apiPort: 1635,
        dataDir: ctx.dataDir,
      });
      expect(ctx.processMarker.clearAntProcessMarker).not.toHaveBeenCalled();
      expect(ctx.processMarker.recordAntProcessOverlay).not.toHaveBeenCalled();

      // R2-M2: once it answers, its overlay is what identifies it next launch.
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledWith(1635);
      expect(ctx.processMarker.recordAntProcessOverlay)
        .toHaveBeenCalledWith('/profile', 4242, 'ab'.repeat(32));

      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stopPromise;
      expect(ctx.processMarker.clearAntProcessMarker).toHaveBeenCalledWith('/profile', 4242);
    });

    // A marker not written durably (its write failed, or its flush did:
    // `durable: false`) is logged, the overlay rewrite's too (0013 PRF-9 B3).
    test('logs a marker write that was not durable', async () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
        nodeOverlay: 'ab'.repeat(32),
        markerWritten: false,
        createProcess: (binary, processOptions) =>
          Object.assign(createProcessMock(binary, processOptions), { pid: 4242 }),
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();
      expect(ctx.log.warn).toHaveBeenCalledWith(
        '[Ant] Could not write ant-process.json durably for the spawned antd'
      );
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(ctx.processMarker.recordAntProcessOverlay).toHaveBeenCalled();
      expect(ctx.log.warn).toHaveBeenCalledWith(
        "[Ant] Could not write antd's overlay to ant-process.json durably"
      );

      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stopPromise;
    });

    // R3-M1: one failed /addresses fetch must not leave the marker without an
    // overlay for the whole run; it is retried until the node reports one.
    test('retries the overlay fetch until the spawned antd reports one', async () => {
      jest.useFakeTimers();
      const answers = [null, null, 'cd'.repeat(32)];
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
        nodeOverlay: () => answers.shift() ?? null,
        createProcess: (binary, processOptions) =>
          Object.assign(createProcessMock(binary, processOptions), { pid: 4242 }),
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(1);
      expect(ctx.processMarker.recordAntProcessOverlay).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(2);
      expect(ctx.processMarker.recordAntProcessOverlay).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(4000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(3);
      expect(ctx.processMarker.recordAntProcessOverlay)
        .toHaveBeenCalledWith('/profile', 4242, 'cd'.repeat(32));

      // Recorded: no further fetches.
      await jest.advanceTimersByTimeAsync(60000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(3);

      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stopPromise;
    });

    test('stops retrying the overlay fetch once the antd is stopped', async () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
        createProcess: (binary, processOptions) =>
          Object.assign(createProcessMock(binary, processOptions), { pid: 4242 }),
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(1);

      const stopPromise = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stopPromise;

      await jest.advanceTimersByTimeAsync(120000);
      await flushMicrotasks();
      expect(ctx.processMarker.fetchNodeOverlay).toHaveBeenCalledTimes(1);
      expect(ctx.processMarker.recordAntProcessOverlay).not.toHaveBeenCalled();
    });

    // R1-M1: after a crash the profile's own antd is still on 1633 holding the
    // data dir's statestore lock; a second antd beside it could not start.
    test("reuses the profile's own antd left from an earlier run despite a managed choice", async () => {
      jest.spyOn(global, 'setInterval').mockReturnValue(123);
      jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        ownLiveAntd: { pid: 4242, apiPort: 1633 },
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.processMarker.findOwnLiveAntd).toHaveBeenCalledWith('/profile');
      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.getActivePort()).toBe(1633);
      expect(ctx.updateService).toHaveBeenCalledWith('ant', expect.objectContaining({
        mode: 'reused',
      }));
      expect(ctx.log.warn).not.toHaveBeenCalled();
      await ctx.mod.stopAnt();
    });

    // R2-M1: a profile that kept its own node beside a foreign one ran antd on
    // 1635; after a crash that orphan is found on its own port, not on 1633.
    test("reuses the profile's own antd left on a fallback port beside a foreign node", async () => {
      jest.spyOn(global, 'setInterval').mockReturnValue(123);
      jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', userDataDir: '/profile', metadata: null },
        legacyExternalChoice: 'managed',
        ownLiveAntd: { pid: 4242, apiPort: 1635 },
        portResolver: (port) => port === 1633 || port === 1634 || port === 1635,
        httpResponse: healthyOnDefaultPort,
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.getActivePort()).toBe(1635);
      expect(ctx.updateService).toHaveBeenCalledWith('ant', expect.objectContaining({
        api: 'http://127.0.0.1:1635',
        mode: 'reused',
      }));
      expect(ctx.log.warn).not.toHaveBeenCalled();
      await ctx.mod.stopAnt();
    });

    test('reuses it when the profile chose the external node', async () => {
      jest.spyOn(global, 'setInterval').mockReturnValue(123);
      jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', metadata: null },
        legacyExternalChoice: 'external',
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.getActivePort()).toBe(1633);
      expect(ctx.log.warn).not.toHaveBeenCalled();
      await ctx.mod.stopAnt();
    });

    test('warns when it reuses the node without a saved choice', async () => {
      jest.spyOn(global, 'setInterval').mockReturnValue(123);
      jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
      const ctx = loadAntManagerModule({
        activeProfile: { source: 'test-user-data', metadata: null },
        portResolver: nodeOnDefaultPorts,
        httpResponse: healthyOnDefaultPort,
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.spawn).not.toHaveBeenCalled();
      expect(ctx.mod.getActivePort()).toBe(1633);
      expect(ctx.log.warn).toHaveBeenCalledWith(
        '[Ant] Reusing a node on port', 1633,
        'without a saved choice for this profile; Swarm requests will go through it'
      );
      await ctx.mod.stopAnt();
    });
  });

  test('starts a managed profile daemon on the profile port without reusing defaults', async () => {
    jest.useFakeTimers();
    const checkedPorts = [];
    const ctx = loadAntManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            bee: { mode: 'managed', apiPort: 11633, p2pPort: 12633 },
          },
        },
      },
      portResolver: (port) => {
        checkedPorts.push(port);
        return false;
      },
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:11633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(checkedPorts).toContain(11633);
    expect(checkedPorts).toContain(12633);
    expect(checkedPorts).not.toContain(1633);
    expect(checkedPorts).not.toContain(1634);
    expect(ctx.spawnedProcesses).toHaveLength(1);
    expect(ctx.mod.getActivePort()).toBe(11633);
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: 'http://127.0.0.1:11633',
      gateway: 'http://127.0.0.1:11633',
      mode: 'bundled',
    });

    const configContent = ctx.fsMock.writeFileSync.mock.calls[0][1];
    expect(configContent).toContain('api-addr: 127.0.0.1:11633');
    expect(configContent).toContain('p2p-addr: :12633');
    // No browser origin may read the node's API — not even `null` (the
    // chrome's `file:` origin, shared with every data:/sandboxed frame).
    // The chrome reads it over IPC instead (security audit O-1, #428).
    expect(configContent).not.toMatch(/cors-allowed-origins/);
    // The web-content guard learns the port before the node is healthy
    // (the registry only learns it after), so it is never live unguarded.
    expect(ctx.noteAntApiUrl).toHaveBeenCalledWith('http://127.0.0.1:11633');
    expect(ctx.noteAntApiUrl.mock.invocationCallOrder[0]).toBeLessThan(
      ctx.spawn.mock.invocationCallOrder[0]
    );

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  test('persists a reassigned managed profile port before launching Bee', async () => {
    jest.useFakeTimers();
    const ctx = loadAntManagerModule({
      activeProfile: {
        source: 'catalog',
        metadata: {
          nodes: {
            bee: { mode: 'managed', apiPort: 11633, p2pPort: 12633 },
          },
        },
      },
      portResolver: (port) => port === 11633,
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:11634/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('bee', {
      apiPort: 11634,
      p2pPort: 12633,
    });
    expect(ctx.mod.getActivePort()).toBe(11634);
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: 'http://127.0.0.1:11634',
      gateway: 'http://127.0.0.1:11634',
      mode: 'bundled',
    });

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  test('skips reserved sibling profile ports when reassigning Ant ports', async () => {
    jest.useFakeTimers();
    const ctx = loadAntManagerModule({
      activeProfile: {
        source: 'catalog',
        metadata: {
          nodes: {
            bee: { mode: 'managed', apiPort: 11633, p2pPort: 12633 },
          },
        },
      },
      reservedPorts: [11634],
      portResolver: (port) => port === 11633,
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:11635/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('bee', {
      apiPort: 11635,
      p2pPort: 12633,
    });
    expect(ctx.mod.getActivePort()).toBe(11635);

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  test('connects to a configured external profile API without probing default ports', async () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockReturnValue(456);
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
    const checkedPorts = [];
    const ctx = loadAntManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            bee: {
              mode: 'external',
              externalApi: ' http://127.0.0.1:22633/ ',
            },
          },
        },
      },
      portResolver: (port) => {
        checkedPorts.push(port);
        return true;
      },
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:22633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(checkedPorts).toEqual([]);
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.mod.getActivePort()).toBe(22633);
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: 'http://127.0.0.1:22633',
      gateway: 'http://127.0.0.1:22633',
      mode: 'external',
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'External node: 127.0.0.1:22633');
    expect(setIntervalSpy).toHaveBeenCalled();

    await ctx.mod.stopAnt();

    expect(clearIntervalSpy).toHaveBeenCalledWith(456);
    expect(ctx.clearService).toHaveBeenCalledWith('ant');
  });

  test('refuses a saved .onion external API without dialling it (#360)', async () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockReturnValue(456);
    const ctx = loadAntManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            bee: { mode: 'external', externalApi: 'http://abcdefghijklmnop.onion:1633' },
          },
        },
      },
      portResolver: () => true,
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    // The probe would hand the onion name to the system resolver.
    expect(ctx.httpGet).not.toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.updateService).not.toHaveBeenCalledWith(
      'ant',
      expect.objectContaining({ api: expect.any(String) })
    );
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'External .onion node not supported');
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  test('marks a disabled profile Swarm node without probing or spawning', async () => {
    const checkedPorts = [];
    const ctx = loadAntManagerModule({
      activeProfile: {
        metadata: {
          nodes: {
            bee: { mode: 'disabled' },
          },
        },
      },
      portResolver: (port) => {
        checkedPorts.push(port);
        return true;
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(checkedPorts).toEqual([]);
    expect(ctx.httpGet).not.toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.mod.getActivePort()).toBeNull();
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: null,
      gateway: null,
      mode: 'disabled',
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'Node disabled for this profile');
  });

  test('starts the bundled daemon on a fallback port with its write-capable chain transport', async () => {
    jest.useFakeTimers();

    const platformMap = {
      darwin: 'mac',
      linux: 'linux',
      win32: 'win',
    };
    const platform = platformMap[process.platform] || process.platform;
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const configPath = path.join(dataDir, 'config.yaml');
    const keysPath = path.join(dataDir, 'keys');
    const ctx = loadAntManagerModule({
      existsSync: (target) => {
        if (target === antBinPath) return true;
        if (target === dataDir) return false;
        if (target === configPath) return false;
        if (target === keysPath) return false;
        return false;
      },
      portSequence: [true, false],
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:1633/health') {
          return {
            statusCode: 500,
            body: '',
          };
        }
        if (url === 'http://127.0.0.1:1634/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(ctx.fsMock.mkdirSync).toHaveBeenCalledWith(ctx.dataDir, { recursive: true, mode: 0o700 });
    // config.yaml holds the keystore password: written owner-only (K-3).
    expect(ctx.fsMock.writeFileSync).toHaveBeenCalledWith(ctx.configPath, expect.any(String), {
      mode: 0o600,
    });
    expect(ctx.randomBytes).toHaveBeenCalledWith(32);
    // antd self-initializes its identity; Freedom no longer runs an init step.
    expect(ctx.execSync).not.toHaveBeenCalled();
    expect(ctx.spawnedProcesses).toHaveLength(1);
    expect(ctx.spawnedProcesses[0].binary).toBe(ctx.antBinPath);
    // One mode: the node can always publish, so it always gets the bridge
    // as its write RPC, and the bridge forwards the transactions the user approved.
    // Every broadcast is screened against what the user approved (node-spend-policy.js).
    expect(ctx.startBridge).toHaveBeenCalledWith({ allowBroadcast: true, screenBroadcast: expect.any(Function) });
    expect(ctx.spawnedProcesses[0].args).toEqual([
      `--config=${ctx.configPath}`,
      '--no-control-socket',
      `--gnosis-logs-rpc-url=${ctx.bridge.url}`,
      `--gnosis-rpc-url=${ctx.bridge.url}`,
    ]);
    expect(ctx.mod.getActivePort()).toBe(1634);
    expect(ctx.updateService).toHaveBeenCalledWith('ant', {
      api: 'http://127.0.0.1:1634',
      gateway: 'http://127.0.0.1:1634',
      mode: 'bundled',
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'Fallback Port: 1634');

    const configContent = ctx.fsMock.writeFileSync.mock.calls[0][1];
    expect(configContent).toContain('api-addr: 127.0.0.1:1634');
    expect(configContent).toContain('p2p-addr: :1634');
    // swap-enable follows the antSwapEnable setting, on by default as in
    // bee (#488); the chain RPC reaches the node only as the bridge flag,
    // never as a URL on disk.
    expect(configContent).toMatch(/^swap-enable: true$/m);
    expect(configContent).not.toContain('blockchain-rpc-endpoint');
    expect(configContent).toContain('resolver-options: "https://ethereum-rpc.publicnode.com"');
    expect(configContent).toContain(`data-dir: ${ctx.dataDir}`);
    expect(configContent).toContain(`password: ${'ab'.repeat(32)}`);

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stopPromise;

    expect(ctx.bridge.close).toHaveBeenCalled();
    expect(ctx.spawnedProcesses[0].kills).toContain('SIGTERM');
    expect(ctx.clearService).toHaveBeenCalledWith('ant');
    expect(jest.getTimerCount()).toBe(0);
  });

  test('keeps every RPC URL out of the config and resolves ENS over a keyless Ethereum RPC', async () => {
    jest.useFakeTimers();

    const ctx = loadAntManagerModule({
      rpcUrls: ['https://rpc.gnosischain.com', 'https://backup.gnosis.example'],
      ethereumRpcUrls: ['https://eth.user.example', 'https://ethereum-rpc.publicnode.com'],
      portSequence: [false],
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:1633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const configContent = ctx.fsMock.writeFileSync.mock.calls[0][1];
    // Every broadcast is screened against what the user approved (node-spend-policy.js).
    expect(ctx.startBridge).toHaveBeenCalledWith({ allowBroadcast: true, screenBroadcast: expect.any(Function) });
    expect(ctx.spawnedProcesses[0].args).toContain(`--gnosis-rpc-url=${ctx.bridge.url}`);
    expect(configContent).not.toContain(ctx.bridge.url);
    expect(configContent).not.toContain('rpc.gnosischain.com');
    expect(configContent).toContain('resolver-options: "https://eth.user.example"');

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  test('prefers a keyless Ethereum RPC for ENS resolution over keyed commercial providers', () => {
    const ctx = loadAntManagerModule({
      registry: {
        getEndpointSources: jest.fn(() => [
          {
            id: 'alchemy',
            role: 'rpc',
            keyed: true,
            coverage: { 1: 'https://eth-mainnet.g.alchemy.com/v2/{API_KEY}' },
          },
          {
            id: 'eth-publicnode',
            role: 'rpc',
            keyed: false,
            coverage: { 1: 'https://ethereum-rpc.publicnode.com' },
          },
        ]),
        getEndpoints: jest.fn(() => [
          'https://eth-mainnet.g.alchemy.com/v2/redacted',
          'https://ethereum-rpc.publicnode.com',
        ]),
      },
    });

    expect(ctx.mod.getPrimaryEthereumRpcUrl()).toBe('https://ethereum-rpc.publicnode.com');
    expect(ctx.registry.getEndpointSources).toHaveBeenCalledWith(1, 'rpc');
    expect(ctx.registry.getEndpoints).not.toHaveBeenCalled();
  });

  // R2-M1 on #588: startAnt returns while antd is still STARTING, so the
  // cache-size restart waits for the start to settle before judging it.
  describe('waitForStartSettled', () => {
    const spawnCtx = () =>
      loadAntManagerModule({
        existsSync: (target) => /[\\/]antd(\.exe)?$/.test(target),
        portSequence: [false],
        httpResponse: () => ({ statusCode: 500, body: '' }),
      });

    test('resolves at once when the node is not starting', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      await expect(ctx.mod.waitForStartSettled(10)).resolves.toBeUndefined();
    });

    test('waits through STARTING and resolves when a spawned antd exits', async () => {
      const ctx = spawnCtx();
      await ctx.mod.startAnt();
      await flushMicrotasks();
      expect(ctx.spawnedProcesses).toHaveLength(1);
      expect(ctx.mod.getStatus().status).toBe('starting');

      let settled = false;
      const wait = ctx.mod.waitForStartSettled(60_000).then(() => {
        settled = true;
      });
      await flushMicrotasks();
      expect(settled).toBe(false);

      ctx.spawnedProcesses[0].emit('close', 1);
      await wait;
      expect(settled).toBe(true);
      expect(ctx.mod.getStatus()).toEqual({ status: 'stopped', error: 'Exited with code 1' });
      await ctx.mod.stopAnt();
    });

    test('gives up after the timeout if the node is still starting', async () => {
      const ctx = spawnCtx();
      await ctx.mod.startAnt();
      await flushMicrotasks();
      let settled = false;
      const wait = ctx.mod.waitForStartSettled(500).then(() => {
        settled = true;
      });
      await jest.advanceTimersByTimeAsync(499);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await wait;
      expect(ctx.mod.getStatus().status).toBe('starting');
      const stop = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stop;
    });
  });

  // Page calls wait for a node Freedom is bringing back instead of failing
  // with node-stopped (#988).
  describe('planned restarts and waitForNodeSettled (#988)', () => {
    const spawnCtx = () =>
      loadAntManagerModule({
        existsSync: (target) => /[\\/]antd(\.exe)?$/.test(target),
        portSequence: [false],
        httpResponse: () => ({ statusCode: 500, body: '' }),
      });

    test('a stopped node with no restart under way is settled at once', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      expect(ctx.mod.isNodeSettled()).toBe(true);
      await expect(ctx.mod.waitForNodeSettled(10)).resolves.toBe(true);
    });

    test('waits through STARTING, and answers false if the node is still starting', async () => {
      jest.useFakeTimers();
      const ctx = spawnCtx();
      await ctx.mod.startAnt();
      await flushMicrotasks();
      expect(ctx.mod.isNodeSettled()).toBe(false);

      let answer;
      const wait = ctx.mod.waitForNodeSettled(500).then((settled) => (answer = settled));
      await jest.advanceTimersByTimeAsync(499);
      expect(answer).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      await wait;
      expect(answer).toBe(false);

      const stop = ctx.mod.stopAnt();
      await jest.advanceTimersByTimeAsync(0);
      await stop;
    });

    test('answers true once a starting node settles, even as stopped', async () => {
      const ctx = spawnCtx();
      await ctx.mod.startAnt();
      await flushMicrotasks();

      const wait = ctx.mod.waitForNodeSettled(60_000);
      ctx.spawnedProcesses[0].emit('close', 1);
      await expect(wait).resolves.toBe(true);
      expect(ctx.mod.getStatus().status).toBe('stopped');
    });

    test('a planned restart holds callers while the node is stopped, until it ends', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      const end = ctx.mod.beginPlannedRestart();
      expect(ctx.mod.getStatus().status).toBe('stopped');
      expect(ctx.mod.isNodeSettled()).toBe(false);

      let answer;
      const wait = ctx.mod.waitForNodeSettled(60_000).then((settled) => (answer = settled));
      await flushMicrotasks();
      expect(answer).toBeUndefined();

      end();
      await wait;
      expect(answer).toBe(true);
      // Ending it twice is harmless.
      end();
      expect(ctx.mod.isNodeSettled()).toBe(true);
    });

    test('a planned restart nobody ends lapses after 30 s', () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({ binExists: false });
      ctx.mod.beginPlannedRestart();
      jest.advanceTimersByTime(29_999);
      expect(ctx.mod.isNodeSettled()).toBe(false);
      jest.advanceTimersByTime(1);
      expect(ctx.mod.isNodeSettled()).toBe(true);
    });

    test('a restart begun in the same tick as a status change keeps callers waiting', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      const endFirst = ctx.mod.beginPlannedRestart();
      let answer;
      const wait = ctx.mod.waitForNodeSettled(60_000).then((settled) => (answer = settled));

      endFirst();
      const endSecond = ctx.mod.beginPlannedRestart();
      await flushMicrotasks();
      expect(answer).toBeUndefined();

      endSecond();
      await wait;
      expect(answer).toBe(true);
    });

    test('a start that stops for keystore recovery keeps callers waiting until the recovery ends (K-3)', async () => {
      const real = jest.requireActual('./swarm/ant-keystore-password');
      const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
      const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
      const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
      const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
      const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
      const ctx = loadAntManagerModule({
        existsSync: (target) => target === antBinPath || target === swarmKeyPath,
        keystorePassword: {
          ...real,
          hasSealedPassword: jest.fn(() => true),
          unsealPassword: jest.fn(() => {
            throw new real.KeystorePasswordUnavailableError(new Error('keychain reset'));
          }),
          sealPassword: jest.fn(() => true),
          forgetSealedPassword: jest.fn(),
          writePasswordFile: jest.fn(),
        },
        portSequence: [false],
        httpResponse: () => ({ statusCode: 500, body: '' }),
      });
      // As identity-manager does with an unlocked vault: the listener starts
      // the recovery, which marks a planned restart until it ends.
      const lifecycle = ctx.mod.createAntLifecycle();
      let finishRecovery;
      const recovery = new Promise((resolve) => (finishRecovery = resolve));
      lifecycle.onKeyReinjectionNeeded(() => lifecycle.restartingUntil(recovery));

      const starting = ctx.mod.startAnt();
      let answer;
      const wait = ctx.mod.waitForNodeSettled(60_000).then((settled) => (answer = settled));
      await starting;
      await flushMicrotasks();
      // ERROR for re-injection is not where callers resume.
      expect(ctx.mod.getStatus().status).toBe('error');
      expect(answer).toBeUndefined();

      finishRecovery();
      await wait;
      expect(answer).toBe(true);
    });

    test('a start queued during a stop keeps callers waiting until it runs', async () => {
      jest.useFakeTimers();
      const ctx = loadAntManagerModule({
        existsSync: (target) => /[\\/]antd(\.exe)?$/.test(target),
        portSequence: [false, false],
        httpResponse: () => ({ statusCode: 500, body: '' }),
        processOptions: { autoCloseOnKill: false },
      });
      await ctx.mod.startAnt();
      await flushMicrotasks();
      const stopping = ctx.mod.stopAnt();
      expect(ctx.mod.getStatus().status).toBe('stopping');
      await ctx.mod.startAnt(); // queued behind the stop

      let answer;
      const wait = ctx.mod.waitForNodeSettled(60_000).then((settled) => (answer = settled));
      ctx.spawnedProcesses[0].emit('close', 0);
      await stopping;
      await flushMicrotasks();
      // Stopped, but the queued start has not run yet.
      expect(ctx.mod.getStatus().status).toBe('stopped');
      expect(ctx.mod.isNodeSettled()).toBe(false);
      expect(answer).toBeUndefined();

      await jest.advanceTimersByTimeAsync(100);
      expect(ctx.mod.getStatus().status).toBe('starting');
      expect(answer).toBeUndefined();

      const stop = ctx.mod.stopAnt();
      ctx.spawnedProcesses[1]?.emit('close', 0);
      await jest.advanceTimersByTimeAsync(0);
      await stop;
      await wait;
      expect(answer).toBe(true);
    });

    test('restartAnt holds callers from the stop until the start has run', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      const restart = ctx.mod.restartAnt();
      expect(ctx.mod.isNodeSettled()).toBe(false);
      const wait = ctx.mod.waitForNodeSettled(60_000);

      await restart;
      // No binary: the start ends in ERROR, and callers are told at once.
      expect(ctx.mod.getStatus()).toEqual({
        status: 'error',
        error: expect.stringContaining('Ant binary not found'),
      });
      await expect(wait).resolves.toBe(true);
      expect(ctx.mod.isNodeSettled()).toBe(true);
    });

    describe('identity injection lifecycle', () => {
      const lifecycleFor = (ctx, overrides = {}) =>
        ctx.mod.createAntLifecycle({
          getStatus: () => ({ status: 'running', error: null }),
          hasLiveProcess: () => true,
          stopAnt: jest.fn().mockResolvedValue(undefined),
          startAnt: jest.fn().mockResolvedValue(undefined),
          setUseInjectedIdentity: jest.fn(),
          ...overrides,
        });

      test('stopping a running node for injection is a planned restart until start()', async () => {
        const ctx = loadAntManagerModule({ binExists: false });
        const lifecycle = lifecycleFor(ctx);

        await expect(lifecycle.stop()).resolves.toBe(true);
        // The key is written meanwhile; callers keep waiting.
        expect(ctx.mod.isNodeSettled()).toBe(false);

        await lifecycle.start();
        expect(ctx.mod.isNodeSettled()).toBe(true);
      });

      test('a start that fails still ends the restart', async () => {
        const ctx = loadAntManagerModule({ binExists: false });
        const lifecycle = lifecycleFor(ctx, {
          startAnt: jest.fn().mockRejectedValue(new Error('no start')),
        });

        await lifecycle.stop();
        await expect(lifecycle.start()).rejects.toThrow('no start');
        expect(ctx.mod.isNodeSettled()).toBe(true);
      });

      test('a stop that fails ends the restart, since no start follows', async () => {
        const ctx = loadAntManagerModule({ binExists: false });
        const lifecycle = lifecycleFor(ctx, {
          stopAnt: jest.fn().mockRejectedValue(new Error('no stop')),
        });

        await expect(lifecycle.stop()).rejects.toThrow('no stop');
        expect(ctx.mod.isNodeSettled()).toBe(true);
      });

      test('abandonRestart ends the restart when no start will follow', async () => {
        const ctx = loadAntManagerModule({ binExists: false });
        const startAnt = jest.fn();
        const lifecycle = lifecycleFor(ctx, { startAnt });

        await lifecycle.stop();
        expect(ctx.mod.isNodeSettled()).toBe(false);
        lifecycle.abandonRestart();
        expect(ctx.mod.isNodeSettled()).toBe(true);
        expect(startAnt).not.toHaveBeenCalled();
      });

      test('a node that was not running is not restarted, so nothing is held', async () => {
        const ctx = loadAntManagerModule({ binExists: false });
        const lifecycle = lifecycleFor(ctx, {
          getStatus: () => ({ status: 'stopped', error: null }),
          hasLiveProcess: () => false,
        });

        await expect(lifecycle.stop()).resolves.toBe(false);
        expect(ctx.mod.isNodeSettled()).toBe(true);
      });

      test.each([
        ['resolves', () => Promise.resolve(true)],
        ['rejects', () => Promise.reject(new Error('vault locked'))],
      ])('keystore recovery holds callers until it %s', async (_how, settle) => {
        const ctx = loadAntManagerModule({ binExists: false });
        const lifecycle = lifecycleFor(ctx);
        let finish;
        const recovery = new Promise((resolve) => (finish = resolve)).then(settle);
        recovery.catch(() => {});

        lifecycle.restartingUntil(recovery);
        expect(ctx.mod.isNodeSettled()).toBe(false);

        finish();
        await recovery.catch(() => {});
        await flushMicrotasks();
        expect(ctx.mod.isNodeSettled()).toBe(true);
      });
    });
  });

  test('tells main-process listeners about every status change', async () => {
    const ctx = loadAntManagerModule({ binExists: false });
    const listener = jest.fn();
    const unsubscribe = ctx.mod.onStatusChange(listener);

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(listener.mock.calls.map(([update]) => update.status)).toEqual(['starting', 'error']);
    expect(listener).toHaveBeenLastCalledWith({
      status: 'error',
      error: expect.stringContaining('Ant binary not found'),
    });

    unsubscribe();
    listener.mockClear();
    await ctx.mod.stopAnt();
    expect(listener).not.toHaveBeenCalled();
  });

  test('preserves an existing Bee password when rewriting config', async () => {
    jest.useFakeTimers();

    const ctx = loadAntManagerModule({
      configExists: true,
      keysExist: true,
      configContents: 'api-addr: 127.0.0.1:1633\npassword: keep-me\n',
      portSequence: [false],
      httpResponse: (url) => {
        if (url === 'http://127.0.0.1:1633/health') {
          return {
            statusCode: 200,
            body: { version: '2.1.0' },
          };
        }
        return {
          statusCode: 500,
          body: '',
        };
      },
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    const configContent = ctx.fsMock.writeFileSync.mock.calls[0][1];
    expect(configContent).toContain('password: keep-me');
    expect(ctx.execSync).not.toHaveBeenCalled();

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  // A keystore whose config password can't be recovered must fail the start
  // loudly: silently minting a fresh password would leave keys/swarm.key
  // (e.g. a migrated bee-era identity) permanently undecryptable.
  test('refuses to mint a new password while a keystore exists with an unreadable config password', async () => {
    const platformMap = {
      darwin: 'mac',
      linux: 'linux',
      win32: 'win',
    };
    const platform = platformMap[process.platform] || process.platform;
    const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
    const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
    const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
    const configPath = path.join(dataDir, 'config.yaml');
    const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');

    const ctx = loadAntManagerModule({
      configContents: 'api-addr: 127.0.0.1:1633\n',
      existsSync: (target) =>
        target === antBinPath ||
        target === dataDir ||
        target === configPath ||
        target === swarmKeyPath,
      portSequence: [false],
      httpResponse: () => ({
        statusCode: 500,
        body: '',
      }),
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.fsMock.writeFileSync).not.toHaveBeenCalled();
    // The node says what is needed, and the next vault unlock re-injects the
    // key (K-3); a new password, and with it a new identity, is never minted.
    expect(ctx.mod.getStatus()).toEqual({
      status: 'error',
      error: 'Swarm key needs re-injecting: unlock your vault',
    });
    expect(ctx.setStatusMessage).toHaveBeenCalledWith(
      'ant',
      'Swarm key needs re-injecting: unlock your vault'
    );
    expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(true);
  });

  // Browsing must not depend on a Gnosis RPC: without one the bridge still
  // starts (its chain reads fail), and the setup screen reports a node that
  // cannot reach Gnosis Chain rather than a node that will not start.
  test('starts without a configured Gnosis RPC', async () => {
    jest.useFakeTimers();

    const ctx = loadAntManagerModule({
      rpcUrls: [],
      portSequence: [false],
      httpResponse: () => ({
        statusCode: 500,
        body: '',
      }),
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    // Every broadcast is screened against what the user approved (node-spend-policy.js).
    expect(ctx.startBridge).toHaveBeenCalledWith({ allowBroadcast: true, screenBroadcast: expect.any(Function) });
    expect(ctx.spawn).toHaveBeenCalledTimes(1);
    expect(ctx.log.error).not.toHaveBeenCalledWith(
      '[Ant] Failed to prepare config:',
      expect.anything()
    );

    const stopPromise = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await stopPromise;
  });

  test('fails startup when the Bee binary is missing', async () => {
    const ctx = loadAntManagerModule({
      binExists: false,
      portSequence: [false],
      httpResponse: () => ({
        statusCode: 500,
        body: '',
      }),
    });

    await ctx.mod.startAnt();
    await flushMicrotasks();

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.startBridge).not.toHaveBeenCalled();
    expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', 'Node failed to start');
  });

  // #579: bee's cache-capacity (chunks × 4096), from the antCacheCapacityBytes setting.
  describe('cache-capacity', () => {
    const GIB = 1024 * 1024 * 1024;
    const build = (ctx, extra) =>
      ctx.mod.buildAntConfigContent({
        dataDir: '/d',
        apiPort: 1633,
        p2pPort: 1634,
        password: 'pw',
        resolverRpcEndpoint: 'https://eth.example',
        ...extra,
      });
    const writtenConfig = (ctx) =>
      ctx.fsMock.writeFileSync.mock.calls.find(([file]) => file === ctx.configPath)?.[1];
    const startOnce = async (options) => {
      const ctx = loadAntManagerModule({
        portSequence: [false, false],
        httpResponse: () => ({ statusCode: 200, body: { status: 'ok', version: '0.5.60' } }),
        ...options,
      });
      await ctx.mod.startAnt();
      await flushMicrotasks();
      await ctx.mod.stopAnt();
      return ctx;
    };

    test('writes the size as a chunk count', () => {
      const ctx = loadAntManagerModule();
      expect(build(ctx, { cacheCapacityBytes: 512 * 1024 * 1024 })).toMatch(
        /^cache-capacity: 131072$/m
      );
      expect(build(ctx, { cacheCapacityBytes: 16 * GIB })).toMatch(/^cache-capacity: 4194304$/m);
    });

    test('never writes an unvalidated value: anything else is the 2 GB default', () => {
      const ctx = loadAntManagerModule();
      for (const bad of [undefined, 3 * GIB, 'lots', -1, 1.5, '10737418240']) {
        const content = build(ctx, { cacheCapacityBytes: bad });
        expect(content).toMatch(/^cache-capacity: 524288$/m);
        expect(content.match(/^cache-capacity:/gm)).toHaveLength(1);
      }
    });

    test('startAnt writes the saved size', async () => {
      const ctx = await startOnce({ settings: { antCacheCapacityBytes: 5 * GIB } });
      expect(writtenConfig(ctx)).toMatch(/^cache-capacity: 1310720$/m);
      expect(ctx.saveSettings).not.toHaveBeenCalled();
    });

    test('a saved unknown value starts the node at the default, without rewriting it', async () => {
      const ctx = await startOnce({ settings: { antCacheCapacityBytes: 7 } });
      expect(writtenConfig(ctx)).toMatch(/^cache-capacity: 524288$/m);
      expect(ctx.saveSettings).not.toHaveBeenCalled();
    });

    test('first start of a new profile: 2 GB, saved', async () => {
      const ctx = await startOnce({ settings: { antCacheCapacityBytes: null } });
      expect(writtenConfig(ctx)).toMatch(/^cache-capacity: 524288$/m);
      expect(ctx.saveSettings).toHaveBeenCalledWith({ antCacheCapacityBytes: 2 * GIB });
    });

    test('first start of a profile with a cache from an older Freedom: keeps 10 GB, saved', async () => {
      let ctx;
      ctx = await startOnce({
        settings: { antCacheCapacityBytes: null },
        existsSync: (target) => {
          if (target === ctx?.antBinPath || /ant-bin/.test(target)) return true;
          return target.endsWith(`ant-data${path.sep}chunks.sqlite`);
        },
      });
      expect(writtenConfig(ctx)).toMatch(/^cache-capacity: 2621440$/m);
      expect(ctx.saveSettings).toHaveBeenCalledWith({ antCacheCapacityBytes: 10 * GIB });
    });

    // R1-F1 on #588: before the first start Settings shows what that start
    // will write, so an upgrader sees 10 GB and can choose 2 GB beforehand.
    test.each([
      [true, 10 * GIB],
      [false, 2 * GIB],
    ])('Settings before the first start (existing cache: %p) shows %p', async (hasCache, bytes) => {
      const ctx = loadAntManagerModule({
        settings: { antCacheCapacityBytes: null },
        existsSync: (target) => hasCache && target.endsWith(`ant-data${path.sep}chunks.sqlite`),
      });
      ctx.mod.registerAntIpc();
      await expect(ctx.ipcMain.invoke(IPC.ANT_CACHE_GET_SETTINGS)).resolves.toMatchObject({
        bytes,
        storedBytes: null,
      });
      expect(ctx.saveSettings).not.toHaveBeenCalled();
    });
  });

  // #488: bee's swap-enable, written from the antSwapEnable setting.
  describe('swap-enable', () => {
    test('writes swap-enable: false when the user switched paying peers off', () => {
      const ctx = loadAntManagerModule({ settings: { antSwapEnable: false } });
      const content = ctx.mod.buildAntConfigContent({
        dataDir: '/d',
        apiPort: 1633,
        p2pPort: 1634,
        password: 'pw',
        resolverRpcEndpoint: 'https://eth.example',
        swapEnable: false,
      });
      expect(content).toMatch(/^swap-enable: false$/m);
      expect(content).not.toMatch(/^swap-enable: true$/m);
    });

    test('startAnt writes the setting into config.yaml', async () => {
      const ctx = loadAntManagerModule({
        settings: { antSwapEnable: false },
        portSequence: [false, false],
        httpResponse: () => ({ statusCode: 200, body: { status: 'ok', version: '0.5.55' } }),
      });
      await ctx.mod.startAnt();
      await flushMicrotasks();
      const config = ctx.fsMock.writeFileSync.mock.calls.find(([file]) => file === ctx.configPath);
      expect(config[1]).toMatch(/^swap-enable: false$/m);
      await ctx.mod.stopAnt();
    });

    // Whether the running antd has the switch is read from the node itself
    // (`GET /node`'s `settlement`, browsing-credit-service.js), not from
    // `antd --help`: ant-manager only says whether Freedom runs the node.
    test('a bundled node is managed; an external or disabled profile node is not', () => {
      expect(loadAntManagerModule().mod.isManagedAntNode()).toBe(true);
      for (const mode of ['external', 'disabled']) {
        const ctx = loadAntManagerModule({
          activeProfile: { metadata: { nodes: { bee: { mode, url: 'http://127.0.0.1:1633' } } } },
        });
        expect(ctx.mod.isManagedAntNode()).toBe(false);
      }
    });
  });

  // Regression guard for issue #90: identity injection must stop a Bee node that
  // already holds the statestore LevelDB lock before the directory is wiped. A
  // node that is STARTING (spawned, lock held, health not yet passing) must be
  // treated as active too, otherwise the wipe hits EPERM on Windows.
  describe('createAntLifecycle (issue #90 startup race)', () => {
    // Without a live process, every state that may still hold the statestore
    // lock must stop (RUNNING/STARTING/STOPPING/ERROR); only a truly idle
    // STOPPED node is skipped.
    test.each([
      ['running', true],
      ['starting', true],
      ['stopping', true],
      ['error', true],
      ['stopped', false],
    ])('stop() with status %s (no live process) stops the node: %s', async (status, expectedActive) => {
      const ctx = loadAntManagerModule({ binExists: false });
      const stopAnt = jest.fn().mockResolvedValue(undefined);
      const lifecycle = ctx.mod.createAntLifecycle({
        getStatus: () => ({ status, error: null }),
        hasLiveProcess: () => false,
        stopAnt,
        startAnt: jest.fn(),
        setUseInjectedIdentity: jest.fn(),
      });

      const wasActive = await lifecycle.stop();

      expect(wasActive).toBe(expectedActive);
      expect(stopAnt).toHaveBeenCalledTimes(expectedActive ? 1 : 0);
    });

    // A live managed process holds the lock regardless of reported status, so a
    // STOPPED status with a process still alive must be stopped before a wipe.
    test('stop() stops when a live process exists even if status is STOPPED', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      const stopAnt = jest.fn().mockResolvedValue(undefined);
      const lifecycle = ctx.mod.createAntLifecycle({
        getStatus: () => ({ status: 'stopped', error: null }),
        hasLiveProcess: () => true,
        stopAnt,
        startAnt: jest.fn(),
        setUseInjectedIdentity: jest.fn(),
      });

      const wasActive = await lifecycle.stop();

      expect(wasActive).toBe(true);
      expect(stopAnt).toHaveBeenCalledTimes(1);
    });

    test('start() flags injected identity then starts the node', async () => {
      const ctx = loadAntManagerModule({ binExists: false });
      const calls = [];
      const lifecycle = ctx.mod.createAntLifecycle({
        getStatus: () => ({ status: 'stopped', error: null }),
        stopAnt: jest.fn(),
        startAnt: jest.fn(() => calls.push('start')),
        setUseInjectedIdentity: jest.fn(() => calls.push('flag')),
      });

      await lifecycle.start();

      expect(calls).toEqual(['flag', 'start']);
    });

    test('stops a real spawned-but-not-yet-running (STARTING) node', async () => {
      jest.useFakeTimers();

      const ctx = loadAntManagerModule({
        portSequence: [false],
        // Health never passes, so the node stays in STARTING with its process
        // (and statestore lock) alive — the exact startup-race window.
        httpResponse: () => ({ statusCode: 500, body: '' }),
      });

      await ctx.mod.startAnt();
      await flushMicrotasks();

      expect(ctx.mod.getStatus().status).toBe('starting');
      expect(ctx.spawnedProcesses).toHaveLength(1);

      const lifecycle = ctx.mod.createAntLifecycle();
      const stopPromise = lifecycle.stop();
      await jest.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
      const wasActive = await stopPromise;

      expect(wasActive).toBe(true);
      expect(ctx.bridge.close).toHaveBeenCalled();
      expect(ctx.spawnedProcesses[0].kills).toContain('SIGTERM');
      expect(ctx.mod.getStatus().status).toBe('stopped');
    });
  });
});

// freedom-core design 0013, "At each Ant start" (PRF-7k): Bee's keystore
// password through the core, against a scripted core (createCoreMock). The
// real core's legs are ant-start-core.integration.test.js.
describe("Ant's start through the core (0013, PRF-7k)", () => {
  const platform = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
  const binaryName = process.platform === 'win32' ? 'antd.exe' : 'antd';
  const antBinPath = path.join(PROJECT_ROOT, 'ant-bin', `${platform}-${process.arch}`, binaryName);
  const dataDir = path.join(DEFAULT_USER_DATA_DIR, 'ant-data');
  const swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
  const configPath = path.join(dataDir, 'config.yaml');
  // Main's run in the modules a start loaded (each load is a fresh
  // registry), and the hand-off the core names for it.
  const runOf = () => require('./wallet/intent-store').RUN_ID;
  const handoffOf = (run) =>
    path.join(DEFAULT_USER_DATA_DIR, 'run', 'ant-handoff', `bee-${run}-${'ab'.repeat(16)}`);
  const handOff = async (_dir, run) => handoffOf(run);
  const LINE = 'api-addr: 127.0.0.1:1633\npassword: line-password\n';
  const RAW_LINE = 'api-addr: 127.0.0.1:1633\npassword: !!str raw-line\n';
  const healthy = (url) =>
    url === 'http://127.0.0.1:1633/health'
      ? { statusCode: 200, body: { version: '2.1.0' } }
      : { statusCode: 500, body: '' };

  afterEach(() => {
    jest.useRealTimers();
  });

  /**
   * One start on `core`: keys/swarm.key there unless `keystore: false`,
   * config.yaml holding `config` when given, the real keystore module but
   * for `seal` (sealForAdoption's answer) and spies on main's own path.
   */
  async function start({
    core,
    config = null,
    seal = null,
    keystore = true,
    up = false,
    wait = true,
    ...rest
  }) {
    jest.useFakeTimers();
    const real = jest.requireActual('./swarm/ant-keystore-password');
    const keystorePassword = {
      ...real,
      sealForAdoption: jest.fn(async () => seal),
      unsealPassword: jest.fn(async () => null),
      sealPassword: jest.fn(async () => false),
      writePasswordFile: jest.fn(() => ({ path: '/tmp/main-own-handoff', remove: jest.fn() })),
    };
    // Main's decoder of config.yaml's line, watched: the core's path never
    // calls it (round 1 on #1425).
    const realConfig = jest.requireActual('./swarm/ant-config-password');
    const configPasswordModule = {
      ...realConfig,
      readConfigPassword: jest.fn(realConfig.readConfigPassword),
    };
    const ctx = loadAntManagerModule({
      core,
      keystorePassword,
      configPasswordModule,
      configContents: config ?? '',
      existsSync: (target) =>
        target === antBinPath ||
        (keystore && target === swarmKeyPath) ||
        (config !== null && target === configPath),
      portSequence: [false],
      httpResponse: up ? healthy : () => ({ statusCode: 500, body: '' }),
      ...rest,
    });
    ctx.keystorePassword = keystorePassword;
    ctx.readConfigPassword = configPasswordModule.readConfigPassword;
    if (keystore) ctx.mod.setUseInjectedIdentity(true);
    ctx.starting = ctx.mod.startAnt();
    if (wait) await ctx.starting;
    await flushMicrotasks();
    return ctx;
  }
  // Every Buffer main read config.yaml into, through the data directory's
  // handles.
  const configBuffers = (ctx) =>
    ctx.privateFiles.handlesFor(dataDir).flatMap((handle) =>
      handle.read.mock.calls
        .map(([name], i) => [name, handle.read.mock.results[i].value])
        .filter(([name, value]) => name === 'config.yaml' && Buffer.isBuffer(value))
        .map(([, value]) => value)
    );
  const configWritten = (ctx) =>
    ctx.fsMock.writeFileSync.mock.calls.find(([file]) => file === configPath)?.[1] ?? null;
  const passwordFileArg = (ctx) =>
    ctx.spawnedProcesses[0]?.args.find((arg) => arg.startsWith('--password-file=')) ?? null;
  const stop = async (ctx) => {
    const stopping = ctx.mod.stopAnt();
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    await stopping;
  };

  test('a password: line is adopted at once, the core reading it, then handed off; config.yaml keeps no line', async () => {
    const core = createCoreMock({
      adoptBeePassword: async () => {},
      beeHandoff: handOff,
    });
    const ctx = await start({ core, config: LINE, up: true });

    expect(core.calls).toEqual([
      ['adoptBeePassword', dataDir, { fromConfig: true }],
      ['beeHandoff', dataDir, runOf()],
    ]);
    // The core holds the entry: no line, even right after adopting it.
    expect(configWritten(ctx)).not.toMatch(/^password:/m);
    expect(passwordFileArg(ctx)).toBe(`--password-file=${handoffOf(runOf())}`);
    // The line's password never went to the core from main, nor anywhere
    // main logs; no seal opened, nothing of main's own path.
    expect(JSON.stringify(core.calls)).not.toContain('line-password');
    expect(JSON.stringify(ctx.log.info.mock.calls)).not.toContain('line-password');
    expect(ctx.keystorePassword.sealForAdoption).not.toHaveBeenCalled();
    expect(ctx.keystorePassword.writePasswordFile).not.toHaveBeenCalled();
    expect(core.beeHandoffDone).not.toHaveBeenCalled();

    // Once the API answers: the hand-off ends, once.
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(ctx.mod.getStatus()).toEqual({ status: 'running', error: null });
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(1);
    expect(core.beeHandoffDone).toHaveBeenCalledWith(handoffOf(runOf()));
    await stop(ctx);
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(1);
  });

  // Round 1 on #1425 (High): `from_config` exists so the line's password
  // never enters main. Main may learn only that a line is there: its bytes
  // are scanned for the key and wiped, never decoded.
  test("on the core's path main never decodes config.yaml's line, and wipes the bytes it scanned", async () => {
    const core = createCoreMock({
      adoptBeePassword: async () => {},
      beeHandoff: handOff,
    });
    const ctx = await start({ core, config: LINE });

    expect(core.calls[0]).toEqual(['adoptBeePassword', dataDir, { fromConfig: true }]);
    expect(ctx.readConfigPassword).not.toHaveBeenCalled();
    const read = configBuffers(ctx);
    expect(read.length).toBeGreaterThan(0);
    for (const bytes of read) expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(passwordFileArg(ctx)).toBe(`--password-file=${handoffOf(runOf())}`);
    await stop(ctx);
  });

  test.each([
    ['no line', 'api-addr: 127.0.0.1:1633\n', false],
    ['a commented one', '# password: not-a-key\napi-addr: 127.0.0.1:1633\n', false],
    ['an indented one', 'nested:\n  password: inner\n', false],
    ['a quoted key', '"password": quoted-key\n', true],
    ['spaces before the colon', 'password  : spaced\n', true],
    ['after a CRLF line', 'api-addr: x\r\npassword: crlf\r\n', true],
  ])("the line's presence is judged on the key alone (%s)", async (_label, config, present) => {
    const core = createCoreMock({ adoptBeePassword: async () => {}, beeHandoff: handOff });
    const ctx = await start({ core, config });
    expect(core.calls.some(([name]) => name === 'adoptBeePassword')).toBe(present);
    // The same verdict as main's decoder on the key: a line it would find.
    const decoded = jest.requireActual('./swarm/ant-config-password').readConfigPassword(config);
    expect(decoded.kind !== 'none').toBe(present);
    expect(ctx.readConfigPassword).not.toHaveBeenCalled();
    await stop(ctx);
  });

  test('main decodes the line only where it consumes it: a dead key, a line Ant reads, no key store', async () => {
    const dead = createCoreMock({
      adoptBeePassword: async () =>
        Promise.reject(coreError('key_store_unavailable', { reason: 'not_found' })),
    });
    const deadCtx = await start({ core: dead, config: LINE });
    expect(deadCtx.readConfigPassword).toHaveBeenCalledTimes(1);
    for (const bytes of configBuffers(deadCtx))
      expect(bytes.every((byte) => byte === 0)).toBe(true);
    await stop(deadCtx);

    const none = createCoreMock();
    const noneCtx = await start({ core: none, config: LINE });
    expect(noneCtx.readConfigPassword).toHaveBeenCalledTimes(1);
  });

  test('a seal is opened and adopted only once the hand-off answered not_found, then handed off', async () => {
    let handoffs = 0;
    const core = createCoreMock({
      adoptBeePassword: async () => {},
      beeHandoff: async (dir, run) => {
        handoffs += 1;
        if (handoffs === 1) throw coreError('not_found');
        return handOff(dir, run);
      },
    });
    const seal = { record: '{"version":2}', password: 'sealed-password' };
    const ctx = await start({ core, seal });

    expect(core.calls).toEqual([
      ['beeHandoff', dataDir, runOf()],
      ['adoptBeePassword', dataDir, seal],
      ['beeHandoff', dataDir, runOf()],
    ]);
    expect(ctx.keystorePassword.sealForAdoption).toHaveBeenCalledTimes(1);
    expect(passwordFileArg(ctx)).toBe(`--password-file=${handoffOf(runOf())}`);
    expect(configWritten(ctx)).not.toMatch(/^password:/m);
    await stop(ctx);
  });

  test('an adopted profile never sends its password through main: the hand-off answers first', async () => {
    const core = createCoreMock({ beeHandoff: handOff });
    const ctx = await start({ core, seal: { record: '{}', password: 'never-opened' } });

    expect(core.calls).toEqual([['beeHandoff', dataDir, runOf()]]);
    expect(ctx.keystorePassword.sealForAdoption).not.toHaveBeenCalled();
    expect(passwordFileArg(ctx)).toBe(`--password-file=${handoffOf(runOf())}`);
    await stop(ctx);
  });

  test('a keystore-less start takes the hand-off the core mints (antd ignores it)', async () => {
    const core = createCoreMock({ beeHandoff: handOff });
    const ctx = await start({ core, keystore: false });

    expect(core.calls).toEqual([['beeHandoff', dataDir, runOf()]]);
    expect(passwordFileArg(ctx)).toBe(`--password-file=${handoffOf(runOf())}`);
    expect(configWritten(ctx)).not.toMatch(/^password:/m);
    expect(ctx.randomBytes).not.toHaveBeenCalled();
    await stop(ctx);
  });

  test('the hand-off ends when antd exits', async () => {
    const core = createCoreMock({ beeHandoff: handOff });
    const ctx = await start({ core });
    expect(core.beeHandoffDone).not.toHaveBeenCalled();

    ctx.spawnedProcesses[0].emit('close', 1);
    await flushMicrotasks();
    expect(core.beeHandoffDone).toHaveBeenCalledWith(handoffOf(runOf()));
  });

  test('a stop before antd runs ends the hand-off, and no antd runs', async () => {
    let bridgeUp;
    const startBridge = jest.fn(() => new Promise((resolve) => (bridgeUp = resolve)));
    const core = createCoreMock({ beeHandoff: handOff });
    const ctx = await start({ core, startBridge, wait: false });
    for (let i = 0; i < 50 && !startBridge.mock.calls.length; i++) await flushMicrotasks();
    expect(startBridge).toHaveBeenCalled();
    expect(core.beeHandoffDone).not.toHaveBeenCalled();

    await ctx.mod.stopAnt();
    // Ended at the stop itself, before an identity write could look.
    expect(core.beeHandoffDone).toHaveBeenCalledWith(handoffOf(runOf()));
    bridgeUp({
      url: 'http://127.0.0.1:1/x',
      close: jest.fn().mockResolvedValue(),
      pipeLog: jest.fn(),
    });
    await ctx.starting;
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(1);
  });

  test('a done that failed goes again to the next core, once', async () => {
    let dones = 0;
    const core = createCoreMock({
      beeHandoff: handOff,
      beeHandoffDone: async () => {
        dones += 1;
        if (dones === 1) throw coreError('core_unavailable');
      },
    });
    const ctx = await start({ core, up: true });
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(1);

    core.ready();
    await flushMicrotasks();
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(2);
    expect(core.beeHandoffDone).toHaveBeenLastCalledWith(handoffOf(runOf()));
    core.ready();
    await flushMicrotasks();
    expect(core.beeHandoffDone).toHaveBeenCalledTimes(2);
    await stop(ctx);
  });

  test("a done owed to an earlier core goes before the next start's hand-off", async () => {
    let dones = 0;
    const order = [];
    const core = createCoreMock({
      beeHandoff: async (dir, run) => {
        order.push('handoff');
        return handOff(dir, run);
      },
      beeHandoffDone: async () => {
        dones += 1;
        order.push('done');
        if (dones === 1) throw coreError('core_unavailable');
      },
    });
    const ctx = await start({ core });
    ctx.spawnedProcesses[0].emit('close', 0);
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(200);
    await flushMicrotasks();
    // The queued restart is the next start: the owed done goes first.
    await ctx.mod.startAnt();
    await flushMicrotasks();
    expect(order).toEqual(['handoff', 'done', 'done', 'handoff']);
    await stop(ctx);
  });

  test("a hand-off path that isn't this run's is ended and never given to antd", async () => {
    const stray = path.join(
      DEFAULT_USER_DATA_DIR,
      'run',
      'ant-handoff',
      `bee-another-run-${'cd'.repeat(16)}`
    );
    const core = createCoreMock({ beeHandoff: async () => stray });
    const ctx = await start({ core });

    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(core.beeHandoffDone).toHaveBeenCalledWith(stray);
    expect(ctx.mod.getStatus().status).toBe('error');
  });

  test("an identity write's lifecycle stop waits for the stopped node's done", async () => {
    let doneAnswered;
    const core = createCoreMock({
      beeHandoff: handOff,
      beeHandoffDone: () => new Promise((resolve) => (doneAnswered = resolve)),
    });
    const ctx = await start({ core });
    const lifecycle = ctx.mod.createAntLifecycle();
    let stopped = false;
    const stopping = lifecycle.stop().then(() => (stopped = true));
    await jest.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(core.beeHandoffDone).toHaveBeenCalledWith(handoffOf(runOf()));
    expect(stopped).toBe(false);

    doneAnswered();
    await stopping;
    expect(stopped).toBe(true);
  });

  // T8: how each of the core's answers ends the start. `rewritten` is
  // whether config.yaml was written; a refused start never writes it.
  const unavailable = (reason) => coreError('key_store_unavailable', { reason });
  const REINJECT = 'Swarm key needs re-injecting: unlock your vault';
  describe.each([
    ['the key gone (not_found)', unavailable('not_found')],
    ['the key no longer valid (invalidated)', unavailable('invalidated')],
    ['the entry refused (entry_refused)', unavailable('entry_refused')],
  ])('a dead credential: %s', (_label, error) => {
    test("takes #946's re-inject message; nothing is rewritten", async () => {
      const core = createCoreMock({ beeHandoff: async () => Promise.reject(error) });
      const ctx = await start({ core });
      expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: REINJECT });
      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', REINJECT);
      expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(true);
      expect(configWritten(ctx)).toBeNull();
      expect(ctx.spawn).not.toHaveBeenCalled();
    });
  });

  test('a keystore with no entry and nothing to adopt is a dead credential', async () => {
    const core = createCoreMock({ beeHandoff: async () => Promise.reject(coreError('not_found')) });
    const ctx = await start({ core });
    expect(core.calls).toEqual([['beeHandoff', dataDir, runOf()]]);
    expect(ctx.mod.getStatus()).toEqual({ status: 'error', error: REINJECT });
    expect(configWritten(ctx)).toBeNull();
  });

  test.each([
    ['cancelled', coreError('key_store_cancelled'), /request was cancelled/],
    ['denied', unavailable('denied'), /refused Freedom access/],
    ['timeout', unavailable('timeout'), /didn't answer in time/],
    ['backend', unavailable('backend'), /reported an error/],
    ['no_collection', unavailable('no_collection'), /reported an error/],
  ])(
    "a key store that didn't answer (%s) stops the start naming the keyring; nothing is rewritten",
    async (_label, error, message) => {
      const core = createCoreMock({ beeHandoff: async () => Promise.reject(error) });
      const ctx = await start({ core, config: LINE.replace(/^password:.*\n/m, '') });
      const { status, error: shown } = ctx.mod.getStatus();
      expect(status).toBe('error');
      expect(shown).toMatch(/keyring/);
      expect(shown).toMatch(message);
      expect(ctx.setStatusMessage).toHaveBeenCalledWith('ant', shown);
      expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(false);
      expect(configWritten(ctx)).toBeNull();
      expect(ctx.spawn).not.toHaveBeenCalled();
    }
  );

  test("an adoption from a line that the key store didn't answer rewrites nothing either", async () => {
    const core = createCoreMock({
      adoptBeePassword: async () => Promise.reject(unavailable('timeout')),
    });
    const ctx = await start({ core, config: LINE });
    expect(core.calls).toEqual([['adoptBeePassword', dataDir, { fromConfig: true }]]);
    expect(ctx.mod.getStatus().error).toMatch(/keyring/);
    expect(configWritten(ctx)).toBeNull();
  });

  test.each(['no_executor', 'no_service', 'unsupported', 'forget_backlog'])(
    "no key store this start (%s): the no-key-store branch, #946's path",
    async (reason) => {
      const core = createCoreMock({ beeHandoff: async () => Promise.reject(unavailable(reason)) });
      const ctx = await start({ core, config: 'api-addr: 127.0.0.1:1633\n' });
      expect(core.calls).toEqual([['beeHandoff', dataDir, runOf()]]);
      // Main's own path: the seal looked for, and (with none, a keystore
      // and no line) the re-inject error, as #946 has it.
      expect(ctx.keystorePassword.unsealPassword).toHaveBeenCalled();
      expect(ctx.mod.getStatus().error).toBe(REINJECT);
    }
  );

  test.each(['not_found', 'invalidated'])(
    'PRF-7h: a line under a dead key (%s) stays for Ant to read, with no re-inject loop',
    async (reason) => {
      const core = createCoreMock({
        adoptBeePassword: async () => Promise.reject(unavailable(reason)),
      });
      const ctx = await start({ core, config: LINE });
      expect(core.calls).toEqual([['adoptBeePassword', dataDir, { fromConfig: true }]]);
      expect(configWritten(ctx)).toMatch(/^password: line-password$/m);
      expect(passwordFileArg(ctx)).toBeNull();
      expect(ctx.spawn).toHaveBeenCalledTimes(1);
      expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(false);
      await stop(ctx);
    }
  );

  test.each([
    ['line_form', RAW_LINE, /^password: !!str raw-line$/m],
    ['too_long', LINE, /^password: line-password$/m],
  ])(
    "a line the core doesn't adopt (%s), and nothing to hand off: Ant reads it",
    async (reason, config, kept) => {
      const core = createCoreMock({
        adoptBeePassword: async () => Promise.reject(coreError('not_found', { reason })),
        beeHandoff: async () => Promise.reject(coreError('not_found')),
      });
      const ctx = await start({ core, config });
      expect(core.calls.map(([name]) => name)).toEqual(['adoptBeePassword', 'beeHandoff']);
      expect(configWritten(ctx)).toMatch(kept);
      expect(passwordFileArg(ctx)).toBeNull();
      expect(ctx.spawn).toHaveBeenCalledTimes(1);
      await stop(ctx);
    }
  );

  test.each(['wrong_password', 'no_line'])(
    'a line the core refuses (%s), with nothing else to adopt, is a dead credential; the line stays',
    async (reason) => {
      const core = createCoreMock({
        adoptBeePassword: async () => Promise.reject(coreError('not_found', { reason })),
        beeHandoff: async () => Promise.reject(coreError('not_found')),
      });
      const ctx = await start({ core, config: LINE });
      expect(ctx.mod.getStatus().error).toBe(REINJECT);
      expect(configWritten(ctx)).toBeNull();
    }
  );

  test.each(['other_keystore', 'wrong_password', 'not_a_seal', 'too_long'])(
    'a seal the core refuses (%s) is a dead credential',
    async (reason) => {
      const core = createCoreMock({
        adoptBeePassword: async () => Promise.reject(coreError('not_found', { reason })),
        beeHandoff: async () => Promise.reject(coreError('not_found')),
      });
      const ctx = await start({ core, seal: { record: '{}', password: 'pw' } });
      expect(core.calls.map(([name]) => name)).toEqual(['beeHandoff', 'adoptBeePassword']);
      expect(ctx.mod.getStatus().error).toBe(REINJECT);
      expect(configWritten(ctx)).toBeNull();
    }
  );

  test('a seal under a dead key is a dead credential', async () => {
    const core = createCoreMock({
      adoptBeePassword: async () => Promise.reject(unavailable('invalidated')),
      beeHandoff: async () => Promise.reject(coreError('not_found')),
    });
    const ctx = await start({ core, seal: { record: '{}', password: 'pw' } });
    expect(ctx.mod.getStatus().error).toBe(REINJECT);
  });

  test.each([
    [
      'a keystore that changed meanwhile (keystore_changed)',
      coreError('not_found', { reason: 'keystore_changed' }),
      /keystore changed/,
    ],
    [
      'a write not yet recovered (pending_recovery)',
      coreError('storage', { kind: 'pending_recovery' }),
      /identity core/,
    ],
    // cored 0.50.0 (#758): a new key's record not durable, so no key made;
    // and a secrets file that can't be read, before any save.
    [
      "the secrets file's write (a new key's record not durable)",
      coreError('storage', { kind: 'other', file: 'secrets' }),
      /^Swarm node not started: Freedom couldn't read or save the node's password record in this profile's secrets file \(secrets\.json, in its identity folder\)\. Start the node again/,
    ],
    [
      'a damaged secrets file',
      coreError('storage', { kind: 'malformed', file: 'secrets' }),
      /^Swarm node not started: Freedom couldn't read or save the node's password record/,
    ],
    ['a lost core', coreError('core_unavailable'), /identity core/],
  ])(
    '%s stops the start with its own error; nothing is rewritten',
    async (_label, error, message) => {
      const core = createCoreMock({
        adoptBeePassword: async () => Promise.reject(error),
        beeHandoff: async () => Promise.reject(error),
      });
      const ctx = await start({ core, config: LINE });
      expect(ctx.mod.getStatus()).toEqual({
        status: 'error',
        error: expect.stringMatching(message),
      });
      expect(ctx.mod.createAntLifecycle().needsKeyReinjection()).toBe(false);
      expect(configWritten(ctx)).toBeNull();
      expect(ctx.spawn).not.toHaveBeenCalled();
    }
  );
});

describe('Ant private chain transport lifecycle', () => {
  afterEach(() => { jest.useRealTimers(); });

  test('a bridge bind failure fails startup without spawning an RPC-only daemon', async () => {
    const ctx = loadAntManagerModule({
      startBridge: jest.fn().mockRejectedValue(new Error('bind failed')),
    });
    await ctx.mod.startAnt();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus().status).toBe('error');
  });

  test('stop during bridge startup closes the late bridge without spawning', async () => {
    let ready, entered;
    const began = new Promise((resolve) => { entered = resolve; });
    const startBridge = jest.fn(() => {
      entered();
      return new Promise((resolve) => { ready = resolve; });
    });
    const ctx = loadAntManagerModule({ startBridge });
    const starting = ctx.mod.startAnt();
    await began;
    await ctx.mod.stopAnt();
    ready(ctx.bridge);
    await starting;
    expect(ctx.bridge.close).toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
  });

  test('an identity block that arrives during bridge startup stops the start', async () => {
    let ready, entered;
    const began = new Promise((resolve) => { entered = resolve; });
    const startBridge = jest.fn(() => {
      entered();
      return new Promise((resolve) => { ready = resolve; });
    });
    const ctx = loadAntManagerModule({ startBridge });
    const starting = ctx.mod.startAnt();
    await began;
    // Identity injection begins re-keying Bee meanwhile.
    require('./core/node-identity-guard').blockNode('bee', 'writing');
    ready(ctx.bridge);
    await starting;
    expect(ctx.bridge.close).toHaveBeenCalled();
    expect(ctx.spawn).not.toHaveBeenCalled();
    expect(ctx.mod.getStatus().status).toBe('error');
  });

  test("a stop waits for a bridge an earlier exit is still closing, so the router's last answers land before the quit saves (#1571)", async () => {
    jest.useFakeTimers();
    const ctx = loadAntManagerModule();
    let closed;
    ctx.bridge.close = jest.fn(() => new Promise((resolve) => (closed = resolve)));
    await ctx.mod.startAnt();
    // The process exits on its own: its bridge starts closing, detached.
    ctx.spawnedProcesses[0].emit('close', 1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(ctx.bridge.close).toHaveBeenCalled();
    // The quit's stop.
    let stopped = false;
    const stopping = ctx.mod.stopAnt().then(() => (stopped = true));
    await jest.advanceTimersByTimeAsync(1000);
    expect(stopped).toBe(false);
    closed();
    await stopping;
    expect(stopped).toBe(true);
  });

  test('unexpected exit and spawn error revoke their bridge; URLs stay out of logs', async () => {
    jest.useFakeTimers();
    const ctx = loadAntManagerModule();
    await ctx.mod.startAnt();
    const child = ctx.spawnedProcesses[0];
    child.emit('error', new Error('could not spawn'));
    expect(ctx.bridge.close).toHaveBeenCalled();
    child.emit('close', 1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(JSON.stringify(ctx.log.info.mock.calls)).not.toContain(ctx.bridge.url);
    expect(ctx.mod.getStatus().status).toBe('stopped');
  });
});

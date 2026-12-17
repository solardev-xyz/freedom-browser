const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const internalPages = require('../shared/internal-pages.json');
const IPC = require('../shared/ipc-channels');
const { failure, success } = require('./ipc-contract');
const { createIpcMainMock, loadMainModule } = require('../../test/helpers/main-process-test-utils');

function createWindowMock() {
  return {
    close: jest.fn(),
    minimize: jest.fn(),
    maximize: jest.fn(),
    unmaximize: jest.fn(),
    isMaximized: jest.fn(() => false),
    setFullScreen: jest.fn(),
    isFullScreen: jest.fn(() => false),
    setTitle: jest.fn(),
  };
}

// Real paths of this checkout's renderer: the profile-mutation gate matches
// them exactly (ipc-sender-policy's internal-page match), not by suffix.
const RENDERER_DIR = path.resolve(__dirname, '..', 'renderer');
const rendererUrl = (...parts) => pathToFileURL(path.join(RENDERER_DIR, ...parts)).href;
const HOST_RENDERER_URL = rendererUrl('index.html');
const SETTINGS_PAGE_URL = rendererUrl('pages', 'settings.html');
const PROFILES_PAGE_URL = rendererUrl('pages', 'profiles.html');
const HISTORY_PAGE_URL = rendererUrl('pages', 'history.html');

function createIpcEvent(url = SETTINGS_PAGE_URL) {
  return {
    senderFrame: { url },
    sender: {
      getURL: jest.fn(() => url),
    },
  };
}

const PNG_BYTES = Buffer.from('png-bytes');

function createNativeImageMock(overrides = {}) {
  return {
    isEmpty: () => false,
    toPNG: jest.fn(() => PNG_BYTES),
    ...overrides,
  };
}

// The main-process `clipboard` module has two incompatible shapes across the
// Electron majors this code has to run on, and the difference is invisible to
// a mock that only models one of them. Electron <= 43 is synchronous, with
// `writeImage`/`readImage`; Electron >= 44 rearchitected the module around the
// W3C Clipboard API — `writeText`/`readText` return promises,
// `writeImage`/`readImage` are gone, and images go through
// `clipboard.write([new ClipboardItem({ '<mime>': <Blob> })])`.
//
// Both factories are used deliberately: the 43 shape guards back-compat on the
// Electron we ship today, the 44 shape guards the three regressions
// docs/audits/electron-44-compatibility-2026-09.md found (B2) — which the old
// synchronous-only mock passed straight through while the real app was broken.
function createElectron43ClipboardMock(overrides = {}) {
  return {
    writeText: jest.fn(),
    readText: jest.fn(() => ''),
    writeImage: jest.fn(),
    readImage: jest.fn(),
    write: jest.fn(),
    clear: jest.fn(),
    ...overrides,
  };
}

class ClipboardItemMock {
  constructor(payload) {
    this.payload = payload;
    this.types = Object.keys(payload);
  }
}

function createElectron44ClipboardMock(overrides = {}) {
  const mock = {
    writeText: jest.fn(async () => undefined),
    readText: jest.fn(async () => ''),
    write: jest.fn(async () => undefined),
    read: jest.fn(async () => []),
    clear: jest.fn(async () => undefined),
    has: jest.fn(() => false),
    ...overrides,
  };
  // Electron 44 removed these outright — a mock that still carries them would
  // let the legacy branch keep winning and the regression tests pass vacuously.
  delete mock.writeImage;
  delete mock.readImage;
  return mock;
}

function loadElectron44ClipboardModule(options = {}) {
  return loadIpcHandlersModule({
    ...options,
    clipboard: options.clipboard || createElectron44ClipboardMock(),
    electronOverrides: { ClipboardItem: ClipboardItemMock },
  });
}

const DEFAULT_SESSION = { name: 'default session' };

function loadIpcHandlersModule(options = {}) {
  const ipcMain = options.ipcMain || createIpcMainMock();
  const log = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  const loadSettings = jest.fn(() => options.settings || {});
  const fetchBuffer =
    options.fetchBuffer || jest.fn().mockResolvedValue(Buffer.from('image-bytes'));
  const fetchToFile = options.fetchToFile || jest.fn().mockResolvedValue(undefined);
  const dialog = options.dialog || {
    showSaveDialog: jest.fn(),
  };
  const clipboard = options.clipboard || createElectron43ClipboardMock();
  const nativeImage = options.nativeImage || {
    createFromBuffer: jest.fn(() => createNativeImageMock()),
  };
  const activeProfile = Object.prototype.hasOwnProperty.call(options, 'activeProfile')
    ? options.activeProfile
    : {
        id: 'default',
        displayName: 'Default',
        source: 'catalog',
        isDev: false,
        userDataDir: '/tmp/freedom-user-data',
      };
  const updateActiveProfileNodeConfig =
    options.updateActiveProfileNodeConfig ||
    jest.fn((protocol, updates) => {
      if (activeProfile?.metadata) {
        activeProfile.metadata.nodes = activeProfile.metadata.nodes || {};
        activeProfile.metadata.nodes[protocol] = {
          ...(activeProfile.metadata.nodes[protocol] || {}),
          ...updates,
        };
      }
      return { metadata: activeProfile?.metadata || null };
    });
  const listProfilesForActiveApp =
    options.listProfilesForActiveApp ||
    jest.fn(
      () =>
        options.profiles || [
          {
            id: activeProfile?.id || 'default',
            displayName: activeProfile?.displayName || 'Default',
            slot: activeProfile?.metadata?.slot ?? 0,
            createdAt: activeProfile?.metadata?.createdAt || null,
            lastOpenedAt: activeProfile?.metadata?.lastOpenedAt || null,
            nodes: activeProfile?.metadata?.nodes || null,
            isActive: true,
          },
        ]
    );
  const createProfileForActiveApp =
    options.createProfileForActiveApp ||
    jest.fn((profile) => ({
      record: {
        id: 'created',
        displayName: profile.displayName,
        slot: 1,
      },
      metadata: {
        id: 'created',
        displayName: profile.displayName,
        slot: 1,
        nodes: {},
      },
    }));
  const importProfileForActiveApp =
    options.importProfileForActiveApp ||
    jest.fn((id) => ({
      record: {
        id,
        displayName: id === 'work' ? 'Work' : id,
        slot: 1,
      },
      metadata: {
        id,
        displayName: id === 'work' ? 'Work' : id,
        slot: 1,
        nodes: {},
      },
    }));
  const renameProfileForActiveApp =
    options.renameProfileForActiveApp ||
    jest.fn((id, displayName) => ({
      record: {
        id,
        displayName,
        slot: 0,
      },
      metadata: {
        id,
        displayName,
        slot: 0,
        nodes: {},
      },
    }));
  const openOrFocusProfile =
    options.openOrFocusProfile ||
    jest.fn((_activeProfile, profileId) => ({
      focused: false,
      launch: { command: '/electron', args: [`--profile=${profileId}`] },
    }));
  const deleteProfileForActiveApp =
    options.deleteProfileForActiveApp ||
    jest.fn((id, _confirmDisplayName) => ({
      record: {
        id,
        displayName: id === 'work' ? 'Work' : id,
        slot: 1,
        nodes: {},
      },
    }));
  const getProfileFocusTargetForActiveApp =
    options.getProfileFocusTargetForActiveApp || jest.fn(() => null);
  const validateProfileDeletionForActiveApp =
    options.validateProfileDeletionForActiveApp || jest.fn(() => true);
  const requestProfileQuitAsync = options.requestProfileQuitAsync || jest.fn(() => ({ ok: true }));
  const isProfileLocked = options.isProfileLocked || jest.fn(() => false);
  // freedom-cored's gate on a profile's identity directory (design 0001),
  // freedom-ipfsd's on its IPFS data (design 0007), and freedom-radicled's
  // on its Radicle home (design 0008).
  const withCoreGate = jest.fn((_dir, fn) => fn());
  const withIpfsGate = jest.fn((_dir, fn) => fn());
  const withRadicleGate = jest.fn((_dir, fn) => fn());
  const myotisManager = options.myotisManager || {
    stopAllMyotis: jest.fn(),
    refreshMyotisStatus: jest.fn(),
    NETWORKS: new Map([
      [1, {}],
      [100, {}],
    ]),
  };

  const { mod, app, webContents } = loadMainModule(require.resolve('./ipc-handlers'), {
    ipcMain,
    dialog,
    clipboard,
    nativeImage,
    webContents: options.webContents,
    webContentsList: options.webContentsList,
    // A normal window's tabs run on the default session: Save Image and Copy
    // Image fetch through it (#1248).
    electronOverrides: {
      session: { defaultSession: DEFAULT_SESSION },
      ...options.electronOverrides,
    },
    extraMocks: {
      [require.resolve('./logger')]: () => log,
      // ipfs-manager, loaded when a profile's IPFS node is reconfigured,
      // listens for settings changes (Route IPFS through Tor).
      [require.resolve('./settings-store')]: () => ({
        loadSettings,
        onSettingsChanged: () => () => {},
      }),
      [require.resolve('./http-fetch')]: () => ({
        fetchBuffer,
        fetchToFile,
      }),
      [require.resolve('./profile-resolver')]: () => ({
        createProfileForActiveApp,
        deleteProfileForActiveApp,
        getActiveProfile: jest.fn(() => activeProfile),
        getProfileFocusTargetForActiveApp,
        importProfileForActiveApp,
        listProfilesForActiveApp,
        renameProfileForActiveApp,
        updateActiveProfileNodeConfig,
        validateProfileDeletionForActiveApp,
      }),
      [require.resolve('./profile-manager')]: () => ({
        createProfile: createProfileForActiveApp,
        deleteProfile: deleteProfileForActiveApp,
        getProfileFocusTarget: getProfileFocusTargetForActiveApp,
        importProfile: importProfileForActiveApp,
        listProfiles: listProfilesForActiveApp,
        renameProfile: renameProfileForActiveApp,
        updateNodeConfig: updateActiveProfileNodeConfig,
        waitForProfileGateFree: jest.fn(async () => true),
      }),
      [require.resolve('./profile-launcher')]: () => ({
        openOrFocusProfile,
      }),
      [require.resolve('./profile-focus-handoff')]: () => ({
        requestProfileQuitAsync,
      }),
      [require.resolve('./profile-lock')]: () => ({
        isProfileLocked,
      }),
      [require.resolve('./core/core-gate')]: () => ({ withCoreGate }),
      [require.resolve('./ipfs/ipfsd-gate')]: () => ({ withIpfsGate }),
      [require.resolve('./radicle/radicled-gate')]: () => ({ withRadicleGate }),
      [require.resolve('./myotis/myotis-manager')]: () => myotisManager,
      ...(options.radicleManager
        ? { [require.resolve('./radicle-manager')]: () => options.radicleManager }
        : {}),
      ...(options.torManager
        ? { [require.resolve('./tor-manager')]: () => options.torManager }
        : {}),
      ...(options.swarmProbeMock
        ? { [require.resolve('./swarm/swarm-probe')]: () => options.swarmProbeMock }
        : {}),
      ...(options.isPrivateWebContents
        ? {
            [require.resolve('./private/private-windows')]: () => ({
              isPrivateWebContents: options.isPrivateWebContents,
              isTorWebContents: options.isTorWebContents || (() => false),
              getPartitionForWebContents: options.getPartitionForWebContents || (() => null),
            }),
          }
        : {}),
    },
  });
  const state = require('./state');

  state.activeBzzBases.clear();

  return {
    app,
    clipboard,
    dialog,
    fetchBuffer,
    fetchToFile,
    ipcMain,
    loadSettings,
    log,
    mod,
    nativeImage,
    state,
    webContents,
    createProfileForActiveApp,
    deleteProfileForActiveApp,
    getProfileFocusTargetForActiveApp,
    validateProfileDeletionForActiveApp,
    requestProfileQuitAsync,
    isProfileLocked,
    withCoreGate,
    withIpfsGate,
    withRadicleGate,
    myotisManager,
    importProfileForActiveApp,
    listProfilesForActiveApp,
    openOrFocusProfile,
    invokeProfileMutation: (channel, payload = {}, url = SETTINGS_PAGE_URL) =>
      Promise.resolve(ipcMain.handlers.get(channel)(createIpcEvent(url), payload)),
    renameProfileForActiveApp,
    updateActiveProfileNodeConfig,
  };
}

describe('ipc-handlers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('registers and validates base-url handlers for bzz and radicle', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.ipcMain.invoke(IPC.BZZ_SET_BASE, {
        webContentsId: 0,
        baseUrl: 'http://127.0.0.1:1633/bzz/hash/',
      })
    ).resolves.toEqual(
      failure('INVALID_WEB_CONTENTS_ID', 'Invalid webContentsId', { webContentsId: 0 })
    );

    await expect(
      ctx.ipcMain.invoke(IPC.BZZ_SET_BASE, {
        webContentsId: 5,
      })
    ).resolves.toEqual(failure('INVALID_BASE_URL', 'Missing baseUrl'));

    await expect(
      ctx.ipcMain.invoke(IPC.BZZ_SET_BASE, {
        webContentsId: 5,
        baseUrl: 'https://swarm-gateway.example/bzz/hash/',
      })
    ).resolves.toEqual(
      failure('INVALID_BASE_URL', 'Base URL must be localhost or 127.0.0.1', {
        baseUrl: 'https://swarm-gateway.example/bzz/hash/',
      })
    );
    expect(ctx.log.warn).toHaveBeenCalledWith('[ipc] Rejecting non-local bzz base URL');

    await expect(
      ctx.ipcMain.invoke(IPC.BZZ_SET_BASE, {
        webContentsId: 5,
        baseUrl: 'http://127.0.0.1:1633/bzz/hash/',
      })
    ).resolves.toEqual(success());
    expect(ctx.state.activeBzzBases.get(5)?.toString()).toBe('http://127.0.0.1:1633/bzz/hash/');

    await expect(
      ctx.ipcMain.invoke(IPC.BZZ_CLEAR_BASE, {
        webContentsId: 5,
      })
    ).resolves.toEqual(success());
    expect(ctx.state.activeBzzBases.has(5)).toBe(false);
  });

  test('Restart relaunches without the links (or --open-settings) this launch opened', () => {
    const ctx = loadIpcHandlersModule();
    ctx.app.relaunch = jest.fn();
    ctx.app.quit = jest.fn();
    const originalArgv = process.argv;
    process.argv = [
      '/opt/Freedom/freedom',
      '--profile',
      'work',
      'https://x.example/',
      '--open-settings',
      '--no-sandbox',
    ];
    try {
      ctx.mod.registerBaseIpcHandlers();
      ctx.ipcMain.emit(IPC.APP_RELAUNCH, {});
    } finally {
      process.argv = originalArgv;
    }
    expect(ctx.app.relaunch).toHaveBeenCalledWith({
      args: ['--profile', 'work', '--no-sandbox'],
    });
    expect(ctx.app.quit).toHaveBeenCalled();
  });

  test('registers window, app, and internal routing handlers', async () => {
    const onNewWindow = jest.fn();
    const onSetTitle = jest.fn();
    const ctx = loadIpcHandlersModule();
    const win = createWindowMock();
    const hostWebContents = {
      send: jest.fn(),
    };
    const event = {
      sender: {
        getOwnerBrowserWindow: jest.fn(() => win),
        hostWebContents,
      },
    };

    ctx.mod.registerBaseIpcHandlers({
      onNewWindow,
      onSetTitle,
    });

    ctx.ipcMain.emit(IPC.WINDOW_SET_TITLE, event, '  Example Title  ');
    expect(win.setTitle).toHaveBeenCalledWith('Example Title - Freedom');
    expect(onSetTitle).toHaveBeenCalledWith('Example Title - Freedom');

    ctx.ipcMain.emit(IPC.WINDOW_CLOSE, event);
    ctx.ipcMain.emit(IPC.WINDOW_MINIMIZE, event);
    expect(win.close).toHaveBeenCalled();
    expect(win.minimize).toHaveBeenCalled();

    ctx.ipcMain.emit(IPC.WINDOW_MAXIMIZE, event);
    expect(win.maximize).toHaveBeenCalled();
    win.isMaximized.mockReturnValueOnce(true);
    ctx.ipcMain.emit(IPC.WINDOW_MAXIMIZE, event);
    expect(win.unmaximize).toHaveBeenCalled();

    ctx.ipcMain.emit(IPC.WINDOW_TOGGLE_FULLSCREEN, event);
    expect(win.setFullScreen).toHaveBeenCalledWith(true);

    await expect(ctx.ipcMain.invoke(IPC.WINDOW_GET_PLATFORM)).resolves.toBe(process.platform);
    await expect(ctx.ipcMain.invoke(IPC.WINDOW_GET_SWIPE_NAVIGATION)).resolves.toEqual({
      twoFinger: expect.any(Boolean),
    });
    await expect(ctx.ipcMain.invoke(IPC.PROFILE_GET_ACTIVE)).resolves.toEqual({
      id: 'default',
      displayName: 'Default',
      source: 'catalog',
      isDev: false,
    });

    ctx.ipcMain.emit(IPC.WINDOW_NEW, event);
    ctx.ipcMain.emit(IPC.WINDOW_NEW_WITH_URL, event, 'https://example.com');
    expect(onNewWindow).toHaveBeenNthCalledWith(1);
    expect(onNewWindow).toHaveBeenNthCalledWith(2, 'https://example.com');

    ctx.ipcMain.emit(IPC.APP_SHOW_ABOUT);
    expect(ctx.app.showAboutPanel).toHaveBeenCalled();

    const preloadPath = await ctx.ipcMain.invoke(IPC.GET_WEBVIEW_PRELOAD_PATH);
    expect(path.basename(preloadPath)).toBe('webview-preload.js');

    const internalPagesEvent = {};
    ctx.ipcMain.emit(IPC.GET_INTERNAL_PAGES, internalPagesEvent);
    expect(internalPagesEvent.returnValue).toEqual(internalPages);

    const injectEvent = {};
    ctx.ipcMain.emit(IPC.GET_ETHEREUM_INJECT_SOURCE, injectEvent);
    const expectedSource = fs.readFileSync(
      path.join(__dirname, 'webview-preload-ethereum-inject.js'),
      'utf-8'
    );
    const served = injectEvent.returnValue;
    expect(typeof served).toBe('string');
    expect(served).toContain('window.__FREEDOM_PROVIDER_CONFIG__');
    expect(served).toContain('"rdns":"baby.freedom.browser"');
    expect(served).toContain('"name":"Freedom"');
    expect(served).toMatch(/"uuid":"[0-9a-f-]{36}"/);
    expect(served.endsWith(expectedSource)).toBe(true);

    // A second call must mint a fresh UUID (spec: unique per provider session).
    const secondEvent = {};
    ctx.ipcMain.emit(IPC.GET_ETHEREUM_INJECT_SOURCE, secondEvent);
    const uuid1 = served.match(/"uuid":"([^"]+)"/)[1];
    const uuid2 = secondEvent.returnValue.match(/"uuid":"([^"]+)"/)[1];
    expect(uuid1).not.toBe(uuid2);

    await ctx.ipcMain.handlers.get(IPC.OPEN_URL_IN_NEW_TAB)(event, 'https://open.example');
    expect(hostWebContents.send).toHaveBeenCalledWith('tab:new-with-url', 'https://open.example');

    await ctx.ipcMain.handlers.get(IPC.SIDEBAR_OPEN_PUBLISH_SETUP)(event);
    expect(hostWebContents.send).toHaveBeenCalledWith(IPC.SIDEBAR_OPEN_PUBLISH_SETUP, 'setup');
    await ctx.ipcMain.handlers.get(IPC.SIDEBAR_OPEN_PUBLISH_SETUP)(event, 'storage');
    expect(hostWebContents.send).toHaveBeenLastCalledWith(
      IPC.SIDEBAR_OPEN_PUBLISH_SETUP,
      'storage'
    );
    await ctx.ipcMain.handlers.get(IPC.SIDEBAR_OPEN_PUBLISH_SETUP)(event, { evil: true });
    expect(hostWebContents.send).toHaveBeenLastCalledWith(IPC.SIDEBAR_OPEN_PUBLISH_SETUP, 'setup');
  });

  describe('waiting for the scroll of a swipe that navigated (#980)', () => {
    const { EventEmitter } = require('events');

    function guestTab({ id = 7, hostId = 1, destroyed = false } = {}) {
      const guest = new EventEmitter();
      guest.id = id;
      guest.hostWebContents = { id: hostId };
      guest.isDestroyed = () => destroyed;
      return guest;
    }

    function load(guests) {
      const byId = new Map(guests.map((guest) => [guest.id, guest]));
      const ctx = loadIpcHandlersModule({
        webContents: {
          getAllWebContents: jest.fn(() => []),
          fromId: jest.fn((id) => {
            if (id === 99) throw new Error('bad id');
            return byId.get(id) ?? null;
          }),
        },
      });
      ctx.mod.registerBaseIpcHandlers();
      return (sender, id) =>
        ctx.ipcMain.handlers.get(IPC.WINDOW_AWAIT_SWIPE_SCROLL_END)({ sender }, id);
    }

    afterEach(() => {
      jest.useRealTimers();
    });

    test('refuses a swipe in a tab Agent automation is scrolling, only for that tab (#1531)', () => {
      const scrolled = guestTab({ id: 7 });
      const other = guestTab({ id: 8 });
      const foreign = guestTab({ id: 9, hostId: 2 });
      const ctx = loadIpcHandlersModule({
        webContents: {
          getAllWebContents: jest.fn(() => []),
          fromId: jest.fn((id) => [scrolled, other, foreign].find((tab) => tab.id === id) ?? null),
        },
      });
      ctx.mod.registerBaseIpcHandlers();
      const { holdSwipesForAutomation } = require('./swipe-navigation');
      const ask = (sender, id) =>
        ctx.ipcMain.handlers.get(IPC.WINDOW_GET_SWIPE_NAVIGATION)({ sender }, id);
      const setting = { twoFinger: process.platform === 'darwin' };
      const release = holdSwipesForAutomation(scrolled);
      try {
        expect(ask({ id: 1 }, 7)).toEqual({ twoFinger: false });
        expect(ask({ id: 1 }, 8)).toEqual(setting);
        expect(ask({ id: 1 }, undefined)).toEqual(setting);
        const releaseForeign = holdSwipesForAutomation(foreign);
        // Another window's tab is not looked up for the asking window.
        expect(ask({ id: 1 }, 9)).toEqual(setting);
        releaseForeign();
      } finally {
        release();
      }
      expect(ask({ id: 1 }, 7)).toEqual(setting);
    });

    test('answers for a tab of the asking window once its wheel input is quiet', async () => {
      jest.useFakeTimers();
      const guest = guestTab();
      const wait = load([guest]);
      const answer = wait({ id: 1 }, 7);
      guest.emit('input-event', {}, { type: 'mouseWheel' });
      jest.advanceTimersByTime(150);
      await expect(answer).resolves.toEqual({ quietForMs: 150 });
      expect(guest.listenerCount('input-event')).toBe(0);
    });

    test.each([
      ['an id that is not a positive integer', { id: 1 }, '7'],
      ['an unknown id', { id: 1 }, 8],
      ['an id webContents.fromId rejects', { id: 1 }, 99],
      ["another window's tab", { id: 2 }, 7],
      ['the tab itself asking', { id: 7 }, 7],
      ['a sender without an id', {}, 7],
    ])('refuses %s', async (_label, sender, id) => {
      const guest = guestTab();
      const wait = load([guest]);
      expect(await wait(sender, id)).toBeNull();
      expect(guest.listenerCount('input-event')).toBe(0);
    });

    test('refuses a tab that is gone', async () => {
      const guest = guestTab({ destroyed: true });
      const wait = load([guest]);
      expect(await wait({ id: 1 }, 7)).toBeNull();
      expect(guest.listenerCount('input-event')).toBe(0);
    });
  });

  test('returns active profile metadata without local paths', async () => {
    const ctx = loadIpcHandlersModule({
      activeProfile: {
        id: 'work',
        displayName: 'Work',
        source: 'catalog',
        isDev: true,
        userDataDir: '/sensitive/profile/path',
        appRoot: '/sensitive/app/root',
        metadata: {
          slot: 2,
          nodes: {
            bee: { mode: 'managed', apiPort: 11635 },
            ipfs: { mode: 'managed', backend: 'freedom-ipfs' },
            radicle: { mode: 'disabled' },
            tor: { mode: 'managed', socksPort: 19152 },
          },
        },
      },
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.ipcMain.invoke(IPC.PROFILE_GET_ACTIVE)).resolves.toEqual({
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: true,
      slot: 2,
      nodes: {
        bee: { mode: 'managed', apiPort: 11635 },
        ipfs: { mode: 'managed', backend: 'freedom-ipfs' },
        myotis: null,
        radicle: { mode: 'disabled' },
        tor: { mode: 'managed', socksPort: 19152 },
      },
    });
  });

  // PRIVATE MODE GUARD (windows): "Open Link in New Window" asked from a
  // private window must not hand the URL to a normal window — that window
  // runs on the persistent default session (history, cookies, providers).
  test('window:new-with-url from a private window opens another private window', () => {
    const onNewWindow = jest.fn();
    const onNewPrivateWindow = jest.fn();
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
    });

    ctx.mod.registerBaseIpcHandlers({ onNewWindow, onNewPrivateWindow });

    ctx.ipcMain.emit(
      IPC.WINDOW_NEW_WITH_URL,
      { sender: { isPrivate: true } },
      'https://example.com/secret'
    );
    expect(onNewPrivateWindow).toHaveBeenCalledWith('https://example.com/secret');
    expect(onNewWindow).not.toHaveBeenCalled();

    // Normal windows keep the normal path.
    ctx.ipcMain.emit(IPC.WINDOW_NEW_WITH_URL, { sender: {} }, 'https://example.com/public');
    expect(onNewWindow).toHaveBeenCalledWith('https://example.com/public');
    expect(onNewPrivateWindow).toHaveBeenCalledTimes(1);
  });

  // #473: a link opened from a Tor window stays in Tor, ahead of the
  // private-window rule (a Tor window is a private window too).
  test('window:new-with-url from a Tor window opens another Tor window, never a private one', () => {
    const onNewWindow = jest.fn();
    const onNewPrivateWindow = jest.fn();
    const onNewTorWindow = jest.fn();
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
      isTorWebContents: (wc) => wc?.isTor === true,
    });
    ctx.mod.registerBaseIpcHandlers({ onNewWindow, onNewPrivateWindow, onNewTorWindow });

    ctx.ipcMain.emit(
      IPC.WINDOW_NEW_WITH_URL,
      { sender: { isPrivate: true, isTor: true } },
      'https://example.com/tor'
    );
    expect(onNewTorWindow).toHaveBeenCalledWith('https://example.com/tor');
    expect(onNewPrivateWindow).not.toHaveBeenCalled();
    expect(onNewWindow).not.toHaveBeenCalled();

    ctx.ipcMain.emit(IPC.WINDOW_NEW_TOR, { sender: {} });
    expect(onNewTorWindow).toHaveBeenCalledTimes(2);
  });

  // #473: from a Tor window, Save Image / Copy Image fetch through the
  // window's own session (proxy and gate), never with Node's stack.
  test('Save Image and Copy Image in a Tor window fetch through its session', async () => {
    const torSession = { name: 'tor session' };
    const fromPartition = jest.fn(() => torSession);
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
      isTorWebContents: (wc) => wc?.isTor === true,
      getPartitionForWebContents: (wc) => (wc?.isTor ? 'private-tor' : null),
      electronOverrides: { session: { fromPartition } },
    });
    ctx.mod.registerBaseIpcHandlers({});
    const sender = { isPrivate: true, isTor: true, getOwnerBrowserWindow: () => ({}) };
    ctx.dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: '/tmp/x.png' });

    await expect(
      ctx.ipcMain.handlers.get(IPC.CONTEXT_MENU_SAVE_IMAGE)({ sender }, 'https://example.com/x.png')
    ).resolves.toEqual({ success: true, filePath: '/tmp/x.png' });
    expect(fromPartition).toHaveBeenCalledWith('private-tor');
    // Streamed to disk through the Tor window's session, not Node's stack.
    expect(ctx.fetchToFile).toHaveBeenCalledWith('https://example.com/x.png', '/tmp/x.png', {
      session: torSession,
    });

    await ctx.ipcMain.handlers.get('clipboard:copy-image')({ sender }, 'https://example.com/x.png');
    expect(ctx.fetchBuffer).toHaveBeenCalledWith('https://example.com/x.png', {
      session: torSession,
      maxBytes: 50 * 1024 * 1024,
    });

    // A Tor window whose session can't be found fetches nothing.
    const lost = { isPrivate: true, isTor: true, getOwnerBrowserWindow: () => ({}) };
    const ctx2 = loadIpcHandlersModule({
      isPrivateWebContents: () => true,
      isTorWebContents: () => true,
      getPartitionForWebContents: () => null,
    });
    ctx2.mod.registerBaseIpcHandlers({});
    await expect(
      ctx2.ipcMain.handlers.get('clipboard:copy-image')(
        { sender: lost },
        'https://example.com/x.png'
      )
    ).resolves.toMatchObject({ success: false });
    expect(ctx2.fetchBuffer).not.toHaveBeenCalled();
  });

  // #1248: a private window's fetch goes through its own session too, so an
  // `.onion` image follows the `.onion` routing and gate there, and never
  // reaches the system resolver through Node's stack.
  test('Save Image and Copy Image in a private window fetch through its session', async () => {
    const privateSession = { name: 'private session' };
    const fromPartition = jest.fn(() => privateSession);
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
      isTorWebContents: () => false,
      getPartitionForWebContents: (wc) => (wc?.isPrivate ? 'private-abc' : null),
      electronOverrides: { session: { fromPartition } },
    });
    ctx.mod.registerBaseIpcHandlers({});
    const sender = { isPrivate: true, getOwnerBrowserWindow: () => ({}) };
    const onion = 'http://example.onion/x.png';

    await ctx.ipcMain.handlers.get('clipboard:copy-image')({ sender }, onion);
    expect(fromPartition).toHaveBeenCalledWith('private-abc');
    expect(ctx.fetchBuffer).toHaveBeenCalledWith(onion, {
      session: privateSession,
      maxBytes: 50 * 1024 * 1024,
    });

    // A private window whose session can't be found fetches nothing.
    const ctx2 = loadIpcHandlersModule({
      isPrivateWebContents: () => true,
      isTorWebContents: () => false,
      getPartitionForWebContents: () => null,
    });
    ctx2.mod.registerBaseIpcHandlers({});
    await expect(
      ctx2.ipcMain.handlers.get('clipboard:copy-image')({ sender }, onion)
    ).resolves.toMatchObject({ success: false });
    expect(ctx2.fetchBuffer).not.toHaveBeenCalled();
  });

  test('the Swarm probe refuses a Tor window', async () => {
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
      isTorWebContents: (wc) => wc?.isTor === true,
    });
    ctx.mod.registerBaseIpcHandlers({});
    const result = await ctx.ipcMain.handlers.get(IPC.BZZ_START_PROBE)(
      { sender: { isPrivate: true, isTor: true } },
      { hash: 'a'.repeat(64) }
    );
    expect(result).toMatchObject({ success: false, error: { code: 'TOR_WINDOW' } });
  });

  test('window:new-with-url from a Tor window is dropped without a Tor-window factory', () => {
    const onNewWindow = jest.fn();
    const onNewPrivateWindow = jest.fn();
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
      isTorWebContents: (wc) => wc?.isTor === true,
    });
    ctx.mod.registerBaseIpcHandlers({ onNewWindow, onNewPrivateWindow });

    ctx.ipcMain.emit(
      IPC.WINDOW_NEW_WITH_URL,
      { sender: { isPrivate: true, isTor: true } },
      'https://example.com/tor'
    );
    expect(onNewPrivateWindow).not.toHaveBeenCalled();
    expect(onNewWindow).not.toHaveBeenCalled();
  });

  test('window:new-with-url from a private window is dropped, never downgraded', () => {
    const onNewWindow = jest.fn();
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
    });

    // No private-window factory wired: the request must be dropped rather
    // than fall back to a normal (persistent-session) window.
    ctx.mod.registerBaseIpcHandlers({ onNewWindow });

    ctx.ipcMain.emit(
      IPC.WINDOW_NEW_WITH_URL,
      { sender: { isPrivate: true } },
      'https://example.com/secret'
    );
    expect(onNewWindow).not.toHaveBeenCalled();
    expect(ctx.log.warn).toHaveBeenCalledWith(expect.stringContaining('window:new-with-url'));
  });

  // PRIVATE MODE GUARD (window title): a private page's <title> (and, for
  // view-source, the full URL the renderer sends as the title) must stay out
  // of the persistent on-disk log and out of the process-wide title that
  // later normal windows inherit at ready-to-show.
  test('window:set-title from a private window neither logs the title nor seeds the shared title', () => {
    const onSetTitle = jest.fn();
    const ctx = loadIpcHandlersModule({
      isPrivateWebContents: (wc) => wc?.isPrivate === true,
    });
    const win = createWindowMock();

    ctx.mod.registerBaseIpcHandlers({ onSetTitle });

    ctx.ipcMain.emit(
      IPC.WINDOW_SET_TITLE,
      { sender: { isPrivate: true, getOwnerBrowserWindow: () => win } },
      'SECRET-TITLE-XYZZY'
    );

    // The window's own native title still updates (as Chrome/Firefox do)...
    expect(win.setTitle).toHaveBeenCalledWith('SECRET-TITLE-XYZZY - Freedom');
    // ...but nothing durable or shared records it.
    expect(onSetTitle).not.toHaveBeenCalled();
    for (const call of ctx.log.info.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('SECRET-TITLE-XYZZY');
    }

    // Normal windows are unchanged.
    const normalWin = createWindowMock();
    ctx.ipcMain.emit(
      IPC.WINDOW_SET_TITLE,
      { sender: { getOwnerBrowserWindow: () => normalWin } },
      'Public Title'
    );
    expect(onSetTitle).toHaveBeenCalledWith('Public Title - Freedom');
    expect(ctx.log.info).toHaveBeenCalledWith(expect.stringContaining('Public Title'));
  });

  test('lists, creates, and renames profiles through profile IPC', async () => {
    const activeProfile = {
      id: 'default',
      displayName: 'Default',
      source: 'catalog',
      isDev: false,
    };
    const profileWebContents = {
      send: jest.fn(),
    };
    const ctx = loadIpcHandlersModule({
      activeProfile,
      webContentsList: [profileWebContents],
      profiles: [
        {
          id: 'default',
          displayName: 'Default',
          slot: 0,
          createdAt: '2026-05-25T00:00:00.000Z',
          lastOpenedAt: '2026-05-26T00:00:00.000Z',
          nodes: { bee: { mode: 'managed', apiPort: 11633 } },
          isActive: true,
        },
      ],
      renameProfileForActiveApp: jest.fn((id, displayName) => {
        if (id === activeProfile.id) {
          activeProfile.displayName = displayName;
        }
        return {
          record: {
            id,
            displayName,
            slot: 0,
          },
          metadata: {
            id,
            displayName,
            slot: 0,
            nodes: {},
          },
        };
      }),
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.ipcMain.invoke(IPC.PROFILE_LIST)).resolves.toEqual(
      success({
        profiles: [
          {
            id: 'default',
            displayName: 'Default',
            slot: 0,
            createdAt: '2026-05-25T00:00:00.000Z',
            lastOpenedAt: '2026-05-26T00:00:00.000Z',
            nodes: { bee: { mode: 'managed', apiPort: 11633 } },
            isActive: true,
          },
        ],
      })
    );

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_CREATE, { displayName: 'Work' })
    ).resolves.toEqual(
      success({
        profile: {
          id: 'created',
          displayName: 'Work',
          slot: 1,
          createdAt: null,
          lastOpenedAt: null,
          nodes: {},
          isActive: false,
        },
      })
    );
    expect(ctx.createProfileForActiveApp).toHaveBeenCalledWith({
      displayName: 'Work',
      id: undefined,
    });

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_RENAME, { id: 'default', displayName: 'Personal' })
    ).resolves.toEqual(
      success({
        profile: {
          id: 'default',
          displayName: 'Personal',
          slot: 0,
          createdAt: null,
          lastOpenedAt: null,
          nodes: {},
          isActive: true,
        },
        activeProfile: {
          id: 'default',
          displayName: 'Personal',
          source: 'catalog',
          isDev: false,
        },
      })
    );
    expect(ctx.renameProfileForActiveApp).toHaveBeenCalledWith('default', 'Personal');
    expect(profileWebContents.send).toHaveBeenCalledWith(IPC.PROFILE_UPDATED, {
      id: 'default',
      displayName: 'Personal',
      source: 'catalog',
      isDev: false,
    });
  });

  test('opens inactive catalog profiles through profile IPC', async () => {
    const ctx = loadIpcHandlersModule({
      profiles: [
        {
          id: 'default',
          displayName: 'Default',
          slot: 0,
          nodes: {},
          isActive: true,
        },
        {
          id: 'work',
          displayName: 'Work',
          slot: 1,
          nodes: { bee: { mode: 'managed', apiPort: 11634 } },
          isActive: false,
        },
      ],
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_OPEN, { id: 'work' }, HOST_RENDERER_URL)
    ).resolves.toEqual(
      success({
        profile: {
          id: 'work',
          displayName: 'Work',
          slot: 1,
          createdAt: undefined,
          lastOpenedAt: undefined,
          nodes: { bee: { mode: 'managed', apiPort: 11634 } },
          isActive: false,
        },
        launch: {
          command: '/electron',
          args: ['--profile=work'],
        },
      })
    );
    expect(ctx.openOrFocusProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'default' }),
      'work',
      { openSettings: false }
    );
  });

  test('reports focused (no launch) when the profile is already running', async () => {
    const ctx = loadIpcHandlersModule({
      profiles: [
        { id: 'default', displayName: 'Default', slot: 0, nodes: {}, isActive: true },
        { id: 'work', displayName: 'Work', slot: 1, nodes: {}, isActive: false },
      ],
      openOrFocusProfile: jest.fn(() => ({ focused: true })),
    });

    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(
      IPC.PROFILE_OPEN,
      { id: 'work' },
      HOST_RENDERER_URL
    );

    expect(result.success).toBe(true);
    expect(result.focused).toBe(true);
    expect(result.launch).toBeUndefined();
    expect(ctx.openOrFocusProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'default' }),
      'work',
      { openSettings: false }
    );
  });

  test('reports PROFILE_FOCUS_FAILED when a running profile does not respond', async () => {
    const ctx = loadIpcHandlersModule({
      profiles: [
        { id: 'default', displayName: 'Default', slot: 0, nodes: {}, isActive: true },
        { id: 'work', displayName: 'Work', slot: 1, nodes: {}, isActive: false },
      ],
      openOrFocusProfile: jest.fn(() => ({
        focused: false,
        error: 'The running profile did not respond',
      })),
    });

    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(
      IPC.PROFILE_OPEN,
      { id: 'work' },
      HOST_RENDERER_URL
    );

    expect(result).toEqual(failure('PROFILE_FOCUS_FAILED', 'The running profile did not respond'));
  });

  test('forwards openSettings (edit button) to openOrFocusProfile', async () => {
    const ctx = loadIpcHandlersModule({
      profiles: [
        { id: 'default', displayName: 'Default', slot: 0, nodes: {}, isActive: true },
        { id: 'work', displayName: 'Work', slot: 1, nodes: {}, isActive: false },
      ],
      openOrFocusProfile: jest.fn(() => ({ focused: true })),
    });

    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(
      IPC.PROFILE_OPEN,
      { id: 'work', openSettings: true },
      HOST_RENDERER_URL
    );

    expect(result.success).toBe(true);
    expect(ctx.openOrFocusProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'default' }),
      'work',
      { openSettings: true }
    );
  });

  test('rejects profile mutations from non-settings internal pages', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_CREATE, { displayName: 'Work' }, HISTORY_PAGE_URL)
    ).resolves.toEqual(
      failure('PROFILE_IPC_FORBIDDEN', 'Profile changes are only available from trusted profile UI')
    );
    expect(ctx.createProfileForActiveApp).not.toHaveBeenCalled();
  });

  test('rejects profile mutations from a look-alike file outside this renderer (#662)', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    // Paths that end in the internal page's suffix but are not this
    // checkout's renderer: a suffix test admitted every one of them.
    const lookAlikes = [
      'file:///home/u/x/src/renderer/pages/settings.html',
      'file:///home/u/x/src/renderer/pages/profiles.html',
      'file:///home/u/x/src/renderer/index.html',
      pathToFileURL(path.join(RENDERER_DIR, 'pages', 'sub', 'settings.html')).href,
    ];
    for (const url of lookAlikes) {
      expect(ctx.mod.isTrustedProfileMutationSender(createIpcEvent(url))).toBe(false);
      await expect(
        ctx.invokeProfileMutation(IPC.PROFILE_CREATE, { displayName: 'Work' }, url)
      ).resolves.toEqual(
        failure(
          'PROFILE_IPC_FORBIDDEN',
          'Profile changes are only available from trusted profile UI'
        )
      );
    }
    expect(ctx.createProfileForActiveApp).not.toHaveBeenCalled();

    // The real pages still pass.
    for (const url of [HOST_RENDERER_URL, SETTINGS_PAGE_URL, PROFILES_PAGE_URL]) {
      expect(ctx.mod.isTrustedProfileMutationSender(createIpcEvent(url))).toBe(true);
    }
  });

  test('shows the create-profile modal only for trusted senders', () => {
    const ctx = loadIpcHandlersModule();
    ctx.mod.registerBaseIpcHandlers();

    const makeEvent = (url) => {
      const win = { isDestroyed: () => false, webContents: { send: jest.fn() } };
      return {
        win,
        senderFrame: { url },
        sender: { getURL: () => url, getOwnerBrowserWindow: () => win },
      };
    };

    // A hostile page loaded in a webview must not be able to pop the modal.
    const untrusted = makeEvent(HISTORY_PAGE_URL);
    ctx.ipcMain.emit(IPC.PROFILE_REQUEST_CREATE_MODAL, untrusted);
    expect(untrusted.win.webContents.send).not.toHaveBeenCalled();

    // The trusted profiles manager page may.
    const trusted = makeEvent(PROFILES_PAGE_URL);
    ctx.ipcMain.emit(IPC.PROFILE_REQUEST_CREATE_MODAL, trusted);
    expect(trusted.win.webContents.send).toHaveBeenCalledWith(IPC.PROFILE_SHOW_CREATE_MODAL);
  });

  test('imports unregistered profile directories through profile IPC', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.invokeProfileMutation(IPC.PROFILE_IMPORT, { id: 'work' })).resolves.toEqual(
      success({
        profile: {
          id: 'work',
          displayName: 'Work',
          slot: 1,
          createdAt: null,
          lastOpenedAt: null,
          nodes: {},
          isActive: false,
        },
      })
    );
    expect(ctx.importProfileForActiveApp).toHaveBeenCalledWith('work');
  });

  test('rejects opening the active profile', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.invokeProfileMutation(IPC.PROFILE_OPEN, { id: 'default' })).resolves.toEqual(
      failure('PROFILE_ALREADY_OPEN', 'This profile is already open')
    );
    expect(ctx.openOrFocusProfile).not.toHaveBeenCalled();
  });

  test('deletes inactive profiles through typed confirmation IPC', async () => {
    const ctx = loadIpcHandlersModule();

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_DELETE, {
        id: 'work',
        confirmDisplayName: 'Work',
      })
    ).resolves.toEqual(
      success({
        profile: {
          id: 'work',
          displayName: 'Work',
          slot: 1,
          createdAt: null,
          lastOpenedAt: null,
          nodes: {},
          isActive: false,
        },
      })
    );
    expect(ctx.deleteProfileForActiveApp).toHaveBeenCalledWith('work', 'Work', {
      withCoreGate: ctx.withCoreGate,
      withIpfsGate: ctx.withIpfsGate,
      withRadicleGate: ctx.withRadicleGate,
    });
  });

  // freedom-core design 0007, "Lifetime lock": a writer holding the
  // profile's IPFS data gate fails the delete, with its reason.
  test("a profile whose IPFS data is held by another writer isn't deleted", async () => {
    const held = Object.assign(
      new Error('The IPFS data is in use by another process. Close it and try again.'),
      { name: 'IpfsGateError', code: 'lock_held' }
    );
    const ctx = loadIpcHandlersModule({
      deleteProfileForActiveApp: jest.fn(async () => {
        throw held;
      }),
    });

    const result = await ctx.mod.deleteProfileFromIpc({ id: 'work', confirmDisplayName: 'Work' });

    expect(result).toEqual(failure('PROFILE_DELETE_FAILED', held.message));
  });

  // freedom-core design 0008, "Spawn and lock": a writer holding the
  // profile's Radicle home gate (the service, the add-on) fails the delete,
  // with its reason.
  test("a profile whose Radicle home is held by another writer isn't deleted", async () => {
    const held = Object.assign(
      new Error('The Radicle data is in use by another process. Close it and try again.'),
      { name: 'RadicleGateError', code: 'lock_held' }
    );
    const ctx = loadIpcHandlersModule({
      deleteProfileForActiveApp: jest.fn(async () => {
        throw held;
      }),
    });

    const result = await ctx.mod.deleteProfileFromIpc({ id: 'work', confirmDisplayName: 'Work' });

    expect(result).toEqual(failure('PROFILE_DELETE_FAILED', held.message));
  });

  // freedom-core design 0001, "Lifetime lock": the profile's core, still
  // running on its identity directory, fails the delete, with its reason.
  test("a profile whose core still holds its gate isn't deleted", async () => {
    const held = Object.assign(
      new Error(
        "The profile's identity data is in use by another process. Close the profile and try again."
      ),
      { name: 'CoreGateError', code: 'lock_held' }
    );
    const ctx = loadIpcHandlersModule({
      deleteProfileForActiveApp: jest.fn(async () => {
        throw held;
      }),
    });

    const result = await ctx.mod.deleteProfileFromIpc({ id: 'work', confirmDisplayName: 'Work' });

    expect(result).toEqual(failure('PROFILE_DELETE_FAILED', held.message));
  });

  test('closes a running profile before deleting it', async () => {
    const ctx = loadIpcHandlersModule({
      getProfileFocusTargetForActiveApp: jest.fn(() => ({
        id: 'work',
        displayName: 'Work',
        userDataDir: '/tmp/freedom-user-data/Profiles/work',
        isDev: false,
        isLocked: true,
      })),
      // Lock has already released by the time we poll.
      isProfileLocked: jest.fn(() => false),
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_DELETE, {
        id: 'work',
        confirmDisplayName: 'Work',
      })
    ).resolves.toEqual(expect.objectContaining({ success: true }));

    expect(ctx.requestProfileQuitAsync).toHaveBeenCalledTimes(1);
    expect(ctx.deleteProfileForActiveApp).toHaveBeenCalledWith('work', 'Work', {
      withCoreGate: ctx.withCoreGate,
      withIpfsGate: ctx.withIpfsGate,
      withRadicleGate: ctx.withRadicleGate,
    });
  });

  test('validates the request before closing a running profile', async () => {
    // A stale/mismatched confirmation must be rejected up front — BEFORE we ask
    // a running profile to quit. Otherwise an invalid delete would close a live
    // window only to fail validation afterwards.
    const ctx = loadIpcHandlersModule({
      getProfileFocusTargetForActiveApp: jest.fn(() => ({
        id: 'work',
        displayName: 'Work',
        userDataDir: '/tmp/freedom-user-data/Profiles/work',
        isDev: false,
        isLocked: true,
      })),
      validateProfileDeletionForActiveApp: jest.fn(() => {
        throw new Error('Profile display name confirmation did not match');
      }),
    });

    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.mod.deleteProfileFromIpc({ id: 'work', confirmDisplayName: 'Wrong' });

    expect(result).toEqual(
      failure('PROFILE_DELETE_FAILED', 'Profile display name confirmation did not match')
    );
    // The running profile must NOT have been asked to quit, and no delete ran.
    expect(ctx.requestProfileQuitAsync).not.toHaveBeenCalled();
    expect(ctx.deleteProfileForActiveApp).not.toHaveBeenCalled();
  });

  test('waits for the holder process to exit before deleting (not just lock release)', async () => {
    const ctx = loadIpcHandlersModule({
      getProfileFocusTargetForActiveApp: jest.fn(() => ({
        id: 'work',
        displayName: 'Work',
        userDataDir: '/tmp/freedom-user-data/Profiles/work',
        isDev: false,
        isLocked: true,
      })),
      requestProfileQuitAsync: jest.fn(() => ({ ok: true, nonce: 'quit-nonce' })),
      // The lock reads as free immediately (e.g. went stale during a slow
      // shutdown), but the holder process is still alive and touching data.
      isProfileLocked: jest.fn(() => false),
    });

    ctx.mod.registerBaseIpcHandlers();

    let alive = true;
    const isProcessAlive = jest.fn(() => alive);
    // Holder acks the quit with its pid; it exits on the third poll.
    const readProfileFocusAck = jest.fn(() => ({ nonce: 'quit-nonce', ok: true, pid: 4321 }));
    setTimeout(() => {
      alive = false;
    }, 5);

    const result = await ctx.mod.deleteProfileFromIpc(
      { id: 'work', confirmDisplayName: 'Work' },
      { timeoutMs: 200, intervalMs: 1, isProcessAlive, readProfileFocusAck }
    );

    expect(result).toEqual(expect.objectContaining({ success: true }));
    expect(isProcessAlive).toHaveBeenCalledWith(4321);
    expect(ctx.deleteProfileForActiveApp).toHaveBeenCalledWith('work', 'Work', {
      withCoreGate: ctx.withCoreGate,
      withIpfsGate: ctx.withIpfsGate,
      withRadicleGate: ctx.withRadicleGate,
    });
  });

  test('refuses to delete a running profile that will not close', async () => {
    const ctx = loadIpcHandlersModule({
      getProfileFocusTargetForActiveApp: jest.fn(() => ({
        id: 'work',
        displayName: 'Work',
        userDataDir: '/tmp/freedom-user-data/Profiles/work',
        isDev: false,
        isLocked: true,
      })),
      // Stays locked forever — the close attempt times out.
      isProfileLocked: jest.fn(() => true),
    });

    ctx.mod.registerBaseIpcHandlers();

    // Call the handler directly with fast timing so the close attempt times out
    // quickly instead of waiting the full default window.
    const result = await ctx.mod.deleteProfileFromIpc(
      { id: 'work', confirmDisplayName: 'Work' },
      { timeoutMs: 10, intervalMs: 1 }
    );

    expect(result).toEqual(
      failure(
        'PROFILE_CLOSE_FAILED',
        'This profile is open and could not be closed automatically. Close its window and try again.'
      )
    );
    expect(ctx.deleteProfileForActiveApp).not.toHaveBeenCalled();
    // The no-ack fallback must probe the lock with an effectively-infinite
    // stale window, so a still-held lock can't read as released merely because
    // its heartbeat lapsed (dev profiles have a 5s stale < the delete wait).
    expect(ctx.isProfileLocked).toHaveBeenCalledWith(expect.objectContaining({ id: 'work' }), {
      staleMs: Number.MAX_SAFE_INTEGER,
    });
  });

  test('updates active profile node config through validated IPC', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      metadata: {
        slot: 1,
        nodes: {
          bee: { mode: 'managed', apiPort: 11634 },
          ipfs: { mode: 'managed', backend: 'freedom-ipfs' },
          myotis: { mode: 'managed', backend: 'myotis-native' },
          radicle: { mode: 'managed' },
          tor: { mode: 'managed', socksPort: 19151 },
        },
      },
    };
    const profileWebContents = {
      send: jest.fn(),
    };
    const ctx = loadIpcHandlersModule({ activeProfile, webContentsList: [profileWebContents] });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'bee',
        config: {
          mode: 'external',
          externalApi: '127.0.0.1:1633/',
          ignored: true,
        },
      })
    ).resolves.toEqual(
      success({
        profile: {
          id: 'work',
          displayName: 'Work',
          source: 'catalog',
          isDev: false,
          slot: 1,
          nodes: {
            bee: { mode: 'external', apiPort: 11634, externalApi: 'http://127.0.0.1:1633' },
            ipfs: { mode: 'managed', backend: 'freedom-ipfs' },
            myotis: { mode: 'managed', backend: 'myotis-native' },
            radicle: { mode: 'managed' },
            tor: { mode: 'managed', socksPort: 19151 },
          },
        },
      })
    );

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('bee', {
      mode: 'external',
      externalApi: 'http://127.0.0.1:1633',
    });
    expect(profileWebContents.send).toHaveBeenCalledWith(IPC.PROFILE_UPDATED, {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      slot: 1,
      nodes: {
        bee: { mode: 'external', apiPort: 11634, externalApi: 'http://127.0.0.1:1633' },
        ipfs: { mode: 'managed', backend: 'freedom-ipfs' },
        myotis: { mode: 'managed', backend: 'myotis-native' },
        radicle: { mode: 'managed' },
        tor: { mode: 'managed', socksPort: 19151 },
      },
    });
  });

  test('supports managed and disabled Myotis profile modes', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      metadata: {
        nodes: { myotis: { mode: 'managed', backend: 'myotis-native' } },
      },
    };
    const ctx = loadIpcHandlersModule({ activeProfile });
    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'myotis',
        config: { mode: 'disabled', externalApi: 'http://127.0.0.1:8545' },
      })
    ).resolves.toEqual(
      success({
        profile: expect.objectContaining({
          nodes: expect.objectContaining({
            myotis: { mode: 'disabled', backend: 'myotis-native' },
          }),
        }),
      })
    );
    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('myotis', {
      mode: 'disabled',
    });
    expect(ctx.myotisManager.stopAllMyotis).toHaveBeenCalled();

    await ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
      protocol: 'myotis',
      config: { mode: 'managed' },
    });
    expect(ctx.myotisManager.refreshMyotisStatus.mock.calls).toEqual([[1], [100]]);

    expect(ctx.mod.validateProfileNodeConfigUpdate('myotis', { mode: 'external' })).toEqual({
      ok: false,
      response: failure('INVALID_PROFILE_NODE_MODE', 'Unsupported profile node mode', {
        mode: 'external',
      }),
    });
  });

  test('updates Tor profile node config through SOCKS endpoint validation', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      metadata: {
        slot: 1,
        nodes: {
          tor: { mode: 'managed', socksPort: 19151, externalSocks: null },
        },
      },
    };
    const ctx = loadIpcHandlersModule({ activeProfile });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'tor',
        config: {
          mode: 'external',
          externalSocks: 'socks5://127.0.0.1:9150/',
        },
      })
    ).resolves.toEqual(
      success({
        profile: {
          id: 'work',
          displayName: 'Work',
          source: 'catalog',
          isDev: false,
          slot: 1,
          nodes: {
            bee: null,
            ipfs: null,
            myotis: null,
            radicle: null,
            tor: {
              mode: 'external',
              socksPort: 19151,
              externalSocks: '127.0.0.1:9150',
            },
          },
        },
      })
    );

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('tor', {
      mode: 'external',
      externalSocks: '127.0.0.1:9150',
    });

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'tor',
        config: {
          mode: 'external',
          externalSocks: 'http://127.0.0.1:9150',
        },
      })
    ).resolves.toEqual(
      failure('INVALID_PROFILE_NODE_ENDPOINT', 'Invalid profile node endpoint', {
        field: 'externalSocks',
      })
    );
  });

  test('updates IPFS profile node config through external gateway validation', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      metadata: {
        slot: 1,
        nodes: {
          ipfs: { mode: 'managed', externalGateway: null },
        },
      },
    };
    const ctx = loadIpcHandlersModule({ activeProfile });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'ipfs',
        config: {
          mode: 'external',
          externalGateway: 'http://127.0.0.1:8080/',
        },
      })
    ).resolves.toEqual(
      success({
        profile: expect.objectContaining({
          nodes: expect.objectContaining({
            ipfs: expect.objectContaining({
              mode: 'external',
              externalGateway: 'http://127.0.0.1:8080',
            }),
          }),
        }),
      })
    );

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('ipfs', {
      mode: 'external',
      externalGateway: 'http://127.0.0.1:8080',
    });

    // External mode with no gateway is rejected before any write.
    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'ipfs',
        config: { mode: 'external' },
      })
    ).resolves.toEqual(
      failure('MISSING_PROFILE_NODE_ENDPOINT', 'External node mode requires endpoints', {
        fields: ['externalGateway'],
      })
    );

    // A credentialed URL is rejected at the boundary rather than stored: the
    // fetch stack that dials it refuses to build a Request from one, so
    // accepting it would fail every later request as "unreachable" instead.
    // Same normalizer as the node managers use (src/shared/http-endpoint.js).
    for (const protocol of ['ipfs', 'bee']) {
      const field = protocol === 'ipfs' ? 'externalGateway' : 'externalApi';
      await expect(
        ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
          protocol,
          config: { mode: 'external', [field]: 'http://user:pass@127.0.0.1:8080' },
        })
      ).resolves.toEqual(
        failure('INVALID_PROFILE_NODE_ENDPOINT', 'Invalid profile node endpoint', { field })
      );
    }
  });

  test('refuses a Swarm API on a .onion host but keeps an onion IPFS gateway (#360)', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      metadata: { slot: 1, nodes: {} },
    };
    const ctx = loadIpcHandlersModule({ activeProfile });
    ctx.mod.registerBaseIpcHandlers();

    // Node's HTTP stack dials the Swarm API outside the session's Tor
    // routing, so an onion host would leak to the system resolver and fail.
    for (const externalApi of [
      'http://abcdefghijklmnop.onion:1633',
      'ABCDEFGHIJKLMNOP.ONION:1633',
      'https://abcdefghijklmnop.onion./',
    ]) {
      await expect(
        ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
          protocol: 'bee',
          config: { mode: 'external', externalApi },
        })
      ).resolves.toEqual(
        failure(
          'UNSUPPORTED_PROFILE_NODE_ENDPOINT',
          "Freedom can't reach a Swarm node at a .onion address yet",
          { field: 'externalApi' }
        )
      );
    }
    expect(ctx.updateActiveProfileNodeConfig).not.toHaveBeenCalled();

    // A host that only contains "onion" is an ordinary name.
    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'bee',
        config: { mode: 'external', externalApi: 'http://onion.example.com:1633' },
      })
    ).resolves.toEqual(expect.objectContaining({ success: true }));

    // The IPFS gateway goes through the session's transport, which routes
    // onion hosts over Tor (#355).
    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'ipfs',
        config: { mode: 'external', externalGateway: 'http://abcdefghijklmnop.onion:8080' },
      })
    ).resolves.toEqual(expect.objectContaining({ success: true }));
    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('ipfs', {
      mode: 'external',
      externalGateway: 'http://abcdefghijklmnop.onion:8080',
    });
  });

  // "Verify content from this node" (freedom-core design 0009): a boolean
  // beside the Swarm and IPFS endpoints, patched on its own.
  test("updates a node's verification on its own, as a boolean, for Swarm and IPFS only", async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      isDev: false,
      metadata: {
        slot: 1,
        nodes: {
          bee: { mode: 'external', externalApi: 'http://127.0.0.1:1633' },
          ipfs: { mode: 'external', externalGateway: 'http://127.0.0.1:8080' },
        },
      },
    };
    const ctx = loadIpcHandlersModule({ activeProfile });
    ctx.mod.registerBaseIpcHandlers();

    for (const protocol of ['bee', 'ipfs']) {
      for (const verify of [false, true]) {
        await expect(
          ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
            protocol,
            config: { verify },
          })
        ).resolves.toEqual(success({ profile: expect.any(Object) }));
        expect(ctx.updateActiveProfileNodeConfig).toHaveBeenLastCalledWith(protocol, { verify });
      }
    }
    const calls = ctx.updateActiveProfileNodeConfig.mock.calls.length;

    // Only a boolean: nothing is written for anything else.
    for (const verify of ['false', 0, 1, null, {}]) {
      await expect(
        ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
          protocol: 'ipfs',
          config: { verify },
        })
      ).resolves.toEqual(
        failure('INVALID_PROFILE_NODE_CONFIG', 'Node verification must be on or off', {
          field: 'verify',
        })
      );
    }
    // The other nodes have no such setting: the field is dropped, and a patch
    // with nothing else is empty.
    for (const protocol of ['tor', 'myotis', 'radicle']) {
      await expect(
        ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
          protocol,
          config: { verify: false },
        })
      ).resolves.toEqual(
        failure('EMPTY_PROFILE_NODE_CONFIG', 'No supported profile node config fields')
      );
    }
    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledTimes(calls);

    // With a mode and endpoint, as one patch.
    expect(
      ctx.mod.validateProfileNodeConfigUpdate('bee', {
        mode: 'external',
        externalApi: 'http://127.0.0.1:1633',
        verify: false,
      })
    ).toEqual({
      ok: true,
      sanitized: { mode: 'external', externalApi: 'http://127.0.0.1:1633', verify: false },
    });
  });

  test('rejects invalid active profile node updates', async () => {
    const ctx = loadIpcHandlersModule({
      activeProfile: {
        id: 'work',
        displayName: 'Work',
        source: 'catalog',
        metadata: { nodes: {} },
      },
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'bee',
        config: { mode: 'preferExternal' },
      })
    ).resolves.toEqual(
      failure('INVALID_PROFILE_NODE_MODE', 'Unsupported profile node mode', {
        mode: 'preferExternal',
      })
    );

    // IPFS supports external mode, but it requires the gateway endpoint — passing
    // an unrelated field (externalApi) leaves externalGateway missing.
    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'ipfs',
        config: { mode: 'external', externalApi: '127.0.0.1:5001' },
      })
    ).resolves.toEqual(
      failure('MISSING_PROFILE_NODE_ENDPOINT', 'External node mode requires endpoints', {
        fields: ['externalGateway'],
      })
    );

    expect(ctx.updateActiveProfileNodeConfig).not.toHaveBeenCalled();
  });

  test('reports a node config whose apply step throws as saved, not refused', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      metadata: { nodes: { radicle: { mode: 'managed' } } },
    };
    const radicleManager = {
      syncProfileMode: jest.fn(async () => {
        throw new Error('radicle stop failed');
      }),
    };
    const profileWebContents = { send: jest.fn() };
    const ctx = loadIpcHandlersModule({
      activeProfile,
      radicleManager,
      webContentsList: [profileWebContents],
    });
    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
      protocol: 'radicle',
      config: { mode: 'disabled' },
    });

    expect(ctx.updateActiveProfileNodeConfig).toHaveBeenCalledWith('radicle', {
      mode: 'disabled',
    });
    expect(radicleManager.syncProfileMode).toHaveBeenCalled();
    expect(result).toEqual(
      failure(
        'PROFILE_NODE_APPLY_FAILED',
        'radicle stop failed',
        { saved: true },
        {
          profile: expect.objectContaining({
            nodes: expect.objectContaining({ radicle: { mode: 'disabled' } }),
          }),
        }
      )
    );
    // The write landed, so other windows still hear about it.
    expect(profileWebContents.send).toHaveBeenCalledWith(
      IPC.PROFILE_UPDATED,
      expect.objectContaining({
        nodes: expect.objectContaining({ radicle: { mode: 'disabled' } }),
      })
    );
  });

  // R-8 review 4: a disable whose stop rejected resolves to an error status
  // rather than throwing. It is saved, but not applied, and Settings must
  // say so.
  test('reports a disable whose stop was not proved as saved but not applied', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      metadata: { nodes: { radicle: { mode: 'managed' } } },
    };
    const radicleManager = {
      syncProfileMode: jest.fn(async () => ({ status: 'error', error: 'shutdown failed' })),
    };
    const ctx = loadIpcHandlersModule({ activeProfile, radicleManager });
    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
      protocol: 'radicle',
      config: { mode: 'disabled' },
    });

    expect(radicleManager.syncProfileMode).toHaveBeenCalled();
    expect(result).toEqual(
      failure(
        'PROFILE_NODE_APPLY_FAILED',
        'shutdown failed',
        { saved: true },
        {
          profile: expect.objectContaining({
            nodes: expect.objectContaining({ radicle: { mode: 'disabled' } }),
          }),
        }
      )
    );
  });

  test('re-enabling over an earlier node error still applies the saved mode', async () => {
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      metadata: { nodes: { radicle: { mode: 'disabled' } } },
    };
    // An error from before (say, a failed start): enabling stops nothing.
    const radicleManager = {
      syncProfileMode: jest.fn(async () => ({ status: 'error', error: 'start failed' })),
    };
    const ctx = loadIpcHandlersModule({ activeProfile, radicleManager });
    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
      protocol: 'radicle',
      config: { mode: 'managed' },
    });
    expect(result).toMatchObject({ success: true });
  });

  test('a saved Tor mode is published to the registry right away (#377)', async () => {
    // The Nodes menu reads a stopped Tor's mode and "Tor disabled for this
    // profile" notice from the service registry; without this sync both stayed
    // up after the user switched the mode back until the next start click.
    const activeProfile = {
      id: 'work',
      displayName: 'Work',
      source: 'catalog',
      metadata: { nodes: { tor: { mode: 'disabled' } } },
    };
    const torManager = { syncProfileMode: jest.fn() };
    const ctx = loadIpcHandlersModule({ activeProfile, torManager });
    ctx.mod.registerBaseIpcHandlers();

    const result = await ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
      protocol: 'tor',
      config: { mode: 'managed' },
    });

    expect(result.success).toBe(true);
    expect(torManager.syncProfileMode).toHaveBeenCalledTimes(1);
  });

  test('a node config whose catalog write fails is still refused as not saved', async () => {
    const ctx = loadIpcHandlersModule({
      activeProfile: { id: 'work', displayName: 'Work', source: 'catalog', metadata: {} },
      updateActiveProfileNodeConfig: jest.fn(() => {
        throw new Error('disk full');
      }),
    });
    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'bee',
        config: { mode: 'disabled' },
      })
    ).resolves.toEqual(failure('PROFILE_UPDATE_FAILED', 'disk full'));
  });

  test('rejects profile node updates outside catalog profiles', async () => {
    const ctx = loadIpcHandlersModule({
      activeProfile: {
        id: 'direct',
        displayName: 'Direct',
        source: 'profile-dir',
      },
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(
      ctx.invokeProfileMutation(IPC.PROFILE_UPDATE_NODE_CONFIG, {
        protocol: 'bee',
        config: { mode: 'disabled' },
      })
    ).resolves.toEqual(failure('PROFILE_NOT_EDITABLE', 'The active profile cannot be edited'));
  });

  test('saves images through the dialog workflow', async () => {
    const ctx = loadIpcHandlersModule();
    const win = createWindowMock();
    const event = {
      sender: {
        getOwnerBrowserWindow: jest.fn(() => win),
      },
    };

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.ipcMain.handlers.get(IPC.CONTEXT_MENU_SAVE_IMAGE)(event)).resolves.toEqual({
      success: false,
      error: 'No image URL provided',
    });

    ctx.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: true,
      filePath: undefined,
    });
    await expect(
      ctx.ipcMain.handlers.get(IPC.CONTEXT_MENU_SAVE_IMAGE)(
        event,
        'https://example.com/assets/logo.png'
      )
    ).resolves.toEqual({
      success: false,
      canceled: true,
    });

    ctx.dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: '/tmp/logo.png',
    });
    await expect(
      ctx.ipcMain.handlers.get(IPC.CONTEXT_MENU_SAVE_IMAGE)(
        event,
        'https://example.com/assets/logo.png'
      )
    ).resolves.toEqual({
      success: true,
      filePath: '/tmp/logo.png',
    });
    expect(ctx.dialog.showSaveDialog).toHaveBeenLastCalledWith(
      win,
      expect.objectContaining({
        defaultPath: 'logo.png',
      })
    );
    // Through the window's own session, as the page loaded it (#1248).
    expect(ctx.fetchToFile).toHaveBeenCalledWith(
      'https://example.com/assets/logo.png',
      '/tmp/logo.png',
      {
        session: DEFAULT_SESSION,
      }
    );
  });

  test('copies text and images to the clipboard with error handling', async () => {
    const emptyImage = createNativeImageMock({ isEmpty: () => true });
    const ctx = loadIpcHandlersModule({
      nativeImage: {
        createFromBuffer: jest
          .fn()
          .mockReturnValueOnce(createNativeImageMock())
          .mockReturnValueOnce(emptyImage),
      },
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.ipcMain.invoke('clipboard:copy-text', 'hello')).resolves.toEqual({
      success: true,
    });
    expect(ctx.clipboard.writeText).toHaveBeenCalledWith('hello');

    await expect(ctx.ipcMain.invoke('clipboard:copy-text', '')).resolves.toEqual({
      success: false,
      error: 'No text provided',
    });

    ctx.clipboard.readText = jest.fn(() => 'from-main');
    await expect(ctx.ipcMain.invoke('clipboard:read-text')).resolves.toEqual({
      success: true,
      text: 'from-main',
    });
    expect(ctx.clipboard.readText).toHaveBeenCalled();

    // Webview senders (hostWebContents !== null) must not be able to
    // siphon the user's clipboard without a paste gesture.
    const webviewEvent = { sender: { hostWebContents: { id: 99 } } };
    await expect(ctx.ipcMain.handlers.get('clipboard:read-text')(webviewEvent)).resolves.toEqual({
      success: false,
      error: 'Untrusted sender',
    });

    await expect(ctx.ipcMain.handlers.get('clipboard:copy-image')({}, undefined)).resolves.toEqual({
      success: false,
      error: 'No image URL provided',
    });

    await expect(
      ctx.ipcMain.handlers.get('clipboard:copy-image')({}, 'https://example.com/image.png')
    ).resolves.toEqual({
      success: true,
    });
    expect(ctx.fetchBuffer).toHaveBeenCalledWith('https://example.com/image.png', {
      session: DEFAULT_SESSION,
      maxBytes: 50 * 1024 * 1024,
    });
    // Electron 43 still gets `writeImage`, on purpose: its `clipboard.write`
    // takes a `{ image }` object and silently ignores an array, so routing the
    // array form here would drop the image with no error at all.
    expect(ctx.clipboard.writeImage).toHaveBeenCalled();
    expect(ctx.clipboard.write).not.toHaveBeenCalled();

    await expect(
      ctx.ipcMain.handlers.get('clipboard:copy-image')({}, 'https://example.com/empty.png')
    ).resolves.toEqual({
      success: false,
      error: 'Failed to create image from data',
    });

    const failingCtx = loadIpcHandlersModule({
      fetchBuffer: jest.fn().mockRejectedValue(new Error('download failed')),
    });
    failingCtx.mod.registerBaseIpcHandlers();

    await expect(
      failingCtx.ipcMain.handlers.get('clipboard:copy-image')({}, 'https://example.com/error.png')
    ).resolves.toEqual({
      success: false,
      error: 'download failed',
    });
    expect(failingCtx.log.error).toHaveBeenCalledWith(
      '[clipboard] Failed to copy image:',
      expect.any(Error)
    );
  });

  // Regression coverage for the three clipboard breakages that
  // docs/audits/electron-44-compatibility-2026-09.md (B2) found on Electron
  // 44.2.0. They landed before the Electron 44 bump, against a mock of 44's
  // clipboard surface, so that they failed on the Electron 43 shipping at the
  // time rather than only in the one e2e job a `npm ci` failure was hiding.
  // The app now ships Electron 44, so this mock matches the real surface; the
  // `writeImage` assertion in the block above is what still pins the legacy
  // Electron <= 43 branch of `writeImageToClipboard`.
  describe('clipboard handlers on the Electron 44 clipboard surface', () => {
    test('clipboard:read-text resolves a structured-cloneable string, never a promise', async () => {
      const ctx = loadElectron44ClipboardModule({
        clipboard: createElectron44ClipboardMock({
          readText: jest.fn(async () => 'from-main-async'),
        }),
      });
      ctx.mod.registerBaseIpcHandlers();

      const result = await ctx.ipcMain.invoke('clipboard:read-text');
      expect(result).toEqual({ success: true, text: 'from-main-async' });
      expect(typeof result.text).toBe('string');

      // The real failure mode: an unawaited `readText()` puts a Promise in the
      // reply, Electron's IPC serializer cannot structured-clone it, and
      // `ipcRenderer.invoke` never settles — it does not even reject.
      expect(() => structuredClone(result)).not.toThrow();
      expect(ctx.clipboard.readText).toHaveBeenCalled();
    });

    test('clipboard:copy-image writes an image/png ClipboardItem through clipboard.write', async () => {
      const image = createNativeImageMock();
      const ctx = loadElectron44ClipboardModule({
        nativeImage: { createFromBuffer: jest.fn(() => image) },
      });
      ctx.mod.registerBaseIpcHandlers();

      // `writeImage` is gone on 44, so calling it throws a TypeError that the
      // handler's own catch turns into a silent "Copy image" failure.
      expect(ctx.clipboard.writeImage).toBeUndefined();

      await expect(
        ctx.ipcMain.invoke('clipboard:copy-image', 'https://example.com/image.png')
      ).resolves.toEqual({ success: true });
      expect(ctx.log.error).not.toHaveBeenCalled();

      expect(ctx.clipboard.write).toHaveBeenCalledTimes(1);
      const [items] = ctx.clipboard.write.mock.calls[0];
      expect(Array.isArray(items)).toBe(true);
      expect(items).toHaveLength(1);
      expect(items[0]).toBeInstanceOf(ClipboardItemMock);
      expect(items[0].types).toEqual(['image/png']);
      // `ClipboardItem` payloads must be a string or a Blob — a nativeImage is
      // rejected outright — so the handler has to encode the image first.
      expect(image.toPNG).toHaveBeenCalled();
      const blob = items[0].payload['image/png'];
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type).toBe('image/png');
      await expect(blob.arrayBuffer().then((b) => Buffer.from(b))).resolves.toEqual(PNG_BYTES);
    });

    test('clipboard:copy-text only reports success once the write has landed', async () => {
      let settleWrite;
      const writeText = jest.fn(
        () =>
          new Promise((resolve) => {
            settleWrite = resolve;
          })
      );
      const ctx = loadElectron44ClipboardModule({
        clipboard: createElectron44ClipboardMock({ writeText }),
      });
      ctx.mod.registerBaseIpcHandlers();

      const pending = ctx.ipcMain.invoke('clipboard:copy-text', 'hello');
      let settled = false;
      pending.then(() => {
        settled = true;
      });

      // Drain the microtask queue: an unawaited `writeText` would have let the
      // handler return `{ success: true }` by now, before the write landed.
      await new Promise((resolve) => setImmediate(resolve));
      expect(writeText).toHaveBeenCalledWith('hello');
      expect(settled).toBe(false);

      settleWrite();
      await expect(pending).resolves.toEqual({ success: true });
    });

    test('clipboard:copy-image surfaces a clipboard.write rejection as a failed result', async () => {
      const ctx = loadElectron44ClipboardModule({
        clipboard: createElectron44ClipboardMock({
          write: jest.fn(async () => {
            throw new Error('clipboard.write expects an array of ClipboardItem');
          }),
        }),
      });
      ctx.mod.registerBaseIpcHandlers();

      await expect(
        ctx.ipcMain.invoke('clipboard:copy-image', 'https://example.com/image.png')
      ).resolves.toEqual({
        success: false,
        error: 'clipboard.write expects an array of ClipboardItem',
      });
      expect(ctx.log.error).toHaveBeenCalledWith(
        '[clipboard] Failed to copy image:',
        expect.any(Error)
      );
    });

    // The text handlers await promises on 44, so they can reject where the
    // synchronous 43 calls could not. A rejection that escapes the handler
    // leaves `ipcRenderer.invoke` rejecting instead of replying
    // `{ success: false, error }`, and the renderer's `navigator.clipboard`
    // fallback only runs on a falsy `success` — an invoke rejection skips it.
    test('clipboard:copy-text surfaces a writeText rejection as a failed result', async () => {
      const ctx = loadElectron44ClipboardModule({
        clipboard: createElectron44ClipboardMock({
          writeText: jest.fn(async () => {
            throw new Error('clipboard unavailable');
          }),
        }),
      });
      ctx.mod.registerBaseIpcHandlers();

      await expect(ctx.ipcMain.invoke('clipboard:copy-text', 'hello')).resolves.toEqual({
        success: false,
        error: 'clipboard unavailable',
      });
      expect(ctx.log.error).toHaveBeenCalledWith(
        '[clipboard] Failed to copy text:',
        expect.any(Error)
      );
    });

    test('clipboard:read-text surfaces a readText rejection as a failed result', async () => {
      const ctx = loadElectron44ClipboardModule({
        clipboard: createElectron44ClipboardMock({
          readText: jest.fn(async () => {
            throw new Error('clipboard unavailable');
          }),
        }),
      });
      ctx.mod.registerBaseIpcHandlers();

      await expect(ctx.ipcMain.invoke('clipboard:read-text')).resolves.toEqual({
        success: false,
        error: 'clipboard unavailable',
      });
      expect(ctx.log.error).toHaveBeenCalledWith(
        '[clipboard] Failed to read text:',
        expect.any(Error)
      );
    });

    test('clipboard:read-text still rejects a webview sender before touching the clipboard', async () => {
      const clipboard = createElectron44ClipboardMock({
        readText: jest.fn(async () => 'secret'),
      });
      const ctx = loadElectron44ClipboardModule({ clipboard });
      ctx.mod.registerBaseIpcHandlers();

      // The trust gate lives outside the new try/catch: a webview sender must
      // still get the `Untrusted sender` error, not a clipboard read.
      const webviewEvent = { sender: { hostWebContents: {} } };
      await expect(ctx.ipcMain.handlers.get('clipboard:read-text')(webviewEvent)).resolves.toEqual({
        success: false,
        error: 'Untrusted sender',
      });
      expect(clipboard.readText).not.toHaveBeenCalled();
    });
  });

  test('wires bzz content probe handlers through start/await/cancel', async () => {
    let probeResolve;
    const startProbe = jest.fn(() => ({
      id: 'probe-abc',
      promise: new Promise((resolve) => {
        probeResolve = resolve;
      }),
    }));
    const cancelProbe = jest.fn(() => true);
    const ctx = loadIpcHandlersModule({
      swarmProbeMock: { startProbe, cancelProbe },
    });

    ctx.mod.registerBaseIpcHandlers();

    await expect(ctx.ipcMain.invoke(IPC.BZZ_START_PROBE, {})).resolves.toEqual(
      failure('INVALID_HASH', 'Missing hash')
    );
    await expect(ctx.ipcMain.invoke(IPC.BZZ_CANCEL_PROBE, {})).resolves.toEqual(
      failure('INVALID_ID', 'Missing probe id')
    );
    await expect(ctx.ipcMain.invoke(IPC.BZZ_AWAIT_PROBE, { id: 'missing' })).resolves.toEqual(
      failure('UNKNOWN_PROBE', 'Unknown probe id', { id: 'missing' })
    );

    const startResult = await ctx.ipcMain.invoke(IPC.BZZ_START_PROBE, {
      hash: 'a'.repeat(64),
      path: '/index.html',
    });
    expect(startResult).toEqual(success({ id: 'probe-abc' }));
    expect(startProbe).toHaveBeenCalledWith('a'.repeat(64), { path: '/index.html' });

    const awaitPromise = ctx.ipcMain.invoke(IPC.BZZ_AWAIT_PROBE, { id: 'probe-abc' });
    probeResolve({ ok: true });
    await expect(awaitPromise).resolves.toEqual(success({ outcome: { ok: true } }));

    // Once consumed, awaiting again reports unknown probe.
    await expect(ctx.ipcMain.invoke(IPC.BZZ_AWAIT_PROBE, { id: 'probe-abc' })).resolves.toEqual(
      failure('UNKNOWN_PROBE', 'Unknown probe id', { id: 'probe-abc' })
    );

    // Race: a fast probe that settles before the renderer's await-probe IPC
    // arrives must still deliver its outcome — the entry survives until
    // await-probe consumes it.
    let fastResolve;
    startProbe.mockImplementationOnce(() => ({
      id: 'probe-fast',
      promise: new Promise((resolve) => {
        fastResolve = resolve;
      }),
    }));
    await ctx.ipcMain.invoke(IPC.BZZ_START_PROBE, { hash: 'b'.repeat(64) });
    fastResolve({ ok: true });
    // Let the probe promise microtask-settle before we await.
    await Promise.resolve();
    await Promise.resolve();
    await expect(ctx.ipcMain.invoke(IPC.BZZ_AWAIT_PROBE, { id: 'probe-fast' })).resolves.toEqual(
      success({ outcome: { ok: true } })
    );

    await expect(ctx.ipcMain.invoke(IPC.BZZ_CANCEL_PROBE, { id: 'probe-abc' })).resolves.toEqual(
      success({ cancelled: true })
    );
    expect(cancelProbe).toHaveBeenCalledWith('probe-abc');
  });
});

const IPC = require('../shared/ipc-channels');
const {
  createContextBridgeMock,
  createIpcRendererMock,
} = require('../../test/helpers/main-process-test-utils');

const originalWindow = global.window;
const originalDocument = global.document;
const originalMutationObserver = global.MutationObserver;
const originalNavigator = global.navigator;
const originalLocation = global.location;

const internalPages = {
  routable: {
    home: 'home.html',
    history: 'history.html',
    links: 'links.html',
    'protocol-test': 'protocol-test.html',
    settings: 'settings.html',
  },
  other: ['error.html', 'rad-browser.html'],
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

// The context-menu interceptor defers its send with setTimeout(0) so the
// defaultPrevented check runs after the full event dispatch.
const flushTimers = () => new Promise((resolve) => setTimeout(resolve, 0));

function loadWebviewPreloadModule(options = {}) {
  jest.resetModules();

  const contextBridge = options.contextBridge || createContextBridgeMock();
  const ipcRenderer = createIpcRendererMock({
    syncResponses: {
      [IPC.GET_INTERNAL_PAGES]: internalPages,
      [IPC.GET_ETHEREUM_INJECT_SOURCE]: '/* ethereum inject source stub */',
      [IPC.PRIVATE_IS_PRIVATE]: options.isPrivateWindow === true,
      [IPC.GET_THEME]: options.theme ?? 'system',
      ...(options.syncResponses || {}),
    },
    invokeResponses: {
      [IPC.HISTORY_GET]: [{ url: 'https://example.com' }],
      [IPC.SETTINGS_GET]: { theme: 'dark' },
      [IPC.BOOKMARKS_GET]: [{ target: 'https://example.com' }],
      [IPC.RADICLE_GET_STATUS]: { status: 'running' },
      ...(options.invokeResponses || {}),
    },
  });
  ipcRenderer.sendToHost = jest.fn();

  const documentHandlers = {};
  const documentCaptureHandlers = {};
  const body = { tagName: 'BODY' };
  // <html>. `options.documentElement === null` models document-start, where
  // the preload runs before the element exists.
  const attributes = {};
  const documentElement =
    options.documentElement === null
      ? null
      : {
          tagName: 'HTML',
          attributes,
          setAttribute: jest.fn((name, value) => {
            attributes[name] = value;
          }),
          getAttribute: jest.fn((name) => (name in attributes ? attributes[name] : null)),
          removeAttribute: jest.fn((name) => {
            delete attributes[name];
          }),
        };
  const document = {
    title: options.title || 'Internal Page',
    body,
    documentElement,
    addEventListener: jest.fn((event, handler, useCapture) => {
      documentHandlers[event] = handler;
      if (useCapture === true) {
        documentCaptureHandlers[event] = handler;
      }
    }),
    execCommand: jest.fn(),
    ...(options.documentOverrides || {}),
  };
  const location = options.location || {
    href: 'file:///app/pages/history.html',
    protocol: 'file:',
    pathname: '/app/pages/history.html',
  };
  const selectionText = options.selectionText || '';
  // `isCollapsed` says where the text came from, which is what the context-menu
  // handler's withholding rule reads: `false` (the default here) is a genuine
  // document range — a page or contenteditable selection — while `true` is the
  // shape Chromium reports for the internal selection of a focused form
  // control, whose text the document range never covers. See the rule in
  // webview-preload.js for the probe this models.
  const selection = {
    toString: jest.fn(() => selectionText),
    isCollapsed: options.selectionCollapsed === true,
  };
  // 'unknown' models a Selection with no `isCollapsed` at all — the shape the
  // rule has to fail closed on rather than treat as a document range.
  if (options.selectionCollapsed === 'unknown') delete selection.isCollapsed;
  const clipboard = {
    writeText: jest.fn().mockResolvedValue(undefined),
  };

  global.document = document;
  const windowFetch = options.fetch || jest.fn();
  const windowCaptureHandlers = {};
  // Every window listener, capture or not, with its options (the swipe
  // listener is a passive bubble-phase one).
  const windowHandlers = {};
  // Only `(prefers-color-scheme: dark)` is queried, by the internal-page theme
  // bootstrap. The list is a single live object, so a spec can flip `matches`
  // and fire `mediaChangeHandlers` to model the desktop switching scheme.
  const mediaChangeHandlers = [];
  const prefersDarkQuery = {
    matches: options.prefersDark === true,
    addEventListener: jest.fn((_event, handler) => mediaChangeHandlers.push(handler)),
  };
  global.window = {
    location,
    getSelection: jest.fn(() => selection),
    addEventListener: jest.fn((event, handler, useCapture) => {
      (windowHandlers[event] ||= []).push({ handler, options: useCapture });
      if (useCapture === true) {
        windowCaptureHandlers[event] = handler;
      }
    }),
    matchMedia: jest.fn(() => prefersDarkQuery),
    fetch: windowFetch,
  };
  // A main frame is its own top; `options.subframe` models an iframe, whose
  // top is some other (cross-origin) window.
  global.window.top = options.subframe === true ? {} : global.window;
  // `options.parent` models a same-origin parent window (about:blank/srcdoc
  // frames match on it); otherwise a sub-frame's parent is its top.
  global.window.parent = options.parent || global.window.top;
  // The document's origin (about:blank/srcdoc inherit their creator's).
  if (options.origin !== undefined) global.origin = options.origin;
  global.location = location;
  global.navigator = {
    clipboard,
    // `navigator.userActivation`, when a spec models one (the dweb-link
    // new-tab gate reads `isActive`).
    ...(options.userActivation ? { userActivation: options.userActivation } : {}),
  };
  // The theme bootstrap falls back to observing `document` when <html> does
  // not exist yet at document-start.
  const mutationObservers = [];
  global.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe(target, init) {
      this.target = target;
      this.init = init;
    }
    disconnect() {
      this.disconnected = true;
    }
  };

  jest.doMock('electron', () => ({
    contextBridge,
    ipcRenderer,
  }));

  // `options.argv` models the renderer's command line (the #512 boot switch).
  const originalArgv = process.argv;
  if (options.argv) process.argv = options.argv;
  try {
    require(require.resolve('./webview-preload'));
  } finally {
    process.argv = originalArgv;
  }

  return {
    clipboard,
    contextBridge,
    document,
    documentElement,
    mediaChangeHandlers,
    prefersDarkQuery,
    mutationObservers,
    documentHandlers,
    documentCaptureHandlers,
    windowCaptureHandlers,
    windowHandlers,
    exposures: contextBridge.exposedValues,
    ipcRenderer,
    location,
    windowFetch,
    getWindowFetch: () => global.window.fetch,
  };
}

describe('webview-preload', () => {
  test.each(['home.html', 'settings.html'])('opens Agent from %s without returning provider authority to home', async file => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({ location: {
      protocol: 'file:', pathname: `/app/pages/${file}`, href: `file:///app/pages/${file}`,
    } });
    await exposures.freedomAPI.openAgent();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:open');
    await exposures.freedomAPI.openAgent({ freshPage: true });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:open', { freshPage: true });
    await exposures.freedomAPI.openAgent({ freshPage: 1, other: 'x' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('agent:open');
    await exposures.freedomAPI.getAgentSetupState();
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('agent:setup-state');
    if (file === 'home.html') {
      await expect(exposures.freedomAPI.getAgentProviderCatalog()).rejects.toThrow('only available on settings');
      await expect(exposures.freedomAPI.getAgentProviderStatus()).rejects.toThrow('only available on settings');
    }
  });
  test('does not expose the Agent launcher to other internal pages or websites', async () => {
    const { exposures, ipcRenderer, location } = loadWebviewPreloadModule();
    await expect(exposures.freedomAPI.openAgent()).rejects.toThrow('Open Agent from');
    await expect(exposures.freedomAPI.getAgentSetupState()).rejects.toThrow('Open Agent from');
    location.protocol = 'https:'; location.pathname = '/pages/home.html';
    await expect(exposures.freedomAPI.openAgent()).rejects.toThrow('Open Agent from');
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith('agent:open');
  });
  let consoleLogSpy;
  let consoleWarnSpy;
  let consoleErrorSpy;

  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  test('exposes guarded freedomAPI methods for allowed internal pages', async () => {
    const { contextBridge, exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/error.html?url=https%3A%2F%2Fexample.com',
        protocol: 'file:',
        pathname: '/app/pages/error.html',
      },
    });

    expect(contextBridge.exposeInMainWorld).toHaveBeenCalledWith('freedomAPI', expect.any(Object));
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.GET_INTERNAL_PAGES);

    const invokeCases = [
      ['getHistory', [{ limit: 10 }], IPC.HISTORY_GET, [{ limit: 10 }]],
      [
        'addHistory',
        [{ url: 'https://example.com' }],
        IPC.HISTORY_ADD,
        [{ url: 'https://example.com' }],
      ],
      ['removeHistory', [5], IPC.HISTORY_REMOVE, [5]],
      ['clearHistory', [], IPC.HISTORY_CLEAR, []],
      ['getSettings', [], IPC.SETTINGS_GET, []],
      ['saveSettings', [{ theme: 'light' }], IPC.SETTINGS_SAVE, [{ theme: 'light' }]],
      ['getPlatform', [], IPC.WINDOW_GET_PLATFORM, []],
      ['getActiveProfile', [], IPC.PROFILE_GET_ACTIVE, []],
      ['listProfiles', [], IPC.PROFILE_LIST, []],
      ['getServiceRegistry', [], IPC.SERVICE_REGISTRY_GET, []],
      ['getMyotisStatus', [], IPC.MYOTIS_GET_STATUS, []],
      ['openPublishSetup', [], IPC.SIDEBAR_OPEN_PUBLISH_SETUP, ['setup']],
      ['openPublishSetup', ['storage'], IPC.SIDEBAR_OPEN_PUBLISH_SETUP, ['storage']],
      // Anything else a page passes falls back to the setup screen.
      ['openPublishSetup', ['javascript:alert(1)'], IPC.SIDEBAR_OPEN_PUBLISH_SETUP, ['setup']],
      ['getPublishSetupState', [], IPC.SWARM_SETUP_GET_STATE, []],
      ['getBookmarks', [], IPC.BOOKMARKS_GET, []],
      ['openInNewTab', ['https://example.com'], IPC.OPEN_URL_IN_NEW_TAB, ['https://example.com']],
      [
        'getCachedFavicon',
        ['https://example.com'],
        IPC.FAVICON_GET_CACHED,
        ['https://example.com'],
      ],
      ['seedRadicle', ['z3abc'], IPC.RADICLE_SEED, ['z3abc']],
      ['getRadicleSeedAvailability', [], IPC.RADICLE_GET_SEED_AVAILABILITY, []],
      ['getRadicleStatus', [], IPC.RADICLE_GET_STATUS, []],
      ['syncRadicleRepo', ['z3abc'], IPC.RADICLE_SYNC_REPO, ['z3abc']],
    ];

    for (const [method, args, channel, expectedArgs] of invokeCases) {
      ipcRenderer.invoke.mockClear();
      await exposures.freedomAPI[method](...args);
      expect(ipcRenderer.invoke).toHaveBeenCalledWith(channel, ...expectedArgs);
    }

    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[webview-preload] Loaded (freedomAPI + context menu + ethereum + swarm + radicle providers)'
    );
  });

  // R-9, and freedom-core design 0008 question 11: a private window's seed
  // is main's to decide, refused while Allow seeding from private windows is
  // off and asked about while it is on, so the preload sends it on. A sync
  // stays refused here, whatever that setting says.
  test('the internal Radicle viewer leaves a private window\'s seed to main, and cannot sync there (R-9)', async () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      isPrivateWindow: true,
      location: {
        href: 'file:///app/pages/rad-browser.html',
        protocol: 'file:',
        pathname: '/app/pages/rad-browser.html',
      },
    });

    ipcRenderer.invoke.mockClear();
    const refused = {
      success: false,
      error: { code: 'RADICLE_PRIVATE_WINDOW', message: 'Seeding is not available in private windows' },
    };
    ipcRenderer.invoke.mockResolvedValueOnce(refused);
    await expect(exposures.freedomAPI.seedRadicle('z3abc')).resolves.toEqual(refused);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.RADICLE_SEED, 'z3abc');
    ipcRenderer.invoke.mockResolvedValueOnce({ available: false });
    await expect(exposures.freedomAPI.getRadicleSeedAvailability()).resolves.toEqual({
      available: false,
    });
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.RADICLE_GET_SEED_AVAILABILITY);

    await expect(exposures.freedomAPI.syncRadicleRepo('z3abc')).rejects.toThrow(
      'Seeding is not available in private windows'
    );
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith(IPC.RADICLE_SYNC_REPO, 'z3abc');

    // Reading status stays available.
    await exposures.freedomAPI.getRadicleStatus();
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.RADICLE_GET_STATUS);
  });

  test('exposes profile mutation methods only on the settings page', async () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/settings.html',
        protocol: 'file:',
        pathname: '/app/pages/settings.html',
      },
    });

    const mutationCases = [
      ['createProfile', [{ displayName: 'Work' }], IPC.PROFILE_CREATE, [{ displayName: 'Work' }]],
      ['importProfile', ['work'], IPC.PROFILE_IMPORT, [{ id: 'work' }]],
      [
        'renameProfile',
        ['work', 'Work'],
        IPC.PROFILE_RENAME,
        [{ id: 'work', displayName: 'Work' }],
      ],
      ['openProfile', ['work'], IPC.PROFILE_OPEN, [{ id: 'work' }]],
      ['openProfileSettings', ['work'], IPC.PROFILE_OPEN, [{ id: 'work', openSettings: true }]],
      [
        'deleteProfile',
        ['work', 'Work'],
        IPC.PROFILE_DELETE,
        [{ id: 'work', confirmDisplayName: 'Work' }],
      ],
      [
        'updateProfileNodeConfig',
        ['bee', { mode: 'disabled' }],
        IPC.PROFILE_UPDATE_NODE_CONFIG,
        [{ protocol: 'bee', config: { mode: 'disabled' } }],
      ],
      ['checkRadicleBinary', [], IPC.RADICLE_CHECK_BINARY, []],
      ['checkTorBinary', [], IPC.TOR_CHECK_BINARY, []],
      ['getUpdateState', [], 'update:get-state', []],
    ];

    for (const [method, args, channel, expectedArgs] of mutationCases) {
      ipcRenderer.invoke.mockClear();
      await exposures.freedomAPI[method](...args);
      expect(ipcRenderer.invoke).toHaveBeenCalledWith(channel, ...expectedArgs);
    }

    // Settings → About Freedom → Updates actions (#87) are fire-and-forget sends.
    exposures.freedomAPI.checkForUpdates();
    expect(ipcRenderer.send).toHaveBeenCalledWith('update:check');
    exposures.freedomAPI.restartToUpdate();
    expect(ipcRenderer.send).toHaveBeenCalledWith('update:restart-and-install');
  });

  test('update state and actions are settings-only (#87)', async () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/history.html',
        protocol: 'file:',
        pathname: '/app/pages/history.html',
      },
    });

    for (const method of ['getUpdateState', 'checkForUpdates', 'restartToUpdate']) {
      await expect(exposures.freedomAPI[method]()).rejects.toThrow(
        'freedomAPI profile changes are only available on settings'
      );
    }
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith('update:get-state');
    expect(ipcRenderer.send).not.toHaveBeenCalledWith('update:check');
    expect(ipcRenderer.send).not.toHaveBeenCalledWith('update:restart-and-install');
  });

  test('onUpdateState forwards the update-state broadcast and unsubscribes (#87)', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/settings.html',
        protocol: 'file:',
        pathname: '/app/pages/settings.html',
      },
    });
    const callback = jest.fn();

    const unsubscribe = exposures.freedomAPI.onUpdateState(callback);
    ipcRenderer.emit('update:state', { status: 'downloading', percent: 42 });
    expect(callback).toHaveBeenCalledWith({ status: 'downloading', percent: 42 });

    unsubscribe();
    callback.mockClear();
    ipcRenderer.emit('update:state', { status: 'ready' });
    expect(callback).not.toHaveBeenCalled();
  });

  test('blocks profile mutation methods on other internal pages', async () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/history.html',
        protocol: 'file:',
        pathname: '/app/pages/history.html',
      },
    });

    // createProfile is a profile-management method (allowed on settings +
    // profiles.html); updateProfileNodeConfig is settings-only. Both are blocked
    // here on a non-manager internal page.
    await expect(exposures.freedomAPI.createProfile({ displayName: 'Work' })).rejects.toThrow(
      'freedomAPI profile changes are only available on profile management pages'
    );
    await expect(
      exposures.freedomAPI.updateProfileNodeConfig('bee', {
        mode: 'disabled',
      })
    ).rejects.toThrow('freedomAPI profile changes are only available on settings');
    await expect(exposures.freedomAPI.checkTorBinary()).rejects.toThrow(
      'freedomAPI profile changes are only available on settings'
    );

    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith(IPC.TOR_CHECK_BINARY);
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith(IPC.PROFILE_CREATE, expect.anything());
    expect(ipcRenderer.invoke).not.toHaveBeenCalledWith(
      IPC.PROFILE_UPDATE_NODE_CONFIG,
      expect.anything()
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[freedomAPI] blocked profile-management "createProfile" on page: file:///app/pages/history.html'
    );
  });

  test.each([
    ['onAgentProviderAuthEvent', 'agent:provider:auth-event', 'settings.html'],
    ['onAgentProviderChanged', 'agent:provider:changed', 'settings.html'],
    ['onAgentProviderChanged', 'agent:provider:changed', 'home.html'],
  ])('%s reaches %s and unsubscribes on navigation', (name, channel, file) => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({ location: { href: `file:///app/pages/${file}`, protocol: 'file:', pathname: `/app/pages/${file}` } });
    const callback = jest.fn();
    exposures.freedomAPI[name](callback);
    ipcRenderer.emit(channel, { type: 'fixture' });
    expect(callback).toHaveBeenCalled();
    global.window.addEventListener.mock.calls.find(([event]) => event === 'pagehide')[1]();
    callback.mockClear();
    ipcRenderer.emit(channel, {});
    expect(callback).not.toHaveBeenCalled();
  });

  test('provider sign-in events stay with Settings, and other pages get no provider events', async () => {
    const home = loadWebviewPreloadModule({ location: { href: 'file:///app/pages/home.html', protocol: 'file:', pathname: '/app/pages/home.html' } });
    await expect(home.exposures.freedomAPI.onAgentProviderAuthEvent(jest.fn())).rejects.toThrow('only available on settings');
    const history = loadWebviewPreloadModule();
    await expect(history.exposures.freedomAPI.onAgentProviderChanged(jest.fn())).rejects.toThrow('Open Agent from');
  });

  test('onSettingsUpdated forwards the broadcast and unsubscribes on pagehide', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule();

    const callback = jest.fn();
    const unsubscribe = exposures.freedomAPI.onSettingsUpdated(callback);
    expect(typeof unsubscribe).toBe('function');

    ipcRenderer.emit('settings:updated', { theme: 'dark' });
    expect(callback).toHaveBeenCalledWith({ theme: 'dark' });

    const pagehideHandler = global.window.addEventListener.mock.calls.find(
      ([event]) => event === 'pagehide'
    )?.[1];
    expect(pagehideHandler).toBeDefined();

    pagehideHandler();
    callback.mockClear();
    ipcRenderer.emit('settings:updated', { theme: 'light' });
    expect(callback).not.toHaveBeenCalled();
  });

  test('onPublishSetupState forwards the setup state push', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule();
    const callback = jest.fn();

    const unsubscribe = exposures.freedomAPI.onPublishSetupState(callback);
    ipcRenderer.emit(IPC.SWARM_SETUP_STATE, { readiness: { ok: false, key: 'needs-storage' } });
    expect(callback).toHaveBeenCalledWith({ readiness: { ok: false, key: 'needs-storage' } });

    unsubscribe();
    callback.mockClear();
    ipcRenderer.emit(IPC.SWARM_SETUP_STATE, { readiness: { ok: true } });
    expect(callback).not.toHaveBeenCalled();
  });

  test('onRadicleSeedStatus forwards pushed clone progress', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule();
    const callback = jest.fn();
    const status = {
      rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5',
      state: 'fetching',
      progress: { phase: 'fetching', index: 1, total: 2 },
    };

    const unsubscribe = exposures.freedomAPI.onRadicleSeedStatus(callback);
    ipcRenderer.emit(IPC.RADICLE_SEED_STATUS_UPDATE, status);
    expect(callback).toHaveBeenCalledWith(status);

    unsubscribe();
    callback.mockClear();
    ipcRenderer.emit(IPC.RADICLE_SEED_STATUS_UPDATE, status);
    expect(callback).not.toHaveBeenCalled();
  });

  test('onProfileUpdated forwards the broadcast and unsubscribes on pagehide', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule();

    const callback = jest.fn();
    const unsubscribe = exposures.freedomAPI.onProfileUpdated(callback);
    expect(typeof unsubscribe).toBe('function');

    ipcRenderer.emit(IPC.PROFILE_UPDATED, { id: 'work', displayName: 'Work' });
    expect(callback).toHaveBeenCalledWith({ id: 'work', displayName: 'Work' });

    const pagehideHandler = global.window.addEventListener.mock.calls.find(
      ([event]) => event === 'pagehide'
    )?.[1];
    expect(pagehideHandler).toBeDefined();

    pagehideHandler();
    callback.mockClear();
    ipcRenderer.emit(IPC.PROFILE_UPDATED, { id: 'personal', displayName: 'Personal' });
    expect(callback).not.toHaveBeenCalled();
  });

  test('onSettingsUpdated returns a noop on non-internal pages', () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'https://example.com/',
        protocol: 'https:',
        pathname: '/',
      },
    });

    const callback = jest.fn();
    const unsubscribe = exposures.freedomAPI.onSettingsUpdated(callback);
    expect(typeof unsubscribe).toBe('function');
    ipcRenderer.emit('settings:updated', { theme: 'dark' });
    expect(callback).not.toHaveBeenCalled();
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[freedomAPI] blocked subscription "onSettingsUpdated" on non-internal page'
    );
  });

  test('blocks freedomAPI access on non-internal pages', async () => {
    const { exposures, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'https://example.com/articles/1',
        protocol: 'https:',
        pathname: '/articles/1',
      },
    });

    await expect(exposures.freedomAPI.getHistory({ limit: 5 })).rejects.toThrow(
      'freedomAPI is only available on internal pages'
    );
    // The blocked freedomAPI call must not reach IPC. (The preload's
    // cosmetic-filtering client does invoke 'adblock:cosmetic' on this
    // real web page — that's expected and unrelated to freedomAPI.)
    const historyInvokes = ipcRenderer.invoke.mock.calls.filter(
      ([channel]) => channel !== 'adblock:cosmetic'
    );
    expect(historyInvokes).toHaveLength(0);
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      '[freedomAPI] blocked "getHistory" on non-internal page: https://example.com/articles/1'
    );
  });

  test('collects rich context menu data and forwards it to the host renderer', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'Selected text',
      title: 'Article Title',
      location: {
        href: 'https://example.com/articles/1',
        protocol: 'https:',
        pathname: '/articles/1',
      },
    });
    const editableContainer = {
      tagName: 'DIV',
      isContentEditable: true,
      parentElement: { tagName: 'BODY' },
    };
    const link = {
      tagName: 'A',
      href: 'https://linked.example',
      textContent: 'Read more',
      parentElement: editableContainer,
    };
    const image = {
      tagName: 'IMG',
      src: 'https://linked.example/cover.png',
      alt: 'Cover image',
      parentElement: link,
    };
    const event = {
      clientX: 12,
      clientY: 34,
      target: image,
      defaultPrevented: false,
    };

    // Registered in the capture phase so page-level stopPropagation()
    // cannot starve the interceptor.
    windowCaptureHandlers.contextmenu(event);
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith('context-menu', {
      x: 12,
      y: 34,
      pageUrl: 'https://example.com/articles/1',
      pageTitle: 'Article Title',
      linkUrl: 'https://linked.example',
      linkText: 'Read more',
      selectedText: 'Selected text',
      imageSrc: 'https://linked.example/cover.png',
      imageAlt: 'Cover image',
      isEditable: true,
      withholdSelection: false,
      mediaType: 'image',
    });
  });

  // #330 — Chromium reports a password field's selection as the masking
  // bullets (probed in the shipping app), so the context withholds the
  // selection and chrome drops the "Search <Engine> for …" item over it.
  test('withholds a selection made inside a password field', async () => {
    for (const [type, withholdSelection] of [
      ['password', true],
      ['text', false],
      // A missing `type` is a text field.
      [undefined, false],
    ]) {
      const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        selectionText: '••••••',
        // A field's own selection, which the document range never covers.
        selectionCollapsed: true,
        location: { href: 'https://example.com/form', protocol: 'https:', pathname: '/form' },
        documentOverrides: {
          activeElement: { tagName: 'INPUT', type, selectionStart: 0, selectionEnd: 6 },
        },
      });

      windowCaptureHandlers.contextmenu({
        clientX: 4,
        clientY: 5,
        target: { tagName: 'INPUT', type, parentElement: { tagName: 'BODY' } },
        defaultPrevented: false,
      });
      await flushTimers();

      expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
        'context-menu',
        expect.objectContaining({ isEditable: true, withholdSelection })
      );
    }
  });

  // The masking bullets travel with the *selection*, not with the element the
  // menu was raised over: a page can select a password field's contents and
  // dispatch a synthetic `contextmenu` somewhere else entirely, and the walk
  // up the target's ancestors never sees the field.
  test('withholds a password-field selection raised from an unrelated element', async () => {
    const passwordField = {
      tagName: 'INPUT',
      type: 'password',
      selectionStart: 0,
      selectionEnd: 6,
    };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: '••••••',
      selectionCollapsed: true,
      location: { href: 'https://example.com/form', protocol: 'https:', pathname: '/form' },
      documentOverrides: { activeElement: passwordField },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'DIV', parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: '••••••', withholdSelection: true })
    );
  });

  // The case the open-shadow-root fix above did not reach: a login form in
  // `attachShadow({ mode: 'closed' })`. `composedPath()` stops at the host and
  // `host.shadowRoot` is null, so neither guard can ever see the field — the
  // handler has nothing left to identify the selection's source with and must
  // withhold it rather than offer the bullets as a query. #330.
  test.each([
    ['raised at the closed host', { tagName: 'DIV', nodeType: 1, parentElement: null }],
    ['raised at an unrelated element', { tagName: 'P', nodeType: 1, parentElement: null }],
  ])('withholds a password selection inside a closed shadow root, %s', async (_label, target) => {
    // What a closed root leaves visible: a plain host element, no `shadowRoot`.
    const closedHost = { tagName: 'DIV', nodeType: 1, parentElement: { tagName: 'BODY' } };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: '•••••••••••••',
      selectionCollapsed: true,
      location: { href: 'https://example.com/login', protocol: 'https:', pathname: '/login' },
      documentOverrides: { activeElement: closedHost },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target,
      // The path a closed root exposes: everything from the host outwards.
      composedPath: () => [closedHost],
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: '•••••••••••••', withholdSelection: true })
    );
  });

  // A site that renders its login form inside an open shadow root (LWC,
  // Stencil, embedded auth widgets) defeats both guards on its own:
  // `event.target` retargets to the shadow host, and `parentElement` is null
  // at the shadow boundary, so an ancestor walk from the retargeted target
  // never reaches the field. `composedPath()` is the path the event really
  // took, hosts included.
  test('withholds a password field inside an open shadow root via the composed path', async () => {
    const host = { tagName: 'LOGIN-FORM', nodeType: 1, parentElement: { tagName: 'BODY' } };
    const shadowField = { tagName: 'INPUT', type: 'password', nodeType: 1, parentElement: null };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: '•••••••••••••',
      selectionCollapsed: true,
      location: { href: 'https://example.com/login', protocol: 'https:', pathname: '/login' },
      documentOverrides: {
        activeElement: { tagName: 'LOGIN-FORM', shadowRoot: { activeElement: shadowField } },
      },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      // What a listener outside the shadow tree sees.
      target: host,
      // What actually happened.
      composedPath: () => [shadowField, { nodeType: 11 }, host],
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({
        selectedText: '•••••••••••••',
        isEditable: true,
        withholdSelection: true,
      })
    );
  });

  // The same field, but the menu is raised at an unrelated element, so the
  // composed path never touches it either — this is the activeElement guard,
  // which retargets to the host just as `event.target` does and has to descend
  // through the root's own `activeElement` to find the field.
  test('withholds a shadow-root password selection raised from an unrelated element', async () => {
    const shadowField = {
      tagName: 'INPUT',
      type: 'password',
      selectionStart: 0,
      selectionEnd: 13,
    };
    const host = { tagName: 'LOGIN-FORM', shadowRoot: { activeElement: shadowField } };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: '•••••••••••••',
      selectionCollapsed: true,
      location: { href: 'https://example.com/login', protocol: 'https:', pathname: '/login' },
      documentOverrides: { activeElement: host },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'P', nodeType: 1, parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: '•••••••••••••', withholdSelection: true })
    );
  });

  // Where the source cannot be read *at all*: with no `isCollapsed` to consult,
  // the rule cannot tell a document range from a field's own selection, so it
  // falls closed. Losing the item everywhere is loud and safe; publishing a
  // password everywhere is neither.
  test('withholds every selection when the Selection carries no isCollapsed', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'otters',
      selectionCollapsed: 'unknown',
      location: { href: 'https://example.com/', protocol: 'https:', pathname: '/' },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'P', nodeType: 1, parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: 'otters', withholdSelection: true })
    );
  });

  // The composed path also carries the ordinary link/image context a shadow
  // root used to hide entirely — the walk that missed the password field
  // missed everything else inside a web component too.
  test('reads a link inside an open shadow root from the composed path', async () => {
    const host = { tagName: 'ARTICLE-CARD', nodeType: 1, parentElement: { tagName: 'BODY' } };
    const link = {
      tagName: 'A',
      nodeType: 1,
      href: 'https://linked.example/story',
      textContent: 'Read more',
      getAttribute: () => null,
      parentElement: null,
    };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'https://example.com/feed', protocol: 'https:', pathname: '/feed' },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: host,
      composedPath: () => [link, { nodeType: 11 }, host],
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ linkUrl: 'https://linked.example/story', linkText: 'Read more' })
    );
  });

  // The complement: a focused password field with no selection of its own
  // means the document's own range is not collapsed, so the reported selection
  // is the page's and the item is offered.
  test('offers a page selection while a password field is merely focused', async () => {
    const passwordField = {
      tagName: 'INPUT',
      type: 'password',
      selectionStart: 3,
      selectionEnd: 3,
    };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'otters',
      location: { href: 'https://example.com/form', protocol: 'https:', pathname: '/form' },
      documentOverrides: { activeElement: passwordField },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'P', parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: 'otters', withholdSelection: false })
    );
  });

  // The acceptance side of the withholding rule: a field's own selection is
  // reported with a collapsed document range too, so the rule has to identify
  // an ordinary field and let it through rather than withholding everything a
  // collapsed range carries.
  test('forwards a selection made inside an ordinary text field', async () => {
    const textarea = { tagName: 'TEXTAREA', selectionStart: 0, selectionEnd: 11 };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'typed query',
      selectionCollapsed: true,
      location: { href: 'https://example.com/form', protocol: 'https:', pathname: '/form' },
      documentOverrides: { activeElement: textarea },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'TEXTAREA', parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({
        selectedText: 'typed query',
        isEditable: true,
        withholdSelection: false,
      })
    );
  });

  // ...and the same field one open root down is still identifiable, so it is
  // still offered — the closed-root withholding above is not a blanket ban on
  // shadow DOM.
  test('forwards a selection made inside a text field in an open shadow root', async () => {
    const shadowField = { tagName: 'INPUT', type: 'search', selectionStart: 0, selectionEnd: 6 };
    const host = { tagName: 'SITE-SEARCH', shadowRoot: { activeElement: shadowField } };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'otters',
      selectionCollapsed: true,
      location: { href: 'https://example.com/', protocol: 'https:', pathname: '/' },
      documentOverrides: { activeElement: host },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: { tagName: 'P', nodeType: 1, parentElement: { tagName: 'BODY' } },
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: 'otters', withholdSelection: false })
    );
  });

  // The documented cost of failing closed: an ordinary field inside a closed
  // root is withheld too, because nothing distinguishes it from the password
  // field one — the host looks identical from outside either way.
  test('withholds an ordinary text selection inside a closed shadow root', async () => {
    const closedHost = { tagName: 'SITE-SEARCH', nodeType: 1, parentElement: { tagName: 'BODY' } };
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      selectionText: 'otters',
      selectionCollapsed: true,
      location: { href: 'https://example.com/', protocol: 'https:', pathname: '/' },
      documentOverrides: { activeElement: closedHost },
    });

    windowCaptureHandlers.contextmenu({
      clientX: 4,
      clientY: 5,
      target: closedHost,
      composedPath: () => [closedHost],
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({ selectedText: 'otters', withholdSelection: true })
    );
  });

  test('skips the native context menu when the page calls preventDefault', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'https://example.com/dapp',
        protocol: 'https:',
        pathname: '/dapp',
      },
    });
    const event = {
      clientX: 5,
      clientY: 6,
      target: global.document.body,
      defaultPrevented: false,
    };

    windowCaptureHandlers.contextmenu(event);
    // A page handler runs after the capture-phase interceptor and
    // suppresses the menu; the deferred check must honor it.
    event.defaultPrevented = true;
    await flushTimers();

    expect(ipcRenderer.sendToHost).not.toHaveBeenCalledWith('context-menu', expect.anything());
  });

  test('registers the contextmenu interceptor on window in the capture phase', () => {
    const { windowCaptureHandlers, document } = loadWebviewPreloadModule();

    // window-capture is the only spot no page handler can run before: the
    // preload registers before any page script, and window is the first node
    // in the capture path. A document-level or bubble-phase listener could be
    // starved by a page calling stopPropagation() without preventDefault().
    expect(typeof windowCaptureHandlers.contextmenu).toBe('function');
    expect(
      document.addEventListener.mock.calls.filter(([event]) => event === 'contextmenu')
    ).toHaveLength(0);
  });

  test('intercepts ipfs/ipns anchor clicks before Chromium lowercases the host', () => {
    const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/links.html',
        protocol: 'file:',
        pathname: '/app/pages/links.html',
      },
    });
    const anchor = {
      tagName: 'A',
      getAttribute: jest.fn((name) => {
        if (name === 'href') return 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        if (name === 'target') return '';
        return null;
      }),
      parentElement: global.document.body,
    };
    const event = {
      target: anchor,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: jest.fn(),
    };

    documentCaptureHandlers.click(event);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith('link:navigate', {
      url: 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
      disposition: 'currentTab',
      target: null,
    });
  });

  test('forwards a named target so the renderer can reuse the named tab', async () => {
    // P3 from the round-4 review: without forwarding `target`, a
    // `<a target="docs" href="ipfs://...">` click hits the unconditional
    // newTab branch in the renderer and silently loses the named-tab
    // reuse semantics that `setWindowOpenHandler → tab:new-with-url`
    // path applies for non-dweb links. Forwarding the attribute lets
    // `link:navigate` route through the same `openInNewTabWithTarget`
    // helper.
    const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/links.html',
        protocol: 'file:',
        pathname: '/app/pages/links.html',
      },
      // Main's popup blocker lets it through (an internal page is exempt).
      invokeResponses: { 'popups:claim': true },
    });
    const anchor = {
      tagName: 'A',
      getAttribute: jest.fn((name) => {
        if (name === 'href') return 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        if (name === 'target') return 'docs';
        return null;
      }),
      parentElement: global.document.body,
    };
    const event = {
      target: anchor,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      isTrusted: true,
      preventDefault: jest.fn(),
    };

    documentCaptureHandlers.click(event);
    await flushTimers();

    expect(event.preventDefault).toHaveBeenCalled();
    // Named target → newTab disposition (Chromium's window.open semantics
    // for any non-empty `target` other than the current frame), with the
    // target name forwarded so the renderer's named-target reuse path
    // can fire.
    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith('link:navigate', {
      url: 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
      disposition: 'newTab',
      target: 'docs',
    });
  });

  test('resolves modifiers into Chrome dispositions (background tab, foreground tab, new window)', async () => {
    const makeAnchor = (target = '') => ({
      tagName: 'A',
      getAttribute: jest.fn((name) => {
        if (name === 'href') return 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
        if (name === 'target') return target;
        return null;
      }),
      parentElement: global.document.body,
    });

    // Each case names which DOM event fires for that activation in real
    // Chromium. Middle-click goes through `auxclick`, NOT `click` —
    // modern Chromium only dispatches `click` for the primary button
    // (UI Events spec). A previous implementation listened only to
    // `click` and checked `event.button === 1` inside, which is dead
    // code for real middle-clicks; fixed by registering both listeners.
    // Dispositions match Chrome (#303): Ctrl/Cmd+click and middle-click open a
    // BACKGROUND tab (you stay on the page you are reading), adding Shift
    // promotes it to the foreground, and a bare Shift+click opens a window.
    // Every one of these used to collapse into a single foreground `newTab`.
    const cases = [
      {
        label: 'cmd-click',
        dispatchEvent: 'click',
        overrides: { metaKey: true },
        expected: 'newBackgroundTab',
      },
      {
        label: 'ctrl-click',
        dispatchEvent: 'click',
        overrides: { ctrlKey: true },
        expected: 'newBackgroundTab',
      },
      {
        label: 'ctrl-shift-click',
        dispatchEvent: 'click',
        overrides: { ctrlKey: true, shiftKey: true },
        expected: 'newTab',
      },
      {
        label: 'cmd-shift-click',
        dispatchEvent: 'click',
        overrides: { metaKey: true, shiftKey: true },
        expected: 'newTab',
      },
      {
        label: 'shift-click',
        dispatchEvent: 'click',
        overrides: { shiftKey: true },
        expected: 'newWindow',
      },
      {
        label: 'middle-click',
        dispatchEvent: 'auxclick',
        overrides: { button: 1 },
        expected: 'newBackgroundTab',
      },
      {
        label: 'shift-middle-click',
        dispatchEvent: 'auxclick',
        overrides: { button: 1, shiftKey: true },
        expected: 'newTab',
      },
      {
        label: 'target=_blank',
        dispatchEvent: 'click',
        overrides: {},
        target: '_blank',
        expected: 'newTab',
      },
      {
        // Modifiers beat the target attribute, as in Chrome: Ctrl+clicking a
        // `target="_blank"` link still leaves you on the current page.
        label: 'ctrl-click on target=_blank',
        dispatchEvent: 'click',
        overrides: { ctrlKey: true },
        target: '_blank',
        expected: 'newBackgroundTab',
      },
      {
        // A named target keeps its name in every disposition so the renderer's
        // tab-reuse path still fires.
        label: 'ctrl-click on a named target',
        dispatchEvent: 'click',
        overrides: { ctrlKey: true },
        target: 'docs',
        expected: 'newBackgroundTab',
      },
    ];

    for (const { label, dispatchEvent, overrides, target = '', expected } of cases) {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        // New-tab dispositions are popups: main's popup blocker allows this one.
        invokeResponses: { 'popups:claim': true },
      });
      const event = {
        target: makeAnchor(target),
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        // A real click or middle-click: new-tab dispositions need a gesture.
        isTrusted: true,
        preventDefault: jest.fn(),
        ...overrides,
      };
      documentCaptureHandlers[dispatchEvent](event);
      await flushTimers();
      expect(event.preventDefault).toHaveBeenCalled();
      // `label` names the failing case in the assertion message.
      expect({ label, ...ipcRenderer.sendToHost.mock.calls[0][1] }).toEqual({
        label,
        url: 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
        disposition: expected,
        target: target || null,
      });
      expect(ipcRenderer.sendToHost.mock.calls[0][0]).toBe('link:navigate');
    }
  });

  // docs/security-audit-electron.md, O-12: a page must not be able to open
  // dweb tabs with a scripted `anchor.click()` — the popup-blocker rule
  // Chromium applies to `target="_blank"`.
  describe("new-tab dispositions go through main's popup blocker", () => {
    const HREF = 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
    const blankAnchor = (target = '_blank') => ({
      tagName: 'A',
      getAttribute: jest.fn((name) => {
        if (name === 'href') return HREF;
        if (name === 'target') return target;
        return null;
      }),
      parentElement: global.document.body,
    });
    const click = (anchor, overrides = {}) => ({
      target: anchor,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      isTrusted: false,
      preventDefault: jest.fn(),
      ...overrides,
    });
    const claims = (ipcRenderer) =>
      ipcRenderer.invoke.mock.calls.filter(([ch]) => ch === 'popups:claim');
    const opens = (ipcRenderer) =>
      ipcRenderer.sendToHost.mock.calls.filter(([ch]) => ch === 'link:navigate');

    test('opens the tab only once main allows it', async () => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        invokeResponses: { 'popups:claim': true },
      });
      const event = click(blankAnchor());
      documentCaptureHandlers.click(event);
      // Cancelled synchronously, so Chromium never opens it itself.
      expect(event.preventDefault).toHaveBeenCalled();
      expect(opens(ipcRenderer)).toHaveLength(0);
      expect(claims(ipcRenderer)).toEqual([
        ['popups:claim', { url: HREF, targetName: null, reuseOnly: false }],
      ]);
      await flushTimers();
      expect(opens(ipcRenderer)).toEqual([
        ['link:navigate', { url: HREF, disposition: 'newTab', target: '_blank' }],
      ]);
    });

    test.each([
      ['refused', { 'popups:claim': false }],
      ['unanswered', { 'popups:claim': undefined }],
    ])('opens nothing when main has %s it (main reports the blocked popup)', async (_l, res) => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        invokeResponses: res,
      });
      for (const extra of [{}, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
        const event = click(blankAnchor(), extra);
        documentCaptureHandlers[extra.button === 1 ? 'auxclick' : 'click'](event);
        expect(event.preventDefault).toHaveBeenCalled();
      }
      await flushTimers();
      expect(claims(ipcRenderer)).toHaveLength(4);
      expect(opens(ipcRenderer)).toHaveLength(0);
    });

    test('a failed claim opens nothing and does not throw', async () => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        invokeResponses: { 'popups:claim': Promise.reject(new Error('gone')) },
      });
      documentCaptureHandlers.click(click(blankAnchor(), { isTrusted: true }));
      await flushTimers();
      expect(opens(ipcRenderer)).toHaveLength(0);
    });

    // One notion of a gesture (#442): the preload keeps no activation budget
    // of its own — trusted or not, every new-tab activation is main's call,
    // where the gesture is spent once for any popup or external-app launch.
    test('asks main for every new-tab activation, trusted or scripted', async () => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        invokeResponses: { 'popups:claim': true },
        userActivation: { isActive: true, hasBeenActive: true },
      });
      documentCaptureHandlers.click(click(blankAnchor(), { isTrusted: true }));
      documentCaptureHandlers.click(click(blankAnchor()));
      documentCaptureHandlers.click(click(blankAnchor(), { ctrlKey: true }));
      expect(claims(ipcRenderer)).toHaveLength(3);
    });

    test('marks only a plain named-target activation reuse-only', () => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule();
      documentCaptureHandlers.click(click(blankAnchor('viewer')));
      documentCaptureHandlers.click(click(blankAnchor('viewer'), { ctrlKey: true }));
      documentCaptureHandlers.click(
        click(blankAnchor('viewer'), { ctrlKey: true, shiftKey: true })
      );
      documentCaptureHandlers.click(click(blankAnchor('viewer'), { shiftKey: true }));
      documentCaptureHandlers.auxclick(click(blankAnchor('viewer'), { button: 1 }));
      expect(claims(ipcRenderer).map(([, req]) => [req.targetName, req.reuseOnly])).toEqual([
        ['viewer', true],
        ['viewer', false],
        ['viewer', false],
        ['viewer', false],
        ['viewer', false],
      ]);
    });

    test('a same-tab click navigates without asking (no more than setting location)', () => {
      const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
        userActivation: { isActive: false, hasBeenActive: false },
      });
      documentCaptureHandlers.click(click(blankAnchor('')));
      expect(claims(ipcRenderer)).toHaveLength(0);
      expect(ipcRenderer.sendToHost).toHaveBeenCalledWith('link:navigate', {
        url: HREF,
        disposition: 'currentTab',
        target: null,
      });
    });
  });

  test('ignores non-dweb anchor clicks', () => {
    const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule();
    const event = {
      target: {
        tagName: 'A',
        getAttribute: jest.fn((name) => (name === 'href' ? 'https://example.com/' : null)),
        parentElement: global.document.body,
      },
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault: jest.fn(),
    };
    documentCaptureHandlers.click(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalledWith('link:navigate', expect.anything());
  });

  test('routes trusted links out of an onchain app through browser chrome', () => {
    const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'web3://0x00000095643cffA7d9faE407A84Dfcb6406456C6.eip155-1/swap',
        protocol: 'web3:',
        pathname: '/swap',
      },
    });
    const anchor = {
      tagName: 'A',
      hasAttribute: jest.fn(() => false),
      getAttribute: jest.fn((name) => {
        if (name === 'href') return '/about?from=swap';
        if (name === 'target') return '';
        return null;
      }),
      parentElement: global.document.body,
    };
    const event = {
      target: anchor,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isTrusted: true,
      preventDefault: jest.fn(),
    };

    documentCaptureHandlers.click(event);

    expect(event.preventDefault).toHaveBeenCalled();
    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith('link:navigate', {
      url: 'web3://0x00000095643cffA7d9faE407A84Dfcb6406456C6.eip155-1/about?from=swap',
      disposition: 'currentTab',
      target: null,
    });
  });

  test('does not elevate synthetic onchain clicks into browser navigation', () => {
    const { documentCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'web3://0x00000095643cffA7d9faE407A84Dfcb6406456C6.eip155-1/',
        protocol: 'web3:',
        pathname: '/',
      },
    });
    const event = {
      target: {
        tagName: 'A',
        hasAttribute: jest.fn(() => false),
        getAttribute: jest.fn((name) => (name === 'href' ? 'https://evil.example/' : '')),
        parentElement: global.document.body,
      },
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isTrusted: false,
      preventDefault: jest.fn(),
    };

    documentCaptureHandlers.click(event);

    expect(ipcRenderer.sendToHost).not.toHaveBeenCalledWith('link:navigate', expect.anything());
  });

  test('context menu preserves raw dweb href before anchor.href normalisation', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'file:///app/pages/links.html',
        protocol: 'file:',
        pathname: '/app/pages/links.html',
      },
    });
    const anchor = {
      tagName: 'A',
      href: 'ipfs://qmywapjzv5czsna625s3xf2nemtygpphdwez79ojwnpbdg/',
      getAttribute: jest.fn((name) =>
        name === 'href' ? 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG' : null
      ),
      textContent: 'CIDv0 link',
      parentElement: global.document.body,
    };

    windowCaptureHandlers.contextmenu({
      clientX: 1,
      clientY: 2,
      target: anchor,
      defaultPrevented: false,
    });
    await flushTimers();

    expect(ipcRenderer.sendToHost).toHaveBeenCalledWith(
      'context-menu',
      expect.objectContaining({
        linkUrl: 'ipfs://QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
        linkText: 'CIDv0 link',
      })
    );
  });

  test('detects video and audio media sources in the context menu handler', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'https://example.com/media',
        protocol: 'https:',
        pathname: '/media',
      },
    });
    const body = global.document.body;
    const video = {
      tagName: 'VIDEO',
      src: '',
      // A src-less first <source> is skipped, not taken as "no source".
      querySelectorAll: jest.fn((selector) =>
        selector === 'source' ? [{ src: '' }, { src: 'https://cdn.example/video.mp4' }] : []
      ),
      parentElement: body,
    };
    const audio = {
      tagName: 'AUDIO',
      src: 'https://cdn.example/audio.mp3',
      querySelectorAll: jest.fn(() => []),
      parentElement: body,
    };

    windowCaptureHandlers.contextmenu({
      clientX: 1,
      clientY: 2,
      target: video,
      defaultPrevented: false,
    });
    await flushTimers();
    expect(ipcRenderer.sendToHost).toHaveBeenLastCalledWith(
      'context-menu',
      expect.objectContaining({
        mediaType: 'video',
        mediaSrc: 'https://cdn.example/video.mp4',
      })
    );

    windowCaptureHandlers.contextmenu({
      clientX: 3,
      clientY: 4,
      target: audio,
      defaultPrevented: false,
    });
    await flushTimers();
    expect(ipcRenderer.sendToHost).toHaveBeenLastCalledWith(
      'context-menu',
      expect.objectContaining({
        mediaType: 'audio',
        mediaSrc: 'https://cdn.example/audio.mp3',
      })
    );
  });

  test('addresses the source a media element is playing, not the first <source>', async () => {
    const { windowCaptureHandlers, ipcRenderer } = loadWebviewPreloadModule({
      location: {
        href: 'https://example.com/media',
        protocol: 'https:',
        pathname: '/media',
      },
    });
    const body = global.document.body;
    // <video><source src=a.webm><source src=a.mp4></video> where the browser
    // picked a.mp4: currentSrc wins over both `src` and the first <source>.
    const video = {
      tagName: 'VIDEO',
      src: '',
      currentSrc: 'https://cdn.example/a.mp4',
      querySelectorAll: jest.fn(() => [
        { src: 'https://cdn.example/a.webm' },
        { src: 'https://cdn.example/a.mp4' },
      ]),
      parentElement: body,
    };
    const stream = {
      tagName: 'VIDEO',
      src: '',
      currentSrc: '',
      querySelectorAll: jest.fn(() => [{ src: '' }]),
      parentElement: body,
    };

    windowCaptureHandlers.contextmenu({
      clientX: 1,
      clientY: 2,
      target: video,
      defaultPrevented: false,
    });
    await flushTimers();
    expect(ipcRenderer.sendToHost).toHaveBeenLastCalledWith(
      'context-menu',
      expect.objectContaining({ mediaType: 'video', mediaSrc: 'https://cdn.example/a.mp4' })
    );

    windowCaptureHandlers.contextmenu({
      clientX: 3,
      clientY: 4,
      target: stream,
      defaultPrevented: false,
    });
    await flushTimers();
    expect(ipcRenderer.sendToHost).toHaveBeenLastCalledWith(
      'context-menu',
      expect.objectContaining({ mediaType: 'video', mediaSrc: '' })
    );
  });

  test('handles context menu actions through execCommand and clipboard APIs', async () => {
    const { clipboard, document, ipcRenderer } = loadWebviewPreloadModule();

    ipcRenderer.emit('context-menu-action', 'copy');
    ipcRenderer.emit('context-menu-action', 'cut');
    ipcRenderer.emit('context-menu-action', 'paste');
    ipcRenderer.emit('context-menu-action', 'select-all');
    ipcRenderer.emit('context-menu-action', 'copy-text', { text: 'Copied text' });
    await flushMicrotasks();

    expect(document.execCommand).toHaveBeenNthCalledWith(1, 'copy');
    expect(document.execCommand).toHaveBeenNthCalledWith(2, 'cut');
    expect(document.execCommand).toHaveBeenNthCalledWith(3, 'paste');
    expect(document.execCommand).toHaveBeenNthCalledWith(4, 'selectAll');
    expect(clipboard.writeText).toHaveBeenCalledWith('Copied text');

    clipboard.writeText.mockRejectedValueOnce(new Error('clipboard failed'));
    ipcRenderer.emit('context-menu-action', 'copy-text', { text: 'Failure case' });
    await flushMicrotasks();
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(Error));
  });
});

// The page-side provider scripts are injected as source strings, so they are
// exercised here by extracting and evaluating them in a sandbox rather than
// through loadWebviewPreloadModule().
// Design 0011, "One deadline, main's": main answers every request, a method
// it doesn't serve included, and its deadline answers one that runs too
// long, so no page-world provider arms a timer of its own.
describe('injected providers arm no timer', () => {
  const fs = require('fs');
  const preloadSource = fs.readFileSync(require.resolve('./webview-preload'), 'utf8');
  const ethereumSource = fs.readFileSync(require.resolve('./webview-preload-ethereum-inject'), 'utf8');

  function extractScript(varName) {
    const start = preloadSource.indexOf(`const ${varName} = \``);
    expect(start).toBeGreaterThan(0);
    const bodyStart = preloadSource.indexOf('`', start) + 1;
    const bodyEnd = preloadSource.indexOf('\n`;', bodyStart);
    expect(bodyStart).toBeGreaterThan(0);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    return preloadSource.slice(bodyStart, bodyEnd);
  }

  /** Run a page-world source, send `methods`, and report what it posted and armed. */
  function run(source, globalName, methods) {
    const armed = [];
    const posted = [];
    const sandboxWindow = {
      postMessage: (message) => posted.push(message.method),
      addEventListener: () => {},
      dispatchEvent: () => true,
      location: { origin: 'https://dapp.example' },
    };
    jest.spyOn(console, 'log').mockImplementation(() => {});
    new Function('window', 'setTimeout', 'Map', 'Set', source)(
      sandboxWindow,
      (_fn, ms) => armed.push(ms),
      Map,
      Set
    );
    for (const method of methods) sandboxWindow[globalName].request({ method }).catch(() => {});
    return { armed, posted };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each([
    ['window.swarm', () => extractScript('SWARM_INJECT_SOURCE'), 'swarm', ['swarm_readChunk', 'swarm_publishData', 'swarm_readData', 'swarm_noSuchMethod']],
    ['window.radicle', () => extractScript('RADICLE_INJECT_SOURCE'), 'radicle', ['radicle_requestAccess', 'radicle_seed', 'radicle_sync', 'radicle_noSuchMethod']],
    ['window.ethereum', () => ethereumSource, 'ethereum', ['eth_chainId', 'eth_sendTransaction', 'personal_sign', 'wallet_watchAsset']],
  ])('%s posts every method and arms no timer', (_name, source, globalName, methods) => {
    const { armed, posted } = run(source(), globalName, methods);
    expect(posted).toEqual(methods);
    expect(armed).toEqual([]);
  });

  test('no page-world source reads a list of the methods main answers', () => {
    expect(preloadSource).not.toContain('MAIN_ANSWERED');
    expect(ethereumSource).not.toContain('MAIN_ANSWERED');
  });
});

// docs/swarm-provider-api.md promises that every method has a convenience
// wrapper named after it minus the `swarm_` prefix. Four storage methods
// shipped without one (#1583), so compare the wrappers against both the
// methods main answers and the methods the doc lists.
describe('window.swarm convenience wrappers', () => {
  const fs = require('fs');
  const path = require('path');
  const repoRoot = path.join(__dirname, '..', '..');
  const preloadSource = fs.readFileSync(require.resolve('./webview-preload'), 'utf8');
  const NON_WRAPPERS = new Set([
    'request',
    'on',
    'addListener',
    'removeListener',
    'removeAllListeners',
  ]);

  function loadSwarm() {
    const start = preloadSource.indexOf('const SWARM_INJECT_SOURCE = `');
    expect(start).toBeGreaterThan(0);
    const bodyStart = preloadSource.indexOf('`', start) + 1;
    const bodyEnd = preloadSource.indexOf('\n`;', bodyStart);
    const posted = [];
    const sandboxWindow = {
      postMessage: (msg) => posted.push(msg),
      addEventListener: () => {},
      location: { origin: 'https://dapp.example' },
    };
    new Function('window', 'setTimeout', 'Map', preloadSource.slice(bodyStart, bodyEnd))(
      sandboxWindow,
      () => {},
      Map
    );
    return { swarm: sandboxWindow.swarm, posted };
  }

  // The methods main serves a page: its method table's Swarm rows
  // (page/page-methods.js, freedom-core design 0011), where main's own
  // KNOWN_METHODS list was before.
  function supportedMethods() {
    const { METHODS } = require('./page/page-methods');
    return [...METHODS.values()].filter((row) => row.provider === 'swarm').map((row) => row.method);
  }

  function documentedMethods() {
    const doc = fs.readFileSync(path.join(repoRoot, 'docs/swarm-provider-api.md'), 'utf8');
    return [...new Set([...doc.matchAll(/^#### `(swarm_\w+)/gm)].map((m) => m[1]))];
  }

  const wrapperName = (method) => method.replace(/^swarm_/, '');

  // Both lists feed test.each below: a parser miss must not shrink the table.
  test('both method lists parse', () => {
    for (const list of [supportedMethods(), documentedMethods()]) {
      expect(list).toEqual(expect.arrayContaining(['swarm_requestAccess', 'swarm_signIn']));
      expect(list.length).toBeGreaterThan(25);
    }
  });

  test('the doc and main list the same methods', () => {
    expect(documentedMethods().sort()).toEqual(supportedMethods().sort());
  });

  test.each([...new Set([...supportedMethods(), ...documentedMethods()])])(
    '%s has a wrapper that sends that method',
    (method) => {
      const { swarm, posted } = loadSwarm();
      const name = wrapperName(method);
      expect(typeof swarm[name]).toBe('function');
      const params = { probe: 1 };
      swarm[name](params).catch(() => {});
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ type: 'FREEDOM_SWARM_REQUEST', method });
    }
  );

  test('every wrapper names a supported method', () => {
    const { swarm } = loadSwarm();
    const supported = new Set(supportedMethods().map(wrapperName));
    const wrappers = Object.keys(swarm).filter(
      (key) => typeof swarm[key] === 'function' && !NON_WRAPPERS.has(key)
    );
    expect(wrappers.filter((name) => !supported.has(name))).toEqual([]);
  });

  test.each([
    ['addBatch', 'swarm_addBatch', { batchId: 'ab'.repeat(32) }],
    ['signIn', 'swarm_signIn', { nonce: 'n0nce' }],
  ])('%s forwards its params', (name, method, params) => {
    const { swarm, posted } = loadSwarm();
    swarm[name](params).catch(() => {});
    expect(posted[0]).toMatchObject({ method, params });
  });
});

// PRIVATE MODE GUARD coverage (providers): in private windows none of
// window.ethereum / window.swarm / window.radicle is injected and none of the
// provider bridges are installed — a dApp probing for a wallet sees nothing.
describe('webview-preload private windows', () => {
  let consoleLogSpy;

  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  const providerChannels = [
    'dapp:provider-response',
    'dapp:provider-event',
    'swarm:provider-response',
    'swarm:provider-event',
    'radicle:provider-response',
    'radicle:provider-event',
  ];

  test('private window: no provider bridges, no page-world injection attempts', () => {
    const { contextBridge, ipcRenderer, document } = loadWebviewPreloadModule({
      isPrivateWindow: true,
      location: {
        href: 'https://dapp.example/',
        protocol: 'https:',
        pathname: '/',
      },
    });

    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.PRIVATE_IS_PRIVATE);
    expect(contextBridge.executeInMainWorld).not.toHaveBeenCalled();

    // No provider IPC bridges installed.
    const onChannels = ipcRenderer.on.mock.calls.map(([channel]) => channel);
    for (const channel of providerChannels) {
      expect(onChannels).not.toContain(channel);
    }

    // No message bridges (page → host) registered on window.
    const messageListeners = global.window.addEventListener.mock.calls.filter(
      ([event]) => event === 'message'
    );
    expect(messageListeners).toHaveLength(0);

    // No <script> injection is even attempted (createElement is absent on
    // the doc mock and would have logged an injection failure).
    expect(document.addEventListener.mock.calls.map(([e]) => e)).not.toContain('DOMContentLoaded');

    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[webview-preload] Loaded (freedomAPI + context menu — private window, providers disabled)'
    );
  });

  test('normal window: the providers\' bridges go to main, none to the chrome', () => {
    const { contextBridge, ipcRenderer, document } = loadWebviewPreloadModule({
      location: {
        href: 'https://dapp.example/',
        protocol: 'https:',
        pathname: '/',
      },
    });

    // Every provider's answers and events come from main (page:event),
    // never from the chrome (freedom-core design 0011, PRQ-9).
    const onChannels = ipcRenderer.on.mock.calls.map(([channel]) => channel);
    expect(onChannels).toContain('page:event');
    for (const channel of providerChannels) expect(onChannels).not.toContain(channel);
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalled();

    const messageListeners = global.window.addEventListener.mock.calls.filter(
      ([event]) => event === 'message'
    );
    // ethereum, swarm and radicle page bridges, all to main.
    expect(messageListeners).toHaveLength(3);

    // #683: all three providers run in the main world at document start —
    // ethereum, then swarm, then radicle — with no DOMContentLoaded <script>.
    const sources = contextBridge.executeInMainWorld.mock.calls.map(([arg]) => {
      expect(arg).toEqual({ func: expect.any(Function) });
      return String(arg.func);
    });
    expect(sources).toHaveLength(3);
    expect(sources[0]).toContain('/* ethereum inject source stub */');
    expect(sources[1]).toContain('FREEDOM_SWARM_REQUEST');
    expect(sources[2]).toContain('FREEDOM_RADICLE_REQUEST');
    expect(document.addEventListener.mock.calls.map(([event]) => event)).not.toContain(
      'DOMContentLoaded'
    );
  });

  test('isolated workspace preview: no providers or provider bridges are installed', () => {
    const { ipcRenderer, document } = loadWebviewPreloadModule({
      location: {
        href: `freedom-preview://${'a'.repeat(40)}/index.html`,
        protocol: 'freedom-preview:',
        pathname: '/index.html',
      },
    });

    const onChannels = ipcRenderer.on.mock.calls.map(([channel]) => channel);
    for (const channel of providerChannels) expect(onChannels).not.toContain(channel);
    expect(
      global.window.addEventListener.mock.calls.filter(([event]) => event === 'message')
    ).toHaveLength(0);
    expect(document.addEventListener.mock.calls.map(([event]) => event)).not.toContain(
      'DOMContentLoaded'
    );
    expect(consoleLogSpy).toHaveBeenCalledWith(
      '[webview-preload] Loaded (context menu — isolated preview, providers disabled)'
    );
  });

  test('normal window: falls back to DOM injection if early main-world execution fails', () => {
    const contextBridge = createContextBridgeMock();
    contextBridge.executeInMainWorld.mockImplementation(() => {
      throw new Error('early injection unavailable');
    });
    const scripts = [];
    const head = { firstChild: null, insertBefore: jest.fn() };

    const { documentHandlers } = loadWebviewPreloadModule({
      contextBridge,
      location: {
        href: 'https://dapp.example/',
        protocol: 'https:',
        pathname: '/',
      },
      documentOverrides: {
        createElement: jest.fn(() => {
          const script = { remove: jest.fn(), textContent: '' };
          scripts.push(script);
          return script;
        }),
        head,
        readyState: 'complete',
      },
    });

    expect(documentHandlers.DOMContentLoaded).toBeUndefined();
    expect(scripts).toHaveLength(3);
    // The Ethereum source as main handed it over, behind no list.
    expect(scripts[0].textContent).toBe('/* ethereum inject source stub */');
    expect(scripts[1].textContent).toContain('FREEDOM_SWARM_REQUEST');
    expect(scripts[2].textContent).toContain('FREEDOM_RADICLE_REQUEST');
    scripts.forEach((script, i) => {
      expect(head.insertBefore).toHaveBeenNthCalledWith(i + 1, script, null);
      expect(script.remove).toHaveBeenCalled();
    });
  });
});

// #432: internal pages reach main through freedomAPI and have no use for
// window.swarm / window.radicle, so those two shims are skipped there — and
// still installed into every web page. Since PRQ-9 of freedom-core design
// 0011 they get no window.ethereum either (Keys: Freedom's own pages get no
// key and no window.ethereum). Since #683 they run in the main world
// through executeInMainWorld (like window.ethereum) rather than as an inline
// <script>, so no shim is inserted into the DOM on either kind of page.
describe('webview-preload page-world shims on internal pages', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  // Sources run in the main world, and of every <script> inserted into the page.
  const injected = (location) => {
    const head = { firstChild: null, insertBefore: jest.fn() };
    const { contextBridge } = loadWebviewPreloadModule({
      location,
      documentOverrides: {
        createElement: jest.fn(() => ({ remove: jest.fn(), textContent: '' })),
        head,
        readyState: 'complete',
      },
    });
    return {
      mainWorld: contextBridge.executeInMainWorld.mock.calls.map(([{ func }]) => String(func)),
      scripts: head.insertBefore.mock.calls.map(([script]) => script.textContent),
    };
  };

  test('a web page gets the window.ethereum, window.swarm and window.radicle shims in the main world', () => {
    const { mainWorld, scripts } = injected({
      href: 'https://dapp.example/',
      protocol: 'https:',
      pathname: '/',
    });
    expect(mainWorld.some((source) => source.includes('ethereum inject source stub'))).toBe(true);
    expect(mainWorld.some((source) => source.includes('FREEDOM_SWARM_REQUEST'))).toBe(true);
    expect(mainWorld.some((source) => source.includes('FREEDOM_RADICLE_REQUEST'))).toBe(true);
    expect(scripts).toEqual([]);
  });

  test.each(['history.html', 'settings.html', 'error.html', 'home.html'])(
    'internal page %s gets no shim, and no message bridge',
    (file) => {
      const { mainWorld, scripts } = injected({
        href: `file:///app/pages/${file}`,
        protocol: 'file:',
        pathname: `/app/pages/${file}`,
      });
      expect(mainWorld).toEqual([]);
      expect(
        global.window.addEventListener.mock.calls.filter(([event]) => event === 'message')
      ).toHaveLength(0);
      expect(mainWorld.some((source) => source.includes('FREEDOM_SWARM_REQUEST'))).toBe(false);
      expect(mainWorld.some((source) => source.includes('FREEDOM_RADICLE_REQUEST'))).toBe(false);
      expect(scripts).toEqual([]);
    }
  );
});

// #233: internal pages used to follow the OS colour scheme only, so a dark app
// on a light desktop rendered a dark toolbar over white pages. The preload now
// resolves Settings > Appearance at document-start and stamps the answer on
// <html>; the page stylesheets key their light palette (and `color-scheme`)
// off that attribute.
describe('webview-preload internal-page theme', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  const internalLocation = {
    href: 'file:///app/pages/history.html',
    protocol: 'file:',
    pathname: '/app/pages/history.html',
  };

  test.each([
    ['dark', 'dark'],
    ['light', 'light'],
  ])('an explicit theme of %s wins over the OS scheme', (theme, expected) => {
    // prefersDark is the *opposite* of the setting in both rows: the whole
    // point of #233 is that the setting, not the desktop, decides.
    const { documentElement, ipcRenderer } = loadWebviewPreloadModule({
      location: internalLocation,
      theme,
      prefersDark: theme === 'light',
    });

    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.GET_THEME);
    expect(documentElement.setAttribute).toHaveBeenCalledWith('data-theme', expected);
  });

  test.each([
    [true, 'dark'],
    [false, 'light'],
  ])('"system" still resolves through prefers-color-scheme (dark=%s)', (prefersDark, expected) => {
    const { documentElement } = loadWebviewPreloadModule({
      location: internalLocation,
      theme: 'system',
      prefersDark,
    });

    expect(documentElement.setAttribute).toHaveBeenCalledWith('data-theme', expected);
  });

  test('"system" repaints when the OS scheme changes, an explicit theme does not', () => {
    const system = loadWebviewPreloadModule({
      location: internalLocation,
      theme: 'system',
      prefersDark: false,
    });
    expect(system.documentElement.getAttribute('data-theme')).toBe('light');
    expect(system.mediaChangeHandlers).toHaveLength(1);
    // The desktop switches to dark: the live query flips, then notifies.
    system.prefersDarkQuery.matches = true;
    system.mediaChangeHandlers[0]();
    expect(system.documentElement.getAttribute('data-theme')).toBe('dark');

    // An explicit setting ignores the OS entirely.
    const explicit = loadWebviewPreloadModule({
      location: internalLocation,
      theme: 'light',
      prefersDark: false,
    });
    explicit.prefersDarkQuery.matches = true;
    explicit.mediaChangeHandlers[0]();
    expect(explicit.documentElement.getAttribute('data-theme')).toBe('light');
  });

  test('a settings:updated broadcast repaints an already-loaded page', () => {
    // OS is dark here, so the "system" leg below is not satisfied by the
    // starting value.
    const { documentElement, ipcRenderer } = loadWebviewPreloadModule({
      location: internalLocation,
      theme: 'light',
      prefersDark: true,
    });
    expect(documentElement.getAttribute('data-theme')).toBe('light');

    const handlers = ipcRenderer.listeners.get(IPC.SETTINGS_UPDATED) || [];
    expect(handlers).toHaveLength(1);
    handlers[0]({}, { theme: 'dark' });
    expect(documentElement.getAttribute('data-theme')).toBe('dark');

    handlers[0]({}, { theme: 'light' });
    expect(documentElement.getAttribute('data-theme')).toBe('light');

    // Falling back to "system" re-reads the OS scheme, which is dark here.
    handlers[0]({}, { theme: 'system' });
    expect(documentElement.getAttribute('data-theme')).toBe('dark');
  });

  test('stamps <html> as soon as it is parsed when it does not exist yet', () => {
    // Preloads run at document-start, before the parser has created <html>.
    // Waiting for DOMContentLoaded instead would flash the wrong theme.
    const { document, mutationObservers } = loadWebviewPreloadModule({
      location: internalLocation,
      theme: 'light',
      documentElement: null,
    });

    expect(mutationObservers).toHaveLength(1);
    expect(mutationObservers[0].target).toBe(document);
    expect(mutationObservers[0].init).toEqual({ childList: true });

    const attributes = {};
    document.documentElement = {
      setAttribute: (name, value) => {
        attributes[name] = value;
      },
    };
    mutationObservers[0].callback();
    expect(attributes['data-theme']).toBe('light');
    expect(mutationObservers[0].disconnected).toBe(true);
  });

  test('leaves non-internal pages alone', () => {
    const { documentElement, ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'https://dapp.example/', protocol: 'https:', pathname: '/' },
      theme: 'dark',
    });

    expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(IPC.GET_THEME);
    expect(documentElement.setAttribute).not.toHaveBeenCalled();
    expect(ipcRenderer.listeners.get(IPC.SETTINGS_UPDATED)).toBeUndefined();
  });

});

// #410: filter-list scriptlets (`youtube.com##+js(json-prune, …)`) must run in
// the page's main world before any page script, in the main frame and in
// sub-frames — and a sub-frame gets nothing else from this preload.
describe('webview-preload adblock scriptlets', () => {
  const webLocation = {
    href: 'https://www.youtube.com/watch?v=x',
    protocol: 'https:',
    pathname: '/watch',
  };
  const SCRIPT = 'window.__freedomScriptletRan = true;';

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    delete global.origin;
    jest.restoreAllMocks();
  });

  const scriptletCalls = (contextBridge) =>
    contextBridge.executeInMainWorld.mock.calls.filter(([{ func }]) =>
      String(func).includes(SCRIPT)
    );

  test('asks the main process synchronously first, then runs the code in the main world', () => {
    const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
      location: webLocation,
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });

    // Before every other sync lookup, so nothing precedes it at document start.
    expect(ipcRenderer.sendSync.mock.calls[0]).toEqual([
      IPC.ADBLOCK_SCRIPTLETS,
      { url: webLocation.href },
    ]);
    expect(scriptletCalls(contextBridge)).toHaveLength(1);
    // …and the scriptlets are the first thing executed in the main world.
    expect(String(contextBridge.executeInMainWorld.mock.calls[0][0].func)).toContain(SCRIPT);
  });

  test('injects nothing when the engine returns no script', () => {
    const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
      location: webLocation,
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: '' } },
    });
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.ADBLOCK_SCRIPTLETS, expect.any(Object));
    expect(scriptletCalls(contextBridge)).toHaveLength(0);
  });

  test.each([
    ['an internal page', 'file:///app/pages/history.html', 'file:', '/app/pages/history.html'],
    ['a Swarm page', 'bzz://abc/index.html', 'bzz:', '/index.html'],
    ['an IPFS page', 'ipfs://bafy/index.html', 'ipfs:', '/index.html'],
  ])('never asks for scriptlets on %s', (_label, href, protocol, pathname) => {
    const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
      location: { href, protocol, pathname },
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });
    expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(
      IPC.ADBLOCK_SCRIPTLETS,
      expect.anything()
    );
    expect(scriptletCalls(contextBridge)).toHaveLength(0);
  });

  test('no answer from the main process leaves the rest of the preload working', () => {
    const { contextBridge } = loadWebviewPreloadModule({ location: webLocation });
    // sendSync returned undefined — nothing injected, providers still installed.
    expect(scriptletCalls(contextBridge)).toHaveLength(0);
    expect(contextBridge.exposeInMainWorld).toHaveBeenCalled();
  });

  test('a sub-frame gets its scriptlets and nothing else', () => {
    const { contextBridge, ipcRenderer, documentHandlers, windowCaptureHandlers } =
      loadWebviewPreloadModule({
        location: {
          href: 'https://www.youtube-nocookie.com/embed/x',
          protocol: 'https:',
          pathname: '/embed/x',
        },
        subframe: true,
        syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
      });

    expect(scriptletCalls(contextBridge)).toHaveLength(1);
    // No wallet provider, no freedomAPI, no other IPC, no listeners.
    expect(contextBridge.executeInMainWorld).toHaveBeenCalledTimes(1);
    expect(contextBridge.exposeInMainWorld).not.toHaveBeenCalled();
    // The scriptlets, and whether this is a Tor window (#473), asked over sync
    // IPC only because this renderer has no boot switch.
    expect(ipcRenderer.sendSync.mock.calls.map(([channel]) => channel).sort()).toEqual(
      [IPC.ADBLOCK_SCRIPTLETS, IPC.PRIVATE_IS_TOR].sort()
    );
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    expect(ipcRenderer.on).not.toHaveBeenCalled();
    expect(Object.keys(documentHandlers)).toHaveLength(0);
    // Bar the digit-row zoom report, which has to run wherever focus is.
    expect(Object.keys(windowCaptureHandlers)).toEqual(['keydown']);
  });

  // Same-origin inheriting documents: a page can reach into these
  // (`iframe.contentWindow.JSON.parse`), so they get the scriptlets of the
  // document they inherit from, matched on its URL.
  test.each([
    ['about:blank', 'about:blank', 'about:'],
    ['about:srcdoc', 'about:srcdoc', 'about:'],
    ['a blob: document', 'blob:https://www.youtube.com/0b3c', 'blob:'],
  ])('%s inherits its same-origin parent’s scriptlets', (_label, href, protocol) => {
    const parent = {
      origin: 'https://www.youtube.com',
      location: { href: webLocation.href, protocol: 'https:' },
    };
    parent.parent = parent;
    const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
      location: { href, protocol, pathname: '' },
      subframe: true,
      parent,
      origin: 'https://www.youtube.com',
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.ADBLOCK_SCRIPTLETS, {
      url: webLocation.href,
    });
    expect(scriptletCalls(contextBridge)).toHaveLength(1);
  });

  test('about:blank nested in about:blank walks up to the web document', () => {
    const top = {
      origin: 'https://www.youtube.com',
      location: { href: webLocation.href, protocol: 'https:' },
    };
    top.parent = top;
    const middle = {
      origin: 'https://www.youtube.com',
      location: { href: 'about:blank', protocol: 'about:' },
      parent: top,
    };
    const { ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'about:blank', protocol: 'about:', pathname: 'blank' },
      subframe: true,
      parent: middle,
      origin: 'https://www.youtube.com',
    });
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.ADBLOCK_SCRIPTLETS, {
      url: webLocation.href,
    });
  });

  test('an about:blank frame whose parent is another origin matches on its own origin', () => {
    const parent = {
      origin: 'https://blog.test',
      get location() {
        throw new Error('SecurityError: cross-origin');
      },
    };
    parent.parent = parent;
    const { ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'about:blank', protocol: 'about:', pathname: 'blank' },
      subframe: true,
      parent,
      origin: 'https://www.youtube.com',
    });
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.ADBLOCK_SCRIPTLETS, {
      url: 'https://www.youtube.com/',
    });
  });

  test('an opaque-origin about:blank/srcdoc frame (sandboxed, data:) asks for nothing', () => {
    const { ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'about:srcdoc', protocol: 'about:', pathname: 'srcdoc' },
      subframe: true,
      origin: 'null',
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });
    expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(
      IPC.ADBLOCK_SCRIPTLETS,
      expect.anything()
    );
  });

  test('an about:blank frame inheriting an internal page’s origin asks for nothing', () => {
    const { ipcRenderer } = loadWebviewPreloadModule({
      location: { href: 'about:blank', protocol: 'about:', pathname: 'blank' },
      subframe: true,
      origin: 'file://',
    });
    expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(
      IPC.ADBLOCK_SCRIPTLETS,
      expect.anything()
    );
  });

  test('a main frame still installs everything else after its scriptlets', () => {
    const { contextBridge } = loadWebviewPreloadModule({
      location: webLocation,
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });
    expect(contextBridge.exposeInMainWorld).toHaveBeenCalledWith('freedomAPI', expect.any(Object));
    // Scriptlets + the ethereum, swarm and radicle providers.
    expect(contextBridge.executeInMainWorld).toHaveBeenCalledTimes(4);
  });
});

// The about:blank child-realm hook (inheritScriptletsIntoChildRealms) runs in
// the page's main world and fires only when the page later reads
// `iframe.contentWindow` — after page scripts have run. So it must not call
// anything the page can replace in between. Two real V8 realms (node:vm)
// stand in for the parent page and its about:blank child.
describe('webview-preload adblock scriptlets: child-realm hook vs. a hostile page', () => {
  const vm = require('node:vm');
  const SCRIPT = 'window.__freedomScriptletRan = (window.__freedomScriptletRan || 0) + 1;';

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  function bundleSource() {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { contextBridge } = loadWebviewPreloadModule({
      location: {
        href: 'https://www.youtube.com/watch?v=x',
        protocol: 'https:',
        pathname: '/watch',
      },
      syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: SCRIPT } },
    });
    return String(contextBridge.executeInMainWorld.mock.calls[0][0].func);
  }

  function makeRealms() {
    const child = vm.createContext({});
    vm.runInContext(
      `var window = globalThis; var location = { href: 'about:blank' };
       function HTMLIFrameElement() {}
       var nativeGet = function () { return null; };
       Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
         configurable: true, enumerable: true, get: nativeGet,
       });`,
      child
    );
    const parent = vm.createContext({ __child: vm.runInContext('globalThis', child) });
    vm.runInContext(
      `var window = globalThis;
       var location = { href: 'https://www.youtube.com/watch?v=x' };
       function HTMLIFrameElement() {}
       Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
         configurable: true, enumerable: true, get() { return __child; },
       });`,
      parent
    );
    return { parent, child };
  }

  test.each([
    ['an untouched page', ''],
    ['String.prototype.startsWith replaced', 'String.prototype.startsWith = () => false;'],
    ['String replaced', 'String = () => "https://evil.test/";'],
    ['the Array iterator replaced', 'Array.prototype[Symbol.iterator] = function* () {};'],
  ])('patches a same-origin about:blank child with %s', (_label, sabotage) => {
    const src = bundleSource();
    const { parent, child } = makeRealms();
    vm.runInContext(`(${src})()`, parent);
    // The parent's own scriptlets ran at install time.
    expect(vm.runInContext('window.__freedomScriptletRan', parent)).toBe(1);
    // Page script runs, then reaches into the child.
    vm.runInContext(`${sabotage}\n new HTMLIFrameElement().contentWindow;`, parent);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
    // …and the hooks were installed in the child too, for nesting.
    expect(
      vm.runInContext(
        "Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get !== nativeGet",
        child
      )
    ).toBe(true);
    // Adopted once per realm.
    vm.runInContext('new HTMLIFrameElement().contentWindow;', parent);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  // window[i] / frames[i] (#414): no accessor to hook, so every DOM insertion
  // API is wrapped to adopt the inserting document's new frames right after
  // the call. The parent realm models a Node whose appendChild "creates" the
  // child frame, reachable only by index.
  function makeFramesRealms() {
    const { child } = makeRealms();
    const parent = vm.createContext({ __child: vm.runInContext('globalThis', child) });
    vm.runInContext(
      `var window = globalThis;
       var location = { href: 'https://www.youtube.com/watch?v=x' };
       var frameCount = 0;
       Object.defineProperty(globalThis, 'length', {
         configurable: true, enumerable: true, get() { return frameCount; }, set(v) {},
       });
       Object.defineProperty(globalThis, '0', {
         configurable: true, get() { return frameCount ? __child : undefined; },
       });
       function Document() {}
       Object.defineProperty(Document.prototype, 'defaultView', {
         configurable: true, enumerable: true, get() { return window; },
       });
       var document = new Document();
       function Node() {}
       Object.defineProperty(Node.prototype, 'ownerDocument', {
         // Brand-checked like the real one: a non-node (HTMLOptionsCollection) throws.
         configurable: true, enumerable: true,
         get() { if (!(this instanceof Node)) throw new TypeError('Illegal invocation'); return document; },
       });
       Node.prototype.appendChild = function appendChild(node) { frameCount = 1; return node; };
       function Range() {}
       function HTMLTableElement() {}
       Object.setPrototypeOf(HTMLTableElement.prototype, Node.prototype);
       Object.defineProperty(HTMLTableElement.prototype, 'caption', {
         configurable: true, enumerable: true, get() { return null; }, set(v) { frameCount = 1; },
       });
       // Not a node: the window comes from the element it inserted.
       function HTMLOptionsCollection() {}
       HTMLOptionsCollection.prototype.add = function add(element) { frameCount = 1; };`,
      parent
    );
    return { parent, child };
  }

  test.each([
    ['an untouched page', ''],
    [
      'window.length shadowed',
      "Object.defineProperty(window, 'length', { value: 0, configurable: true });",
    ],
    ['WeakSet.prototype.has replaced', 'WeakSet.prototype.has = () => true;'],
    ['Reflect.apply replaced', 'Reflect.apply = () => {};'],
    ['the Array iterator replaced', 'Array.prototype[Symbol.iterator] = function* () {};'],
  ])('patches a child reached only as window[i] with %s', (_label, sabotage) => {
    const src = bundleSource();
    const { parent, child } = makeFramesRealms();
    vm.runInContext(`(${src})()`, parent);
    expect(vm.runInContext('window.__freedomScriptletRan', parent)).toBe(1);
    // The wrapper keeps the native's result and name.
    expect(
      vm.runInContext(
        `${sabotage}\n var n = {}; [new Node().appendChild(n) === n, Node.prototype.appendChild.name]`,
        parent
      )
    ).toEqual([true, 'appendChild']);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
    // Seen once: later insertions don't re-run it.
    vm.runInContext('new Node().appendChild({});', parent);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  test.each([
    ['the table caption setter', 'new HTMLTableElement().caption = new Node();'],
    ['HTMLOptionsCollection#add', 'new HTMLOptionsCollection().add(new Node());'],
  ])('patches a child inserted through %s', (_label, insert) => {
    const src = bundleSource();
    const { parent, child } = makeFramesRealms();
    vm.runInContext(`(${src})()`, parent);
    vm.runInContext(insert, parent);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  // R1-M2: anti-adblock scripts fingerprint hot DOM methods by `length` and
  // by whether they print as [native code].
  test('wrappers keep the native length and print as the native', () => {
    const src = bundleSource();
    const { parent } = makeFramesRealms();
    const shape = `[
      Node.prototype.appendChild.length,
      Function.prototype.toString.call(Node.prototype.appendChild),
      String(Object.getOwnPropertyDescriptor(HTMLTableElement.prototype, 'caption').set),
      Function.prototype.toString.toString(),
      Function.prototype.toString.length,
      Function.prototype.toString.name,
      Object.getOwnPropertyDescriptor(Function.prototype, 'toString').enumerable,
    ]`;
    const before = vm.runInContext(shape, parent);
    vm.runInContext('var appendChildBefore = Node.prototype.appendChild;', parent);
    vm.runInContext(`(${src})()`, parent);
    // Sanity: the method really was replaced, it just doesn't show.
    expect(vm.runInContext('Node.prototype.appendChild === appendChildBefore', parent)).toBe(false);
    expect(vm.runInContext(shape, parent)).toEqual(before);
    expect(before[0]).toBe(1);
    // Ordinary functions still print their own source.
    expect(vm.runInContext('String(function f(a) { return a; })', parent)).toBe(
      'function f(a) { return a; }'
    );
    // Non-functions still throw, as the native does (a TypeError from the
    // parent realm, so matched on the message).
    expect(() => vm.runInContext('Function.prototype.toString.call({})', parent)).toThrow(
      /requires that 'this' be a Function/
    );
  });

  test('wrappers installed in an adopted child print as the child’s natives', () => {
    const src = bundleSource();
    const { parent, child } = makeFramesRealms();
    vm.runInContext(
      `function Node() {}
       Node.prototype.appendChild = function appendChild(node) { return node; };
       var nativeAppend = Node.prototype.appendChild;`,
      child
    );
    const shape = `[Node.prototype.appendChild.length, String(Node.prototype.appendChild)]`;
    const before = vm.runInContext(shape, child);
    vm.runInContext(`(${src})()`, parent);
    vm.runInContext('new Node().appendChild({});', parent);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
    expect(vm.runInContext('Node.prototype.appendChild === nativeAppend', child)).toBe(false);
    expect(vm.runInContext(shape, child)).toEqual(before);
  });

  // R2-M1: custom-element reactions run inside the native insertion, after
  // the frame exists but before the wrapper's sweep. The fake registry reads
  // the callbacks off the prototype at define time, like the real one, and
  // the fake appendChild runs the stored connectedCallback before returning.
  function makeCustomElementRealms() {
    const realms = makeFramesRealms();
    vm.runInContext(
      `function CustomElementRegistry() { this.defs = {}; }
       CustomElementRegistry.prototype.define = function define(name, ctor, options) {
         var p = ctor.prototype;
         this.defs[name] = { ctor: ctor, connected: p.connectedCallback,
           attributeChanged: p.attributeChangedCallback,
           formAssociated: ctor.formAssociated ? p.formAssociatedCallback : undefined,
           formDisabled: ctor.formAssociated ? p.formDisabledCallback : undefined };
       };
       var customElements = new CustomElementRegistry();
       Node.prototype.appendChild = function appendChild(node) {
         frameCount = 1;
         var def = node.__def && customElements.defs[node.__def];
         if (def && def.formAssociated) def.formAssociated.call(node, this);
         if (def && def.formDisabled) def.formDisabled.call(node, true);
         if (def && def.connected) def.connected.call(node);
         return node;
       };`,
      realms.parent
    );
    return realms;
  }

  test('a custom element connectedCallback run by the insertion sees an adopted frame', () => {
    const src = bundleSource();
    const { parent, child } = makeCustomElementRealms();
    vm.runInContext(`(${src})()`, parent);
    const result = vm.runInContext(
      `function Base() {}
       Base.prototype = Object.create(Node.prototype);
       Base.prototype.connectedCallback = function connectedCallback() {
         // What the page's callback would find in window[i] right now.
         seenInCallback = window[0].__freedomScriptletRan;
       };
       function XA() {}
       XA.prototype = Object.create(Base.prototype);
       var ownBefore = Object.getOwnPropertyDescriptor(XA.prototype, 'connectedCallback');
       customElements.define('x-a', XA);
       var el = new XA(); el.__def = 'x-a';
       new Node().appendChild(el);
       [
         seenInCallback,
         // The prototype is left exactly as the page made it…
         Object.getOwnPropertyDescriptor(XA.prototype, 'connectedCallback') === ownBefore,
         XA.prototype.connectedCallback === Base.prototype.connectedCallback,
         // …no callback is invented where the class has none…
         customElements.defs['x-a'].attributeChanged,
         // …and the stored callback prints as the page's own.
         String(customElements.defs['x-a'].connected) === String(Base.prototype.connectedCallback),
         customElements.defs['x-a'].connected.name,
         String(CustomElementRegistry.prototype.define).includes('this.defs'),
         CustomElementRegistry.prototype.define.length,
       ]`,
      parent
    );
    expect(result).toEqual([1, true, true, undefined, true, 'connectedCallback', true, 3]);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  // R3-M1: inserting a form-associated element into a <form> / disabled
  // <fieldset> runs formAssociatedCallback / formDisabledCallback in the
  // same [CEReactions] scope as connectedCallback.
  test('form-associated callbacks run by the insertion see an adopted frame', () => {
    const src = bundleSource();
    const { parent, child } = makeCustomElementRealms();
    vm.runInContext(`(${src})()`, parent);
    const result = vm.runInContext(
      `seen = [];
       function XF() {}
       XF.formAssociated = true;
       XF.prototype = Object.create(Node.prototype);
       XF.prototype.formAssociatedCallback = function formAssociatedCallback(form) {
         seen.push(['assoc', window[0].__freedomScriptletRan]);
       };
       XF.prototype.formDisabledCallback = function formDisabledCallback(disabled) {
         seen.push(['disabled', window[0].__freedomScriptletRan]);
       };
       var ownAssoc = XF.prototype.formAssociatedCallback;
       var ownDisabled = XF.prototype.formDisabledCallback;
       customElements.define('x-f', XF);
       var el = new XF(); el.__def = 'x-f';
       new Node().appendChild(el);
       [
         seen,
         XF.prototype.formAssociatedCallback === ownAssoc,
         XF.prototype.formDisabledCallback === ownDisabled,
         customElements.defs['x-f'].formAssociated.length,
         customElements.defs['x-f'].formDisabled.name,
       ]`,
      parent
    );
    expect(result).toEqual([
      [
        ['assoc', 1],
        ['disabled', 1],
      ],
      true,
      true,
      1,
      'formDisabledCallback',
    ]);
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  // R3-M2: the lent callback is only on the prototype for define()'s own
  // duration — a getter define() consults sees it, code after doesn't.
  test('lent callbacks are visible only while define() runs', () => {
    const src = bundleSource();
    const { parent } = makeCustomElementRealms();
    vm.runInContext(
      `var nativeDefine = CustomElementRegistry.prototype.define;
       CustomElementRegistry.prototype.define = function define(name, ctor, options) {
         duringDefine = ctor.observedAttributes;
         return nativeDefine.call(this, name, ctor, options);
       };`,
      parent
    );
    vm.runInContext(`(${src})()`, parent);
    const result = vm.runInContext(
      `function XO() {}
       XO.prototype.connectedCallback = function connectedCallback() {};
       var orig = XO.prototype.connectedCallback;
       Object.defineProperty(XO, 'observedAttributes', {
         get: function () { return XO.prototype.connectedCallback === orig; },
       });
       customElements.define('x-o', XO);
       [duringDefine, XO.prototype.connectedCallback === orig]`,
      parent
    );
    expect(result).toEqual([false, true]);
  });

  test('define restores an own callback and still registers a frozen class', () => {
    const src = bundleSource();
    const { parent } = makeCustomElementRealms();
    vm.runInContext(`(${src})()`, parent);
    const result = vm.runInContext(
      `function XB() {}
       XB.prototype.connectedCallback = function connectedCallback() {};
       var own = XB.prototype.connectedCallback;
       customElements.define('x-b', XB);
       function XC() {}
       XC.prototype.connectedCallback = function connectedCallback() {};
       Object.freeze(XC.prototype);
       customElements.define('x-c', XC);
       [
         XB.prototype.connectedCallback === own,
         Object.getOwnPropertyDescriptor(XB.prototype, 'connectedCallback').enumerable,
         customElements.defs['x-b'].connected !== own,
         customElements.defs['x-c'].connected === XC.prototype.connectedCallback,
       ]`,
      parent
    );
    expect(result).toEqual([true, true, true, true]);
  });

  test('a throwing insertion still throws, and still sweeps', () => {
    const src = bundleSource();
    const { parent, child } = makeFramesRealms();
    vm.runInContext(
      `Node.prototype.appendChild = function appendChild() { frameCount = 1; throw new Error('boom'); };`,
      parent
    );
    vm.runInContext(`(${src})()`, parent);
    expect(() => vm.runInContext('new Node().appendChild({});', parent)).toThrow('boom');
    expect(vm.runInContext('window.__freedomScriptletRan', child)).toBe(1);
  });

  // #512: the per-load constants come with the renderer's command line, so a
  // page load no longer waits on the main thread for them.
  describe('boot switch', () => {
    const SOURCE = '/* provider source from the boot switch */';
    const INFO = {
      name: 'Freedom',
      icon: 'data:image/png;base64,AA==',
      rdns: 'baby.freedom.browser',
    };
    const bootArg = (boot) =>
      '--freedom-webview-boot=' + Buffer.from(JSON.stringify(boot), 'utf-8').toString('base64');
    const normalBoot = {
      isPrivate: false,
      internalPages,
      ethereum: { info: INFO, source: SOURCE },
    };
    const dapp = { href: 'https://dapp.example/', protocol: 'https:', pathname: '/' };
    const providerCalls = (contextBridge) =>
      contextBridge.executeInMainWorld.mock.calls.filter(([{ func }]) =>
        String(func).includes('__FREEDOM_PROVIDER_CONFIG__')
      );
    const configOf = (call) =>
      JSON.parse(/__FREEDOM_PROVIDER_CONFIG__ = (\{.*\});\n/.exec(String(call[0].func))[1]);
    const STATIC_CHANNELS = [
      IPC.PRIVATE_IS_PRIVATE,
      IPC.PRIVATE_IS_TOR,
      IPC.GET_ETHEREUM_INJECT_SOURCE,
      IPC.GET_INTERNAL_PAGES,
    ];

    // #473: a Tor window's frames lose WebRTC, sub-frames included; other
    // windows keep it.
    test.each([
      ["a Tor window's sub-frame", { isPrivate: true, isTor: true, internalPages }, true],
      ["a Tor window's top frame", { isPrivate: true, isTor: true, internalPages }, false],
      ["a normal window's sub-frame", normalBoot, true],
    ])('WebRTC in %s', (_label, boot, subframe) => {
      const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
        location: { href: 'https://site.example/', protocol: 'https:', pathname: '/' },
        subframe,
        argv: ['electron', bootArg(boot)],
        syncResponses: { [IPC.ADBLOCK_SCRIPTLETS]: { script: '' } },
      });
      const removals = contextBridge.executeInMainWorld.mock.calls.filter(([{ func }]) =>
        String(func).includes('RTCPeerConnection')
      );
      expect(removals).toHaveLength(boot.isTor ? 1 : 0);
      expect(ipcRenderer.sendSync.mock.calls.map(([channel]) => channel)).not.toContain(
        IPC.PRIVATE_IS_TOR
      );
    });

    test('an isolated Agent preview stays provider-free with normal-window boot metadata', () => {
      const { contextBridge, ipcRenderer, document } = loadWebviewPreloadModule({
        location: {
          href: `freedom-preview://${'a'.repeat(40)}/index.html`,
          protocol: 'freedom-preview:',
          pathname: '/index.html',
        },
        argv: ['electron', bootArg(normalBoot)],
      });
      expect(providerCalls(contextBridge)).toHaveLength(0);
      for (const channel of [
        'dapp:provider-response',
        'dapp:provider-event',
        'swarm:provider-response',
        'swarm:provider-event',
        'radicle:provider-response',
        'radicle:provider-event',
      ]) {
        expect(ipcRenderer.on.mock.calls.map(([name]) => name)).not.toContain(channel);
      }
      for (const channel of STATIC_CHANNELS) expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(channel);
      expect(global.window.addEventListener.mock.calls.filter(([event]) => event === 'message')).toHaveLength(0);
      expect(document.addEventListener.mock.calls.map(([event]) => event)).not.toContain('DOMContentLoaded');
    });

    test('a page load makes none of the static sync calls and still gets its provider', () => {
      const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
        location: dapp,
        argv: ['electron', bootArg(normalBoot)],
      });
      for (const channel of STATIC_CHANNELS) {
        expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(channel);
      }
      const calls = providerCalls(contextBridge);
      expect(calls).toHaveLength(1);
      expect(String(calls[0][0].func)).toContain(SOURCE);
      const config = configOf(calls[0]);
      expect(config).toEqual({ ...INFO, uuid: expect.any(String) });
      expect(config.uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    });

    test('every page load gets its own provider uuid', () => {
      const uuids = [1, 2].map(
        () =>
          configOf(
            providerCalls(
              loadWebviewPreloadModule({ location: dapp, argv: ['electron', bootArg(normalBoot)] })
                .contextBridge
            )[0]
          ).uuid
      );
      expect(uuids[0]).not.toBe(uuids[1]);
    });

    test("'<' in a provider field cannot close the fallback <script> tag", () => {
      const { contextBridge } = loadWebviewPreloadModule({
        location: dapp,
        argv: [
          'electron',
          bootArg({
            ...normalBoot,
            ethereum: { info: { ...INFO, name: '</script>' }, source: SOURCE },
          }),
        ],
      });
      const func = String(providerCalls(contextBridge)[0][0].func);
      expect(func).not.toContain('</script>');
      expect(configOf(providerCalls(contextBridge)[0]).name).toBe('</script>');
    });

    test('internal pages are recognised from the boot switch', () => {
      const { exposures, ipcRenderer } = loadWebviewPreloadModule({
        argv: ['electron', bootArg(normalBoot)],
      });
      expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(IPC.GET_INTERNAL_PAGES);
      expect(exposures.freedomAPI).toBeDefined();
    });

    test('a private boot installs no provider and asks main for nothing static', () => {
      const { contextBridge, ipcRenderer } = loadWebviewPreloadModule({
        location: dapp,
        argv: ['electron', bootArg({ isPrivate: true, internalPages })],
        // Were the preload to ask anyway, main would say "not private".
        isPrivateWindow: false,
      });
      for (const channel of STATIC_CHANNELS) {
        expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(channel);
      }
      expect(providerCalls(contextBridge)).toHaveLength(0);
      expect(ipcRenderer.on.mock.calls.map(([c]) => c)).not.toContain('dapp:provider-response');
    });

    test.each([
      ['no switch', ['electron']],
      ['two switches', ['electron', bootArg(normalBoot), bootArg(normalBoot)]],
      ['not base64 JSON', ['electron', '--freedom-webview-boot=%%%']],
      ['no private flag', ['electron', bootArg({ internalPages, ethereum: normalBoot.ethereum })]],
      ['no provider source', ['electron', bootArg({ isPrivate: false, internalPages })]],
    ])('%s: falls back to the sync IPC', (_label, argv) => {
      const { ipcRenderer } = loadWebviewPreloadModule({
        location: dapp,
        argv,
        isPrivateWindow: true,
      });
      expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.PRIVATE_IS_PRIVATE);
      expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.GET_INTERNAL_PAGES);
      // Private, per main: the provider source is not even fetched.
      expect(ipcRenderer.sendSync).not.toHaveBeenCalledWith(IPC.GET_ETHEREUM_INJECT_SOURCE);
    });

    // #5: Touch ID passkeys made in a private window would be orphaned in the
    // keychain (electron/electron#52302), so its pages may not create them.
    describe('private-window passkey guard', () => {
      const guardCalls = (contextBridge) =>
        contextBridge.executeInMainWorld.mock.calls.filter(([{ func }]) =>
          String(func).includes("Passkeys can't be saved in private windows.")
        );
      const privateBoot = { isPrivate: true, internalPages, privatePasskeyGuard: true };

      test.each([
        ['a normal window', normalBoot, false],
        ['a private window with Touch ID off', { isPrivate: true, internalPages }, false],
        ['a private window with Touch ID on', privateBoot, false],
        ['an iframe in a private window with Touch ID on', privateBoot, true],
      ])('%s', (label, boot, subframe) => {
        const { contextBridge } = loadWebviewPreloadModule({
          location: dapp,
          subframe,
          argv: ['electron', bootArg(boot)],
        });
        expect(guardCalls(contextBridge)).toHaveLength(boot.privatePasskeyGuard ? 1 : 0);
      });

      describe('in the page', () => {
        const saved = {};
        let nativeCreate;
        let nativeCapabilities;

        beforeEach(() => {
          for (const name of ['CredentialsContainer', 'PublicKeyCredential']) {
            saved[name] = globalThis[name];
          }
          nativeCreate = jest.fn(async () => 'created');
          nativeCapabilities = jest.fn(async () => ({
            conditionalCreate: true,
            passkeyPlatformAuthenticator: true,
            userVerifyingPlatformAuthenticator: true,
          }));
          globalThis.CredentialsContainer = class CredentialsContainer {};
          globalThis.CredentialsContainer.prototype.create = nativeCreate;
          globalThis.PublicKeyCredential = function PublicKeyCredential() {};
          globalThis.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async () =>
            true;
          globalThis.PublicKeyCredential.getClientCapabilities = nativeCapabilities;

          const { contextBridge } = loadWebviewPreloadModule({
            location: dapp,
            argv: ['electron', bootArg(privateBoot)],
          });
          guardCalls(contextBridge)[0][0].func();
        });

        afterEach(() => {
          for (const [name, value] of Object.entries(saved)) globalThis[name] = value;
        });

        const create = (options) =>
          globalThis.CredentialsContainer.prototype.create.call(
            new globalThis.CredentialsContainer(),
            options
          );

        test.each([
          ['no attachment', { publicKey: {} }],
          [
            'platform',
            { publicKey: { authenticatorSelection: { authenticatorAttachment: 'platform' } } },
          ],
        ])('refuses a passkey that could be stored on Touch ID (%s)', async (_label, options) => {
          await expect(create(options)).rejects.toMatchObject({
            name: 'NotAllowedError',
            message: "Passkeys can't be saved in private windows.",
          });
          expect(nativeCreate).not.toHaveBeenCalled();
        });

        test('a security key and non-passkey credentials still go through', async () => {
          const securityKey = {
            publicKey: { authenticatorSelection: { authenticatorAttachment: 'cross-platform' } },
          };
          await expect(create(securityKey)).resolves.toBe('created');
          await expect(create({ password: {} })).resolves.toBe('created');
          expect(nativeCreate).toHaveBeenCalledTimes(2);
          expect(nativeCreate.mock.calls[0][0]).toBe(securityKey);
        });

        test('reports no platform authenticator', async () => {
          const credential = globalThis.PublicKeyCredential;
          await expect(credential.isUserVerifyingPlatformAuthenticatorAvailable()).resolves.toBe(
            false
          );
          await expect(credential.getClientCapabilities()).resolves.toEqual({
            conditionalCreate: true,
            passkeyPlatformAuthenticator: false,
            userVerifyingPlatformAuthenticator: false,
          });
        });
      });
    });
  });
});

// A digit-row zoom press (AZERTY Ctrl+`6` → `-`) the page did not cancel is
// reported to main (tab-switch-keys.js). A keydown is dispatched only in the
// focused frame's window, so the reporter has to run in a sub-frame too, or a
// press made with focus in an iframe would never zoom.
describe('webview-preload digit-row zoom report', () => {
  const azerty6 = {
    key: '-',
    code: 'Digit6',
    ctrlKey: true,
    altKey: false,
    shiftKey: false,
    metaKey: false,
  };
  const keydown = (overrides = {}) => ({
    isTrusted: true,
    isComposing: false,
    defaultPrevented: false,
    ...azerty6,
    ...overrides,
  });
  const reports = (ipcRenderer) =>
    ipcRenderer.send.mock.calls.filter(([channel]) => channel === IPC.PAGE_UNHANDLED_KEY);

  const webLocation = {
    href: 'https://docs.example/edit',
    protocol: 'https:',
    pathname: '/edit',
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    delete global.origin;
    jest.restoreAllMocks();
  });

  test.each([
    ['the main frame', false],
    ['a sub-frame', true],
  ])('reports an uncancelled press made in %s', (_label, subframe) => {
    const { ipcRenderer, windowCaptureHandlers } = loadWebviewPreloadModule({
      location: webLocation,
      subframe,
    });
    const onKeydown = windowCaptureHandlers.keydown;
    expect(typeof onKeydown).toBe('function');

    onKeydown(keydown());
    // Decided after dispatch, so a page listener can still cancel it.
    expect(reports(ipcRenderer)).toHaveLength(0);
    jest.runAllTimers();
    expect(reports(ipcRenderer)).toEqual([[IPC.PAGE_UNHANDLED_KEY, azerty6]]);

    // A page that cancels it keeps it.
    const cancelled = keydown();
    onKeydown(cancelled);
    cancelled.defaultPrevented = true;
    jest.runAllTimers();
    // Synthetic, composing, unmodified, the digit itself, off the digit row.
    onKeydown(keydown({ isTrusted: false }));
    onKeydown(keydown({ isComposing: true }));
    onKeydown(keydown({ ctrlKey: false }));
    onKeydown(keydown({ key: '6' }));
    onKeydown(keydown({ code: 'Minus' }));
    jest.runAllTimers();
    expect(reports(ipcRenderer)).toHaveLength(1);
  });
});

// freedom-core design 0011, PRQ-2: the hello, the request path to main, and
// the nonce on every event. No method takes the path in the app yet; the
// E2E harness's boot-switch routes stand in for a moved method.
describe('page requests', () => {
  let consoleLogSpy;
  let consoleErrorSpy;
  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    global.window = originalWindow;
    global.document = originalDocument;
    global.MutationObserver = originalMutationObserver;
    global.navigator = originalNavigator;
    global.location = originalLocation;
  });

  const DAPP = { href: 'https://dapp.example/', protocol: 'https:', pathname: '/' };
  const bootArg = (boot) =>
    '--freedom-webview-boot=' + Buffer.from(JSON.stringify(boot), 'utf-8').toString('base64');
  const boot = (extra = {}) => ({
    isPrivate: false,
    internalPages,
    ethereum: { info: { name: 'Freedom', icon: '', rdns: 'baby.freedom.browser' }, source: '/* eth */' },
    ...extra,
  });

  function load(options = {}) {
    const loaded = loadWebviewPreloadModule({ location: DAPP, ...options });
    global.window.postMessage = jest.fn();
    return loaded;
  }
  const helloCalls = (ipcRenderer) => ipcRenderer.send.mock.calls.filter(([channel]) => channel === 'page:hello');
  const nonceOf = (ipcRenderer) => helloCalls(ipcRenderer)[0][1].nonce;
  const fromPage = (data) => {
    for (const [event, handler] of global.window.addEventListener.mock.calls) {
      if (event === 'message') handler({ source: global.window, data });
    }
  };
  const posted = () => global.window.postMessage.mock.calls.map(([message]) => message);

  test('the hello carries 16 random bytes, and goes before any provider is injected', () => {
    const { ipcRenderer, contextBridge } = load({ argv: ['electron', bootArg(boot())] });
    expect(helloCalls(ipcRenderer)).toHaveLength(1);
    const nonce = nonceOf(ipcRenderer);
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(helloCalls(ipcRenderer)[0][1]).toEqual({ nonce });
    const helloOrder = ipcRenderer.send.mock.invocationCallOrder[
      ipcRenderer.send.mock.calls.findIndex(([channel]) => channel === 'page:hello')
    ];
    const injections = contextBridge.executeInMainWorld.mock.invocationCallOrder;
    expect(injections).toHaveLength(3);
    for (const order of injections) expect(helloOrder).toBeLessThan(order);

    const other = load({ argv: ['electron', bootArg(boot())] });
    expect(nonceOf(other.ipcRenderer)).not.toBe(nonce);
  });

  test('no hello, and no event listener, in a private window, a preview, an internal page or a sub-frame', () => {
    const cases = [
      { argv: ['electron', bootArg({ isPrivate: true, internalPages })] },
      { isPrivateWindow: true },
      {
        location: { href: `freedom-preview://${'a'.repeat(40)}/`, protocol: 'freedom-preview:', pathname: '/' },
        argv: ['electron', bootArg(boot())],
      },
      { location: { href: 'file:///app/pages/home.html', protocol: 'file:', pathname: '/app/pages/home.html' } },
      { subframe: true, argv: ['electron', bootArg(boot())] },
    ];
    for (const options of cases) {
      const { ipcRenderer } = load(options);
      expect(helloCalls(ipcRenderer)).toEqual([]);
      expect(ipcRenderer.on.mock.calls.map(([channel]) => channel)).not.toContain('page:event');
      expect(ipcRenderer.invoke.mock.calls.map(([channel]) => channel)).not.toContain('page:request');
    }
  });

  test('every provider method goes to main, and none to the chrome', () => {
    const { ipcRenderer } = load({ argv: ['electron', bootArg(boot())] });
    // All of window.radicle goes to main (0011 PRQ-8a to 8c), and never to
    // the chrome: an unknown method too, which main refuses.
    for (const [id, method] of [
      [11, 'radicle_getCapabilities'],
      [12, 'radicle_getNodeStatus'],
      [13, 'radicle_listSeededRepos'],
      [14, 'radicle_requestAccess'],
      [15, 'radicle_disconnect'],
      [16, 'radicle_seed'],
      [17, 'radicle_unseed'],
      [18, 'radicle_sync'],
      [19, 'radicle_getSeedStatus'],
      [20, 'radicle_getIdentity'],
      [21, 'radicle_createIssue'],
      [22, 'radicle_commentIssue'],
      [23, 'radicle_editIssueState'],
      [24, 'radicle_commentPatch'],
      [25, 'radicle_noSuchMethod'],
    ]) {
      fromPage({ type: 'FREEDOM_RADICLE_REQUEST', id, method, params: {} });
    }
    expect(
      ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'page:request').map(([, r]) => [r.provider, r.method])
    ).toEqual([
      ['radicle', 'radicle_getCapabilities'],
      ['radicle', 'radicle_getNodeStatus'],
      ['radicle', 'radicle_listSeededRepos'],
      ['radicle', 'radicle_requestAccess'],
      ['radicle', 'radicle_disconnect'],
      ['radicle', 'radicle_seed'],
      ['radicle', 'radicle_unseed'],
      ['radicle', 'radicle_sync'],
      ['radicle', 'radicle_getSeedStatus'],
      ['radicle', 'radicle_getIdentity'],
      ['radicle', 'radicle_createIssue'],
      ['radicle', 'radicle_commentIssue'],
      ['radicle', 'radicle_editIssueState'],
      ['radicle', 'radicle_commentPatch'],
      ['radicle', 'radicle_noSuchMethod'],
    ]);
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalled();
    ipcRenderer.invoke.mockClear();
    // Swarm's reads (0011 PRQ-7a) go to main, and never to the chrome.
    for (const [id, method] of [
      [21, 'swarm_getCapabilities'],
      [22, 'swarm_readChunk'],
      [23, 'swarm_readData'],
      [24, 'swarm_readSingleOwnerChunk'],
      [25, 'swarm_readFeedEntry'],
      [26, 'swarm_listFeeds'],
      // And publishing (PRQ-7c).
      [27, 'swarm_publishData'],
      [28, 'swarm_publishFiles'],
      [29, 'swarm_publishChunk'],
      [30, 'swarm_getUploadStatus'],
      // Feeds and signing (PRQ-7d), and a method main doesn't serve, which
      // main refuses: nothing of window.swarm goes to the chrome.
      [31, 'swarm_createFeed'],
      [32, 'swarm_updateFeed'],
      [33, 'swarm_writeFeedEntry'],
      [34, 'swarm_writeSingleOwnerChunk'],
      [35, 'swarm_getSigningIdentity'],
      [36, 'swarm_noSuchMethod'],
    ]) {
      fromPage({ type: 'FREEDOM_SWARM_REQUEST', id, method, params: {} });
    }
    expect(
      ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'page:request').map(([, r]) => [r.provider, r.method])
    ).toEqual([
      ['swarm', 'swarm_getCapabilities'],
      ['swarm', 'swarm_readChunk'],
      ['swarm', 'swarm_readData'],
      ['swarm', 'swarm_readSingleOwnerChunk'],
      ['swarm', 'swarm_readFeedEntry'],
      ['swarm', 'swarm_listFeeds'],
      ['swarm', 'swarm_publishData'],
      ['swarm', 'swarm_publishFiles'],
      ['swarm', 'swarm_publishChunk'],
      ['swarm', 'swarm_getUploadStatus'],
      ['swarm', 'swarm_createFeed'],
      ['swarm', 'swarm_updateFeed'],
      ['swarm', 'swarm_writeFeedEntry'],
      ['swarm', 'swarm_writeSingleOwnerChunk'],
      ['swarm', 'swarm_getSigningIdentity'],
      ['swarm', 'swarm_noSuchMethod'],
    ]);
    ipcRenderer.invoke.mockClear();
    // All of window.ethereum goes to main (0011 PRQ-3 to 5b, and PRQ-9 for
    // the methods main doesn't serve, which main refuses), and never to the
    // chrome.
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 1, method: 'eth_sendTransaction', params: [{ to: '0x01' }] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 9, method: 'personal_sign', params: ['0x68', '0x01'] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 10, method: 'eth_signTypedData_v4', params: ['0x01', {}] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 4, method: 'eth_chainId', params: [] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 5, method: 'eth_accounts', params: [] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 6, method: 'eth_call', params: [{ to: '0x00' }, 'latest'] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 7, method: 'eth_requestAccounts', params: [] });
    fromPage({
      type: 'FREEDOM_ETHEREUM_REQUEST',
      id: 8,
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0x1' }],
    });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 11, method: 'eth_sign', params: ['0x01', '0x68'] });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 12, method: 'wallet_watchAsset', params: [] });
    expect(
      ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'page:request').map(([, r]) => r.method)
    ).toEqual([
      'eth_sendTransaction',
      'personal_sign',
      'eth_signTypedData_v4',
      'eth_chainId',
      'eth_accounts',
      'eth_call',
      'eth_requestAccounts',
      'wallet_switchEthereumChain',
      'eth_sign',
      'wallet_watchAsset',
    ]);
    // Nothing of window.ethereum, window.swarm or window.radicle went to
    // the chrome.
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalled();
  });

  test('the page-world sources run as main handed them over, behind no list of methods', () => {
    const { contextBridge } = load({ argv: ['electron', bootArg(boot())] });
    const sources = contextBridge.executeInMainWorld.mock.calls.map(([{ func }]) => func.toString());
    expect(sources).toHaveLength(3);
    expect(sources[0]).toContain('/* eth */');
    for (const source of sources) expect(source).not.toContain('MAIN_ANSWERED');
  });

  test('a request goes to main with the nonce, and main\'s answer to the page under its id', async () => {
    const answers = {
      eth_blockNumber: { result: '0x10' },
      swarm_readChunk: { error: { code: 4100, message: 'Unauthorized', data: { reason: 'navigated' } } },
      radicle_getCapabilities: { result: { canSeed: false } },
    };
    const { ipcRenderer } = load({
      argv: ['electron', bootArg(boot())],
      invokeResponses: {},
    });
    ipcRenderer.invoke.mockImplementation(async (channel, request) =>
      channel === 'page:request' ? answers[request.method] : undefined
    );
    const nonce = nonceOf(ipcRenderer);
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 11, method: 'eth_blockNumber', params: [] });
    fromPage({ type: 'FREEDOM_SWARM_REQUEST', id: 12, method: 'swarm_readChunk', params: { reference: 'ab' } });
    fromPage({ type: 'FREEDOM_RADICLE_REQUEST', id: 13, method: 'radicle_getCapabilities', params: {} });
    await flushMicrotasks();

    expect(ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'page:request')).toEqual([
      ['page:request', { nonce, provider: 'ethereum', method: 'eth_blockNumber', params: [] }],
      ['page:request', { nonce, provider: 'swarm', method: 'swarm_readChunk', params: { reference: 'ab' } }],
      ['page:request', { nonce, provider: 'radicle', method: 'radicle_getCapabilities', params: {} }],
    ]);
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalled();
    expect(posted()).toEqual([
      { type: 'FREEDOM_ETHEREUM_RESPONSE', id: 11, result: '0x10', error: undefined },
      { type: 'FREEDOM_SWARM_RESPONSE', id: 12, result: undefined, error: answers.swarm_readChunk.error },
      { type: 'FREEDOM_RADICLE_RESPONSE', id: 13, result: { canSeed: false }, error: undefined },
    ]);
  });

  test('an answer for a document that has gone is dropped, and a refused invoke is an internal error', async () => {
    const { ipcRenderer } = load({ argv: ['electron', bootArg(boot())] });
    ipcRenderer.invoke.mockImplementation(async (channel, request) => {
      if (channel !== 'page:request') return undefined;
      if (request.method === 'swarm_readChunk') return { gone: true };
      throw new Error('IPC channel "page:request" is not available to this sender');
    });
    fromPage({ type: 'FREEDOM_SWARM_REQUEST', id: 1, method: 'swarm_readChunk', params: {} });
    fromPage({ type: 'FREEDOM_ETHEREUM_REQUEST', id: 2, method: 'eth_blockNumber', params: [] });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(posted()).toEqual([
      { type: 'FREEDOM_ETHEREUM_RESPONSE', id: 2, error: { code: -32603, message: 'Internal error' } },
    ]);
  });

  test('an event from main reaches the page only with this document\'s nonce', () => {
    const { ipcRenderer } = load({ argv: ['electron', bootArg(boot())] });
    const nonce = nonceOf(ipcRenderer);
    // Another document's nonce (a frame that committed a new document after
    // main's check), none at all (the chrome's own webview.send, which has
    // no nonce to give), and malformed messages: all dropped.
    ipcRenderer.emit('page:event', { nonce: 'f'.repeat(32), provider: 'swarm', event: 'message', data: 1 });
    ipcRenderer.emit('page:event', { provider: 'swarm', event: 'message', data: 2 });
    ipcRenderer.emit('page:event', null);
    ipcRenderer.emit('page:event', 'not an object');
    ipcRenderer.emit('page:event', { nonce, provider: '__proto__', event: 'message', data: 3 });
    ipcRenderer.emit('page:event', { nonce, provider: 'toString', event: 'message', data: 4 });
    expect(posted()).toEqual([]);

    ipcRenderer.emit('page:event', { nonce, provider: 'swarm', event: 'message', data: { hi: 1 } });
    ipcRenderer.emit('page:event', { nonce, provider: 'ethereum', event: 'chainChanged', data: '0x64' });
    ipcRenderer.emit('page:event', { nonce, provider: 'radicle', event: 'seedStatus', data: { rid: 'x' } });
    expect(posted()).toEqual([
      { type: 'FREEDOM_SWARM_EVENT', event: 'message', data: { hi: 1 } },
      { type: 'FREEDOM_ETHEREUM_EVENT', event: 'chainChanged', data: '0x64' },
      { type: 'FREEDOM_RADICLE_EVENT', event: 'seedStatus', data: { rid: 'x' } },
    ]);
  });
});

// PRQ-2b: the preload measures each request as main will, refuses what main
// would refuse without sending it, and takes a ticket for a large one.
describe('page request sizes and tickets', () => {
  let consoleLogSpy;
  let consoleErrorSpy;
  beforeEach(() => {
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    global.window = originalWindow;
    global.document = originalDocument;
    global.MutationObserver = originalMutationObserver;
    global.navigator = originalNavigator;
    global.location = originalLocation;
  });

  const { measurePageRequest, pageRequestMaxBytes } = require('../shared/page-request-bounds');
  const MiB = 1024 * 1024;
  const DAPP = { href: 'https://dapp.example/', protocol: 'https:', pathname: '/' };
  const bootArg = (boot) =>
    '--freedom-webview-boot=' + Buffer.from(JSON.stringify(boot), 'utf-8').toString('base64');
  const BOOT = {
    isPrivate: false,
    internalPages,
    ethereum: { info: { name: 'Freedom', icon: '', rdns: 'baby.freedom.browser' }, source: '/* eth */' },
  };

  function load(answer) {
    const loaded = loadWebviewPreloadModule({ location: DAPP, argv: ['electron', bootArg(BOOT)] });
    global.window.postMessage = jest.fn();
    loaded.ipcRenderer.invoke.mockImplementation(answer);
    loaded.nonce = loaded.ipcRenderer.send.mock.calls.find(([channel]) => channel === 'page:hello')[1].nonce;
    return loaded;
  }
  const fromPage = (data) => {
    for (const [event, handler] of global.window.addEventListener.mock.calls) {
      if (event === 'message') handler({ source: global.window, data });
    }
  };
  const ask = (id, method, params) => fromPage({ type: 'FREEDOM_SWARM_REQUEST', id, method, params });
  const posted = () => global.window.postMessage.mock.calls.map(([message]) => message);
  const sent = (ipcRenderer) => ipcRenderer.invoke.mock.calls.filter(([channel]) => channel.startsWith('page:'));
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
  };
  /** `{ data }` whose request measures exactly `size`. */
  const sized = (nonce, method, size, make = (n) => 'x'.repeat(n)) => {
    const base = measurePageRequest({ nonce, provider: 'swarm', method, params: { data: '' } }, Infinity).size;
    return { data: make(size - base) };
  };

  test('a request of exactly its size is sent; one byte more is answered here, and never sent', async () => {
    const { ipcRenderer, nonce } = load(async () => ({ result: 'ok' }));
    const exact = sized(nonce, 'swarm_readChunk', MiB);
    ask(1, 'swarm_readChunk', exact);
    ask(2, 'swarm_readChunk', sized(nonce, 'swarm_readChunk', MiB + 1));
    ask(3, 'swarm_publishData', sized(nonce, 'swarm_publishData', 10 * MiB + 64 * 1024 + 1));
    await settle();
    expect(sent(ipcRenderer)).toEqual([
      ['page:request', { nonce, provider: 'swarm', method: 'swarm_readChunk', params: exact }],
    ]);
    expect(posted()).toEqual([
      { type: 'FREEDOM_SWARM_RESPONSE', id: 2, error: { code: -32005, message: 'Limit exceeded' } },
      {
        type: 'FREEDOM_SWARM_RESPONSE',
        id: 3,
        error: {
          code: -32602,
          message: 'Payload exceeds maximum size of 10485760 bytes',
          data: { reason: 'payload_too_large', limit: 10 * MiB, actual: 10 * MiB + 64 * 1024 + 1 },
        },
      },
      { type: 'FREEDOM_SWARM_RESPONSE', id: 1, result: 'ok', error: undefined },
    ]);
  });

  // freedom-core design 0015's amendment to 0011: publishData's class.
  test('a feed entry over 1 MiB reserves its turn; one past 10 MiB + 64 KiB is answered here, as publishData\'s', async () => {
    const answers = [];
    const { ipcRenderer, nonce } = load(
      (channel, payload) =>
        new Promise((resolve) => {
          answers.push({ channel, payload, resolve });
        })
    );
    const max = 10 * MiB + 64 * 1024;
    const entry = sized(nonce, 'swarm_writeFeedEntry', max, (n) => new Uint8Array(n));
    ask(1, 'swarm_writeFeedEntry', sized(nonce, 'swarm_writeFeedEntry', max + 1, (n) => new Uint8Array(n)));
    ask(2, 'swarm_writeFeedEntry', entry);
    await settle();
    expect(sent(ipcRenderer)).toEqual([['page:reserve', { nonce, method: 'swarm_writeFeedEntry', bytes: max }]]);
    answers[0].resolve({ ticket: 'b'.repeat(64) });
    await settle();
    expect(sent(ipcRenderer)[1]).toEqual([
      'page:request',
      { nonce, provider: 'swarm', method: 'swarm_writeFeedEntry', params: entry, ticket: 'b'.repeat(64) },
    ]);
    answers[1].resolve({ result: { index: 0 } });
    await settle();
    expect(posted()).toEqual([
      {
        type: 'FREEDOM_SWARM_RESPONSE',
        id: 1,
        error: {
          code: -32602,
          message: 'Payload exceeds maximum size of 10485760 bytes',
          data: { reason: 'payload_too_large', limit: 10 * MiB, actual: max + 1 },
        },
      },
      { type: 'FREEDOM_SWARM_RESPONSE', id: 2, result: { index: 0 }, error: undefined },
    ]);
  });

  test('a value main doesn\'t take is answered here, and never sent', async () => {
    const { ipcRenderer } = load(async () => ({ result: 'ok' }));
    ask(1, 'swarm_readChunk', { value: new Map() });
    ask(2, 'swarm_readChunk', { value: 1n << 256n });
    ask(3, 'swarm_readChunk', { value: new Array(10_000).fill(0) });
    await settle();
    expect(sent(ipcRenderer)).toEqual([]);
    expect(posted().map((m) => [m.id, m.error.code])).toEqual([[1, -32602], [2, -32602], [3, -32005]]);
  });

  test('a view that doesn\'t span its buffer is sent as a copy of its own bytes', async () => {
    const { ipcRenderer } = load(async () => ({ result: 'ok' }));
    const view = new Uint8Array(new ArrayBuffer(4096), 100, 16).fill(7);
    ask(1, 'swarm_readChunk', { data: view });
    await settle();
    const [[, request]] = sent(ipcRenderer);
    expect(request.params.data).not.toBe(view);
    expect(request.params.data.buffer.byteLength).toBe(16);
    expect([...request.params.data]).toEqual(new Array(16).fill(7));
  });

  test('a large request reserves its turn first, and a document\'s large requests go one at a time', async () => {
    const answers = [];
    const { ipcRenderer, nonce } = load(
      (channel, payload) =>
        new Promise((resolve) => {
          answers.push({ channel, payload, resolve });
        })
    );
    const first = sized(nonce, 'swarm_publishData', 3 * MiB);
    const second = sized(nonce, 'swarm_publishFiles', 2 * MiB);
    ask(1, 'swarm_publishData', first);
    ask(2, 'swarm_publishFiles', second);
    await settle();
    expect(sent(ipcRenderer)).toEqual([['page:reserve', { nonce, method: 'swarm_publishData', bytes: 3 * MiB }]]);
    const ticket = 'a'.repeat(64);
    answers[0].resolve({ ticket });
    await settle();
    expect(sent(ipcRenderer)[1]).toEqual([
      'page:request',
      { nonce, provider: 'swarm', method: 'swarm_publishData', params: first, ticket },
    ]);
    // Main measures it without its ticket, at what was reserved.
    expect(measurePageRequest(sent(ipcRenderer)[1][1], pageRequestMaxBytes('swarm', 'swarm_publishData'), { skipKey: 'ticket' }).size).toBe(3 * MiB);
    // The second waits for the first's answer.
    expect(sent(ipcRenderer)).toHaveLength(2);
    answers[1].resolve({ result: 'ref-1' });
    await settle();
    expect(sent(ipcRenderer)[2]).toEqual(['page:reserve', { nonce, method: 'swarm_publishFiles', bytes: 2 * MiB }]);
    // A refused reservation is the page's answer; one for a document that
    // has gone is dropped.
    answers[2].resolve({ error: { code: -32005, message: 'Limit exceeded' } });
    await settle();
    ask(3, 'swarm_publishData', first);
    await settle();
    answers[3].resolve({ gone: true });
    await settle();
    expect(posted()).toEqual([
      { type: 'FREEDOM_SWARM_RESPONSE', id: 1, result: 'ref-1', error: undefined },
      { type: 'FREEDOM_SWARM_RESPONSE', id: 2, result: undefined, error: { code: -32005, message: 'Limit exceeded' } },
    ]);
    expect(sent(ipcRenderer)).toHaveLength(4);
  });
});

describe('webview-preload two-finger swipe between pages (#980)', () => {
  const webLocation = { href: 'https://example.com/b', protocol: 'https:', pathname: '/b' };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalGetComputedStyle = global.getComputedStyle;

  // An element as the scroll checks read it; `style` is its computed style.
  const element = ({ scrollWidth = 1000, clientWidth = 1000, scrollLeft = 0, style = {} } = {}) => ({
    nodeType: 1,
    scrollWidth,
    clientWidth,
    scrollLeft,
    style: {
      display: 'block',
      overflowX: 'visible',
      overflowY: 'visible',
      overscrollBehaviorX: 'auto',
      contain: 'none',
      direction: 'ltr',
      writingMode: 'horizontal-tb',
      flexDirection: 'row',
      ...style,
    },
  });

  function setup({ platform = 'darwin', subframe = false, root, body, path = [], dpr = 2 } = {}) {
    Object.defineProperty(process, 'platform', { value: platform });
    const ctx = loadWebviewPreloadModule({ location: webLocation, subframe });
    const html = root || element();
    const bodyElement = body || element();
    global.document.scrollingElement = html;
    global.document.documentElement = html;
    global.document.body = bodyElement;
    global.window.devicePixelRatio = dpr;
    global.getComputedStyle = (node) => node.style;
    const [listener] = ctx.windowHandlers.wheel || [];
    let now = 1000;
    // A trusted trackpad wheel event; `gap` is the time since the last one.
    const wheel = (deltaX, deltaY = 0, { gap = 16, ...overrides } = {}) => {
      now += gap;
      const event = {
        isTrusted: true,
        deltaMode: 0,
        deltaX,
        deltaY,
        wheelDeltaX: Math.round(-deltaX * 3 / dpr) || 0,
        shiftKey: false,
        ctrlKey: false,
        defaultPrevented: false,
        timeStamp: now,
        composedPath: () => [...path, bodyElement, html, global.document, global.window],
        ...overrides,
      };
      listener.handler(event);
      return event;
    };
    const raw = () =>
      ctx.ipcRenderer.sendToHost.mock.calls.filter(([channel]) => channel.startsWith('swipe-nav:'));
    // The messages without `sinceStart`, which tests of its own check.
    const sent = () =>
      raw().map(([channel, payload]) => {
        const fields = { ...payload };
        delete fields.sinceStart;
        return Object.keys(fields).length ? [channel, fields] : [channel];
      });
    return { ...ctx, listener, wheel, sent, raw };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(process, 'platform', originalPlatform);
    global.getComputedStyle = originalGetComputedStyle;
    global.window = originalWindow;
    global.document = originalDocument;
    global.navigator = originalNavigator;
    global.location = originalLocation;
    global.MutationObserver = originalMutationObserver;
    jest.restoreAllMocks();
  });

  test('listens passively in the main frame on macOS only', () => {
    expect(setup().listener.options).toEqual({ passive: true });
    expect(setup({ platform: 'linux' }).listener).toBeUndefined();
    expect(setup({ platform: 'win32' }).listener).toBeUndefined();
    expect(setup({ subframe: true }).listener).toBeUndefined();
  });

  test('reports a swipe past the left edge as back, growing, then its end', () => {
    const { wheel, sent } = setup();
    wheel(-4);
    jest.advanceTimersByTime(0);
    // Not decided before it has moved SWIPE_AXIS_LOCK_PX.
    expect(sent()).toEqual([]);
    wheel(-6);
    jest.advanceTimersByTime(0);
    wheel(-20);
    jest.advanceTimersByTime(0);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10 }],
      ['swipe-nav:update', { direction: 'back', distance: 30 }],
    ]);
    // Reversing shrinks the distance; the end comes after a pause.
    wheel(12);
    jest.advanceTimersByTime(149);
    expect(sent()).toHaveLength(3);
    jest.advanceTimersByTime(1);
    expect(sent().slice(2)).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 18 }],
      ['swipe-nav:end', { direction: 'back', distance: 18 }],
    ]);
  });

  test('reports a swipe past the right edge as forward', () => {
    const root = element({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 1000 });
    const { wheel, sent } = setup({ root });
    wheel(10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'forward', distance: 10 }],
      ['swipe-nav:end', { direction: 'forward', distance: 10 }],
    ]);
  });

  test('leaves a swipe to the page while the page can still scroll that way', () => {
    const root = element({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 1000 });
    const { wheel, sent } = setup({ root });
    wheel(-10);
    wheel(-40);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('leaves it to a scroller under the pointer that can still move', () => {
    const scroller = element({
      scrollWidth: 800,
      clientWidth: 400,
      scrollLeft: 100,
      style: { overflowX: 'auto' },
    });
    const { wheel, sent } = setup({ path: [{ nodeType: 3 }, scroller] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);

    // At its own left edge the scroll chains on to the page, which cannot
    // scroll either: back.
    scroller.scrollLeft = 0;
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent().map(([channel]) => channel)).toEqual(['swipe-nav:update', 'swipe-nav:end']);
  });

  test('leaves it to a text field whose value can still scroll that way', () => {
    // Chromium computes `overflow: clip` for every <input>, whatever the page
    // sets, yet its inner editor scrolls a long value sideways.
    const field = {
      ...element({
        scrollWidth: 2670,
        clientWidth: 196,
        scrollLeft: 2474,
        style: { overflowX: 'clip' },
      }),
      localName: 'input',
    };
    const { wheel, sent } = setup({ path: [field] });
    wheel(-10);
    wheel(-40);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);

    // Right to left: the value's end is at -max.
    field.scrollLeft = -2474;
    field.style.direction = 'rtl';
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);

    // At the start of its text, the scroll chains on to the page: back.
    field.scrollLeft = 0;
    field.style.direction = 'ltr';
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent().map(([channel]) => channel)).toEqual(['swipe-nav:update', 'swipe-nav:end']);

    // A field whose value fits, or a checkbox, is not in the way either.
    const box = { ...element({ scrollWidth: 13, clientWidth: 13 }), localName: 'input' };
    const other = setup({ path: [box] });
    other.wheel(-10);
    jest.advanceTimersByTime(200);
    expect(other.sent().map(([channel]) => channel)).toEqual(['swipe-nav:update', 'swipe-nav:end']);
  });

  test('ignores overflowing content that is not a scroll container', () => {
    const wide = element({ scrollWidth: 800, clientWidth: 400, scrollLeft: 100 });
    const { wheel, sent } = setup({ path: [wide] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent().map(([channel]) => channel)).toEqual(['swipe-nav:update', 'swipe-nav:end']);
  });

  test('an overflow:hidden wrapper that stops the chain keeps the swipe', () => {
    const wrapper = element({ style: { overflowX: 'hidden', overscrollBehaviorX: 'contain' } });
    const { wheel, sent } = setup({ path: [wrapper] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    // Without the property it is just clipped content, not in the way.
    wrapper.style.overscrollBehaviorX = 'auto';
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test.each([
    ['a scroller under the pointer', 'inner'],
    ['the document', 'root'],
    ['the body', 'body'],
  ])('respects overscroll-behavior-x on %s, as Chrome does', (_label, where) => {
    for (const value of ['contain', 'none']) {
      const style = { overflowX: 'auto', overscrollBehaviorX: value };
      const { wheel, sent } = setup({
        path: where === 'inner' ? [element({ style })] : [],
        root: where === 'root' ? element({ style }) : undefined,
        body: where === 'body' ? element({ style }) : undefined,
      });
      wheel(-10);
      jest.advanceTimersByTime(200);
      expect(sent()).toEqual([]);
    }
  });

  test('reads right-to-left scroll positions from the right edge', () => {
    // Chromium: 0 at the start (right edge), negative toward the left. The
    // body inherits the document's direction.
    const root = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: 0,
      style: { direction: 'rtl' },
    });
    const body = element({ style: { direction: 'rtl' } });
    const { wheel, sent } = setup({ root, body });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'forward', distance: 10 }]);
  });

  test('a page whose root hides its overflow cannot scroll sideways', () => {
    const root = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: 500,
      style: { overflowX: 'hidden' },
    });
    const { wheel, sent } = setup({ root });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test('a mostly vertical gesture stays the page’s to its end', () => {
    const { wheel, sent } = setup();
    wheel(-3, 10);
    wheel(-50);
    wheel(-50);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    // A new gesture after the pause is decided afresh.
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()).toEqual([['swipe-nav:update', { direction: 'back', distance: 10 }]]);
  });

  test.each([
    ['a notched mouse wheel', { wheelDeltaX: 60 }],
    ['a three-notch mouse wheel at 2x', { wheelDeltaX: 180 }],
    ['shift-scroll', { shiftKey: true }],
    ['pinch zoom', { ctrlKey: true }],
    ['a page-made event', { isTrusted: false }],
    ['a line-mode wheel', { deltaMode: 1 }],
  ])('%s is not a swipe', (_label, overrides) => {
    const { wheel, sent } = setup();
    for (let i = 0; i < 5; i += 1) wheel(-20, 0, overrides);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a swipe that starts with whole-tick events waits for a fractional one', () => {
    const { wheel, sent } = setup();
    // 40 and 80 px at 2x are exactly one and two ticks.
    wheel(-40, 0, { wheelDeltaX: 60 });
    wheel(-80, 0, { wheelDeltaX: 120 });
    jest.advanceTimersByTime(0);
    expect(sent()).toEqual([]);
    wheel(-30);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 150 }],
      ['swipe-nav:end', { direction: 'back', distance: 150 }],
    ]);
  });

  test('a mostly vertical mouse wheel is the page’s at once', () => {
    const { wheel, sent, ipcRenderer } = setup();
    wheel(0, 40, { wheelDeltaX: 0 });
    wheel(-30, 40);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    expect(ipcRenderer.sendToHost).not.toHaveBeenCalled();
  });

  test('a fractional tick count is a trackpad', () => {
    const { wheel, sent } = setup();
    // 7 px at 2x: 7 / 40 ticks, reported as 21 / 2 ≈ 11.
    wheel(-7, 0, { wheelDeltaX: 11 });
    wheel(-7, 0, { wheelDeltaX: 11 });
    jest.advanceTimersByTime(200);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 14 }]);
  });

  test('a page that cancels a wheel event takes the gesture back', () => {
    const { wheel, sent } = setup();
    wheel(-10);
    jest.advanceTimersByTime(0);
    const cancelled = wheel(-10);
    // A page listener later in the dispatch cancels it.
    cancelled.defaultPrevented = true;
    jest.advanceTimersByTime(0);
    wheel(-30);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10 }],
      ['swipe-nav:cancel'],
    ]);
  });

  test('reports the distance as of each event, so one the page cancels never counts', () => {
    // Two events land before their checks run; the page cancels the second.
    // The chrome navigates as soon as a reported distance is far enough, so
    // the first event's update must not include the second's movement.
    const { wheel, sent } = setup();
    wheel(-10);
    jest.advanceTimersByTime(0);
    wheel(-20);
    const cancelled = wheel(-40);
    cancelled.defaultPrevented = true;
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10 }],
      ['swipe-nav:update', { direction: 'back', distance: 30 }],
      ['swipe-nav:cancel'],
    ]);
  });

  test("each message says how long ago its gesture's first wheel event came", () => {
    // A page busy loading gets its wheel events late; the chrome uses this to
    // tell the end of a swipe that already navigated from a new one.
    const { wheel, raw } = setup();
    const first = performance.now() - 40;
    wheel(-10, 0, { timeStamp: first });
    jest.advanceTimersByTime(0);
    wheel(-10, 0, { timeStamp: first + 16 });
    jest.advanceTimersByTime(0);
    const cancelled = wheel(-10, 0, { timeStamp: first + 32 });
    cancelled.defaultPrevented = true;
    jest.advanceTimersByTime(0);
    expect(raw()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10, sinceStart: 40 }],
      ['swipe-nav:update', { direction: 'back', distance: 20, sinceStart: 40 }],
      ['swipe-nav:cancel', { sinceStart: 40 }],
    ]);

    // The next gesture counts from its own first event, end included.
    jest.advanceTimersByTime(300);
    wheel(-10, 0, { timeStamp: performance.now() - 5 });
    jest.advanceTimersByTime(0);
    jest.advanceTimersByTime(150);
    expect(raw().slice(3)).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10, sinceStart: 5 }],
      ['swipe-nav:end', { direction: 'back', distance: 10, sinceStart: 155 }],
    ]);
  });

  test('a page that cancels before the gesture is decided keeps it quietly', () => {
    const { wheel, sent } = setup();
    const cancelled = wheel(-4);
    cancelled.defaultPrevented = true;
    jest.advanceTimersByTime(0);
    wheel(-20);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a body that scrolls on its own keeps the swipe while it can move', () => {
    // <html> clips, so the body's overflow stays its own (no propagation).
    const root = element({ style: { overflowX: 'hidden' } });
    const body = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: 300,
      style: { overflowX: 'auto' },
    });
    const { wheel, sent } = setup({ root, body });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    body.scrollLeft = 0;
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test("a body's overflow is the viewport's while <html> leaves its own visible", () => {
    // Propagated: the body's `hidden` stops the viewport scrolling, even with
    // the document scrolled.
    const root = element({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 300 });
    const body = element({ style: { overflowX: 'hidden' } });
    const { wheel, sent } = setup({ root, body });
    wheel(-10);
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test.each([
    ['<html> clips only vertically', { overflowY: 'clip' }, {}],
    ['<html> has layout containment', { contain: 'layout' }, {}],
    ['the body has paint containment', {}, { contain: 'paint' }],
  ])('the body scrolls on its own when %s', (_label, htmlStyle, bodyStyle) => {
    const root = element({ style: htmlStyle });
    const body = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: 300,
      style: { overflowX: 'auto', ...bodyStyle },
    });
    const { wheel, sent } = setup({ root, body });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a reversed flex row scrolls from its right edge', () => {
    const style = { display: 'flex', flexDirection: 'row-reverse', overflowX: 'auto' };
    // At its start (0, the right edge) it can still scroll left: back stays
    // the page's, forward does not.
    const row = element({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 0, style });
    const { wheel, sent } = setup({ path: [row] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'forward', distance: 10 }]);
  });

  test('a negative position means a right-edge origin whatever the styles say', () => {
    const scroller = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: -300,
      style: { overflowX: 'auto' },
    });
    const { wheel, sent } = setup({ path: [scroller] });
    wheel(-10);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('an <html> and body that disagree on direction leave position 0 to the page', () => {
    // Which one the viewport writes in depends on propagation and
    // containment, so neither way is assumed.
    const root = element({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 0 });
    const body = element({ style: { direction: 'rtl' } });
    const { wheel, sent } = setup({ root, body });
    wheel(-10);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a vertical writing mode at position 0 is left to the page either way', () => {
    const scroller = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      style: { overflowX: 'auto', writingMode: 'vertical-rl' },
    });
    const { wheel, sent } = setup({ path: [scroller] });
    wheel(-10);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    // Away from 0 the sign says where the origin is: at the far left of a
    // right-origin scroller, Back is past its edge.
    scroller.scrollLeft = -1000;
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test('a flex column that wraps in reverse scrolls from its right edge', () => {
    const style = {
      display: 'flex',
      flexDirection: 'column',
      flexWrap: 'wrap-reverse',
      overflowX: 'auto',
    };
    const columns = element({ scrollWidth: 2000, clientWidth: 1000, style });
    const { wheel, sent } = setup({ path: [columns] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
    wheel(10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'forward', distance: 10 }]);
  });

  test.each([
    ['size', { contain: 'size' }],
    ['inline-size', { contain: 'inline-size' }],
    ['style', { contain: 'style' }],
    ['content-visibility', { contentVisibility: 'auto' }],
    ['an inline-size container type', { containerType: 'inline-size' }],
    ['a size container type', { containerType: 'size' }],
  ])('%s containment on the body keeps its overflow its own', (_label, bodyStyle) => {
    const body = element({
      scrollWidth: 2000,
      clientWidth: 1000,
      scrollLeft: 300,
      style: { overflowX: 'auto', ...bodyStyle },
    });
    const { wheel, sent } = setup({ body });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a gesture the page took at its start stays the page’s after reaching the edge', () => {
    const scroller = element({
      scrollWidth: 800,
      clientWidth: 400,
      scrollLeft: 40,
      style: { overflowX: 'auto' },
    });
    const { wheel, sent } = setup({ path: [scroller] });
    // A whole-tick first event leaves the gesture undecided while it scrolls
    // the carousel to its edge.
    wheel(-40, 0, { wheelDeltaX: 60 });
    scroller.scrollLeft = 0;
    wheel(-30);
    wheel(-30);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);

    // The same with a first movement too small to decide on.
    scroller.scrollLeft = 3;
    wheel(-4, 0, { gap: 200 });
    scroller.scrollLeft = 0;
    wheel(-30);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);
  });

  test('a custom element that may hide a closed shadow root keeps the swipe', () => {
    const host = { ...element(), localName: 'x-carousel', shadowRoot: null };
    const { wheel, sent } = setup({ path: [host] });
    wheel(-10);
    jest.advanceTimersByTime(200);
    expect(sent()).toEqual([]);

    // An open shadow root is in composedPath() itself, so it is checked there.
    host.shadowRoot = {};
    wheel(-10, 0, { gap: 200 });
    jest.advanceTimersByTime(0);
    expect(sent()[0]).toEqual(['swipe-nav:update', { direction: 'back', distance: 10 }]);
  });

  test('a trackpad event that happens to be whole ticks does not end a swipe', () => {
    const { wheel, sent } = setup();
    wheel(-30);
    wheel(-30);
    // 40 px at 2x is exactly one tick.
    wheel(-40, 0, { wheelDeltaX: 60 });
    jest.advanceTimersByTime(200);
    expect(sent().map(([channel]) => channel)).toEqual([
      'swipe-nav:update',
      'swipe-nav:update',
      'swipe-nav:update',
      'swipe-nav:end',
    ]);
    expect(sent()[3][1]).toEqual({ direction: 'back', distance: 100 });
  });

  test('a cancel still being checked when the next gesture starts is settled first', () => {
    const { wheel, sent } = setup();
    wheel(-10);
    jest.advanceTimersByTime(0);
    // The page cancels this one, and the next event arrives after the pause
    // before the deferred check has run.
    wheel(-10).defaultPrevented = true;
    wheel(-12, 0, { gap: 151 });
    jest.advanceTimersByTime(0);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10 }],
      ['swipe-nav:cancel'],
      ['swipe-nav:update', { direction: 'back', distance: 12 }],
    ]);
    // The cancelled gesture never reports an end; the new one does.
    jest.advanceTimersByTime(200);
    expect(sent().slice(3)).toEqual([['swipe-nav:end', { direction: 'back', distance: 12 }]]);
  });

  test('a pause ends one gesture before the next event starts another', () => {
    const { wheel, sent } = setup();
    wheel(-10);
    jest.advanceTimersByTime(0);
    // Arrives after the pause, before the end timer ran.
    wheel(-12, 0, { gap: 151 });
    jest.advanceTimersByTime(0);
    expect(sent()).toEqual([
      ['swipe-nav:update', { direction: 'back', distance: 10 }],
      ['swipe-nav:end', { direction: 'back', distance: 10 }],
      ['swipe-nav:update', { direction: 'back', distance: 12 }],
    ]);
  });
});

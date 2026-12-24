const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const HOME_URL = 'freedom://home';

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const createElectronApi = () => {
  const handlers = {};
  const register = (name) =>
    jest.fn((callback) => {
      handlers[name] = callback;
    });

  return {
    handlers,
    api: {
      setWindowTitle: jest.fn(),
      bindAutomationTab: jest.fn(),
      updateTabMenuState: jest.fn(),
      closeWindow: jest.fn(),
      getWebviewPreloadPath: jest.fn().mockResolvedValue('/tmp/webview-preload.js'),
      // Shift+click / `new-window` disposition routes back out through the
      // existing "Open Link in New Window" request (#303).
      openUrlInNewWindow: jest.fn(),
      getCachedFavicon: jest.fn().mockResolvedValue('data:image/png;base64,favicon'),
      onNewTab: register('newTab'),
      onCloseTab: register('closeTab'),
      onNewTabWithUrl: register('newTabWithUrl'),
      onNavigateToUrl: register('navigateToUrl'),
      onLoadUrl: register('loadUrl'),
      onToggleDevTools: register('toggleDevTools'),
      onCloseDevTools: register('closeDevTools'),
      onCloseAllDevTools: register('closeAllDevTools'),
      onFocusAddressBar: register('focusAddressBar'),
      onReload: register('reload'),
      onHardReload: register('hardReload'),
      onNextTab: register('nextTab'),
      onPrevTab: register('prevTab'),
      onSelectTab: register('selectTab'),
      onMoveTabLeft: register('moveTabLeft'),
      onMoveTabRight: register('moveTabRight'),
      onReopenClosedTab: register('reopenClosedTab'),
    },
  };
};

const createWebview = (createdWebviews) => {
  const webview = createElement('webview');
  const addEventListener = webview.addEventListener.bind(webview);
  const removeEventListener = webview.removeEventListener.bind(webview);

  webview.addEventListener = jest.fn((event, handler) => {
    addEventListener(event, handler);
  });
  webview.removeEventListener = jest.fn((event, handler) => {
    removeEventListener(event, handler);
  });
  webview._devToolsOpen = false;
  // Fixed at creation, like a real guest's webContents id, so each tab's
  // webview answers with its own id (getTabByGuestId tells tabs apart by it).
  const webContentsId = createdWebviews.length + 42;
  webview.getWebContentsId = jest.fn(() => webContentsId);
  webview.getURL = jest.fn(() => webview.src || 'about:blank');
  webview.canGoBack = jest.fn(() => false);
  webview.canGoForward = jest.fn(() => false);
  webview.goBack = jest.fn();
  webview.goForward = jest.fn();
  webview.reloadIgnoringCache = jest.fn();
  webview.send = jest.fn();
  webview.print = jest.fn();
  webview.openDevTools = jest.fn(() => {
    webview._devToolsOpen = true;
  });
  webview.closeDevTools = jest.fn(() => {
    webview._devToolsOpen = false;
  });
  webview.isDevToolsOpened = jest.fn(() => webview._devToolsOpen);
  createdWebviews.push(webview);
  return webview;
};

const buildTabContextMenu = () => {
  const tabContextMenu = createElement('div', { classes: ['hidden'] });
  const actions = {};

  ['close', 'close-others', 'close-right', 'pin', 'claim-agent-tab'].forEach((action) => {
    const button = createElement('button');
    button.dataset.action = action;
    tabContextMenu.appendChild(button);
    actions[action] = button;
  });

  return {
    tabContextMenu,
    actions,
  };
};

const loadTabsModule = async (options = {}) => {
  jest.resetModules();

  const createdWebviews = [];
  const { api: electronAPI, handlers: electronHandlers } = createElectronApi();
  const tabBarHome = createElement('div');
  const tabBar = createElement('div');
  tabBarHome.appendChild(tabBar);
  const newTabBtn = createElement('button');
  const webviewContainer = createElement('div');
  const bzzWebview = createElement('webview');
  const addressInput = createElement('input');
  const { tabContextMenu, actions } = buildTabContextMenu();
  const document = createDocument({
    elementsById: {
      'tab-bar': tabBar,
      'new-tab-btn': newTabBtn,
      'webview-container': webviewContainer,
      'tab-context-menu': tabContextMenu,
      'bzz-webview': bzzWebview,
      'address-input': addressInput,
    },
    createElementOverride: (tagName) => {
      if (tagName === 'webview') {
        return createWebview(createdWebviews);
      }
      return createElement(tagName);
    },
  });
  const windowHandlers = {};
  const debugMocks = {
    pushDebug: jest.fn(),
  };
  const menuMocks = {
    closeMenus: jest.fn(),
  };
  const bookmarksMocks = {
    hideBookmarkContextMenu: jest.fn(),
  };
  const backdropMocks = {
    showMenuBackdrop: jest.fn(),
    hideMenuBackdrop: jest.fn(),
  };
  const pageContextMenuMocks = {
    setupWebviewContextMenu: jest.fn(),
    notifyPageContextMenuNavigated: jest.fn(),
  };
  const linkStatusMocks = {
    clearLinkStatus: jest.fn(),
    clearHoverStatus: jest.fn(),
    showLinkStatus: jest.fn(),
    setLinkStatusSide: jest.fn(),
  };

  addressInput.focus = jest.fn();
  addressInput.select = jest.fn();
  addressInput.blur = jest.fn();

  global.window = {
    electronAPI,
    innerWidth: 800,
    innerHeight: 600,
    location: {
      href: 'file:///app/index.html',
      search: options.search || '',
    },
    addEventListener: jest.fn((event, handler) => {
      windowHandlers[event] = handler;
    }),
  };

  global.document = document;

  jest.doMock('./debug.js', () => debugMocks);
  jest.doMock('./menus.js', () => menuMocks);
  jest.doMock('./bookmarks-ui.js', () => bookmarksMocks);
  jest.doMock('./menu-backdrop.js', () => backdropMocks);
  jest.doMock('./page-context-menu.js', () => pageContextMenuMocks);
  jest.doMock('./link-status.js', () => linkStatusMocks);
  // `internalPages` is opt-in per test: with the default empty map no
  // `freedom://<page>` URL is a recognised internal page, which is the shape
  // every pre-existing test in this file assumes.
  const internalPages = options.internalPages || {};
  jest.doMock('./page-urls.js', () => ({
    homeUrl: options.homeUrl || HOME_URL,
    getOnchainInterstitialTarget: () => null,
    internalPages,
    getInternalPageName: (url) =>
      Object.entries(internalPages).find(([, pageUrl]) => pageUrl === url)?.[0] || null,
    // Mirrors `page-urls.js#isNewTabPageUrl`: this window's new-tab page in
    // both the friendly `freedom://` form and the resolved internal-page one
    // (#312), for a normal window (`home`) and a private one (`private`).
    isNewTabPageUrl: (url) =>
      url === (options.homeUrl || HOME_URL) ||
      url === 'freedom://home' ||
      url === 'freedom://private' ||
      url === internalPages.home ||
      url === internalPages.private,
    // Mirrors `page-urls.js#isNewTabPageName`, the name-keyed form the
    // internal-page singleton rules consult.
    isNewTabPageName: (pageName) => pageName === 'home' || pageName === 'private',
    // Mirrors `page-urls.js#isHomePageUrl`: anchored to the home page's own
    // resolved URL, never an `/pages/home.html` suffix (#376).
    isHomePageUrl: (url) => {
      const base = options.homeUrl || HOME_URL;
      return (
        typeof url === 'string' &&
        (url === base || url.startsWith(`${base}?`) || url.startsWith(`${base}#`))
      );
    },
  }));

  const mod = await import('./tabs.js');

  return {
    mod,
    electronAPI,
    electronHandlers,
    createdWebviews,
    elements: {
      tabBar,
      tabBarHome,
      newTabBtn,
      webviewContainer,
      tabContextMenu,
      bzzWebview,
      addressInput,
      closeBtn: actions.close,
      closeOthersBtn: actions['close-others'],
      closeRightBtn: actions['close-right'],
      pinBtn: actions.pin,
    },
    windowHandlers,
    documentHandlers: document.handlers,
    debugMocks,
    menuMocks,
    bookmarksMocks,
    backdropMocks,
    pageContextMenuMocks,
    linkStatusMocks,
  };
};

const findTabElement = (tabBar, tabId) =>
  tabBar.children.find((child) => child.dataset.tabId === tabId) || null;

describe('tabs ui behavior', () => {
  test('viewer tabs create no guest or automation binding and survive tab-strip projection', async () => {
    const ctx = await loadTabsModule();
    await ctx.mod.initTabs();
    const page = ctx.mod.getActiveTab();
    const count = ctx.createdWebviews.length;
    const content = createElement('section');
    const onClose = jest.fn();
    const viewer = ctx.mod.createWorkspaceViewerTab({ key: 'changes', conversationId: 'one', title: 'Changes', content, onClose });
    expect(viewer.webview).toBeNull();
    expect(ctx.mod.getActiveWebview()).toBeNull();
    expect(ctx.createdWebviews).toHaveLength(count);
    expect(ctx.electronAPI.bindAutomationTab).not.toHaveBeenCalled();
    expect(ctx.mod.getOpenTabs().some((tab) => tab.id === viewer.id)).toBe(false);
    expect(ctx.mod.getTabPresentation().find((tab) => tab.id === viewer.id)).toMatchObject({ kind: 'workspace-viewer', conversationId: 'one', isActive: true, url: '' });
    const right = createElement('div');
    ctx.mod.setTabStripProjection({ container: right, tabIds: [page.id, viewer.id] });
    expect(ctx.mod.getActiveTab().id).toBe(viewer.id);
    expect(content.parentNode).toBe(ctx.elements.webviewContainer);
    ctx.mod.setTabStripProjection();
    expect(ctx.mod.getActiveTab().id).toBe(viewer.id);
    ctx.mod.switchTab(page.id);
    expect(content.classList.contains('hidden')).toBe(true);
    ctx.mod.switchTab(viewer.id);
    expect(content.classList.contains('hidden')).toBe(false);
    expect(page.webview.classList.contains('hidden')).toBe(true);
    ctx.mod.closeTab(viewer.id);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(content.parentNode).toBeNull();
    expect(ctx.mod.getActiveTab().id).toBe(page.id);
    ctx.mod.reopenLastClosedTab();
    expect(ctx.mod.getTabs()).toHaveLength(1);
  });

  test('viewer identity is conversation-specific and address-bar focus creates a page', async () => {
    const ctx = await loadTabsModule();
    await ctx.mod.initTabs();
    const args = { key: 'changes', conversationId: 'one', title: 'Changes', content: createElement('section') };
    const first = ctx.mod.createWorkspaceViewerTab(args);
    expect(ctx.mod.createWorkspaceViewerTab(args)).toBe(first);
    const second = ctx.mod.createWorkspaceViewerTab({ ...args, conversationId: 'two', content: createElement('section') });
    expect(second.id).not.toBe(first.id);
    ctx.electronHandlers.focusAddressBar();
    expect(ctx.mod.getActiveWebview()).not.toBeNull();
    expect(ctx.mod.getTabs()).toHaveLength(4);
    ctx.mod.switchTab(first.id);
    const shortcuts = await import('./shortcuts.js');
    shortcuts.configureShortcuts({ platform: 'linux', overrides: {} });
    ctx.windowHandlers.keydown({ ctrlKey: true, metaKey: false, key: 'l', preventDefault: jest.fn() });
    expect(ctx.mod.getActiveWebview()).not.toBeNull();
    expect(ctx.mod.getTabs()).toHaveLength(5);
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('initializes tabs and supports tab lifecycle helpers', async () => {
    const { mod, electronAPI, createdWebviews, elements, pageContextMenuMocks } =
      await loadTabsModule();
    const onWebviewEvent = jest.fn();

    mod.setWebviewEventHandler(onWebviewEvent);
    await mod.initTabs();

    expect(electronAPI.getWebviewPreloadPath).toHaveBeenCalled();
    expect(createdWebviews[0].getAttribute('preload')).toBe('file:///tmp/webview-preload.js');
    expect(pageContextMenuMocks.setupWebviewContextMenu).toHaveBeenCalledWith(createdWebviews[0]);
    expect(mod.getTabs()).toHaveLength(1);
    expect(mod.getActiveTab().url).toBe(HOME_URL);

    const initialTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    const thirdTab = mod.createTab('https://third.example');

    mod.setTabLoading(true, secondTab.id);
    expect(mod.getTabs().find((tab) => tab.id === secondTab.id).isLoading).toBe(true);

    mod.switchTab(secondTab.id);
    expect(mod.getActiveTab()).toBe(secondTab);
    expect(mod.getActiveWebview()).toBe(secondTab.webview);
    expect(mod.getActiveTabState()).toBe(secondTab.navigationState);

    mod.updateActiveTabTitle('Updated Title');
    expect(mod.getActiveTab().title).toBe('Updated Title');
    expect(electronAPI.setWindowTitle).toHaveBeenCalledWith('New Tab');
    expect(onWebviewEvent).toHaveBeenCalledWith(
      'tab-switched',
      expect.objectContaining({ tabId: secondTab.id, isNewTab: false })
    );

    mod.setAgentControlledTab(secondTab.id);
    const controlledTabElement = findTabElement(elements.tabBar, secondTab.id);
    expect(controlledTabElement.classList.contains('agent-controlled')).toBe(true);
    expect(controlledTabElement.querySelector('.tab-agent-badge').textContent).toBe('Agent');
    mod.switchTab(initialTab.id);
    expect(controlledTabElement.classList.contains('agent-controlled')).toBe(true);
    mod.setAgentControlledTab(null);
    expect(controlledTabElement.classList.contains('agent-controlled')).toBe(false);

    const claimAgentTab = jest.fn();
    const custodyListener = jest.fn();
    mod.setAgentTabClaimHandler(claimAgentTab);
    mod.subscribeAgentTabCustody(custodyListener);
    mod.setAgentTabCustody([
      {
        rendererTabId: secondTab.id,
        provenance: 'agent',
        custody: 'agent',
        conversationId: 'conversation_test',
      },
    ]);
    expect(mod.isTabAgentOwned(secondTab.id)).toBe(true);
    expect(controlledTabElement.classList.contains('agent-owned')).toBe(true);
    controlledTabElement
      .querySelector('.tab-agent-badge')
      .dispatch('click', { stopPropagation: jest.fn() });
    expect(claimAgentTab).toHaveBeenCalledWith(secondTab.id);
    expect(custodyListener).toHaveBeenLastCalledWith([
      expect.objectContaining({ rendererTabId: secondTab.id, custody: 'agent' }),
    ]);
    mod.setAgentTabCustody([]);
    expect(mod.isTabAgentOwned(secondTab.id)).toBe(false);
    expect(controlledTabElement.classList.contains('agent-owned')).toBe(false);
    mod.switchTab(secondTab.id);

    mod.moveTab('left');
    expect(mod.getTabs().map((tab) => tab.id)).toEqual([secondTab.id, initialTab.id, thirdTab.id]);

    mod.switchToNextTab();
    expect(mod.getActiveTab().id).toBe(initialTab.id);

    mod.switchToPrevTab();
    expect(mod.getActiveTab().id).toBe(secondTab.id);

    expect(mod.getOpenTabs()).toEqual([
      {
        id: secondTab.id,
        url: secondTab.url,
        title: secondTab.title,
        favicon: '',
        isLoading: true,
        isActive: true,
      },
      {
        id: initialTab.id,
        url: initialTab.url,
        title: initialTab.title,
        favicon: '',
        isLoading: false,
        isActive: false,
      },
      {
        id: thirdTab.id,
        url: thirdTab.url,
        title: thirdTab.title,
        favicon: '',
        isLoading: false,
        isActive: false,
      },
    ]);
  });

  test('projects the canonical tab strip into Agent-first and restores it', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();
    const initialTab = mod.getActiveTab();
    const taskTab = mod.createTab('https://task.example');
    const workspaceStripHost = createElement('div');

    mod.setTabStripProjection({
      container: workspaceStripHost,
      tabIds: [taskTab.id],
    });

    expect(workspaceStripHost.children).toContain(elements.tabBar);
    expect(findTabElement(elements.tabBar, initialTab.id).hidden).toBe(true);
    expect(findTabElement(elements.tabBar, taskTab.id).hidden).toBe(false);

    mod.setTabStripProjection();

    expect(elements.tabBarHome.children[0]).toBe(elements.tabBar);
    expect(findTabElement(elements.tabBar, initialTab.id).hidden).toBe(false);
    expect(findTabElement(elements.tabBar, taskTab.id).hidden).toBe(false);
  });

  test('activates a new automation page only after its task projection arrives', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const first = mod.getActiveTab();
    const host = createElement('div');
    mod.setTabStripProjection({ container: host, tabIds: [first.id] });
    const pending = mod.createTab('https://task.example/new', {
      background: true, deferUntilProjected: true,
    });
    const otherPending = mod.createTab('https://task.example/parallel', {
      background: true, deferUntilProjected: true,
    });
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.switchTab(pending.id, { focus: false });
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.setTabStripProjection({ container: host, tabIds: [first.id, pending.id] });
    expect(mod.getActiveTab().id).toBe(pending.id);
    mod.setTabStripProjection({ container: host, tabIds: [first.id, pending.id, otherPending.id] });
    expect(mod.getActiveTab().id).toBe(pending.id);
  });

  test('a pending page another conversation owns is released instead of waiting forever', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const first = mod.getActiveTab();
    const host = createElement('div');
    mod.setTabStripProjection({ container: host, tabIds: [first.id] });
    const foreign = mod.createTab('https://other.example/focused', {
      background: true, deferUntilProjected: true,
    });
    const quiet = mod.createTab('https://other.example/quiet', {
      background: true, deferUntilProjected: true,
    });
    mod.switchTab(foreign.id, { focus: false });
    expect(mod.getActiveTab().id).toBe(first.id);
    // An unchanged projection must not swallow the release.
    mod.setTabStripProjection({ container: host, tabIds: [first.id] });
    mod.releasePendingProjectedTabs([foreign.id, quiet.id]);
    expect(mod.getActiveTab().id).toBe(foreign.id);
    // The other released page only stops waiting: a later automation focus
    // activates it directly rather than deferring again.
    mod.switchTab(first.id);
    mod.switchTab(quiet.id, { focus: false });
    expect(mod.getActiveTab().id).toBe(quiet.id);
  });

  test('releasing a page already in the strip, or one never pending, changes nothing', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const first = mod.getActiveTab();
    const plain = mod.createTab('https://plain.example', { background: true });
    const host = createElement('div');
    mod.setTabStripProjection({ container: host, tabIds: [first.id, plain.id] });
    const pending = mod.createTab('https://task.example/new', { background: true, deferUntilProjected: true });
    mod.releasePendingProjectedTabs([plain.id, 'nope', null]);
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.setTabStripProjection({ container: host, tabIds: [first.id, plain.id, pending.id] });
    mod.releasePendingProjectedTabs([pending.id]);
    expect(mod.getActiveTab().id).toBe(pending.id);
  });

  test('leaving full view honours a focus still waiting for its projection', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const first = mod.getActiveTab();
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [first.id] });
    const pending = mod.createTab('https://task.example/new', { background: true, deferUntilProjected: true });
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.setTabStripProjection();
    expect(mod.getActiveTab().id).toBe(pending.id);
  });

  test('leaving an empty task restores a user page, never a viewer or an Agent-held tab', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const initial = mod.getActiveTab();
    // tabs[0] is a read-only viewer, the next an Agent-held page.
    const viewer = mod.createWorkspaceViewerTab({
      key: 'changes', conversationId: 'one', title: 'Changes', content: createElement('section'),
    });
    const held = mod.createTab('https://held.example', { background: true });
    const user = mod.createTab('https://user.example', { background: true });
    const task = mod.createTab('https://task.example', { background: true });
    const order = [viewer, held, user, task, initial].map((tab) => mod.getTabs().find((t) => t.id === tab.id));
    mod.getTabs().splice(0, mod.getTabs().length, ...order);
    mod.setAgentTabCustody([{ rendererTabId: held.id, provenance: 'agent', custody: 'agent' }]);
    mod.switchTab(task.id);
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [task.id] });
    // The page the user left for full view is gone too.
    mod.closeTab(initial.id);
    mod.closeTab(task.id);
    expect(mod.getActiveTab()).toBeNull();
    mod.setTabStripProjection();
    expect(mod.getActiveTab().id).toBe(user.id);
  });

  test('leaving an empty task opens a new page when only viewers and Agent-held tabs remain', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const initial = mod.getActiveTab();
    mod.createWorkspaceViewerTab({
      key: 'changes', conversationId: 'one', title: 'Changes', content: createElement('section'),
    });
    const held = mod.createTab('https://held.example', { background: true });
    const task = mod.createTab('https://task.example', { background: true });
    mod.setAgentTabCustody([{ rendererTabId: held.id, provenance: 'agent', custody: 'agent' }]);
    mod.switchTab(task.id);
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [task.id] });
    mod.closeTab(initial.id);
    mod.closeTab(task.id);
    const before = mod.getTabs().length;
    mod.setTabStripProjection();
    expect(mod.getTabs()).toHaveLength(before + 1);
    const active = mod.getActiveTab();
    expect(active.kind).not.toBe('workspace-viewer');
    expect(active.id).not.toBe(held.id);
  });

  test('a later selection wins over a pending creation, including reselecting the active tab', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const first = mod.getActiveTab();
    const second = mod.createTab('https://task.example/selected');
    const host = createElement('div');
    let ids = [first.id, second.id];
    mod.setTabStripProjection({ container: host, tabIds: ids });
    for (const selected of [first, first, second]) {
      const pending = mod.createTab('https://task.example/pending', { background: true, deferUntilProjected: true });
      mod.switchTab(selected.id);
      ids = [...ids, pending.id];
      mod.setTabStripProjection({ container: host, tabIds: ids });
      expect(mod.getActiveTab().id).toBe(selected.id);
    }
  });

  test('closing projected pages never activates a hidden browser tab or closes an empty task', async () => {
    const { mod, electronAPI } = await loadTabsModule();
    await mod.initTabs();
    const foreign = mod.getActiveTab();
    const first = mod.createTab('https://task.example/a');
    const second = mod.createTab('https://task.example/b');
    mod.createTab('https://unrelated.example', { background: true });
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [first.id, second.id] });
    const focus = jest.spyOn(first.webview, 'focus');
    mod.closeTab(second.id);
    expect(mod.getActiveTab().id).toBe(first.id);
    expect(focus).toHaveBeenCalled();
    mod.closeTab(first.id);
    expect(mod.getActiveTab()).toBeNull();
    expect(electronAPI.closeWindow).not.toHaveBeenCalled();
    expect(electronAPI.updateTabMenuState).toHaveBeenLastCalledWith(expect.objectContaining({ tabCount: 0, canReload: false }));
    mod.setTabStripProjection();
    expect(mod.getActiveTab().id).toBe(foreign.id);
  });

  test('automation close preserves composer focus and browser restoration prefers the prior page', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();
    const previous = mod.createTab('https://previous.example');
    const first = mod.createTab('https://task.example/a', { background: true });
    const task = mod.createTab('https://task.example/b', { background: true });
    const host = createElement('div');
    mod.setTabStripProjection({ container: host, tabIds: [first.id, task.id] });
    mod.switchTab(task.id);
    const focus = jest.spyOn(first.webview, 'focus');
    focus.mockClear();
    mod.closeTab(task.id, { focus: false });
    expect(focus).not.toHaveBeenCalled();
    mod.closeTab(first.id, { focus: false });
    mod.setTabStripProjection();
    expect(mod.getActiveTab().id).toBe(previous.id);
  });

  test('keyboard selection and bulk-close commands stay inside the projected strip', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();
    const foreign = [mod.getActiveTab()];
    const first = mod.createTab('https://task.example/a');
    foreign.push(mod.createTab('https://foreign.example/middle'));
    const second = mod.createTab('https://task.example/b');
    foreign.push(mod.createTab('https://foreign.example/last'));
    mod.switchTab(second.id);
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [first.id, second.id] });
    mod.switchToNextTab();
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.switchToPrevTab();
    expect(mod.getActiveTab().id).toBe(second.id);
    mod.selectTabAtPosition(1);
    expect(mod.getActiveTab().id).toBe(first.id);
    mod.selectTabAtPosition('last');
    expect(mod.getActiveTab().id).toBe(second.id);
    mod.moveTab('left');
    expect(mod.getTabs().map(tab => tab.id)).toEqual([foreign[0].id, second.id, foreign[1].id, first.id, foreign[2].id]);
    mod.moveTab('right');
    expect(mod.getTabs().map(tab => tab.id)).toEqual([foreign[0].id, first.id, foreign[1].id, second.id, foreign[2].id]);
    const firstEl = findTabElement(elements.tabBar, first.id);
    const openMenu = () => firstEl.dispatch('contextmenu', {
      preventDefault: jest.fn(), stopPropagation: jest.fn(), clientX: 20, clientY: 20,
    });
    openMenu();
    elements.tabContextMenu.dispatch('click', { target: elements.closeRightBtn });
    expect(mod.getTabs().map(tab => tab.id)).toEqual([foreign[0].id, first.id, foreign[1].id, foreign[2].id]);
    openMenu();
    expect(elements.closeRightBtn.disabled).toBe(true);
    expect(elements.closeOthersBtn.disabled).toBe(true);
    const another = mod.createTab('https://task.example/another', { background: true });
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [first.id, another.id] });
    openMenu();
    elements.tabContextMenu.dispatch('click', { target: elements.closeOthersBtn });
    expect(mod.getTabs().map(tab => tab.id)).toEqual([foreign[0].id, first.id, foreign[1].id, foreign[2].id]);
  });

  test('leaving an empty task creates a browser page when its last real tab was closed', async () => {
    const { mod, electronAPI } = await loadTabsModule();
    await mod.initTabs();
    const only = mod.getActiveTab();
    mod.setTabStripProjection({ container: createElement('div'), tabIds: [only.id] });
    mod.closeTab(only.id);
    const provider = await import('./dapp-provider.js');
    expect(provider.getActiveWebview()).toBeNull();
    expect(mod.getTabs()).toHaveLength(0);
    expect(electronAPI.closeWindow).not.toHaveBeenCalled();
    mod.setTabStripProjection();
    expect(mod.getTabs()).toHaveLength(1);
    expect(mod.getActiveTab()).not.toBeNull();
  });

  test('projected overflow follows the host scroller and detaches on return to the browser', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();
    const host = createElement('div');
    host.scrollWidth = 1200;
    host.clientWidth = 400;
    host.scrollLeft = 0;
    mod.setTabStripProjection({ container: host, tabIds: [mod.getActiveTab().id] });
    expect(host.classList.contains('overflow-end')).toBe(true);
    expect(elements.tabBar.classList.contains('overflow-end')).toBe(false);
    host.scrollLeft = 800;
    host.dispatch('scroll');
    expect(host.classList.contains('overflow-start')).toBe(true);
    expect(host.classList.contains('overflow-end')).toBe(false);
    mod.setTabStripProjection();
    expect(host.classList.contains('overflow-start')).toBe(false);
  });

  test('createTab loads file:// homeUrl directly without going through onLoadTarget', async () => {
    // Regression: a previous fix replaced "anything not http(s) loads
    // homeUrl, then onLoadTarget(url) overrides ~50 ms later" with
    // "anything not http(s) loads about:blank, then onLoadTarget(url)".
    // That broke production new-tab + new-window paths because the real
    // homeUrl is a `file:///app/pages/home.html` URL, and `loadTarget`
    // only routes view-source/ethereum/freedom/ENS/IPFS/IPNS/rad/bzz/http
    // — `file://` falls through to "Ignoring empty input or invalid URL"
    // and the tab stays on about:blank forever. The fix is an explicit
    // allowlist of *direct-load-safe* URLs (homeUrl + http(s) +
    // about:blank); everything else (dweb schemes AND hostile schemes)
    // parks on about:blank and is dispatched to loadTarget, which routes
    // what it can and silently drops the rest.
    const productionHomeUrl = 'file:///app/pages/home.html';
    const { mod, createdWebviews } = await loadTabsModule({ homeUrl: productionHomeUrl });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);

    jest.useFakeTimers();
    try {
      await mod.initTabs();
      // initTabs creates the first tab via createTab(homeUrl). The webview
      // must point at homeUrl directly, not at about:blank.
      expect(createdWebviews[0].getAttribute('src')).toBe(productionHomeUrl);

      // Likewise for an explicit createTab(homeUrl) (new-tab button path).
      mod.createTab(productionHomeUrl);
      expect(createdWebviews[1].getAttribute('src')).toBe(productionHomeUrl);

      // No deferred onLoadTarget dispatch for direct URLs.
      jest.runAllTimers();
      expect(onLoadTarget).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('createTab loads only well-formed isolated preview URLs directly', async () => {
    const { mod, createdWebviews } = await loadTabsModule({
      homeUrl: 'file:///app/pages/home.html',
    });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    const previewUrl = `freedom-preview://${'a'.repeat(40)}/index.html`;

    jest.useFakeTimers();
    try {
      await mod.initTabs();
      mod.createTab(previewUrl);
      expect(createdWebviews.at(-1).getAttribute('src')).toBe(previewUrl);
      jest.runAllTimers();
      expect(onLoadTarget).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('createTab never loads hostile schemes directly into the webview', async () => {
    // Security regression: after tightening the indirect-protocol
    // allowlist to fix the GUEST_VIEW_MANAGER_CALL noise, the inverse
    // (everything-not-in-the-allowlist loads directly) made arbitrary
    // `file:///etc/passwd`, `data:`, `javascript:`, etc. URLs into
    // direct webview navigations. That path is reachable from main-
    // process IPC (`tab:new-with-url` via `setWindowOpenHandler`) and
    // any caller of `createTab(url)`. The fix flips the rule: only
    // direct-load known-safe URLs (!url, http(s), about:blank,
    // homeUrl); park everything else on about:blank and dispatch
    // through loadTarget, which silently drops what it can't route.
    const productionHomeUrl = 'file:///app/pages/home.html';
    const { mod, createdWebviews } = await loadTabsModule({
      homeUrl: productionHomeUrl,
    });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);

    jest.useFakeTimers();
    try {
      await mod.initTabs();
      const hostileTargets = [
        'file:///etc/passwd',
        'file:///app/pages/settings.html',
        'data:text/html,<script>alert(1)</script>',
        'javascript:alert(1)',
        'blob:https://example.com/abc',
        'chrome://settings',
      ];
      const baseCount = createdWebviews.length;
      for (const url of hostileTargets) {
        mod.createTab(url);
      }
      for (let i = 0; i < hostileTargets.length; i++) {
        const src = createdWebviews[baseCount + i].getAttribute('src');
        expect(src).toBe('about:blank');
        expect(src).not.toBe(hostileTargets[i]);
      }
      jest.runAllTimers();
      expect(onLoadTarget.mock.calls.map((call) => call[0])).toEqual(hostileTargets);
    } finally {
      jest.useRealTimers();
    }
  });

  test('createTab defers dweb URLs through onLoadTarget with about:blank placeholder', async () => {
    // Counterpart to the file:// regression above: dweb / freedom /
    // wallet schemes (`bzz:`, `ipfs:`, `ipns:`, `ens:`, `rad:`,
    // `freedom:`, `ethereum:`, `view-source:`) MUST sit on about:blank
    // and let loadTarget take over after a microtask, because pointing
    // the webview at homeUrl synchronously and then calling loadURL
    // triggers `net::ERR_ABORTED` and Electron logs the rejected
    // GUEST_VIEW_MANAGER_CALL promise once per tab.
    const { mod, createdWebviews } = await loadTabsModule({
      homeUrl: 'file:///app/pages/home.html',
    });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);

    jest.useFakeTimers();
    try {
      await mod.initTabs();
      const targets = [
        'bzz://meinhard.eth',
        'ipfs://vitalik.eth',
        'ipns://docs.ipfs.tech',
        'ens://swarm.eth',
        'rad:z2u2CP3ZJzB7ZqE8jHrau19yjcfCQ',
        'freedom://settings',
        'ethereum:0xabc',
        'view-source:bzz://meinhard.eth',
      ];
      const baseCount = createdWebviews.length;
      for (const url of targets) {
        mod.createTab(url);
      }
      for (let i = 0; i < targets.length; i++) {
        expect(createdWebviews[baseCount + i].getAttribute('src')).toBe('about:blank');
      }
      jest.runAllTimers();
      expect(onLoadTarget.mock.calls.map((call) => call[0])).toEqual(targets);
    } finally {
      jest.useRealTimers();
    }
  });

  test('updates favicons and manages devtools state', async () => {
    const { mod, electronAPI, debugMocks } = await loadTabsModule();

    await mod.initTabs();
    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');

    await mod.updateTabFavicon(firstTab.id, '');
    expect(firstTab.favicon).toBeNull();

    await mod.updateTabFavicon(firstTab.id, 'freedom://history');
    expect(firstTab.favicon).toBeNull();

    await mod.updateTabFavicon(firstTab.id, 'https://favicon.example');
    expect(firstTab.favicon).toBe('data:image/png;base64,favicon');
    expect(electronAPI.getCachedFavicon).toHaveBeenCalledWith('https://favicon.example');

    electronAPI.getCachedFavicon.mockRejectedValueOnce(new Error('cache miss'));
    await mod.updateTabFavicon(firstTab.id, 'https://error.example');
    expect(debugMocks.pushDebug).toHaveBeenCalledWith(
      '[Tabs] Favicon cache lookup failed: cache miss'
    );

    mod.switchTab(firstTab.id);
    mod.toggleDevTools();
    mod.toggleDevTools();

    expect(firstTab.webview.openDevTools).toHaveBeenCalled();
    expect(firstTab.webview.closeDevTools).toHaveBeenCalled();
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('DevTools opened');
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('DevTools closed');

    firstTab.webview._devToolsOpen = true;
    mod.closeDevTools();
    expect(firstTab.webview.closeDevTools).toHaveBeenCalledTimes(2);

    secondTab.webview._devToolsOpen = true;
    secondTab.webview.closeDevTools.mockImplementationOnce(() => {
      throw new Error('close failed');
    });
    mod.closeAllDevTools();

    expect(secondTab.webview.closeDevTools).toHaveBeenCalled();
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('[Tabs] closeDevTools failed: close failed');
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('All DevTools closed');
  });

  test('updates tab state from webview events', async () => {
    const { mod, electronAPI, debugMocks } = await loadTabsModule();
    const onWebviewEvent = jest.fn();

    mod.setWebviewEventHandler(onWebviewEvent);
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const { webview } = activeTab;

    webview.getURL.mockReturnValue('https://loaded.example');
    webview.dispatch('did-start-loading');
    expect(activeTab.isLoading).toBe(true);

    webview.dispatch('did-stop-loading');
    expect(activeTab.isLoading).toBe(false);
    expect(activeTab.url).toBe('https://loaded.example');
    expect(onWebviewEvent).toHaveBeenCalledWith(
      'did-stop-loading',
      expect.objectContaining({ tabId: activeTab.id, url: 'https://loaded.example' })
    );

    webview.dispatch('did-fail-load', { errorCode: -1 });
    webview.dispatch('did-navigate-in-page', { url: 'https://loaded.example#hash' });
    webview.dispatch('dom-ready');
    expect(electronAPI.bindAutomationTab).toHaveBeenCalledWith(
      activeTab.id,
      webview.getWebContentsId()
    );

    activeTab.favicon = 'data:favicon';
    activeTab.title = 'Old Title';
    webview.getURL.mockReturnValue('view-source:https://loaded.example');
    webview.dispatch('did-navigate', { url: 'https://loaded.example' });
    expect(activeTab.isViewingSource).toBe(true);
    expect(activeTab.favicon).toBeNull();

    webview.getURL.mockReturnValue(HOME_URL);
    webview.dispatch('did-navigate', { url: HOME_URL });
    expect(activeTab.title).toBe('New Tab');
    expect(electronAPI.setWindowTitle).toHaveBeenCalledWith('');

    activeTab.title = 'Still New Tab';
    webview.dispatch('page-title-updated', { title: 'Ignored Home Title' });
    expect(activeTab.title).toBe('New Tab');

    activeTab.isViewingSource = true;
    activeTab.title = 'view-source:https://loaded.example';
    webview.getURL.mockReturnValue('view-source:https://loaded.example');
    webview.dispatch('page-title-updated', { title: 'Source Title' });
    expect(activeTab.title).toBe('view-source:https://loaded.example');

    activeTab.isViewingSource = false;
    webview.getURL.mockReturnValue('https://loaded.example');
    webview.dispatch('page-title-updated', { title: 'Loaded Title' });
    expect(activeTab.title).toBe('Loaded Title');
    expect(electronAPI.setWindowTitle).toHaveBeenCalledWith('Loaded Title');

    webview.dispatch('console-message', {
      level: 2,
      message: 'hello',
      sourceId: 'index.js',
      line: 12,
    });
    webview.dispatch('certificate-error', { certificate: 'bad-cert' });
    expect(activeTab.hasCertError).toBe(true);
    expect(onWebviewEvent).toHaveBeenCalledWith(
      'certificate-error',
      expect.objectContaining({ tabId: activeTab.id, event: { certificate: 'bad-cert' } })
    );
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('Console level-2: hello (index.js:12)');
  });

  test('keeps spinner on through preventDefault-triggered abort after a custom-protocol click', async () => {
    // Regression: when the main process intercepts a `bzz://`/`ens://`
    // (etc.) link click via `will-navigate`+preventDefault and forwards
    // the URL through `navigate-to-url`, Chromium fires a phantom
    // `did-fail-load -3` + `did-stop-loading` pair on the source webview
    // for the cancelled navigation. Without suppression those events
    // clear `tab.isLoading`, so the user sees no spinner during the
    // (often slow) ENS lookup that follows the click. The IPC handler
    // and per-tab handlers cooperate to swallow exactly that one abort
    // — including suppressing the active-tab onWebviewEvent forwarding,
    // since the navigation-side handler unconditionally calls
    // `setLoading(false)` and would otherwise undo the spinner state.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      const onLoadTarget = jest.fn();
      const onWebviewEvent = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      mod.setWebviewEventHandler(onWebviewEvent);
      await mod.initTabs();

      const activeTab = mod.getActiveTab();
      const { webview } = activeTab;

      electronHandlers.navigateToUrl('bzz://meinhard.eth', mod.getActiveTab().webview.getWebContentsId());
      // Flagged page-initiated: a scripted/link navigation the main process
      // bounced back here must not discard an address-bar edit (#305).
      expect(onLoadTarget).toHaveBeenCalledWith('bzz://meinhard.eth', null, mod.getActiveTab().webview, {
        pageInitiated: true,
      });
      // Simulate the `loadTarget` dispatch flipping the spinner on (the
      // ENS branch in navigation.js does this synchronously).
      activeTab.isLoading = true;
      onWebviewEvent.mockClear();

      webview.dispatch('did-fail-load', {
        errorCode: -3,
        errorDescription: 'ERR_ABORTED',
        validatedURL: 'bzz://meinhard.eth',
      });
      webview.dispatch('did-stop-loading');

      expect(activeTab.isLoading).toBe(true);
      // Phantom abort must NOT reach the navigation-side handler,
      // otherwise its unconditional `setLoading(false)` would undo the
      // spinner regardless of the tab-level suppression.
      expect(onWebviewEvent).not.toHaveBeenCalledWith('did-fail-load', expect.anything());
      expect(onWebviewEvent).not.toHaveBeenCalledWith('did-stop-loading', expect.anything());
    } finally {
      jest.useRealTimers();
    }
  });

  test('ignores sub-frame did-fail-load (third-party iframe / pixel failure)', async () => {
    // Regression: Chromium fires `did-fail-load` for ANY frame, including
    // hidden third-party iframes (WalletConnect verify attestation) and
    // ad-tech cookie-sync pixels. Without an `isMainFrame` gate, those
    // failures clear the main-frame loading state and (via the
    // navigation-side handler) replace the entire page with `error.html`
    // — hijacking the user's perfectly-loaded top-level page on top of
    // an unrelated sub-resource error.
    const { mod } = await loadTabsModule();
    const onWebviewEvent = jest.fn();
    mod.setWebviewEventHandler(onWebviewEvent);
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const { webview } = activeTab;
    activeTab.isLoading = true;

    webview.dispatch('did-fail-load', {
      errorCode: -310,
      errorDescription: 'ERR_BLOCKED_BY_RESPONSE',
      validatedURL: 'https://verify.walletconnect.com/attestation/abc',
      isMainFrame: false,
    });

    expect(activeTab.isLoading).toBe(true);
    expect(onWebviewEvent).not.toHaveBeenCalledWith('did-fail-load', expect.anything());
  });

  test('manual stop-button abort still clears the spinner', async () => {
    // Counter-regression: the suppression above must not swallow
    // legitimate aborts (e.g. user hitting the stop button), which also
    // arrive as `did-fail-load -3` + `did-stop-loading`. Distinguished
    // by `tab.pendingAbortUrl` being unset when no will-navigate
    // intercept is in flight.
    const { mod } = await loadTabsModule();
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const { webview } = activeTab;

    activeTab.isLoading = true;

    webview.dispatch('did-fail-load', {
      errorCode: -3,
      errorDescription: 'ERR_ABORTED',
      validatedURL: 'https://stopped.example',
    });
    webview.dispatch('did-stop-loading');

    expect(activeTab.isLoading).toBe(false);
  });

  test('an unrelated abort during the suppression window is not swallowed', async () => {
    // The suppression must compare the aborted URL to `pendingAbortUrl`,
    // not just check that the flag is set. Otherwise a Stop-button click
    // (or any other abort source) during the 1500 ms window after a
    // custom-protocol click would be silently consumed and the spinner
    // would only clear when the safety-net timer fires.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      const onLoadTarget = jest.fn();
      const onWebviewEvent = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      mod.setWebviewEventHandler(onWebviewEvent);
      await mod.initTabs();

      const activeTab = mod.getActiveTab();
      const { webview } = activeTab;

      electronHandlers.navigateToUrl('bzz://meinhard.eth', mod.getActiveTab().webview.getWebContentsId());
      activeTab.isLoading = true;
      onWebviewEvent.mockClear();

      webview.dispatch('did-fail-load', {
        errorCode: -3,
        errorDescription: 'ERR_ABORTED',
        validatedURL: 'https://other.example',
      });

      expect(activeTab.isLoading).toBe(false);
      expect(activeTab.pendingAbortUrl).toBe('bzz://meinhard.eth');
      expect(onWebviewEvent).toHaveBeenCalledWith(
        'did-fail-load',
        expect.objectContaining({ tabId: activeTab.id })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("a background tab's page navigation loads in that tab, not the active one (#969)", async () => {
    // The Swarm error page's auto-retry (or any page's scripted `location`
    // change to a custom scheme) can fire while its tab is in the background.
    // The main process names the guest that started it; the address must
    // load there, and the phantom-stop handling is armed there too.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      const onLoadTarget = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      await mod.initTabs();

      const foreground = mod.getActiveTab();
      const background = mod.createTab('https://example.test');
      mod.switchTab(foreground.id);
      expect(mod.getActiveTab().id).toBe(foreground.id);

      electronHandlers.navigateToUrl('bzz://cafe', background.webview.getWebContentsId());

      expect(onLoadTarget).toHaveBeenCalledTimes(1);
      expect(onLoadTarget).toHaveBeenCalledWith('bzz://cafe', null, background.webview, {
        pageInitiated: true,
      });
      expect(background.pendingAbortUrl).toBe('bzz://cafe');
      expect(background.suppressNextStop).toBe(true);
      expect(foreground.pendingAbortUrl).toBeFalsy();
      expect(foreground.suppressNextStop).toBeFalsy();
      expect(mod.getActiveTab().id).toBe(foreground.id);
    } finally {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });

  test('a page navigation from a tab that is gone, or naming none, is dropped (#969)', async () => {
    const { mod, electronHandlers } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();

    const closing = mod.createTab('https://example.test');
    const closingId = closing.webview.getWebContentsId();
    mod.closeTab(closing.id);

    electronHandlers.navigateToUrl('bzz://cafe', closingId);
    electronHandlers.navigateToUrl('bzz://cafe');

    expect(onLoadTarget).not.toHaveBeenCalled();
    expect(mod.getActiveTab().pendingAbortUrl).toBeFalsy();
  });

  // #1622: Electron fires no `destroyed` for a removed <webview>, so the
  // dApp/Swarm/Radicle providers would never drop the closed tab's requests
  // or withdraw its open prompt.
  test('closing a tab tells its webview listeners it is destroyed, before removing it', async () => {
    const { mod } = await loadTabsModule();
    mod.setLoadTargetHandler(jest.fn());
    await mod.initTabs();
    const tab = mod.createTab('https://example.test');
    const seen = [];
    tab.webview.addEventListener('destroyed', () => seen.push(Boolean(tab.webview.parentNode)));

    mod.closeTab(tab.id);

    expect(seen).toEqual([true]);
  });

  test('closing a tab during the phantom-abort window cancels the safety timer', async () => {
    // The 1500 ms self-clearing timer set by `navigateToUrl` must be
    // cleared when the tab is closed before the timer fires — otherwise
    // it pins the (detached) tab object until the timer expires and
    // writes to a dead tab.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      mod.setLoadTargetHandler(jest.fn());
      await mod.initTabs();

      const newTab = mod.createTab('https://example.test');
      const tabId = newTab.id;
      mod.switchTab(tabId);

      electronHandlers.navigateToUrl('bzz://meinhard.eth', mod.getActiveTab().webview.getWebContentsId());
      const tabBeforeClose = mod.getTabs().find((t) => t.id === tabId);
      expect(tabBeforeClose.pendingAbortTimer).toBeDefined();
      expect(tabBeforeClose.pendingAbortTimer).not.toBeNull();
      // The proactive suppress-next-stop safety timer must also exist so
      // closeTab gets a chance to cancel it (asserted below).
      expect(tabBeforeClose.suppressNextStopTimer).toBeDefined();
      expect(tabBeforeClose.suppressNextStopTimer).not.toBeNull();

      mod.closeTab(tabId);
      // closeTab must clear both phantom-abort timers on the detached tab
      // so a later fire can't write to it. We don't assert on the global
      // timer count because the test bootstrap wires up unrelated debug /
      // probe timers that are out of scope here.
      expect(tabBeforeClose.pendingAbortTimer).toBeNull();
      expect(tabBeforeClose.suppressNextStopTimer).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test('keeps spinner on when phantom abort fires before navigate-to-url IPC arrives', async () => {
    // Race regression: the webview's phantom `did-fail-load -3` +
    // `did-stop-loading` pair travels via the <webview> DOM-event path,
    // while `navigate-to-url` travels via the parent BrowserWindow's
    // ipcRenderer channel. Their relative arrival order in the renderer
    // is non-deterministic. When the phantom did-fail-load fires before
    // the IPC handler runs, `pendingAbortUrl` is still null, so the
    // did-fail-load suppression check falls through and the paired
    // did-stop-loading also misses suppression — clearing the spinner
    // *after* `loadTarget` (driven by the late IPC) flipped it on for
    // the slow ENS resolution.
    //
    // The fix: the IPC handler proactively arms `suppressNextStop` (with
    // a short safety timer) so a phantom did-stop-loading arriving after
    // the IPC still gets swallowed.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      const onLoadTarget = jest.fn();
      const onWebviewEvent = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      mod.setWebviewEventHandler(onWebviewEvent);
      await mod.initTabs();

      const activeTab = mod.getActiveTab();
      const { webview } = activeTab;

      // Step 1: webview reports the click as a real load start.
      webview.dispatch('did-start-loading');

      // Step 2: phantom did-fail-load arrives BEFORE the IPC handler.
      // pendingAbortUrl is null so suppression must miss and the
      // navigation-side handler is correctly notified (it'll clear
      // isLoading via setLoading(false), matching pre-fix behavior).
      webview.dispatch('did-fail-load', {
        errorCode: -3,
        errorDescription: 'ERR_ABORTED',
        validatedURL: 'bzz://meinhard.eth',
      });
      expect(activeTab.isLoading).toBe(false);

      // Step 3: navigate-to-url IPC arrives. The handler arms both
      // pendingAbortUrl (in case did-fail-load follows) AND
      // suppressNextStop (in case the paired did-stop-loading is still
      // in flight, which is exactly what's about to happen here).
      electronHandlers.navigateToUrl('bzz://meinhard.eth', mod.getActiveTab().webview.getWebContentsId());
      // Flagged page-initiated: a scripted/link navigation the main process
      // bounced back here must not discard an address-bar edit (#305).
      expect(onLoadTarget).toHaveBeenCalledWith('bzz://meinhard.eth', null, mod.getActiveTab().webview, {
        pageInitiated: true,
      });
      expect(activeTab.suppressNextStop).toBe(true);
      expect(activeTab.suppressNextStopTimer).not.toBeNull();

      // Step 4: simulate `loadTarget` flipping the spinner on synchronously
      // (the ENS branch in navigation.js does this).
      activeTab.isLoading = true;
      onWebviewEvent.mockClear();

      // Step 5: phantom did-stop-loading lands. With the proactive
      // suppression in place it gets swallowed and the spinner stays on
      // through the slow ENS resolution that follows.
      webview.dispatch('did-stop-loading');
      expect(activeTab.isLoading).toBe(true);
      expect(activeTab.suppressNextStop).toBe(false);
      expect(activeTab.suppressNextStopTimer).toBeNull();
      expect(onWebviewEvent).not.toHaveBeenCalledWith('did-stop-loading', expect.anything());

      // Counter-check: after the safety timer would have fired, a real
      // did-stop-loading from the post-resolution content load is NOT
      // swallowed. (suppressNextStop was already consumed above; this
      // verifies the per-tab state is back to baseline.)
      jest.advanceTimersByTime(500);
      activeTab.isLoading = true;
      webview.dispatch('did-stop-loading');
      expect(activeTab.isLoading).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('safety timer clears suppressNextStop if no phantom did-stop-loading consumes it', async () => {
    // If the phantom did-fail-load + did-stop-loading pair both already
    // fired before the IPC handler runs (the most degenerate
    // interleaving), the proactive `suppressNextStop=true` armed by the
    // IPC handler has nothing to consume it. The 200 ms safety timer
    // must clear it, otherwise a *real* did-stop-loading (e.g. from a
    // very fast post-resolution load) arriving within the 1.5 s
    // pendingAbortTimer window would be silently swallowed.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      mod.setLoadTargetHandler(jest.fn());
      mod.setWebviewEventHandler(jest.fn());
      await mod.initTabs();

      const activeTab = mod.getActiveTab();
      electronHandlers.navigateToUrl('bzz://meinhard.eth', mod.getActiveTab().webview.getWebContentsId());
      expect(activeTab.suppressNextStop).toBe(true);

      jest.advanceTimersByTime(200);

      expect(activeTab.suppressNextStop).toBe(false);
      expect(activeTab.suppressNextStopTimer).toBeNull();
      // pendingAbortUrl has its own (longer) timer and is still armed.
      expect(activeTab.pendingAbortUrl).toBe('bzz://meinhard.eth');
    } finally {
      jest.useRealTimers();
    }
  });

  test("a new tab's first did-start-loading, before its guest can be asked for a URL, still reaches the navigation side (#1499)", async () => {
    const { mod } = await loadTabsModule();
    const onWebviewEvent = jest.fn();
    mod.setLoadTargetHandler(jest.fn());
    mod.setWebviewEventHandler(onWebviewEvent);
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const { webview } = activeTab;
    // Electron's <webview> until its first dom-ready.
    webview.getURL.mockImplementation(() => {
      throw new Error(
        'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.'
      );
    });

    expect(() => webview.dispatch('did-start-loading')).not.toThrow();
    expect(activeTab.isLoading).toBe(true);
    expect(onWebviewEvent).toHaveBeenCalledWith(
      'did-start-loading',
      expect.objectContaining({ tabId: activeTab.id, url: '' })
    );
  });

  test('fast freedom:// navigation clears the spinner inside the suppression window', async () => {
    // Regression: the proactive `suppressNextStop=true` set by the
    // navigate-to-url IPC is armed for every intercepted scheme
    // (freedom://, bzz://, ens://, ipfs://, ipns://, rad:, ethereum:),
    // but only the async ENS-backed schemes actually need it — slow
    // resolution keeps the real did-stop-loading well past the 200 ms
    // safety timer. Fast schemes like `freedom://` load synchronously
    // (~10–50 ms), so the real did-stop-loading lands inside the
    // suppression window and would be silently swallowed unless we
    // disarm on the real did-start-loading. Once a real load starts,
    // the phantom has either already fired or been elided, so the
    // next did-stop-loading is the real one.
    jest.useFakeTimers();
    try {
      const { mod, electronHandlers } = await loadTabsModule();
      const onWebviewEvent = jest.fn();
      mod.setLoadTargetHandler(jest.fn());
      mod.setWebviewEventHandler(onWebviewEvent);
      await mod.initTabs();

      const activeTab = mod.getActiveTab();
      const { webview } = activeTab;

      electronHandlers.navigateToUrl('freedom://settings', mod.getActiveTab().webview.getWebContentsId());
      expect(activeTab.suppressNextStop).toBe(true);

      // Real load starts — disarms proactive suppression so the paired
      // real stop isn't swallowed.
      webview.dispatch('did-start-loading');
      expect(activeTab.suppressNextStop).toBe(false);
      expect(activeTab.suppressNextStopTimer).toBeNull();
      expect(activeTab.isLoading).toBe(true);

      onWebviewEvent.mockClear();
      webview.dispatch('did-stop-loading');

      expect(activeTab.isLoading).toBe(false);
      expect(onWebviewEvent).toHaveBeenCalledWith(
        'did-stop-loading',
        expect.objectContaining({ tabId: activeTab.id })
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test('closes and reopens tabs and closes the window when the last tab is removed', async () => {
    const firstLoad = await loadTabsModule();
    await firstLoad.mod.initTabs();

    const reopenTab = firstLoad.mod.createTab('https://reopen.example');
    firstLoad.mod.closeTab(reopenTab.id);
    expect(firstLoad.mod.getTabs()).toHaveLength(1);

    firstLoad.mod.reopenLastClosedTab();
    expect(firstLoad.mod.getTabs()).toHaveLength(2);
    expect(firstLoad.mod.getActiveTab().url).toBe('https://reopen.example');

    const lastWindowLoad = await loadTabsModule();
    await lastWindowLoad.mod.initTabs();

    const onlyTab = lastWindowLoad.mod.getActiveTab();
    lastWindowLoad.mod.closeTab(onlyTab.id);

    expect(lastWindowLoad.electronAPI.closeWindow).toHaveBeenCalled();
    expect(lastWindowLoad.mod.getActiveTab()).toBeNull();
  });

  // #584: the app menu's History > Recently Closed rows come from this push
  // and name the entry to reopen.
  test('pushes closed tabs to the menu and reopens the one a menu row names', async () => {
    const { mod, electronAPI, electronHandlers } = await loadTabsModule();
    await mod.initTabs();

    const first = mod.createTab('https://first.example');
    const second = mod.createTab('https://second.example');
    mod.closeTab(first.id);
    mod.closeTab(second.id);

    const state = electronAPI.updateTabMenuState.mock.calls.at(-1)[0];
    expect(state.hasClosedTabs).toBe(true);
    expect(state.closedTabs.map((entry) => entry.url)).toEqual([
      'https://first.example',
      'https://second.example',
    ]);
    const [firstEntry, secondEntry] = state.closedTabs;
    expect(firstEntry.id).not.toBe(secondEntry.id);
    expect(secondEntry.closedAt).toBeGreaterThanOrEqual(firstEntry.closedAt);

    // The menu row for the older entry reopens that one, not the newest.
    electronHandlers.reopenClosedTab(firstEntry.id);
    expect(mod.getActiveTab().url).toBe('https://first.example');
    const after = electronAPI.updateTabMenuState.mock.calls.at(-1)[0];
    expect(after.closedTabs.map((entry) => entry.url)).toEqual(['https://second.example']);

    // A stale row (already reopened) does nothing.
    const count = mod.getTabs().length;
    electronHandlers.reopenClosedTab(firstEntry.id);
    expect(mod.getTabs()).toHaveLength(count);

    // Reopen Closed Tab (no id) still takes the most recent.
    electronHandlers.reopenClosedTab(undefined);
    expect(mod.getActiveTab().url).toBe('https://second.example');
  });

  test("the menu push carries the active tab's Back/Forward availability", async () => {
    const { mod, electronAPI } = await loadTabsModule();
    await mod.initTabs();
    const tab = mod.createTab('https://nav.example');
    tab.webview.canGoBack = jest.fn(() => true);
    tab.webview.canGoForward = jest.fn(() => {
      throw new Error('not attached');
    });
    mod.pushTabMenuState();
    expect(electronAPI.updateTabMenuState).toHaveBeenLastCalledWith(
      expect.objectContaining({ canGoBack: true, canGoForward: false })
    );
  });

  // R1-F1: History > Back/Forward and View > Reload go disabled with the
  // toolbar buttons while the active tab is in Agent custody.
  test('the menu push disables Back/Forward/Reload for an Agent-owned tab', async () => {
    const { mod, electronAPI } = await loadTabsModule();
    await mod.initTabs();
    const tab = mod.createTab('https://nav.example');
    tab.webview.canGoBack = jest.fn(() => true);
    tab.webview.canGoForward = jest.fn(() => true);
    mod.setAgentTabCustody([{ rendererTabId: tab.id, provenance: 'agent', custody: 'agent' }]);
    mod.pushTabMenuState();
    expect(electronAPI.updateTabMenuState).toHaveBeenLastCalledWith(
      expect.objectContaining({ canGoBack: false, canGoForward: false, canReload: false })
    );
    mod.setAgentTabCustody([]);
    mod.pushTabMenuState();
    expect(electronAPI.updateTabMenuState).toHaveBeenLastCalledWith(
      expect.objectContaining({ canGoBack: true, canGoForward: true, canReload: true })
    );
  });

  // #580: a page's `window.close()` makes the <webview> fire `close`, and
  // Electron destroys the guest right after while leaving the element up.
  test('a page that closes itself closes its tab, and the window with its last tab', async () => {
    const { mod, electronAPI, createdWebviews } = await loadTabsModule();
    await mod.initTabs();
    const popup = mod.createTab('https://popup.example');
    const popupWebview = createdWebviews[createdWebviews.length - 1];
    expect(mod.getTabs()).toHaveLength(2);

    popupWebview.dispatch('close');
    expect(mod.getTabs().map((tab) => tab.id)).not.toContain(popup.id);
    expect(mod.getTabs()).toHaveLength(1);
    expect(electronAPI.closeWindow).not.toHaveBeenCalled();

    createdWebviews[0].dispatch('close');
    expect(mod.getTabs()).toHaveLength(0);
    expect(electronAPI.closeWindow).toHaveBeenCalledTimes(1);
  });

  test('a tab whose guest is already destroyed still closes', async () => {
    const { mod, electronAPI, createdWebviews } = await loadTabsModule();
    await mod.initTabs();
    const onlyTab = mod.getActiveTab();
    const deadWebview = createdWebviews[0];
    // What every <webview> method does once its guest is gone.
    deadWebview.isDevToolsOpened = jest.fn(() => {
      throw new Error('Invalid guestInstanceId: 4');
    });
    deadWebview.closeDevTools = jest.fn(() => {
      throw new Error('Invalid guestInstanceId: 4');
    });

    expect(() => mod.closeTab(onlyTab.id)).not.toThrow();
    expect(mod.getTabs()).toHaveLength(0);
    expect(deadWebview.parentNode).toBeFalsy();
    expect(electronAPI.closeWindow).toHaveBeenCalledTimes(1);
  });

  test('wires context menu, keyboard shortcuts, and ipc entrypoints', async () => {
    jest.useFakeTimers();

    const {
      mod,
      electronHandlers,
      elements,
      windowHandlers,
      documentHandlers,
      menuMocks,
      bookmarksMocks,
      backdropMocks,
      debugMocks,
    } = await loadTabsModule();
    const onContextMenuOpening = jest.fn();
    const onLoadTarget = jest.fn();
    const onReload = jest.fn();
    const onHardReload = jest.fn();

    mod.setOnContextMenuOpening(onContextMenuOpening);
    mod.setLoadTargetHandler(onLoadTarget);
    mod.setReloadHandler(onReload);
    mod.setHardReloadHandler(onHardReload);
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.createTab('https://third.example');
    const firstTabEl = findTabElement(elements.tabBar, firstTab.id);
    const secondTabEl = findTabElement(elements.tabBar, secondTab.id);

    elements.tabContextMenu.setRect({
      right: 900,
      bottom: 640,
      width: 120,
      height: 40,
    });

    secondTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 790,
      clientY: 590,
    });

    expect(menuMocks.closeMenus).toHaveBeenCalled();
    expect(bookmarksMocks.hideBookmarkContextMenu).toHaveBeenCalled();
    expect(onContextMenuOpening).toHaveBeenCalled();
    expect(backdropMocks.showMenuBackdrop).toHaveBeenCalled();
    expect(elements.pinBtn.textContent).toBe('Pin Tab');
    expect(elements.closeRightBtn.disabled).toBe(false);
    expect(elements.closeOthersBtn.disabled).toBe(false);
    expect(elements.tabContextMenu.style.left).toBe('672px');
    // Flipped up from the pointer rather than shoved against the window's
    // bottom edge — the shared context-menu placement rule (#324).
    expect(elements.tabContextMenu.style.top).toBe('550px');

    elements.tabContextMenu.dispatch('click', { target: elements.pinBtn });
    expect(mod.getTabs().find((tab) => tab.id === secondTab.id).pinned).toBe(true);

    firstTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    elements.tabContextMenu.dispatch('click', { target: elements.closeRightBtn });
    expect(mod.getTabs().map((tab) => tab.id)).toEqual([secondTab.id, firstTab.id]);

    firstTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    documentHandlers.click({ target: createElement('div') });
    expect(backdropMocks.hideMenuBackdrop).toHaveBeenCalled();

    // Escape takes the menu down, and consumes the press while doing it:
    // navigation.js's window-level Escape (stop loading + restore the address
    // bar) stands down on `defaultPrevented`, so dismissing this menu over a
    // still-loading page doesn't also cancel that load (#306).
    firstTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    const escape = { key: 'Escape', preventDefault: jest.fn() };
    documentHandlers.keydown(escape);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);
    expect(escape.preventDefault).toHaveBeenCalled();

    // With the menu already down the press is left for the surfaces behind it.
    const escapeAgain = { key: 'Escape', preventDefault: jest.fn() };
    documentHandlers.keydown(escapeAgain);
    expect(escapeAgain.preventDefault).not.toHaveBeenCalled();

    firstTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    windowHandlers.blur();
    // The `#bzz-webview` focus/mousedown dismissal that used to live in
    // initTabs was dead code — webviews are created id-less, so the lookup was
    // always null (#315, #306). The fake DOM *does* resolve that id, so this
    // asserts the listeners are really gone rather than merely never firing.
    expect(elements.bzzWebview.handlers.focus).toBeUndefined();
    expect(elements.bzzWebview.handlers.mousedown).toBeUndefined();

    elements.newTabBtn.dispatch('click');
    expect(mod.getTabs()).toHaveLength(3);

    electronHandlers.newTab();
    expect(mod.getTabs()).toHaveLength(4);

    const activeTab = mod.getActiveTab();
    activeTab.pinned = true;
    electronHandlers.closeTab();
    expect(mod.getTabs()).toHaveLength(3);

    electronHandlers.newTabWithUrl('https://named-target.example', 'named-target');
    expect(mod.getActiveTab().url).toBe('https://named-target.example');
    const beforeReuseCount = mod.getTabs().length;
    electronHandlers.newTabWithUrl('https://reuse-target.example', 'named-target');
    jest.runOnlyPendingTimers();
    await flushMicrotasks();
    expect(mod.getTabs()).toHaveLength(beforeReuseCount);
    // The reused tab's own webview is named explicitly so a background
    // re-navigation can't land in whatever tab happens to be active (#303).
    expect(onLoadTarget).toHaveBeenCalledWith(
      'https://reuse-target.example',
      null,
      expect.objectContaining({ tagName: 'WEBVIEW' })
    );

    electronHandlers.newTabWithUrl('ipfs://cid', 'ipfs-target');
    jest.runOnlyPendingTimers();
    await flushMicrotasks();
    expect(onLoadTarget).toHaveBeenCalledWith(
      'ipfs://cid',
      null,
      expect.objectContaining({ tagName: 'WEBVIEW' })
    );

    electronHandlers.navigateToUrl('https://navigate.example', mod.getActiveTab().webview.getWebContentsId());
    electronHandlers.loadUrl('https://load.example');
    expect(onLoadTarget).toHaveBeenCalledWith('https://navigate.example', null, mod.getActiveTab().webview, {
      pageInitiated: true,
    });
    expect(onLoadTarget).toHaveBeenCalledWith('https://load.example');

    electronHandlers.focusAddressBar();
    expect(elements.addressInput.focus).toHaveBeenCalled();
    expect(elements.addressInput.select).toHaveBeenCalled();

    electronHandlers.reload();
    electronHandlers.hardReload();
    expect(onReload).toHaveBeenCalled();
    expect(onHardReload).toHaveBeenCalled();

    mod.switchTab(firstTab.id);
    const orderedTabs = mod.getTabs();
    const firstIndex = orderedTabs.findIndex((tab) => tab.id === firstTab.id);
    const expectedNextTabId = orderedTabs[(firstIndex + 1) % orderedTabs.length].id;
    windowHandlers.keydown({
      ctrlKey: true,
      shiftKey: false,
      metaKey: false,
      key: 'Tab',
      preventDefault: jest.fn(),
    });
    expect(mod.getActiveTab().id).toBe(expectedNextTabId);

    windowHandlers.keydown({
      ctrlKey: true,
      shiftKey: true,
      metaKey: false,
      key: 'Tab',
      preventDefault: jest.fn(),
    });
    expect(mod.getActiveTab().id).toBe(firstTab.id);

    const devtoolsOpenBefore = firstTab.webview.openDevTools.mock.calls.length;
    const devtoolsCloseBefore = firstTab.webview.closeDevTools.mock.calls.length;
    windowHandlers.keydown({
      ctrlKey: true,
      shiftKey: true,
      metaKey: false,
      key: 'I',
      preventDefault: jest.fn(),
    });
    windowHandlers.keydown({
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      key: 'F12',
      preventDefault: jest.fn(),
    });
    expect(firstTab.webview.openDevTools.mock.calls.length).toBe(devtoolsOpenBefore + 1);
    expect(firstTab.webview.closeDevTools.mock.calls.length).toBe(devtoolsCloseBefore + 1);
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('DevTools opened');
    expect(debugMocks.pushDebug).toHaveBeenCalledWith('DevTools closed');
  });

  // #717: Cmd/Ctrl+1…8 select a tab by position, Cmd/Ctrl+9 the last one.
  // Main claims the chord and sends `tab:select` (tab-switch-keys.js); the
  // chrome's own keydown listener is the fallback. Both move focus to the
  // page like every other keyboard switch (#304).
  describe('select tab by position (#717)', () => {
    const setup = async (count) => {
      const loaded = await loadTabsModule();
      const { configureShortcuts } = await import('./shortcuts.js');
      configureShortcuts({ platform: 'linux', overrides: {} });
      await loaded.mod.initTabs();
      const tabs = [loaded.mod.getActiveTab()];
      // Real pages, not the new-tab page (which focuses the address bar).
      tabs[0].url = 'https://tab1.example';
      for (let i = 2; i <= count; i += 1)
        tabs.push(loaded.mod.createTab(`https://tab${i}.example`));
      loaded.mod.switchTab(tabs[0].id);
      return { ...loaded, tabs };
    };
    const ctrlDigit = (digit, extra = {}) => ({
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      key: String(digit),
      code: `Digit${digit}`,
      preventDefault: jest.fn(),
      ...extra,
    });

    test('the tab:select message selects by position, last, and ignores out of range', async () => {
      const { mod, tabs, electronHandlers } = await setup(3);
      const focus = tabs.map((tab) => jest.spyOn(tab.webview, 'focus'));

      electronHandlers.selectTab(2);
      expect(mod.getActiveTab().id).toBe(tabs[1].id);
      expect(focus[1]).toHaveBeenCalledTimes(1);

      electronHandlers.selectTab('last');
      expect(mod.getActiveTab().id).toBe(tabs[2].id);
      expect(focus[2]).toHaveBeenCalledTimes(1);

      // Fewer tabs than the position: nothing happens.
      electronHandlers.selectTab(5);
      expect(mod.getActiveTab().id).toBe(tabs[2].id);
      for (const bad of [0, -1, 1.5, '1', undefined]) electronHandlers.selectTab(bad);
      expect(mod.getActiveTab().id).toBe(tabs[2].id);

      electronHandlers.selectTab(1);
      expect(mod.getActiveTab().id).toBe(tabs[0].id);
    });

    test('the chrome keydown fallback answers Ctrl+1…8 and Ctrl+9', async () => {
      const { mod, tabs, windowHandlers } = await setup(3);

      const two = ctrlDigit(2);
      windowHandlers.keydown(two);
      expect(two.preventDefault).toHaveBeenCalled();
      expect(mod.getActiveTab().id).toBe(tabs[1].id);

      windowHandlers.keydown(ctrlDigit(9));
      expect(mod.getActiveTab().id).toBe(tabs[2].id);

      windowHandlers.keydown(ctrlDigit(5));
      expect(mod.getActiveTab().id).toBe(tabs[2].id);

      windowHandlers.keydown(ctrlDigit(1));
      expect(mod.getActiveTab().id).toBe(tabs[0].id);

      // Linux also takes Alt+1…9, as Chrome does (the renderer platform is
      // linux under jest).
      windowHandlers.keydown(ctrlDigit(3, { ctrlKey: false, altKey: true }));
      expect(mod.getActiveTab().id).toBe(tabs[2].id);

      // Exact modifiers: Ctrl+Shift+2 is not Ctrl+2.
      windowHandlers.keydown(ctrlDigit(2, { shiftKey: true, key: '@' }));
      expect(mod.getActiveTab().id).toBe(tabs[2].id);
    });

    test('binds the physical digit key, so AZERTY reaches it unshifted', async () => {
      const { mod, tabs, windowHandlers } = await setup(6);
      // French AZERTY: the unshifted Digit2 key types 'é'.
      windowHandlers.keydown(ctrlDigit(2, { key: 'é' }));
      expect(mod.getActiveTab().id).toBe(tabs[1].id);
      windowHandlers.keydown(ctrlDigit(9, { key: 'ç' }));
      expect(mod.getActiveTab().id).toBe(tabs[5].id);

      // …except Digit6, which types '-' there: that press is Zoom Out's.
      windowHandlers.keydown(ctrlDigit(1, { key: '&' }));
      expect(mod.getActiveTab().id).toBe(tabs[0].id);
      const azerty6 = ctrlDigit(6, { key: '-' });
      windowHandlers.keydown(azerty6);
      expect(azerty6.preventDefault).not.toHaveBeenCalled();
      expect(mod.getActiveTab().id).toBe(tabs[0].id);
      // The US-layout Ctrl+6 still selects tab 6.
      windowHandlers.keydown(ctrlDigit(6));
      expect(mod.getActiveTab().id).toBe(tabs[5].id);
    });

    test("keeps the Czech Ctrl+1 press (key '+') for tab 1, not Zoom In's alias", async () => {
      const { mod, tabs, windowHandlers } = await setup(3);
      mod.switchTab(tabs[2].id);
      // Czech's unshifted `1` key types `+`: only Zoom In's fixed `Plus`
      // alias, which does not outrank Select Tab 1 (Zoom In keeps `=`).
      const czech1 = ctrlDigit(1, { key: '+' });
      windowHandlers.keydown(czech1);
      expect(czech1.preventDefault).toHaveBeenCalled();
      expect(mod.getActiveTab().id).toBe(tabs[0].id);
    });
  });

  test('forwards update-target-url and link-status:zone for the active tab only', async () => {
    const { mod, linkStatusMocks } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.switchTab(secondTab.id);

    linkStatusMocks.showLinkStatus.mockClear();
    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.clearHoverStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    // Active tab: non-empty url goes to showLinkStatus, empty triggers a
    // hover-only clear so loading diagnostics can remain underneath.
    secondTab.webview.dispatch('update-target-url', { url: 'https://hovered.example/' });
    expect(linkStatusMocks.showLinkStatus).toHaveBeenCalledWith('https://hovered.example/');

    secondTab.webview.dispatch('update-target-url', { url: '' });
    expect(linkStatusMocks.clearHoverStatus).toHaveBeenLastCalledWith();

    secondTab.webview.dispatch('ipc-message', {
      channel: 'link-status:zone',
      args: [{ inLeftZone: true }],
    });
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenLastCalledWith('right');

    secondTab.webview.dispatch('ipc-message', {
      channel: 'link-status:zone',
      args: [{ inLeftZone: false }],
    });
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenLastCalledWith('left');

    // Background-tab events for both channels are dropped entirely so
    // hovering links in a hidden tab can never move the active tab's bar.
    linkStatusMocks.showLinkStatus.mockClear();
    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    firstTab.webview.dispatch('update-target-url', { url: 'https://background.example/' });
    expect(linkStatusMocks.showLinkStatus).not.toHaveBeenCalled();
    expect(linkStatusMocks.clearLinkStatus).not.toHaveBeenCalled();

    firstTab.webview.dispatch('ipc-message', {
      channel: 'link-status:zone',
      args: [{ inLeftZone: true }],
    });
    expect(linkStatusMocks.setLinkStatusSide).not.toHaveBeenCalled();
  });

  test('switchTab clears the link status immediately and restores per-tab side', async () => {
    // Per-tab side is restored from the tab's last-known cursor-zone
    // state instead of being blindly reset to 'left'. With no prior
    // zone events on either tab, the restored side is 'left' for both.
    const { mod, linkStatusMocks } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');

    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    mod.switchTab(firstTab.id);
    expect(linkStatusMocks.clearLinkStatus).toHaveBeenCalledWith({ immediate: true });
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenCalledWith('left');

    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    mod.switchTab(secondTab.id);
    expect(linkStatusMocks.clearLinkStatus).toHaveBeenCalledWith({ immediate: true });
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenCalledWith('left');
  });

  test('switchTab restores the active tab side from the per-tab zone state', async () => {
    // Regression: the preload only emits link-status:zone events on
    // transitions, and a hidden webview's `linkStatusInZone` freezes at
    // whatever value it held when the tab was backgrounded. If the
    // renderer reset `currentSide` to 'left' on every switch (the
    // previous behavior), returning to a tab whose pointer is still in
    // the bottom-left band would leave the bar on `left` until the
    // pointer leaves and re-enters the zone — painting it over the
    // link the user is hovering.
    //
    // The fix tracks per-tab zone state in tabs.js and restores it on
    // activation so the bar's side matches the destination tab's
    // current pointer position immediately.
    const { mod, linkStatusMocks } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.switchTab(firstTab.id);

    // Pointer enters the bottom-left band on the first tab → bar flips
    // to the right side and per-tab state remembers the zone hit.
    firstTab.webview.dispatch('ipc-message', {
      channel: 'link-status:zone',
      args: [{ inLeftZone: true }],
    });

    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    // Switch to a tab whose preload has never emitted — side restores to
    // its default 'left'.
    mod.switchTab(secondTab.id);
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenLastCalledWith('left');

    linkStatusMocks.clearLinkStatus.mockClear();
    linkStatusMocks.setLinkStatusSide.mockClear();

    // Switch back to the first tab — the per-tab state is replayed so
    // the bar sits on the correct side without waiting for a new
    // pointer transition inside the (still-in-zone) preload.
    mod.switchTab(firstTab.id);
    expect(linkStatusMocks.clearLinkStatus).toHaveBeenCalledWith({ immediate: true });
    expect(linkStatusMocks.setLinkStatusSide).toHaveBeenLastCalledWith('right');
  });
  // #304: activating a tab hands keyboard focus to that tab's page, the way
  // Chrome does — otherwise focus is left on the tab button (mouse switch) or
  // stranded on the now-hidden outgoing webview (keyboard switch), and
  // scrolling/typing does nothing until the user clicks into the page.
  test('switchTab focuses the incoming page and never the hidden outgoing one', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    // The window's first tab starts on the new-tab page, which defers focus to
    // the address bar (see the next test) — navigate it to a real page so this
    // one is about the ordinary page-focus rule.
    firstTab.url = 'https://first.example';
    const secondTab = mod.createTab('https://second.example');
    const firstFocus = jest.spyOn(firstTab.webview, 'focus');
    const secondFocus = jest.spyOn(secondTab.webview, 'focus');

    mod.switchTab(firstTab.id);
    expect(firstFocus).toHaveBeenCalledTimes(1);
    expect(secondFocus).not.toHaveBeenCalled();

    // Keyboard switch (Ctrl+Tab) goes through the same path.
    mod.switchToNextTab();
    expect(mod.getActiveTab().id).toBe(secondTab.id);
    expect(secondFocus).toHaveBeenCalledTimes(1);
    expect(firstFocus).toHaveBeenCalledTimes(1);
  });

  // #304, the switch-back case: a tab sitting on this window's new-tab page
  // has no focus target in its guest (`home.html`/`private.html` are inert),
  // so focusing the page there drops the keystroke the user is about to type.
  // Chrome focuses the omnibox instead — which is navigation.js' `tab-switched`
  // job, the same deferral a brand-new tab uses.
  test('switchTab leaves the page unfocused for a tab on the new-tab page', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    const firstFocus = jest.spyOn(firstTab.webview, 'focus');
    const secondFocus = jest.spyOn(secondTab.webview, 'focus');

    // The first tab is still on the new-tab page it was opened with.
    expect(firstTab.url).toBe(HOME_URL);
    mod.switchTab(firstTab.id);
    expect(mod.getActiveTab().id).toBe(firstTab.id);
    expect(firstFocus).not.toHaveBeenCalled();
    // The deferral is one-sided: the tab on a real page still gets the
    // keyboard on the way back.
    mod.switchTab(secondTab.id);
    expect(secondFocus).toHaveBeenCalledTimes(1);

    // …and once that tab has navigated somewhere real it is an ordinary tab
    // again. `tab.url` is the friendly form; the resolved `file://…/home.html`
    // one Chromium commits lands in `currentPageUrl`, and both have to count.
    firstTab.url = 'https://first.example';
    mod.switchTab(firstTab.id);
    expect(firstFocus).toHaveBeenCalledTimes(1);

    mod.switchTab(secondTab.id);
    firstTab.url = null;
    firstTab.navigationState.currentPageUrl = HOME_URL;
    mod.switchTab(firstTab.id);
    expect(firstFocus).toHaveBeenCalledTimes(1);
  });

  // #304 × #314. The page-focus rule above and the "a tab left mid-edit comes
  // back mid-edit, with the address bar focused" rule both fire on a tab
  // switch, and they want the keyboard in different places. The address bar
  // wins, because it is the surface the user was last typing into — and
  // because it cannot win any other way: navigation.js' `addressInput.focus()`
  // runs synchronously inside the `tab-switched` dispatch below, while
  // `<webview>.focus()` hands focus to the guest asynchronously, so a webview
  // focus issued first still lands last and takes the bar's focus away again.
  test('switchTab leaves the page unfocused for a tab with an uncommitted address-bar edit', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    // On a real page, so the new-tab-page deferral above isn't what's being
    // measured — the draft has to carry this on its own.
    firstTab.url = 'https://first.example';
    const secondTab = mod.createTab('https://second.example');
    const firstFocus = jest.spyOn(firstTab.webview, 'focus');

    // The user typed into the first tab's address bar and switched away
    // without committing (`address-bar-edit.js` records the draft here).
    firstTab.navigationState.addressBarPendingInput = 'half-typed';

    mod.switchTab(firstTab.id);
    expect(mod.getActiveTab().id).toBe(firstTab.id);
    expect(firstFocus).not.toHaveBeenCalled();

    // An empty draft is still a draft — the user cleared the bar deliberately.
    mod.switchTab(secondTab.id);
    firstTab.navigationState.addressBarPendingInput = '';
    mod.switchTab(firstTab.id);
    expect(firstFocus).not.toHaveBeenCalled();

    // Once the edit is committed or reverted the page gets the keyboard again.
    mod.switchTab(secondTab.id);
    firstTab.navigationState.addressBarPendingInput = null;
    mod.switchTab(firstTab.id);
    expect(firstFocus).toHaveBeenCalledTimes(1);
  });

  // #304: the tab promoted when the active tab closes is focused too.
  test('closing the active tab focuses the tab promoted in its place', async () => {
    const { mod } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    // On a real page: the promoted tab gets the keyboard, unless it is sitting
    // on the new-tab page, where the address bar takes it instead.
    firstTab.url = 'https://first.example';
    const secondTab = mod.createTab('https://second.example');
    const firstFocus = jest.spyOn(firstTab.webview, 'focus');

    expect(mod.getActiveTab().id).toBe(secondTab.id);
    mod.closeTab(secondTab.id);

    expect(mod.getActiveTab().id).toBe(firstTab.id);
    expect(firstFocus).toHaveBeenCalled();
  });

  // #311: below the tabs' minimum width the strip scrolls instead of clipping,
  // so the newly activated tab has to be scrolled back into view — a tab you
  // cannot see or click is the bug this fixes.
  test('switchTab scrolls the activated tab into view', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    const firstTabEl = findTabElement(elements.tabBar, firstTab.id);
    firstTabEl.scrollIntoView = jest.fn();

    mod.switchTab(firstTab.id);

    expect(firstTabEl.scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
    void secondTab;
  });

  // #311: the edge fades are the only cue that more tabs exist in a direction,
  // since the strip's scrollbar is hidden.
  test('the tab strip marks which edge has more tabs behind it', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();

    // Not overflowing: neither fade.
    elements.tabBar.scrollWidth = 400;
    elements.tabBar.clientWidth = 400;
    elements.tabBar.scrollLeft = 0;
    mod.createTab('https://second.example');
    expect(elements.tabBar.classList.contains('overflow-start')).toBe(false);
    expect(elements.tabBar.classList.contains('overflow-end')).toBe(false);

    // Overflowing, scrolled to the left end: more tabs to the right only.
    elements.tabBar.scrollWidth = 1200;
    elements.tabBar.clientWidth = 400;
    elements.tabBar.scrollLeft = 0;
    elements.tabBar.dispatch('scroll');
    expect(elements.tabBar.classList.contains('overflow-start')).toBe(false);
    expect(elements.tabBar.classList.contains('overflow-end')).toBe(true);

    // Scrolled into the middle: tabs hidden on both sides.
    elements.tabBar.scrollLeft = 300;
    elements.tabBar.dispatch('scroll');
    expect(elements.tabBar.classList.contains('overflow-start')).toBe(true);
    expect(elements.tabBar.classList.contains('overflow-end')).toBe(true);

    // Scrolled to the right end: more tabs to the left only.
    elements.tabBar.scrollLeft = 800;
    elements.tabBar.dispatch('scroll');
    expect(elements.tabBar.classList.contains('overflow-start')).toBe(true);
    expect(elements.tabBar.classList.contains('overflow-end')).toBe(false);
  });

  // #303: Ctrl/Cmd+click and middle-click open a background tab — the tab is
  // created and navigated, but the user stays on the page they were reading
  // and it keeps keyboard focus.
  test('a background tab is created without switching away from the current one', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const activeFocus = jest.spyOn(activeTab.webview, 'focus');

    const backgroundTab = mod.openInNewTabWithTarget('ipfs://cid', null, { background: true });
    jest.runOnlyPendingTimers();

    expect(mod.getTabs()).toHaveLength(2);
    expect(mod.getActiveTab().id).toBe(activeTab.id);
    expect(activeFocus).not.toHaveBeenCalled();
    expect(backgroundTab.webview.classList.contains('hidden')).toBe(true);
    // The dweb URL still resolves — into the BACKGROUND tab's webview, not
    // into whatever tab is active.
    expect(onLoadTarget).toHaveBeenCalledWith('ipfs://cid', null, backgroundTab.webview);

    // Without the flag the same call still opens in the foreground.
    const foregroundTab = mod.openInNewTabWithTarget('https://fg.example', null);
    expect(mod.getActiveTab().id).toBe(foregroundTab.id);
  });

  // #303: a `freedom://` internal page is a singleton tab, but that must not
  // outrank the disposition — Ctrl/Cmd+click on a `freedom://settings` link
  // inside a page (e.g. a web3:// onchain app, whose preload forwards
  // freedom: hrefs) has to leave the user on the page they are reading.
  test('a background open of a freedom:// page does not switch away from the current tab', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule({
      internalPages: { settings: 'file:///app/pages/settings.html' },
    });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    const activeFocus = jest.spyOn(activeTab.webview, 'focus');

    // No settings tab yet: created hidden, in the background.
    const opened = mod.openInNewTabWithTarget('freedom://settings', null, { background: true });
    expect(mod.getTabs()).toHaveLength(2);
    expect(mod.getActiveTab().id).toBe(activeTab.id);
    expect(opened.webview.classList.contains('hidden')).toBe(true);
    expect(activeFocus).not.toHaveBeenCalled();

    // A second background open reuses the singleton tab and routes it to the
    // requested section — into that tab's own webview, still without switching.
    const reused = mod.openInNewTabWithTarget('freedom://settings/profile', null, {
      background: true,
    });
    expect(reused.id).toBe(opened.id);
    expect(mod.getTabs()).toHaveLength(2);
    expect(mod.getActiveTab().id).toBe(activeTab.id);
    jest.runOnlyPendingTimers();
    expect(onLoadTarget).toHaveBeenCalledWith('freedom://settings/profile', null, opened.webview);

    // Without the flag the singleton is focused, exactly as before.
    const focused = mod.openInNewTabWithTarget('freedom://settings', null);
    expect(focused.id).toBe(opened.id);
    expect(mod.getActiveTab().id).toBe(opened.id);
  });

  // #280: the sub-path depth `freedomInternalPageTarget` accepts has to match
  // what `getInternalPageName` emits — a chain detail is
  // `freedom://settings/chains/1`, so a link or a bookmark carrying that URL
  // has to reach the Settings singleton with `chains/1` as its sub-path. A
  // single-segment pattern fell through to the generic branch and opened it as
  // an ordinary tab instead, on a URL nothing could load.
  test('a freedom:// link with a multi-segment sub-path still reaches the singleton', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule({
      internalPages: { settings: 'file:///app/pages/settings.html' },
    });
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();

    const opened = mod.openInNewTabWithTarget('freedom://settings/chains/1', null);
    expect(mod.getTabs()).toHaveLength(2);
    expect(opened.url).toBe('freedom://settings/chains/1');
    // Resolved as the webview's initial src, so the tab never parks on
    // about:blank — fragment carrying the whole sub-path.
    expect(opened.webview.src).toBe('file:///app/pages/settings.html#chains/1');

    // And it is the same singleton tab a bare `freedom://settings` reuses.
    const reused = mod.openInNewTabWithTarget('freedom://settings/chains/1', null);
    expect(reused.id).toBe(opened.id);
    expect(mod.getTabs()).toHaveLength(2);
    jest.runOnlyPendingTimers();
    expect(onLoadTarget).toHaveBeenCalledWith('freedom://settings/chains/1', null, opened.webview);
  });

  // #325: the chrome paths (hamburger menu, address bar, bookmark, same-tab
  // link) reach the internal pages through `loadTarget`, which asks
  // `routeInternalPageNavigation` where the open belongs. Chrome's model:
  // focus the page's tab if it exists, overwrite an empty New Tab if not, and
  // otherwise open a new tab rather than navigating the current page away.
  describe('routeInternalPageNavigation', () => {
    const SETTINGS_URL = 'file:///app/pages/settings.html';

    const setup = async () => {
      const { mod } = await loadTabsModule({
        internalPages: { settings: SETTINGS_URL, home: HOME_URL },
      });
      mod.setLoadTargetHandler(jest.fn());
      await mod.initTabs();
      return mod;
    };

    test('overwrites an empty New Tab when the page has no tab yet', async () => {
      const mod = await setup();
      const newTabPage = mod.getActiveTab();

      // False = "navigate this tab in place", which is what loadTarget then
      // does. No tab is created and none is switched to.
      expect(mod.routeInternalPageNavigation('settings', null, newTabPage.webview)).toBe(false);
      expect(mod.getTabs()).toHaveLength(1);
      expect(mod.getActiveTab().id).toBe(newTabPage.id);
    });

    // The overwrite above is not committed until `did-navigate` fires (~100 ms
    // later), so the tab has to claim the page up front: a second open arriving
    // inside that window otherwise finds no Settings tab and duplicates it —
    // the race `findInternalPageTab`'s freedom:// arm exists to close.
    test('claims the overwritten tab for the page while it is still resolving', async () => {
      const mod = await setup();
      const newTabPage = mod.getActiveTab();

      expect(mod.routeInternalPageNavigation('settings', 'rpc', newTabPage.webview)).toBe(false);
      expect(newTabPage.url).toBe('freedom://settings/rpc');

      // A second open from another tab, before the first has committed, is
      // answered by that same tab rather than by a new one.
      const otherTab = mod.createTab('https://example.com/');
      expect(mod.routeInternalPageNavigation('settings', null, otherTab.webview)).toBe(true);
      expect(mod.getTabs()).toHaveLength(2);
      expect(mod.getActiveTab().id).toBe(newTabPage.id);
    });

    test('opens a new tab from a page with content', async () => {
      const mod = await setup();
      const pageTab = mod.createTab('https://example.com/');

      expect(mod.routeInternalPageNavigation('settings', null, pageTab.webview)).toBe(true);
      expect(mod.getTabs()).toHaveLength(3); // new-tab page, example.com, settings
      const settingsTab = mod.getTabs().at(-1);
      expect(settingsTab.url).toBe('freedom://settings');
      expect(mod.getActiveTab().id).toBe(settingsTab.id);
      // The page the user was reading is still that page — `true` tells
      // loadTarget not to navigate it.
      expect(pageTab.url).toBe('https://example.com/');
    });

    test('focuses the existing Settings tab instead of duplicating it', async () => {
      const mod = await setup();
      const pageTab = mod.createTab('https://example.com/');
      mod.routeInternalPageNavigation('settings', null, pageTab.webview);
      const settingsTab = mod.getActiveTab();
      settingsTab.url = SETTINGS_URL; // as the resolved page commits it

      // Back on a fresh New Tab, the regression from #325: this opened a
      // second Settings tab (in place) rather than focusing the first.
      const newTab = mod.createTab();
      expect(mod.routeInternalPageNavigation('settings', null, newTab.webview)).toBe(true);
      expect(mod.getTabs()).toHaveLength(4); // no fifth tab
      expect(mod.getActiveTab().id).toBe(settingsTab.id);
    });

    test('routes a sub-path into the reused tab and terminates on its own tab', async () => {
      jest.useFakeTimers();
      const mod = await setup();
      const onLoadTarget = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      const pageTab = mod.createTab('https://example.com/');
      mod.routeInternalPageNavigation('settings', null, pageTab.webview);
      const settingsTab = mod.getActiveTab();
      settingsTab.url = SETTINGS_URL;

      // A deep link from another tab reuses this one and re-navigates it to
      // the section, through that tab's own webview.
      expect(mod.routeInternalPageNavigation('settings', 'shortcuts', pageTab.webview)).toBe(true);
      expect(mod.getTabs()).toHaveLength(3);
      jest.runOnlyPendingTimers();
      expect(onLoadTarget).toHaveBeenCalledWith(
        'freedom://settings/shortcuts',
        null,
        settingsTab.webview
      );

      // That re-navigation re-enters loadTarget with the focused tab's own
      // webview: answering "this tab" is what stops it looping.
      expect(mod.routeInternalPageNavigation('settings', 'shortcuts', settingsTab.webview)).toBe(
        false
      );
      expect(mod.getTabs()).toHaveLength(3);
    });

    // A background page navigating itself to `freedom://settings` reaches
    // here with its own tab's webview (#969). The open must not pull the user
    // away from the tab they are reading: a new Settings tab opens hidden, and
    // an existing one is routed without being switched to.
    test("a background tab's open lands in the background", async () => {
      const mod = await setup();
      const bgTab = mod.createTab('https://background.example/', { background: true });
      const activeTab = mod.getActiveTab();
      expect(activeTab.id).not.toBe(bgTab.id);

      expect(mod.routeInternalPageNavigation('settings', null, bgTab.webview)).toBe(true);
      const settingsTab = mod.getTabs().at(-1);
      expect(settingsTab.url).toBe('freedom://settings');
      expect(mod.getActiveTab().id).toBe(activeTab.id);
    });

    test("a background tab's open routes an existing Settings tab without focusing it", async () => {
      jest.useFakeTimers();
      const mod = await setup();
      const onLoadTarget = jest.fn();
      mod.setLoadTargetHandler(onLoadTarget);
      const settingsTab = mod.createTab('freedom://settings');
      settingsTab.url = SETTINGS_URL;
      const bgTab = mod.createTab('https://background.example/', { background: true });
      const readingTab = mod.createTab('https://reading.example/');
      expect(mod.getActiveTab().id).toBe(readingTab.id);

      expect(mod.routeInternalPageNavigation('settings', 'rpc', bgTab.webview)).toBe(true);
      expect(mod.getActiveTab().id).toBe(readingTab.id);
      jest.runOnlyPendingTimers();
      expect(onLoadTarget).toHaveBeenCalledWith('freedom://settings/rpc', null, settingsTab.webview);
    });

    // A page's own `freedom://settings` link (the start page's Agent banner)
    // arrives through `navigate-to-url`, which arms its tab to swallow the
    // phantom stop of the cancelled navigation. When the open is answered by
    // the Settings tab instead, the page's tab loads nothing: it must not be
    // left spinning (#1493).
    describe('a page-initiated open answered by another tab (#1493)', () => {
      const setupWithSettingsTab = async () => {
        jest.useFakeTimers();
        const { mod, electronHandlers } = await loadTabsModule({
          internalPages: { settings: SETTINGS_URL, home: HOME_URL },
        });
        // Routes like loadTarget's internal-page branch does.
        mod.setLoadTargetHandler((url, _display, webview) => {
          const [, pageName, subPath = null] = /^freedom:\/\/([a-z-]+)(?:\/(.+))?$/.exec(url);
          mod.routeInternalPageNavigation(pageName, subPath, webview);
        });
        mod.setWebviewEventHandler(jest.fn());
        await mod.initTabs();
        const settingsTab = mod.createTab('freedom://settings');
        settingsTab.url = SETTINGS_URL;
        const newTab = mod.createTab();
        expect(mod.getActiveTab().id).toBe(newTab.id);
        return { mod, electronHandlers, settingsTab, newTab };
      };

      const clickBannerLink = (electronHandlers, tab) => {
        tab.webview.dispatch('did-start-loading');
        expect(tab.isLoading).toBe(true);
        electronHandlers.navigateToUrl('freedom://settings/ai', tab.webview.getWebContentsId());
      };

      test('the page tab stops loading, and its phantom stop is not swallowed', async () => {
        const { mod, electronHandlers, settingsTab, newTab } = await setupWithSettingsTab();

        clickBannerLink(electronHandlers, newTab);

        expect(mod.getActiveTab().id).toBe(settingsTab.id);
        expect(newTab.isLoading).toBe(false);
        expect(newTab.suppressNextStop).toBe(false);
        expect(newTab.suppressNextStopTimer).toBeNull();
        expect(newTab.pendingAbortUrl).toBeNull();
        newTab.webview.dispatch('did-stop-loading');
        expect(newTab.isLoading).toBe(false);
      });

      test('a guest still loading keeps the spinner until its own stop, which gets through', async () => {
        const { electronHandlers, newTab } = await setupWithSettingsTab();
        newTab.webview.isLoading = jest.fn(() => true);

        clickBannerLink(electronHandlers, newTab);

        expect(newTab.isLoading).toBe(true);
        expect(newTab.suppressNextStop).toBe(false);
        newTab.webview.dispatch('did-stop-loading');
        expect(newTab.isLoading).toBe(false);
      });

      test('a name still resolving in the chrome keeps the spinner through the phantom stop', async () => {
        const { mod, electronHandlers, newTab } = await setupWithSettingsTab();
        // foo.eth typed in this tab, still resolving: the chrome owns the
        // spinner and the guest has nothing loading.
        const releaseResolve = mod.holdChromeLoad(newTab.id);

        clickBannerLink(electronHandlers, newTab);
        // The cancelled click's phantom pair lands after `navigate-to-url`.
        newTab.webview.dispatch('did-fail-load', {
          errorCode: -3,
          validatedURL: 'freedom://settings/ai',
          isMainFrame: true,
        });
        newTab.webview.dispatch('did-stop-loading');
        expect(newTab.isLoading).toBe(true);

        // The name settles and its resolved load runs to completion.
        releaseResolve();
        releaseResolve();
        newTab.webview.dispatch('did-start-loading');
        newTab.webview.dispatch('did-stop-loading');
        expect(newTab.isLoading).toBe(false);
      });

      test('a hold outlived by its spinner (Stop) does not block the release', async () => {
        const { mod, electronHandlers, newTab } = await setupWithSettingsTab();
        mod.holdChromeLoad(newTab.id);
        // Stop while the name resolves; the resolution settles later.
        mod.setTabLoading(false, newTab.id);

        clickBannerLink(electronHandlers, newTab);

        expect(newTab.isLoading).toBe(false);
        expect(newTab.suppressNextStop).toBe(false);
      });

      test("a chrome-initiated open leaves the tab's own loading state alone", async () => {
        const { mod, newTab } = await setupWithSettingsTab();
        // Loading for a reason of its own (a name still resolving), and no
        // page navigation armed.
        newTab.isLoading = true;

        expect(mod.routeInternalPageNavigation('settings', null, newTab.webview)).toBe(true);
        expect(newTab.isLoading).toBe(true);
      });
    });

    // A new-tab page is not a singleton: `freedom://home` typed in the address
    // bar (or clicked in links.html) navigates the tab you are on, as it did
    // before the singleton rule reached `loadTarget` — it must not strand that
    // page in a leftover tab and spawn a second New Tab next to it.
    test('navigates a new-tab page in place from a tab with content', async () => {
      const mod = await setup();
      const pageTab = mod.createTab('https://example.com/');

      expect(mod.routeInternalPageNavigation('home', null, pageTab.webview)).toBe(false);
      expect(mod.getTabs()).toHaveLength(2); // the window's New Tab and this one
      expect(mod.getActiveTab().id).toBe(pageTab.id);
    });

    // …and it must not focus some *other* New Tab already in the strip either.
    test('does not focus another New Tab when navigating to the new-tab page', async () => {
      const mod = await setup();
      const firstNewTab = mod.getActiveTab();
      const pageTab = mod.createTab('https://example.com/');

      expect(mod.routeInternalPageNavigation('home', null, pageTab.webview)).toBe(false);
      expect(mod.getActiveTab().id).toBe(pageTab.id);
      expect(mod.getActiveTab().id).not.toBe(firstNewTab.id);
      expect(mod.getTabs()).toHaveLength(2);
    });

    // The same rule on the link paths that never reach `loadTarget`: a
    // Ctrl/Cmd+click on a `freedom://home` link opens another New Tab rather
    // than silently routing the open into an existing one (where, with no
    // sub-path to re-navigate, it did nothing at all).
    test('a link to the new-tab page opens its own tab', async () => {
      const mod = await setup();
      const firstNewTab = mod.getActiveTab();

      const opened = mod.openInNewTabWithTarget('freedom://home', null);

      expect(opened.id).not.toBe(firstNewTab.id);
      expect(mod.getTabs()).toHaveLength(2);
      expect(opened.url).toBe('freedom://home');
    });
  });

  // #303: Chrome resolves the modifier before the `target` attribute — a
  // Ctrl/Cmd+click never re-navigates the window a name already points at,
  // which when that window is the current tab would navigate the page out from
  // under the user.
  test('a background open of a named target opens a new tab instead of reusing it', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();

    // A plain click on <a target="foo"> opens the tab and registers the name.
    const named = mod.openInNewTabWithTarget('ipfs://one', 'foo');
    expect(mod.getActiveTab().id).toBe(named.id);
    jest.runOnlyPendingTimers();
    onLoadTarget.mockClear();

    // Ctrl+click on a second target="foo" link, from inside that very tab.
    const opened = mod.openInNewTabWithTarget('ipfs://two', 'foo', { background: true });
    expect(opened.id).not.toBe(named.id);
    expect(mod.getTabs()).toHaveLength(3);
    expect(mod.getActiveTab().id).toBe(named.id);
    expect(opened.webview.classList.contains('hidden')).toBe(true);
    jest.runOnlyPendingTimers();
    // The tab the user is reading was never re-navigated; the new one was.
    expect(onLoadTarget).not.toHaveBeenCalledWith('ipfs://two', null, named.webview);
    expect(onLoadTarget).toHaveBeenCalledWith('ipfs://two', null, opened.webview);

    // The fresh tab took the name over, so an unmodified click reuses it.
    const reused = mod.openInNewTabWithTarget('ipfs://three', 'foo');
    expect(reused.id).toBe(opened.id);
    expect(mod.getTabs()).toHaveLength(3);
  });

  // O-12: a named-target dweb link the page activated without a gesture may
  // re-navigate the tab that already carries the name — in place, without
  // switching to it — but may never open one, and only from the tab that
  // opened it (or the named tab itself): an unrelated tab can't tab-nab it.
  test('a reuseOnly open navigates an existing named tab in place and never creates one', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();
    const home = mod.getActiveTab();

    // No tab named "viewer" yet: nothing opens, nothing loads.
    expect(
      mod.openInNewTabWithTarget('ipfs://one', 'viewer', { reuseOnly: true, openerTabId: home.id })
    ).toBeNull();
    jest.runOnlyPendingTimers();
    expect(mod.getTabs()).toHaveLength(1);
    expect(onLoadTarget).not.toHaveBeenCalled();

    // A gesture in `home` opened the named tab; the user went back to `home`.
    const viewer = mod.openInNewTabWithTarget('ipfs://one', 'viewer', { openerTabId: home.id });
    jest.runOnlyPendingTimers();
    mod.switchTab(home.id);
    onLoadTarget.mockClear();

    const reused = mod.openInNewTabWithTarget('ipfs://two', 'viewer', {
      reuseOnly: true,
      openerTabId: home.id,
    });
    jest.runOnlyPendingTimers();
    expect(reused.id).toBe(viewer.id);
    expect(mod.getTabs()).toHaveLength(2);
    expect(mod.getActiveTab().id).toBe(home.id);
    expect(onLoadTarget).toHaveBeenCalledWith('ipfs://two', null, viewer.webview, {
      pageInitiated: true,
    });

    // The named tab may re-target itself.
    onLoadTarget.mockClear();
    expect(
      mod.openInNewTabWithTarget('ipfs://self', 'viewer', {
        reuseOnly: true,
        openerTabId: viewer.id,
      }).id
    ).toBe(viewer.id);
    expect(onLoadTarget).toHaveBeenCalledWith('ipfs://self', null, viewer.webview, {
      pageInitiated: true,
    });

    // Once that tab is closed the name is gone, and the open is refused again.
    mod.closeTab(viewer.id);
    expect(
      mod.openInNewTabWithTarget('ipfs://three', 'viewer', {
        reuseOnly: true,
        openerTabId: home.id,
      })
    ).toBeNull();
    expect(mod.getTabs()).toHaveLength(1);
  });

  // #442: a page's window-open reaches the chrome as `tab:new-with-url` naming
  // the opener guest, so a named tab it opens records its opener tab — the only
  // tab a later gesture-less (reuse-only) open of that name may come from.
  test('tab:new-with-url records the opener guest of a named tab for reuse-only opens', async () => {
    jest.useFakeTimers();
    const { mod, electronHandlers } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();
    const home = mod.getActiveTab();
    home.webview.getWebContentsId = () => 501;
    expect(mod.getTabByGuestId(501)).toBe(home);
    expect(mod.getTabByGuestId(999)).toBeNull();
    expect(mod.getTabByGuestId(undefined)).toBeNull();

    electronHandlers.newTabWithUrl('https://site.example/v1', 'viewer', { openerGuestId: 501 });
    jest.runOnlyPendingTimers();
    const viewer = mod.getActiveTab();
    expect(viewer.id).not.toBe(home.id);
    mod.switchTab(home.id);
    const reused = mod.openInNewTabWithTarget('https://site.example/v2', 'viewer', {
      reuseOnly: true,
      openerTabId: home.id,
    });
    expect(reused?.id).toBe(viewer.id);

    // Without the opener (a chrome-initiated open) the name has no opener, so
    // a gesture-less reuse is refused.
    electronHandlers.newTabWithUrl('https://site.example/d1', 'docs', {});
    jest.runOnlyPendingTimers();
    mod.switchTab(home.id);
    expect(
      mod.openInNewTabWithTarget('https://site.example/d2', 'docs', {
        reuseOnly: true,
        openerTabId: home.id,
      })
    ).toBeNull();
  });

  // R4-F1: the name is window-wide, so without an opener scope an unrelated
  // site in another tab could silently re-navigate the named tab in the
  // background (no switch, nothing visible changes).
  test('a reuseOnly open from an unrelated tab, or with no opener, never re-navigates a named tab', async () => {
    jest.useFakeTimers();
    const { mod } = await loadTabsModule();
    const onLoadTarget = jest.fn();
    mod.setLoadTargetHandler(onLoadTarget);
    await mod.initTabs();
    const dappA = mod.getActiveTab();
    const viewer = mod.openInNewTabWithTarget('ipfs://a-content', 'viewer', {
      openerTabId: dappA.id,
    });
    jest.runOnlyPendingTimers();
    const siteB = mod.createTab('https://b.example/');
    jest.runOnlyPendingTimers();
    onLoadTarget.mockClear();

    expect(
      mod.openInNewTabWithTarget('ipfs://phish', 'viewer', {
        reuseOnly: true,
        openerTabId: siteB.id,
      })
    ).toBeNull();
    expect(mod.openInNewTabWithTarget('ipfs://phish', 'viewer', { reuseOnly: true })).toBeNull();
    jest.runOnlyPendingTimers();
    expect(onLoadTarget).not.toHaveBeenCalled();
    expect(mod.getTabs()).toHaveLength(3);

    // A named tab created without an opener (chrome / `tab:new-with-url`) has
    // no gesture-less reuse at all.
    const other = mod.openInNewTabWithTarget('https://x.example/', 'other');
    jest.runOnlyPendingTimers();
    onLoadTarget.mockClear();
    expect(
      mod.openInNewTabWithTarget('ipfs://phish', 'other', {
        reuseOnly: true,
        openerTabId: dappA.id,
      })
    ).toBeNull();
    expect(onLoadTarget).not.toHaveBeenCalled();
    expect(other).toBeTruthy();

    // A new tab taking over the name (Ctrl+click from B) moves the opener to B:
    // A's gesture-less link no longer reaches it, B's does.
    const takeover = mod.openInNewTabWithTarget('ipfs://b-content', 'viewer', {
      background: true,
      openerTabId: siteB.id,
    });
    jest.runOnlyPendingTimers();
    expect(
      mod.openInNewTabWithTarget('ipfs://x', 'viewer', { reuseOnly: true, openerTabId: dappA.id })
    ).toBeNull();
    expect(
      mod.openInNewTabWithTarget('ipfs://y', 'viewer', { reuseOnly: true, openerTabId: siteB.id })
        .id
    ).toBe(takeover.id);
    expect(viewer).toBeTruthy();
  });

  // #303: the main process forwards the disposition Chromium derived from the
  // click's modifiers over `tab:new-with-url`.
  test('tab:new-with-url honours the background and new-window dispositions', async () => {
    const { mod, electronAPI, electronHandlers } = await loadTabsModule();
    await mod.initTabs();

    const activeTab = mod.getActiveTab();
    electronHandlers.newTabWithUrl('https://bg.example', null, { background: true });
    expect(mod.getTabs()).toHaveLength(2);
    expect(mod.getActiveTab().id).toBe(activeTab.id);

    electronHandlers.newTabWithUrl('https://win.example', null, { newWindow: true });
    expect(electronAPI.openUrlInNewWindow).toHaveBeenCalledWith('https://win.example');
    expect(mod.getTabs()).toHaveLength(2);

    // No options → the previous foreground-tab behaviour.
    electronHandlers.newTabWithUrl('https://fg.example', null);
    expect(mod.getTabs()).toHaveLength(3);
    expect(mod.getActiveTab().url).toBe('https://fg.example');
  });

  // #315: the menu was dismissed by a mouse tab switch (the strip click
  // reaches the document listener) but not by a keyboard one, leaving every
  // destructive item bound to the tab the user had just left.
  test('a tab context menu is dismissed by any tab activation and by a close', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.switchTab(firstTab.id);
    const firstTabEl = findTabElement(elements.tabBar, firstTab.id);

    const openMenu = () =>
      firstTabEl.dispatch('contextmenu', {
        preventDefault: jest.fn(),
        stopPropagation: jest.fn(),
        clientX: 20,
        clientY: 30,
      });

    openMenu();
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(false);

    // Keyboard switch (Ctrl+Tab / Ctrl+PageDown / Ctrl+1..8).
    mod.switchToNextTab();
    expect(mod.getActiveTab().id).toBe(secondTab.id);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);

    // A tab closing invalidates the menu's anchor and its target too.
    mod.switchTab(firstTab.id);
    openMenu();
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(false);
    mod.closeTab(secondTab.id);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);
  });

  // #306, dialog sibling: a modal <dialog> raised over the tab menu (the
  // external-node prompt arrives from main on its own schedule) is the top
  // layer, so the press is its close request — and it cannot mark the press
  // the way this handler does. Consuming it here would cancel that close.
  test('a modal dialog above the tab context menu owns the Escape', async () => {
    const { mod, elements, documentHandlers } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const firstTabEl = findTabElement(elements.tabBar, firstTab.id);
    firstTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(false);

    const dialog = createElement('dialog');
    dialog.setAttribute('open', '');
    global.document.body.appendChild(dialog);

    const escape = { key: 'Escape', preventDefault: jest.fn() };
    documentHandlers.keydown(escape);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(false);
    expect(escape.preventDefault).not.toHaveBeenCalled();

    dialog.remove();
    const next = { key: 'Escape', preventDefault: jest.fn() };
    documentHandlers.keydown(next);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);
    expect(next.preventDefault).toHaveBeenCalled();
  });

  // #308: the page context menu belongs to the document it was raised on, so
  // tabs.js reports every navigation (and every tab activation) to it — the
  // same hook the find bar already had. Without it the menu floated over the
  // next page still offering the previous page's link.
  test('a navigation and a tab switch both report to the page context menu', async () => {
    const { mod, pageContextMenuMocks } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.switchTab(firstTab.id);
    pageContextMenuMocks.notifyPageContextMenuNavigated.mockClear();

    // A committed navigation names the webview it happened in, so a menu
    // raised over another tab is left alone.
    firstTab.webview.dispatch('did-navigate', { url: 'https://redirected.example' });
    expect(pageContextMenuMocks.notifyPageContextMenuNavigated).toHaveBeenCalledWith(
      firstTab.webview
    );

    // A same-document navigation is a navigation too.
    pageContextMenuMocks.notifyPageContextMenuNavigated.mockClear();
    firstTab.webview.dispatch('did-navigate-in-page', {
      url: 'https://redirected.example#section',
    });
    expect(pageContextMenuMocks.notifyPageContextMenuNavigated).toHaveBeenCalledWith(
      firstTab.webview
    );

    // A tab switch dismisses it outright: the page it describes is no longer
    // the one on screen.
    pageContextMenuMocks.notifyPageContextMenuNavigated.mockClear();
    mod.switchTab(secondTab.id);
    expect(pageContextMenuMocks.notifyPageContextMenuNavigated).toHaveBeenCalledWith();
  });

  // #315: re-activating the tab that is already foreground (Ctrl+1 on tab 1
  // while tab 1 is active) is still an activation — it has to dismiss the
  // menu, which is anchored to some other tab with every destructive item
  // live. The dismissal therefore runs before switchTab's already-foreground
  // early return, without taking any of the swap's other side effects with it.
  test('a tab context menu is dismissed by re-activating the already-active tab', async () => {
    const { mod, elements, linkStatusMocks } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    mod.switchTab(firstTab.id);

    // Menu open over tab 2 while tab 1 is the active one.
    findTabElement(elements.tabBar, secondTab.id).dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(false);

    linkStatusMocks.clearLinkStatus.mockClear();
    mod.switchTab(firstTab.id);

    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);
    // Still an early return otherwise: no find-bar close, no webview re-hide.
    expect(mod.getActiveTab().id).toBe(firstTab.id);
    expect(linkStatusMocks.clearLinkStatus).not.toHaveBeenCalled();
  });

  // #311: the strip only scrolls the active tab back into view on activation,
  // so the two other things that reflow it — a window resize, and closing a
  // tab that sits left of the viewport — could leave the active tab past an
  // edge, unreachable, until the next tab switch.
  test('the active tab is scrolled back into view on a resize and on a close', async () => {
    const { mod, elements, windowHandlers } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    mod.createTab('https://second.example');
    const thirdTab = mod.createTab('https://third.example');
    const thirdTabEl = findTabElement(elements.tabBar, thirdTab.id);
    thirdTabEl.scrollIntoView = jest.fn();

    windowHandlers.resize();
    expect(thirdTabEl.scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });

    // Closing a tab to the left of the active one takes its width out of the
    // strip and slides everything after it.
    thirdTabEl.scrollIntoView.mockClear();
    mod.closeTab(firstTab.id);
    expect(mod.getActiveTab().id).toBe(thirdTab.id);
    expect(thirdTabEl.scrollIntoView).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
  });

  // #315: belt and braces — if some future path leaves a menu up over a tab
  // that no longer exists, its destructive items refuse rather than resolving
  // to whichever tab took that id's place.
  test('a tab context menu item refuses to act on a tab that is gone', async () => {
    const { mod, elements } = await loadTabsModule();
    await mod.initTabs();

    const firstTab = mod.getActiveTab();
    const secondTab = mod.createTab('https://second.example');
    const secondTabEl = findTabElement(elements.tabBar, secondTab.id);

    secondTabEl.dispatch('contextmenu', {
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
      clientX: 20,
      clientY: 30,
    });
    // Drop the tab out from under the menu without going through closeTab's
    // dismissal, then click "Close Tab".
    mod.getTabs().splice(1, 1);
    elements.tabContextMenu.dispatch('click', { target: elements.closeBtn });

    expect(mod.getTabs().map((tab) => tab.id)).toEqual([firstTab.id]);
    expect(elements.tabContextMenu.classList.contains('hidden')).toBe(true);
  });
});

// Handshake addresses (#1478) through the real loadTarget and the real
// interstitial messages, with only the tab strip and the resolver replaced.
const { createElement } = require('../../../test/helpers/fake-dom.js');

const CID = 'bafybeifld3uybj6azujisdnxu6cm7mombldpbt3au4g33nwnqx7dsgjrta';
const FOUND = { type: 'ok', cid: CID, resolver: 'resolver.example', lifetimeSeconds: 60 };
const TYPED = { commitsAddressBar: true };
const originals = { window: global.window, document: global.document, alert: global.alert };

const createWebview = (id) => {
  const webview = createElement('webview');
  webview.dataset.tabId = String(id);
  webview.url = 'https://before.example/';
  webview.loadURL = jest.fn((url) => {
    webview.url = url;
  });
  webview.getURL = () => webview.url;
  return webview;
};

async function setup({ enabled = true, torWindow = false } = {}) {
  jest.resetModules();
  const tab = {
    id: 7,
    webview: createWebview(7),
    navigationState: { requestedNavigationSequence: 0, addressBarSnapshot: '' },
  };
  let answer;
  const resolveHns = jest.fn(
    () =>
      new Promise((resolve, reject) => {
        answer = async (result) => {
          if (result instanceof Error) reject(result);
          else resolve(result);
          await new Promise(setImmediate);
        };
      })
  );
  const tabs = {
    getActiveTab: () => tab,
    getActiveTabState: () => tab.navigationState,
    getActiveWebview: () => tab.webview,
    getTabById: (id) => (id === tab.id ? tab : null),
    getTabIdForWebview: () => tab.id,
    getTabs: () => [tab],
    // Keeps the display in the tab's own state instead of a mounted bar.
    isActiveTab: () => false,
    isTabAgentOwned: jest.fn(() => false),
    createTab: jest.fn(),
    setTabLoading: jest.fn(),
    holdChromeLoad: jest.fn(() => jest.fn()),
    routeInternalPageNavigation: jest.fn(() => false),
    setWebviewEventHandler: jest.fn(),
    setOnchainProvenanceChangeHandler: jest.fn(),
    subscribeAgentTabCustody: jest.fn(),
  };
  global.window = {
    location: {
      href: 'file:///app/src/renderer/index.html',
      search: torWindow ? '?privatePartition=private-1&torWindow=1' : '',
    },
    internalPages: require('../../shared/internal-pages.json'),
    electronAPI: { resolveHns },
    externalProtocol: {
      openFromAddressBar: jest.fn(async () => ({ opened: false, reason: 'no-handler' })),
    },
    tor: { startForOnion: jest.fn(async () => {}) },
    addEventListener: jest.fn(),
  };
  const elements = {};
  global.document = {
    getElementById: (id) => (elements[id] ||= createElement('div')),
    querySelector: () => createElement('div'),
    addEventListener: jest.fn(),
    body: createElement('body'),
  };
  global.alert = jest.fn();
  jest.doMock('./tabs.js', () => tabs);
  jest.doMock('./debug.js', () => ({ pushDebug: jest.fn() }));
  jest.doMock('./wallet-ui.js', () => ({}));
  jest.doMock('./bookmarks-ui.js', () => ({ updateBookmarkButtonVisibility: jest.fn() }));
  jest.doMock('./github-bridge-ui.js', () => ({ updateGithubBridgeIcon: jest.fn() }));
  jest.doMock('./gateway-offer-ui.js', () => ({ noteUserNavigation: jest.fn() }));
  const { applySettingsToState, state } = await import('./state.js');
  applySettingsToState({ enableHandshake: enabled });
  state.currentIpfsStatus = 'running';
  state.registry.ipfs = { mode: 'bundled', gateway: 'http://127.0.0.1:8080' };
  const navigation = await import('./navigation.js');
  const { loadTarget, initNavigation } = navigation;
  const opened = () => tab.webview.loadURL.mock.calls.map(([url]) => url);
  // The one page the tab is on, as [file, params].
  const page = () => {
    const url = new URL(opened().at(-1));
    return [url.pathname.split('/').at(-1), Object.fromEntries(url.searchParams)];
  };
  const send = (channel) => {
    if (!tabs.setWebviewEventHandler.mock.calls.length) initNavigation();
    const handler = tabs.setWebviewEventHandler.mock.calls[0][0];
    handler('ipc-message', { tabId: tab.id, channel, args: [] });
  };
  return {
    ...{ loadTarget, navigation, elements, tab, tabs, resolveHns, opened, page, send },
    answer: (r) => answer(r),
  };
}

afterEach(() => {
  Object.assign(global, originals);
});

describe('with the Beta switch off', () => {
  test.each(['hns://sample', 'hns://sample/path?q', 'hns//sample', 'hns:sample', 'hns://site.com'])(
    '%s goes exactly where any unknown scheme goes',
    async (typed) => {
      const visit = async (value) => {
        const { loadTarget, resolveHns, opened } = await setup({ enabled: false });
        loadTarget(value, null, null, TYPED);
        await new Promise(setImmediate);
        expect(resolveHns).not.toHaveBeenCalled();
        return JSON.stringify([opened(), window.externalProtocol.openFromAddressBar.mock.calls]);
      };
      const other = await visit(typed.replace('hns', 'zzz'));
      expect(await visit(typed)).toBe(other.replaceAll('zzz', 'hns'));
    }
  );

  test('reloading a page from when it was on says so, without searching for the name', async () => {
    const { loadTarget, resolveHns, answer, page } = await setup({ enabled: false });
    loadTarget('hns://sample', null, null, { keepsAddressBarEdit: true });
    expect(resolveHns).toHaveBeenCalledWith('sample');
    await answer({ type: 'error', reason: 'off' });
    expect(page()).toEqual(['error.html', { error: 'hns_off', url: 'hns://sample' }]);
  });
});

describe('with the Beta switch on', () => {
  test.each([
    ['the address bar', TYPED],
    ['the workspace address bar', { workspaceAddressBar: true }],
    ['a reload of its error page', { keepsAddressBarEdit: true }],
  ])('from %s: asks the resolver and shows where the name points', async (_from, options) => {
    const { loadTarget, tab, tabs, resolveHns, opened, page, answer } = await setup();
    loadTarget(' HNS://Sample/ ', null, null, options);
    expect(resolveHns.mock.calls).toEqual([['sample']]);
    expect(opened()).toEqual([]);
    expect(tabs.setTabLoading).toHaveBeenLastCalledWith(true, 7);
    expect(tab.navigationState.addressBarSnapshot).toBe('HNS://Sample/');

    await answer(FOUND);
    expect(opened()).toHaveLength(1);
    expect(page()).toEqual([
      'hns-attested.html',
      { name: 'hns://sample', uri: `ipfs://${CID}/`, resolver: 'resolver.example' },
    ]);
    expect(tabs.setTabLoading).toHaveBeenLastCalledWith(false, 7);
    expect(window.externalProtocol.openFromAddressBar).not.toHaveBeenCalled();
  });

  test.each(['hns://site.com', 'hns://sample/path', 'hns//sample', 'hns://', 'hns://onion'])(
    '%s is not looked up, searched for or handed to another app',
    async (typed) => {
      const { loadTarget, resolveHns, opened, page } = await setup();
      loadTarget(typed, null, null, TYPED);
      expect(opened()).toHaveLength(1);
      expect(page()).toEqual(['error.html', { error: 'hns_invalid_address', url: typed }]);
      expect(resolveHns).not.toHaveBeenCalled();
      expect(window.externalProtocol.openFromAddressBar).not.toHaveBeenCalled();
    }
  );

  test('an onion host behind hns:// does not start Tor', async () => {
    const { loadTarget, page } = await setup();
    loadTarget(`hns://${'a'.repeat(56)}.onion`, null, null, TYPED);
    expect(page()[1].error).toBe('hns_invalid_address');
    expect(window.tor.startForOnion).not.toHaveBeenCalled();
  });

  test('ordinary searches that mention hns still search', async () => {
    const { loadTarget, opened } = await setup();
    loadTarget('HNS/USD price', null, null, TYPED);
    expect(new URL(opened().at(-1)).searchParams.get('q')).toBe('HNS/USD price');
  });

  test.each([
    ['a page', { pageInitiated: true }],
    ['a page, with a typed flag', { pageInitiated: true, commitsAddressBar: true }],
    ['a bookmark or a new tab', {}],
  ])('%s cannot start a lookup', async (_from, options) => {
    const { loadTarget, resolveHns, opened, page } = await setup();
    loadTarget('hns://sample', null, null, options);
    expect(resolveHns).not.toHaveBeenCalled();
    expect(opened()).toHaveLength(1);
    expect(page()).toEqual(['error.html', { error: 'hns_not_typed', url: 'hns://sample' }]);
  });

  test.each([
    [{ type: 'error', reason: 'unavailable' }, 'hns_unavailable'],
    [{ type: 'error', reason: 'no-resolver' }, 'hns_no_resolver'],
    [undefined, 'hns_unavailable'],
    [new Error('no handler'), 'hns_unavailable'],
  ])('a failed lookup (%j) lands on its own error page', async (result, error) => {
    const { loadTarget, tabs, opened, page, answer } = await setup();
    loadTarget('hns://sample', null, null, TYPED);
    await answer(result);
    expect(opened()).toHaveLength(1);
    expect(page()).toEqual(['error.html', { error, url: 'hns://sample' }]);
    expect(tabs.setTabLoading).toHaveBeenLastCalledWith(false, 7);
  });

  test('an answer that comes after the tab went elsewhere is dropped', async () => {
    const { loadTarget, tab, tabs, opened, answer } = await setup();
    const release = jest.fn();
    tabs.holdChromeLoad.mockReturnValueOnce(release);
    loadTarget('hns://sample', null, null, TYPED);
    tab.navigationState.requestedNavigationSequence += 1;
    await answer(FOUND);
    expect(opened()).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  test('an answer that comes after the tab was closed is dropped', async () => {
    const { loadTarget, tabs, opened, answer } = await setup();
    loadTarget('hns://sample', null, null, TYPED);
    tabs.getTabById = () => null;
    await answer(FOUND);
    expect(opened()).toEqual([]);
  });

  test("typing it in the Agent workspace's address bar looks it up", async () => {
    const { navigation, elements, resolveHns } = await setup();
    elements['nav-form'] = createElement('form');
    elements['nav-form'].appendChild(createElement('div', { classes: ['address-bar-container'] }));
    navigation.initNavigation();
    navigation.setAgentWorkspaceNavigationProjection(createElement('div'));
    navigation.setAgentWorkspaceNavigationEditable(true);
    elements['address-input'].value = 'hns://sample';
    elements['agent-workspace-nav'].dispatch('submit', { preventDefault: () => {} });
    expect(resolveHns.mock.calls).toEqual([['sample']]);
  });

  test('a Tor window shows its notice and asks nobody', async () => {
    const { loadTarget, resolveHns, page } = await setup({ torWindow: true });
    loadTarget('hns://sample', null, null, TYPED);
    expect(resolveHns).not.toHaveBeenCalled();
    expect(page()[0]).toBe('tor.html');
  });

  test('typed in a tab the Agent owns, it is looked up in a tab of its own', async () => {
    const { loadTarget, tabs, resolveHns } = await setup();
    tabs.isTabAgentOwned.mockReturnValue(true);
    loadTarget('hns://sample', null, null, TYPED);
    expect(tabs.createTab.mock.calls).toEqual([
      ['hns://sample', { loadOptions: { workspaceAddressBar: true } }],
    ]);
    expect(resolveHns).not.toHaveBeenCalled();
    loadTarget('hns://sample');
    expect(tabs.createTab).toHaveBeenLastCalledWith('hns://sample');
  });
});

describe('"Open once"', () => {
  const shown = async () => {
    const ctx = await setup();
    ctx.loadTarget('hns://sample', null, null, TYPED);
    await ctx.answer(FOUND);
    return ctx;
  };

  test('opens the content ID the page shows, and nothing the page sends', async () => {
    const { send, opened, resolveHns } = await shown();
    send('hns:continue');
    expect(opened()).toHaveLength(2);
    expect(opened()[1]).toContain(CID);
    expect(opened()[1]).not.toContain('hns-attested');
    expect(resolveHns).toHaveBeenCalledTimes(1);
  });

  test('asks again once the answer ran out', async () => {
    const { send, opened, resolveHns } = await shown();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    send('hns:continue');
    now.mockRestore();
    expect(opened()).toHaveLength(1);
    expect(resolveHns.mock.calls).toEqual([['sample'], ['sample']]);
  });

  test('asks again on an older page that shows another answer', async () => {
    const { send, tab, opened, resolveHns, loadTarget, answer } = await shown();
    const older = tab.webview.url;
    loadTarget('hns://other', null, null, TYPED);
    await answer({ ...FOUND, cid: 'bafkreiafamzsp5bapvbpmqgich7rdidmw4k7qj2p7247e54re6egincuuy' });
    tab.webview.url = older; // Back
    send('hns:continue');
    expect(opened()).toHaveLength(2);
    expect(resolveHns).toHaveBeenLastCalledWith('sample');
  });

  test.each([
    'https://example.com/pages/hns-attested.html?name=hns://sample',
    'file:///app/src/renderer/pages/ens-unverified.html?name=hns://sample',
  ])('does nothing on %s', async (url) => {
    const { send, tab, opened, resolveHns } = await shown();
    tab.webview.url = url;
    send('hns:continue');
    expect(opened()).toHaveLength(1);
    expect(resolveHns).toHaveBeenCalledTimes(1);
  });

  test('opens nothing once Handshake was switched off', async () => {
    const { send, opened, page, resolveHns, answer } = await shown();
    const { setHandshakeEnabled } = await import('./state.js');
    setHandshakeEnabled(false);
    send('hns:continue');
    expect(opened()).toHaveLength(1);
    expect(resolveHns).toHaveBeenCalledTimes(2);
    await answer({ type: 'error', reason: 'off' });
    expect(page()).toEqual(['error.html', { error: 'hns_off', url: 'hns://sample' }]);
  });

  test('reloading its page asks the resolver again', async () => {
    const { navigation, tab, resolveHns } = await shown();
    tab.webview.reload = jest.fn();
    navigation.reloadPage();
    expect(resolveHns.mock.calls).toEqual([['sample'], ['sample']]);
    expect(tab.webview.reload).not.toHaveBeenCalled();
  });

  test('the settings button opens Advanced', async () => {
    const { send, opened } = await shown();
    send('hns:open-settings');
    expect(opened().at(-1)).toMatch(/\/pages\/settings\.html#advanced$/);
  });
});

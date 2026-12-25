/**
 * Tests for the dApp connection banner. Main's connect prompt (`eth.connect`)
 * is tested with the page prompts (page-prompts.test.js).
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

class FakeClassList {
  constructor() {
    this.classes = new Set();
  }

  add(...names) {
    for (const name of names) this.classes.add(name);
  }

  remove(...names) {
    for (const name of names) this.classes.delete(name);
  }

  contains(name) {
    return this.classes.has(name);
  }

  toggle(name, force) {
    const shouldAdd = force === undefined ? !this.classes.has(name) : !!force;
    if (shouldAdd) this.classes.add(name);
    else this.classes.delete(name);
    return shouldAdd;
  }
}

class FakeElement {
  constructor() {
    this.classList = new FakeClassList();
    this.textContent = '';
    this.listeners = [];
  }

  addEventListener(type, listener) {
    this.listeners.push([type, listener]);
  }

  click() {
    for (const [type, listener] of this.listeners) if (type === 'click') listener();
  }
}

const elementIds = [
  'dapp-connection-banner',
  'dapp-connection-site',
  'dapp-connection-wallet',
  'dapp-connection-disconnect',
  'dapp-auto-approve-badge',
  'dapp-connection-manage',
];

async function loadDappConnect({ activeDisplayUrl = '', activeWebview = null } = {}) {
  jest.resetModules();

  const elements = {};
  for (const id of elementIds) {
    elements[id] = new FakeElement();
    elements[id].classList.add('hidden');
  }
  global.document = {
    getElementById: jest.fn((id) => elements[id] || null),
    addEventListener: jest.fn(),
  };
  global.window = {
    dappPermissions: {
      getPermission: jest.fn().mockResolvedValue({ walletIndex: 0, autoApprove: {} }),
      // Main's answer: true once the site is disconnected.
      revokePermission: jest.fn().mockResolvedValue(true),
      // The read that says whether it was made: as the plain read answers.
      readPermission: jest.fn(async (origin) => ({ read: true, permission: await global.window.dappPermissions.getPermission(origin) })),
    },
    wallet: {
      getDerivedWallets: jest.fn().mockResolvedValue({ success: true, wallets: [{ index: 0, name: 'Main' }] }),
    },
  };

  const provider = {
    getActiveDisplayUrl: jest.fn(() => activeDisplayUrl),
  };
  const sent = [];
  if (activeWebview) activeWebview.send = jest.fn((...args) => sent.push(args));
  jest.doMock('./wallet-state.js', () => ({
    walletState: {},
    registerScreenHider: jest.fn(),
    hideAllSubscreens: jest.fn(),
  }));
  jest.doMock('../sidebar.js', () => ({ open: jest.fn(), isVisible: jest.fn(() => true) }));
  jest.doMock('../dapp-provider.js', () => provider);
  const manage = { showDappPermissions: jest.fn() };
  jest.doMock('./permission-manage.js', () => manage);

  const mod = await import('./dapp-connect.js');
  mod.initDappConnect();
  return { mod, elements, provider, sent, manage };
}

describe('dApp connection banner', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // A key from the permissions list (permission-manage.js) can name a site in
  // another tab: revoking it must leave the visible, still-connected site's
  // banner alone. Revoking the visible site hides the banner. Main tells
  // the site's pages (freedom-core design 0011, PRQ-6): the chrome sends
  // none an event.
  test('disconnecting another site leaves the visible site\'s banner alone, and the chrome tells no page', async () => {
    const visible = {};
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: visible });
    const banner = ctx.elements['dapp-connection-banner'];

    await ctx.mod.updateConnectionBanner();
    expect(banner.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('visible.eth');

    await ctx.mod.disconnectDapp('background.eth');
    expect(global.window.dappPermissions.revokePermission).toHaveBeenCalledWith('background.eth');
    expect(banner.classList.contains('hidden')).toBe(false);

    await ctx.mod.disconnectDapp('visible.eth');
    expect(global.window.dappPermissions.revokePermission).toHaveBeenCalledWith('visible.eth');
    expect(banner.classList.contains('hidden')).toBe(true);
    expect(ctx.sent).toEqual([]);
  });

  // Codex's eighth review of #1599, §4: a Disconnect main doesn't confirm
  // leaves the banner up, says so, and resolves false.
  test.each([
    ['refused', async () => false],
    ['thrown', async () => { throw new Error('core away'); }],
  ])('a Disconnect %s: the banner stays and says so', async (_label, revoke) => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: {} });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.updateConnectionBanner();
    global.window.dappPermissions.revokePermission = jest.fn(revoke);
    expect(await ctx.mod.disconnectDapp()).toBe(false);
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-connection-wallet'].textContent).toBe("Couldn't disconnect. Try again.");
    global.window.dappPermissions.revokePermission = jest.fn(async () => true);
    expect(await ctx.mod.disconnectDapp()).toBe(true);
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  // Codex's ninth review of #1599, §4: a refresh that can't read the site
  // leaves its banner, a failed Disconnect's note with it; and a read from
  // before a Disconnect paints nothing over it.
  test('a failed Disconnect, then a refresh that can\'t read the site: the banner and its note stay', async () => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: {} });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.updateConnectionBanner();
    global.window.dappPermissions.revokePermission = jest.fn(async () => false);
    await ctx.mod.disconnectDapp();
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: false }));
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-connection-wallet'].textContent).toBe("Couldn't disconnect. Try again.");
    // Read again, still connected: the note stays until it goes.
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: true, permission: { walletIndex: 0, autoApprove: {} } }));
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-wallet'].textContent).toBe("Couldn't disconnect. Try again.");
  });

  test('a read from before a Disconnect that goes through paints nothing over it', async () => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: {} });
    await ctx.mod.updateConnectionBanner();
    let wallets;
    global.window.wallet.getDerivedWallets = jest.fn(() => new Promise((resolve) => (wallets = resolve)));
    const reading = ctx.mod.updateConnectionBanner();
    await Promise.resolve();
    await Promise.resolve();
    await ctx.mod.disconnectDapp();
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(true);
    wallets({ success: true, wallets: [{ index: 0, name: 'Main' }] });
    await reading;
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  // Codex's tenth review of #1599, blocker 2: A's Disconnect answering
  // while B's banner read is on its way leaves B's read alone, and no
  // button acts on A once B is in front.
  test.each([
    ['refused', async () => false],
    ['thrown', async () => { throw new Error('core away'); }],
    ['confirmed', async () => true],
  ])("A's Disconnect %s while B's banner read is on its way: B's banner, and its buttons act on B", async (_label, outcome) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await loadDappConnect({ activeDisplayUrl: 'a.eth', activeWebview: {} });
    const banner = ctx.elements['dapp-connection-banner'];
    const api = global.window.dappPermissions;
    global.window.wallet.getDerivedWallets = jest.fn(async () => ({
      success: true,
      wallets: [{ index: 0, name: 'Main' }, { index: 1, name: 'Second' }],
    }));
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('a.eth');

    let revokeA;
    api.revokePermission = jest.fn(() => new Promise((resolve, reject) => (revokeA = () => outcome().then(resolve, reject))));
    ctx.elements['dapp-connection-disconnect'].click();
    expect(api.revokePermission).toHaveBeenCalledWith('a.eth');

    // The user switches to B; its read waits on main.
    ctx.provider.getActiveDisplayUrl.mockReturnValue('b.eth');
    let readB;
    api.readPermission = jest.fn(() => new Promise((resolve) => (readB = resolve)));
    const refreshing = ctx.mod.updateConnectionBanner();
    // A's banner went with A: neither button acts on A meanwhile.
    expect(banner.classList.contains('hidden')).toBe(true);
    ctx.elements['dapp-connection-manage'].click();
    expect(ctx.manage.showDappPermissions).not.toHaveBeenCalled();

    revokeA();
    await new Promise((resolve) => setImmediate(resolve));
    readB({ read: true, permission: { walletIndex: 1, autoApprove: {} } });
    await refreshing;
    await new Promise((resolve) => setImmediate(resolve));

    expect(banner.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('b.eth');
    expect(ctx.elements['dapp-connection-wallet'].textContent).toBe('Second');
    ctx.elements['dapp-connection-manage'].click();
    expect(ctx.manage.showDappPermissions).toHaveBeenCalledWith('b.eth');
    api.revokePermission = jest.fn(async () => true);
    ctx.elements['dapp-connection-disconnect'].click();
    expect(api.revokePermission).toHaveBeenCalledWith('b.eth');
    expect(api.revokePermission).not.toHaveBeenCalledWith('a.eth');
  });

  // Codex's eleventh review of #1599: back on A before A's Disconnect fails,
  // A's fresh read set aside by that answer: A is read again, and its banner
  // says the Disconnect failed.
  test.each([
    ['refused', async () => false],
    ['thrown', async () => { throw new Error('core away'); }],
  ])("A → B → A, A's Disconnect %s after the return: A's banner comes back, saying so", async (_label, outcome) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadDappConnect({ activeDisplayUrl: 'a.eth', activeWebview: {} });
    const api = global.window.dappPermissions;
    const banner = ctx.elements['dapp-connection-banner'];
    await ctx.mod.updateConnectionBanner();
    let revokeA;
    api.revokePermission = jest.fn(() => new Promise((resolve, reject) => (revokeA = () => outcome().then(resolve, reject))));
    ctx.elements['dapp-connection-disconnect'].click();
    ctx.provider.getActiveDisplayUrl.mockReturnValue('b.eth');
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('b.eth');
    ctx.provider.getActiveDisplayUrl.mockReturnValue('a.eth');
    const reads = [];
    api.readPermission = jest.fn(() => new Promise((resolve) => reads.push(resolve)));
    const refreshing = ctx.mod.updateConnectionBanner();
    expect(banner.classList.contains('hidden')).toBe(true);
    revokeA();
    await new Promise((resolve) => setImmediate(resolve));
    for (const resolve of reads) resolve({ read: true, permission: { walletIndex: 0, autoApprove: {} } });
    await refreshing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(banner.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('a.eth');
    expect(ctx.elements['dapp-connection-wallet'].textContent).toBe("Couldn't disconnect. Try again.");
  });

  test("a banner still showing A when B is in front acts on nothing, and is read again for B", async () => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'a.eth', activeWebview: {} });
    const api = global.window.dappPermissions;
    await ctx.mod.updateConnectionBanner();
    // B in front, its refresh not yet run.
    ctx.provider.getActiveDisplayUrl.mockReturnValue('b.eth');
    ctx.elements['dapp-connection-manage'].click();
    ctx.elements['dapp-connection-disconnect'].click();
    expect(ctx.manage.showDappPermissions).not.toHaveBeenCalled();
    expect(api.revokePermission).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(api.readPermission).toHaveBeenLastCalledWith('b.eth');
    expect(ctx.elements['dapp-connection-site'].textContent).toBe('b.eth');
  });

  // Codex's tenth review of #1599: the banner goes by the read that says
  // whether it could be made, not the plain getter.
  test('the plain getter still answering a connection the site read finds gone: the banner goes', async () => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: {} });
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(false);
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: true, permission: null }));
    await ctx.mod.updateConnectionBanner();
    expect(global.window.dappPermissions.readPermission).toHaveBeenCalledWith('visible.eth');
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  test('the banner\'s own Disconnect (no key) revokes the site it shows', async () => {
    const visible = {};
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth', activeWebview: visible });
    const banner = ctx.elements['dapp-connection-banner'];

    await ctx.mod.updateConnectionBanner();
    await ctx.mod.disconnectDapp();
    expect(global.window.dappPermissions.revokePermission).toHaveBeenCalledWith('visible.eth');
    expect(banner.classList.contains('hidden')).toBe(true);
  });

  // The badge shows a site's stored standing rules: Q9's limited ones, which
  // "Always allow" writes from APB-2 (freedom-core design 0012), as well as
  // today's, as the permission screen lists them.
  const RULE = { to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', selector: '0x095ea7b3', chainId: 100, maxValue: '0' };
  test.each([
    ['a limited signing rule', { signing: false, transactions: [], limited: { signing: { grantedAt: 1 }, transactions: [] } }, true],
    [
      'a limited contract rule',
      { signing: false, transactions: [], limited: { signing: null, transactions: [{ ...RULE, grantedAt: 1 }] } },
      true,
    ],
    ["today's signing flag", { signing: true, transactions: [] }, true],
    ["today's contract rule", { signing: false, transactions: [RULE] }, true],
    ['no rule of either kind', { signing: false, transactions: [], limited: { signing: null, transactions: [] } }, false],
    ['no rules at all', undefined, false],
  ])("the auto-approve badge for %s", async (_name, autoApprove, shown) => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth' });
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove });
    await ctx.mod.updateConnectionBanner();
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-auto-approve-badge'].classList.contains('hidden')).toBe(!shown);
  });

  test('a refresh hint for a site that is not on screen paints nothing', async () => {
    const ctx = await loadDappConnect({ activeDisplayUrl: 'visible.eth' });
    await ctx.mod.updateConnectionBanner('background.eth');
    expect(global.window.dappPermissions.getPermission).not.toHaveBeenCalled();
    expect(ctx.elements['dapp-connection-banner'].classList.contains('hidden')).toBe(true);
  });
});

const DAPP_CONNECT_ELEMENT_IDS = [
  'address-input',
  'dapp-auto-approve-badge',
  'dapp-connect-approve',
  'dapp-connect-back',
  'dapp-connect-favicon',
  'dapp-connect-icon',
  'dapp-connection-banner',
  'dapp-connection-disconnect',
  'dapp-connection-manage',
  'dapp-connection-site',
  'dapp-connection-wallet',
  'dapp-connect-reject',
  'dapp-connect-safe-note',
  'dapp-connect-site',
  'dapp-connect-wallet-address',
  'dapp-connect-wallet-btn',
  'dapp-connect-wallet-dropdown',
  'dapp-connect-wallet-list',
  'dapp-connect-wallet-name',
  'dapp-connect-wallet-selector',
  'sidebar-dapp-connect',
];

async function loadDappConnectPrompt() {
  jest.resetModules();

  const elementsById = Object.fromEntries(
    DAPP_CONNECT_ELEMENT_IDS.map((id) => [id, createElement('button')])
  );
  // As in index.html: the prompt starts hidden.
  elementsById['sidebar-dapp-connect'].classList.add('hidden');
  global.document = createDocument({ elementsById });

  global.window = {
    dappPermissions: {
      getPermission: jest.fn().mockResolvedValue(null),
      // The read that says whether it was made: as the plain read answers,
      // and a failed one as unreadable.
      readPermission: jest.fn(async (origin) => {
        try {
          return { read: true, permission: await global.window.dappPermissions.getPermission(origin) };
        } catch {
          return { read: false };
        }
      }),
    },
  };

  jest.doMock('./wallet-state.js', () => ({
    walletState: {
      identityView: createElement('div'),
      activeWalletIndex: 0,
      selectedChainId: 100,
      derivedWallets: [{ index: 0, name: 'Main', address: '0x1111111111111111111111111111111111111111' }],
    },
    registerScreenHider: jest.fn(),
    hideAllSubscreens: jest.fn(),
  }));
  jest.doMock('./wallet-utils.js', () => ({
    escapeHtml: jest.fn((text) => text),
  }));
  jest.doMock('../sidebar.js', () => ({ open: jest.fn(), isVisible: jest.fn(() => true) }));
  // Webviews by committed site; the active one is `provider.active`.
  const provider = { active: null, keys: new Map() };
  jest.doMock('../dapp-provider.js', () => ({
    getActiveDisplayUrl: jest.fn(() => provider.keys.get(provider.active) ?? ''),
  }));
  jest.doMock('./permission-manage.js', () => ({ showDappPermissions: jest.fn() }));

  const mod = await import('./dapp-connect.js');
  mod.initDappConnect();

  const tab = (site) => {
    const webview = {};
    provider.keys.set(webview, site);
    return webview;
  };

  return { mod, elements: elementsById, provider, tab };
}

describe('dapp-connect banner updates', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test("a stale banner lookup never repaints a newer one", async () => {
    const { mod, elements, provider, tab } = await loadDappConnectPrompt();
    let failA;
    window.wallet = { getDerivedWallets: jest.fn(async () => ({ success: true, wallets: [{ index: 0, name: 'Main' }] })) };
    window.dappPermissions.getPermission
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failA = reject)))
      .mockResolvedValue({ walletIndex: 0 });
    provider.active = tab('https://a.example');
    const stale = mod.updateConnectionBanner();
    // The user switches tabs; B's banner completes first.
    provider.active = tab('https://b.example');
    await mod.updateConnectionBanner();
    expect(elements['dapp-connection-site'].textContent).toBe('https://b.example');
    failA(new Error('lookup failed'));
    await stale;
    expect(elements['dapp-connection-banner'].classList.contains('hidden')).toBe(false);
  });
});

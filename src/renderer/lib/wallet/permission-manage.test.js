const originalWindow = global.window;
const originalDocument = global.document;

function htmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.classes = new Set();
  }

  sync() {
    this.el._className = Array.from(this.classes).join(' ');
  }

  add(...names) {
    for (const name of names) this.classes.add(name);
    this.sync();
  }

  remove(...names) {
    for (const name of names) this.classes.delete(name);
    this.sync();
  }

  contains(name) {
    return this.classes.has(name);
  }

  toggle(name, force) {
    const shouldAdd = force === undefined ? !this.classes.has(name) : !!force;
    if (shouldAdd) this.classes.add(name);
    else this.classes.delete(name);
    this.sync();
    return shouldAdd;
  }
}

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.listeners = new Map();
    this.style = {};
    this.classList = new FakeClassList(this);
    this._className = '';
    this._innerHTML = '';
    this._textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.title = '';
    this.type = '';
    this.min = '';
    this.step = '';
  }

  set className(value) {
    this._className = String(value || '');
    this.classList.classes = new Set(this._className.split(/\s+/).filter(Boolean));
  }

  get className() {
    return this._className;
  }

  set textContent(value) {
    this._textContent = value == null ? '' : String(value);
    this._innerHTML = htmlEscape(this._textContent);
  }

  get textContent() {
    return this._textContent;
  }

  set innerHTML(value) {
    this._innerHTML = value == null ? '' : String(value);
    this.children = [];
  }

  get innerHTML() {
    return this._innerHTML;
  }

  appendChild(child) {
    this.children.push(child);
    child.parentNode = this;
    return child;
  }

  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(handler);
  }

  async fire(event, detail = {}) {
    for (const handler of this.listeners.get(event) || []) {
      await handler({ type: event, target: this, ...detail });
    }
  }

  querySelector(selector) {
    return findDescendant(this, selector);
  }

  focus() {}
}

function matchesSelector(el, selector) {
  if (selector.startsWith('.')) return el.classList.contains(selector.slice(1));
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

function findDescendant(root, selector) {
  for (const child of root.children) {
    if (matchesSelector(child, selector)) return child;
    const found = findDescendant(child, selector);
    if (found) return found;
  }
  return null;
}

const permissionElementIds = [
  'sidebar-dapp-permissions',
  'dapp-perms-back',
  'dapp-perms-site',
  'dapp-perms-signing-toggle',
  'dapp-perms-tx-list',
  'dapp-perms-disconnect',
  'sidebar-swarm-permissions',
  'swarm-perms-back',
  'swarm-perms-site',
  'swarm-perms-error',
  'swarm-perms-switches',
  'swarm-perms-publish-toggle',
  'swarm-perms-feeds-toggle',
  'swarm-perms-signing-toggle',
  'swarm-perms-messaging-toggle',
  'swarm-perms-storage-toggle',
  'swarm-perms-identity-note',
  'swarm-perms-identity-unread',
  'swarm-perms-identity-unread-text',
  'swarm-perms-identity-retry',
  'swarm-perms-act-list',
  'swarm-perms-manifest-section',
  'swarm-perms-manifest-list',
  'swarm-perms-disconnect',
  'sidebar-publisher-identity-create',
  'publisher-identity-create-back',
  'publisher-identity-create-cancel',
  'publisher-identity-create-save',
  'publisher-identity-create-origin',
  'publisher-identity-create-label',
  'publisher-identity-create-error',
  'sidebar-x402-permissions',
  'x402-perms-back',
  'x402-perms-site',
  'x402-perms-error',
  'x402-perms-list',
  'x402-perms-revoke-all',
];

function createDocument() {
  const elements = {};
  for (const id of permissionElementIds) {
    elements[id] = new FakeElement();
  }
  return {
    elements,
    createElement: jest.fn((tagName) => new FakeElement(tagName)),
    getElementById: jest.fn((id) => elements[id] || null),
  };
}

function createPermission(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    origin: 'https://pay.example',
    chainId: 8453,
    asset: '0xUSDC',
    capAmount: '10000000',
    spentAmount: '2000000',
    createdAt: now - 60,
    expiresAt: now + 30 * 24 * 60 * 60,
    ...overrides,
  };
}

async function loadPermissionManage(options = {}) {
  jest.resetModules();

  const document = createDocument();
  const identityView = new FakeElement();
  const hideAllSubscreens = jest.fn();
  const registerScreenHider = jest.fn();
  const openSidebarPanel = jest.fn();
  const updateConnectionBanner = jest.fn();
  const updateSwarmConnectionBanner = jest.fn();
  const updateX402ConnectionBanner = jest.fn().mockResolvedValue(undefined);
  const disconnectDapp = jest.fn().mockResolvedValue(undefined);
  const disconnectSwarmApp = jest.fn().mockResolvedValue(undefined);
  const disconnectX402 = jest.fn().mockResolvedValue(undefined);
  const permission = options.permission || createPermission();

  document.elements['sidebar-x402-permissions'].classList.add('hidden');
  document.elements['x402-perms-error'].classList.add('hidden');

  global.document = document;
  global.window = {
    wallet: {
      confirmSigning: jest.fn().mockResolvedValue(
        options.mintResult || { success: true, token: 'cap-edit-token', expiresAt: 0 }
      ),
    },
    dappPermissions: {
      getPermission: jest.fn().mockResolvedValue(null),
      setSigningAutoApprove: jest.fn().mockResolvedValue({ success: true }),
      removeTransactionAutoApprove: jest.fn().mockResolvedValue({ success: true }),
    },
    swarmPermissions: {
      getPermission: jest.fn().mockResolvedValue(null),
      setAutoApprove: jest.fn().mockResolvedValue({ success: true }),
      getActGrants: jest.fn().mockResolvedValue([]),
    },
    electronAPI: {
      x402GetAllPermissions: jest.fn().mockResolvedValue({
        success: true,
        permissions: [permission],
      }),
      x402UpdatePermission: jest.fn().mockResolvedValue(
        options.updateResult || { success: true }
      ),
    },
    tokens: {
      getToken: jest.fn().mockResolvedValue({
        success: true,
        token: options.token || { symbol: 'USDC', decimals: 6 },
      }),
    },
    networks: {
      getChain: jest.fn().mockResolvedValue({
        success: true,
        chain: options.chain || { chainId: 8453, name: 'Base' },
      }),
    },
  };

  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView },
    hideAllSubscreens,
    registerScreenHider,
  }));
  jest.doMock('../sidebar.js', () => ({ open: openSidebarPanel }));
  jest.doMock('./dapp-connect.js', () => ({
    updateConnectionBanner,
    disconnectDapp,
  }));
  jest.doMock('./swarm-connect.js', () => ({
    updateSwarmConnectionBanner,
    disconnectSwarmApp,
  }));
  jest.doMock('./dapp-x402.js', () => ({
    updateX402ConnectionBanner,
    disconnectX402,
  }));
  // A module a test mocks, or the real one: a mock outlives resetModules,
  // so one a test doesn't ask for is dropped.
  for (const [option, path] of [
    ['identitySelector', './publisher-identity-selector.js'],
    ['identityCreate', './publisher-identity-create.js'],
    ['vaultUnlock', './vault-unlock.js'],
  ]) {
    if (options[option]) jest.doMock(path, () => options[option]);
    else jest.dontMock(path);
  }

  const mod = await import('./permission-manage.js');
  mod.initPermissionManage();

  return {
    mod,
    document,
    elements: document.elements,
    identityView,
    hideAllSubscreens,
    openSidebarPanel,
    updateX402ConnectionBanner,
    disconnectX402,
    disconnectSwarmApp,
    electronAPI: global.window.electronAPI,
    wallet: global.window.wallet,
  };
}

describe('permission-manage x402 subscreen', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const NARROW_ONLY =
    'An auto-pay cap can only be lowered here. To raise it, set a new cap when you next approve a payment.';

  test('renders active caps, and lowers a cap through the core, with no confirmation (X402-2b)', async () => {
    const ctx = await loadPermissionManage();

    await ctx.mod.showX402Permissions('https://pay.example');

    const list = ctx.elements['x402-perms-list'];
    const block = list.children[0];
    const capInput = block.querySelector('input');

    expect(ctx.hideAllSubscreens).toHaveBeenCalled();
    expect(ctx.openSidebarPanel).toHaveBeenCalled();
    expect(ctx.elements['sidebar-x402-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    expect(ctx.elements['x402-perms-site'].textContent).toBe('https://pay.example');
    expect(block.querySelector('.x402-perm-asset-name').textContent).toBe('USDC');
    expect(block.querySelector('.x402-perm-usage-summary').textContent).toBe('2 of 10 USDC spent');
    expect(capInput.value).toBe('10');
    // The field offers nothing above the cap, and the pane says why.
    expect(capInput.max).toBe('10');
    expect(capInput.disabled).toBeFalsy();
    expect(block.querySelector('.x402-perm-meta').textContent).toMatch(/lower this cap or shorten its window here/);
    expect(block.querySelector('.x402-perm-meta').textContent).toMatch(/To raise either, set a new cap/);

    capInput.value = '5';
    await capInput.fire('change');

    // A narrowing, the core's: no confirmation is minted for it.
    expect(ctx.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402UpdatePermission).toHaveBeenCalledWith({
      origin: 'https://pay.example',
      chainId: 8453,
      asset: '0xUSDC',
      capAmount: '5000000',
    });
    expect(ctx.updateX402ConnectionBanner).toHaveBeenCalledWith('https://pay.example');
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(true);
  });

  test.each([['25'], ['10']])('an amount of %s, not below the cap, is refused in the pane and never sent', async (whole) => {
    const ctx = await loadPermissionManage();
    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');

    capInput.value = whole;
    await capInput.fire('change');

    expect(ctx.electronAPI.x402UpdatePermission).not.toHaveBeenCalled();
    expect(capInput.value).toBe('10');
    expect(ctx.elements['x402-perms-error'].textContent).toBe(NARROW_ONLY);
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(false);
  });

  test('the window offers the current one and only shorter ones; a shorter one goes to the core', async () => {
    const ctx = await loadPermissionManage();
    await ctx.mod.showX402Permissions('https://pay.example');
    const windowSelect = ctx.elements['x402-perms-list'].children[0].querySelector('select');
    const current = 30 * 24 * 60 * 60 + 60;

    // The cap's own window (not a preset) and the presets shorter than it.
    expect(windowSelect.children.map((o) => Number(o.value))).toEqual([86400, 7 * 86400, 30 * 86400, current]);
    expect(windowSelect.children.find((o) => o.selected).value).toBe(String(current));
    expect(windowSelect.children.map((o) => o.textContent)).toEqual(['1 day', '7 days', '30 days', 'Current']);

    windowSelect.value = '86400';
    await windowSelect.fire('change');
    expect(ctx.electronAPI.x402UpdatePermission).toHaveBeenCalledWith({
      origin: 'https://pay.example',
      chainId: 8453,
      asset: '0xUSDC',
      windowSeconds: 86400,
    });

    // A longer window, however it got there, is refused unsent.
    ctx.electronAPI.x402UpdatePermission.mockClear();
    windowSelect.value = String(365 * 86400);
    await windowSelect.fire('change');
    expect(ctx.electronAPI.x402UpdatePermission).not.toHaveBeenCalled();
    expect(windowSelect.value).toBe(String(current));
    expect(ctx.elements['x402-perms-error'].textContent).toBe(NARROW_ONLY);
  });

  test("a narrowing the core refuses shows its refusal and refreshes the views", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage({
      updateResult: { success: false, error: 'Not a narrowing.' },
    });
    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');

    capInput.value = '5';
    await capInput.fire('change');

    expect(ctx.elements['x402-perms-error'].textContent).toBe('Not a narrowing.');
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(false);
    expect(ctx.updateX402ConnectionBanner).toHaveBeenCalledWith('https://pay.example');
  });

  test('revokes all x402 caps for the current origin and closes the subscreen', async () => {
    const ctx = await loadPermissionManage();

    await ctx.mod.showX402Permissions('https://pay.example');
    await ctx.elements['x402-perms-revoke-all'].fire('click');

    expect(ctx.disconnectX402).toHaveBeenCalledWith('https://pay.example');
    expect(ctx.elements['sidebar-x402-permissions'].classList.contains('hidden')).toBe(true);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });
});

// freedom-core design 0011, PRQ-5a: main sets a site's signing rule from the
// user's "always allow" on a signing prompt. Here it can only be turned off.
describe('permission-manage: the signing rule can only be turned off here (0011 PRQ-5a)', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('an off rule shows disabled; an on rule turns off, and stays off', async () => {
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: false } });
    await ctx.mod.showDappPermissions('https://app.example');
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);

    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: true } });
    await ctx.mod.showDappPermissions('https://app.example');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    toggle.checked = false;
    await toggle.fire('change');
    await Promise.resolve();
    expect(global.window.dappPermissions.setSigningAutoApprove).toHaveBeenCalledWith('https://app.example', false);
    expect(toggle.disabled).toBe(true);
  });

  // freedom-core design 0012, Q9 (APB-2): "Always allow" stores the limited
  // rule, which shows as on, and turns off here like today's flag.
  test('a limited signing rule shows on, and turns off', async () => {
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({
      walletIndex: 0,
      autoApprove: { signing: false, transactions: [], limited: { signing: { grantedAt: 1 }, transactions: [] } },
    });
    await ctx.mod.showDappPermissions('https://app.example');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    toggle.checked = false;
    await toggle.fire('change');
    await Promise.resolve();
    expect(global.window.dappPermissions.setSigningAutoApprove).toHaveBeenCalledWith('https://app.example', false);
  });

  test('turning it on asks main for nothing', async () => {
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: false } });
    await ctx.mod.showDappPermissions('https://app.example');
    toggle.checked = true;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(global.window.dappPermissions.setSigningAutoApprove).not.toHaveBeenCalled();
  });
});

// freedom-core design 0011, PRQ-7b: main grants Swarm messaging from the
// user's decision on its own messaging prompt. Here it can only be revoked.
describe('permission-manage: Swarm messaging can only be revoked here (0011 PRQ-7b)', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  async function showSwarm(ctx, granted) {
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({
        origin: 'bzz://aaaa',
        autoApprove: {},
        ...(granted ? { messaging: { grantedAt: 1 } } : {}),
      }),
      revokeMessaging: jest.fn().mockResolvedValue(true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    return ctx.elements['swarm-perms-messaging-toggle'];
  }

  test('no grant shows disabled, and turning it on asks main for nothing', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, false);
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    toggle.checked = true;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
  });

  test('a grant can be revoked, and then shows disabled', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    // Main's reading after the revoke: no messaging.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.revokeMessaging).toHaveBeenCalledWith('bzz://aaaa');
    expect(toggle.disabled).toBe(true);
  });

  test('a revoke main answers false for shows messaging as main reads it', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    const { getPermission, revokeMessaging } = global.window.swarmPermissions;
    revokeMessaging.mockResolvedValue(false);
    getPermission.mockClear();
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    expect(getPermission).toHaveBeenCalledWith('bzz://aaaa');
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
  });

  test("a revoke main can't confirm puts the switch back on", async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    global.window.swarmPermissions.revokeMessaging.mockRejectedValue(
      new Error("Couldn't read this site's Swarm permission from the identity core")
    );
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
  });
});

// #1416: main grants Swarm storage from the user's decision on its own
// storage prompt, as messaging. Here it can only be revoked.
describe('permission-manage: Swarm storage can only be revoked here (#1416)', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  async function showSwarm(ctx, granted) {
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({
        origin: 'bzz://aaaa',
        autoApprove: {},
        ...(granted ? { storage: { grantedAt: 1, batches: {} } } : {}),
      }),
      revokeStorage: jest.fn().mockResolvedValue(true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    return ctx.elements['swarm-perms-storage-toggle'];
  }

  test('no grant shows disabled, and turning it on asks main for nothing', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, false);
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    toggle.checked = true;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(global.window.swarmPermissions.revokeStorage).not.toHaveBeenCalled();
  });

  test('a grant can be revoked, and then shows disabled', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    // Main's reading after the revoke: no storage grant.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.revokeStorage).toHaveBeenCalledWith('bzz://aaaa');
    expect(toggle.disabled).toBe(true);
  });

  test('a revoke main answers false for shows storage as main reads it', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    const { getPermission, revokeStorage } = global.window.swarmPermissions;
    revokeStorage.mockResolvedValue(false);
    getPermission.mockClear();
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    expect(getPermission).toHaveBeenCalledWith('bzz://aaaa');
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
  });

  test("a revoke main can't confirm puts the switch back on", async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    global.window.swarmPermissions.revokeStorage.mockRejectedValue(
      new Error("Couldn't read this site's Swarm permission from the identity core")
    );
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
  });
});

// Publishing's rule is turned on only by "Always allow" on main's publish
// prompt (freedom-core design 0011, PRQ-7c): the site's screen only turns
// it off.
describe('the Swarm auto-approve toggles: publish (PRQ-7c), feeds and signing (PRQ-7d)', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  async function showSwarm(ctx, publish, type = 'publish') {
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { [type]: publish } }),
      setAutoApprove: jest.fn().mockResolvedValue(true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    return ctx.elements[`swarm-perms-${type}-toggle`];
  }

  test.each(['publish', 'feeds', 'signing'])('%s: off shows disabled, and turning it on asks main for nothing', async (type) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, false, type);
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    toggle.checked = true;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(global.window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
  });

  test.each(['publish', 'feeds', 'signing'])('%s: on can be turned off, and then shows disabled', async (type) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, type);
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    // Main's reading after the change: the rule off.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { [type]: false } });
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('bzz://aaaa', type, false);
    expect(toggle.disabled).toBe(true);
  });

  // A miss in main's mirror once made main answer false with nothing sent,
  // while the rule stayed on in the core: a change main can't confirm keeps
  // the switch on, and one it found nothing for shows main's own reading.
  test.each(['publish', 'feeds', 'signing'])("%s: a turn-off main can't confirm puts the switch back on", async (type) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, type);
    global.window.swarmPermissions.setAutoApprove.mockRejectedValue(
      new Error("Couldn't read this site's Swarm permission from the identity core")
    );
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
  });

  test.each(['publish', 'feeds', 'signing'])('%s: a turn-off main answers false for shows the controls as main reads them', async (type) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, type);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    setAutoApprove.mockResolvedValue(false);
    // Main reads the rule still on: the switch shows it, not the click.
    getPermission.mockClear();
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { [type]: true } });
    toggle.checked = false;
    await toggle.fire('change');
    expect(getPermission).toHaveBeenCalledWith('bzz://aaaa');
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
  });

  // A change can fail after the core made it (its read back, a restart):
  // the switch, put back on, then shows main's reading where it has one.
  test.each(['publish', 'feeds', 'signing'])('%s: a turn-off that failed after the core made it shows main\'s reading', async (type) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, type);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    setAutoApprove.mockRejectedValue(new Error('The identity core restarted'));
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { [type]: false } });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
  });

  // Main's reading is confirmed (swarm:get-permission): none is the core
  // holding no connection, and a read that fails says so.
  test('a turn-off that failed, then main reading no connection: every switch shows off', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    setAutoApprove.mockRejectedValue(new Error('The identity core restarted'));
    getPermission.mockResolvedValue(null);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
  });

  test("a turn-off that failed, then a read that fails: the switch stays back on, and the screen says it couldn't read the site", async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    setAutoApprove.mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core"));
    getPermission.mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core"));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    const error = ctx.elements['swarm-perms-error'];
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([
      false,
      "Couldn't read this site's permissions from the identity core. What's shown may be out of date.",
    ]);
    // The next reading clears it.
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true } });
    setAutoApprove.mockResolvedValue(false);
    toggle.checked = false;
    await toggle.fire('change');
    expect(error.classList.contains('hidden')).toBe(true);
  });

  test("a site the core can't be asked about opens with no switches, and says so", async () => {
    const ctx = await loadPermissionManage();
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core")),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-perms-switches'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(false);
  });
});

// Activating another identity switches the site's signer: main turns its
// feed rule off, saved and confirmed, before the switch (feed-store.js
// `switchingSigner`). The renderer writes nothing of it, and every claim a
// note makes about the site now (the active identity, the feed rule) comes
// from the screen's final reads, never from the change's answer.
describe('permission-manage: an identity change shows the site as main reads it after', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const IDENTITIES = Object.freeze([
    { id: 'a', label: 'Identity A', mode: 'app-scoped', stored: true },
    { id: 'b', label: 'Identity B', mode: 'app-scoped', stored: true },
  ]);
  const C = Object.freeze({ id: 'c', label: 'Identity C', mode: 'app-scoped', stored: true });
  const READS_OFF = (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: false } });
  const READS_ON = (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: true } });
  const READ_FAILS = (getPermission) => getPermission.mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core"));
  const REFUSED =
    "Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable)";

  /**
   * The site's screen, its feed rule on, identity A active of A and B. The
   * identities main reads follow the change: B active once activated, C
   * once created. `activation` overrides main's answer to the switch;
   * `created`, the create dialog's (null for nothing); `identitiesAfter`,
   * what the identities read says after the change; `reread`, what the
   * permission read says.
   */
  async function change({ create = false, activation = null, created, identitiesAfter = null, reread = null, extra = {} } = {}) {
    const selector = { handlers: null };
    let current = { activeIdentityId: 'a', identities: [...IDENTITIES] };
    const createAnswer = created !== undefined ? created : { activeIdentityId: 'c', identities: [...IDENTITIES, C], feedAutoApprove: 'off' };
    const ctx = await loadPermissionManage({
      identityCreate: {
        showPublisherIdentityCreate: jest.fn(async () => {
          if (createAnswer) current = { activeIdentityId: createAnswer.activeIdentityId, identities: createAnswer.identities };
          return createAnswer;
        }),
      },
      identitySelector: {
        ...jest.requireActual('./publisher-identity-selector.js'),
        BEE_WALLET_IDENTITY_ID: 'bee-wallet',
        getActivePublisherIdentity: (state) => state?.identities?.find((identity) => identity.id === state.activeIdentityId) ?? null,
        identityLabel: (identity) => identity?.label ?? 'Identity',
        renderPublisherIdentitySelector: (_element, state, handlers) => {
          selector.state = state;
          selector.handlers = handlers;
        },
      },
      ...extra,
    });
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: true } }),
      setAutoApprove: jest.fn().mockResolvedValue(true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async () => current),
      activateFeedIdentity: jest.fn(async () => {
        if (activation) return activation;
        current = { activeIdentityId: 'b', identities: [...IDENTITIES] };
        return { ...current, feedAutoApprove: 'off' };
      }),
      createAppScopedIdentity: jest.fn(),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect(toggle.checked).toBe(true);
    reread?.(global.window.swarmPermissions.getPermission);
    if (identitiesAfter) global.window.swarmFeedStore.getOriginIdentities.mockResolvedValue(identitiesAfter);
    const readsBefore = global.window.swarmFeedStore.getOriginIdentities.mock.calls.length;
    if (create) await selector.handlers.onCreateAppScoped();
    else await selector.handlers.onSelect({ id: 'b' });
    // Main wrote the feed rule with the switch: the renderer writes none.
    expect(global.window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
    return {
      ctx,
      selector,
      shown: () => [toggle.checked, toggle.disabled],
      note: () => ctx.elements['swarm-perms-identity-note'].textContent,
      identitiesReadAfter: () => global.window.swarmFeedStore.getOriginIdentities.mock.calls.length - readsBefore,
    };
  }

  test.each([
    ['activating', false, 'Identity B is now active. Feed auto-approve is off.'],
    ['creating', true, 'Identity C was created. Identity C is now active. Feed auto-approve is off.'],
  ])('%s: the note says what the final reads show, the switch too', async (_name, create, said) => {
    const { shown, note } = await change({ create, reread: READS_OFF });
    expect({ shown: shown(), note: note() }).toEqual({ shown: [false, true], note: said });
  });

  test("the answer says B, the final read says A: the note says A", async () => {
    const { note } = await change({ reread: READS_OFF, identitiesAfter: { activeIdentityId: 'a', identities: [...IDENTITIES] } });
    expect(note()).toBe('Identity A is now active. Feed auto-approve is off.');
  });

  test("the switch made, then the permission read failing: the switch off as main answered, no claim on the rule", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { shown, note, ctx } = await change({ reread: READ_FAILS });
    expect({ shown: shown(), note: note(), error: ctx.elements['swarm-perms-error'].classList.contains('hidden') }).toEqual({
      shown: [false, true],
      note: 'Identity B is now active.',
      error: false,
    });
  });

  test('a switch main refused: the note says why, then the site as read', async () => {
    const { shown, note } = await change({ activation: Promise.reject(new Error(REFUSED)), reread: READS_ON });
    expect({ shown: shown(), note: note() }).toEqual({
      shown: [true, false],
      note: "The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable) Identity A is active. Feed auto-approve is on.",
    });
  });

  // Another tab's feed prompt can switch the signer while this screen
  // stays open: a later refresh reads the identities with the switches, so
  // the selector and the note both say who is active now.
  test("another tab switches back to A with \"Always allow\", then Publish turned off: the selector and the note say A, feeds on", async () => {
    const { ctx, selector, note } = await change({
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, feeds: false } }),
    });
    expect([selector.state.activeIdentityId, note()]).toEqual(['b', 'Identity B is now active. Feed auto-approve is off.']);
    // The site's feed prompt, in another tab: A, with "Always allow".
    global.window.swarmFeedStore.getOriginIdentities.mockResolvedValue({ activeIdentityId: 'a', identities: [...IDENTITIES] });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: false, feeds: true } });
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    expect({ selected: selector.state.activeIdentityId, note: note() }).toEqual({
      selected: 'a',
      note: 'Identity A is now active. Feed auto-approve is on.',
    });
    // B is no longer the active one: picking it switches again.
    await selector.handlers.onSelect({ id: 'b' });
    expect(global.window.swarmFeedStore.activateFeedIdentity).toHaveBeenCalledTimes(2);
  });

  // The same, but the vault locked (its timer) before Publish is turned
  // off: the switches are read, the identities aren't. The screen claims no
  // identity active, B's included, and offers Unlock: the screen's own
  // unlock, then every reading afresh, after which the selector and the
  // note follow main.
  test('the same with the vault locked first: no identity shown active, then Unlock, and the selector and the note say A', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const showVaultUnlock = jest.fn();
    const { ctx, selector, note } = await change({
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, feeds: false } }),
      extra: { vaultUnlock: { showVaultUnlock } },
    });
    expect([selector.state.activeIdentityId, note()]).toEqual(['b', 'Identity B is now active. Feed auto-approve is off.']);
    // The site's feed prompt, in another tab: A, with "Always allow". Then
    // the vault locks.
    const store = global.window.swarmFeedStore;
    store.getOriginIdentities.mockRejectedValue(
      new Error("Error invoking remote method 'swarm:get-origin-identities': Error: The vault is locked")
    );
    global.window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: false, feeds: true } });
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    const unread = ctx.elements['swarm-perms-identity-unread'];
    const retry = ctx.elements['swarm-perms-identity-retry'];
    expect({
      selected: selector.state.activeIdentityId,
      listed: selector.state.identities.map((identity) => identity.id),
      note: note(),
      switches: [publish.checked, ctx.elements['swarm-perms-feeds-toggle'].checked],
      unread: [unread.classList.contains('hidden'), ctx.elements['swarm-perms-identity-unread-text'].textContent, retry.textContent],
    }).toEqual({
      selected: null,
      listed: ['a', 'b'],
      note: 'Feed auto-approve is on.',
      switches: [false, true],
      unread: [false, "The vault is locked, so this site's publisher identity can't be read. No identity is shown as active.", 'Unlock'],
    });
    // Unlock.
    showVaultUnlock.mockImplementation(async () => {
      global.window.identity.getStatus.mockResolvedValue({ isUnlocked: true });
      store.getOriginIdentities.mockResolvedValue({ activeIdentityId: 'a', identities: [...IDENTITIES] });
    });
    await retry.fire('click');
    expect(showVaultUnlock).toHaveBeenCalledWith('bzz://aaaa');
    expect({ selected: selector.state.activeIdentityId, note: note(), unread: unread.classList.contains('hidden') }).toEqual({
      selected: 'a',
      note: 'Identity A is now active. Feed auto-approve is on.',
      unread: true,
    });
    // B is not the active one: picking it switches.
    await selector.handlers.onSelect({ id: 'b' });
    expect(store.activateFeedIdentity).toHaveBeenCalledTimes(2);
  });

  // While no identity is known active, a pick goes to main, even of the one
  // read active last (B here): another tab may have switched since.
  test("the identities read failing: none shown active, Retry offered, and picking B, last read active, is sent", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx, selector, note } = await change({
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, feeds: false } }),
    });
    const store = global.window.swarmFeedStore;
    store.getOriginIdentities.mockRejectedValueOnce(
      new Error("Error invoking remote method 'swarm:get-origin-identities': Error: The feed store is unreadable")
    );
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    const unread = ctx.elements['swarm-perms-identity-unread'];
    expect({
      selected: selector.state.activeIdentityId,
      note: note(),
      unread: [
        unread.classList.contains('hidden'),
        ctx.elements['swarm-perms-identity-unread-text'].textContent,
        ctx.elements['swarm-perms-identity-retry'].textContent,
      ],
    }).toEqual({
      selected: null,
      note: 'Feed auto-approve is off.',
      unread: [false, "Couldn't read this site's publisher identity. No identity is shown as active.", 'Retry'],
    });
    await selector.handlers.onSelect({ id: 'b' });
    expect(store.activateFeedIdentity).toHaveBeenCalledTimes(2);
    expect({ selected: selector.state.activeIdentityId, note: note(), unread: unread.classList.contains('hidden') }).toEqual({
      selected: 'b',
      note: 'Identity B is now active. Feed auto-approve is off.',
      unread: true,
    });
  });

  // B active, its feed rule on (a feed prompt's "Always allow" for B). The
  // vault locks, Publish goes off, then the user picks B from the list
  // kept: the pick is sent, and main, which can't read the site's signer,
  // refuses it unsent (feed-store.js `switchingSigner`): the rule stays on,
  // and the screen offers Unlock.
  const LOCKED_READ = "Error invoking remote method 'swarm:get-origin-identities': Error: Vault must be unlocked to derive publisher keys";
  const B_FEEDS_ON = (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, feeds: true } });

  test('B active with feeds on, the vault locked, Publish off, then B picked: main refuses it, the rule stays on, Unlock offered', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx, selector, note } = await change({ reread: B_FEEDS_ON });
    const store = global.window.swarmFeedStore;
    store.getOriginIdentities.mockRejectedValue(new Error(LOCKED_READ));
    global.window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: false, feeds: true } });
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    store.activateFeedIdentity.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: this site's identities couldn't be read (Vault must be unlocked to derive publisher keys)."
      )
    );
    await selector.handlers.onSelect({ id: 'b' });
    expect({
      sent: store.activateFeedIdentity.mock.calls.length,
      feeds: ctx.elements['swarm-perms-feeds-toggle'].checked,
      note: note(),
      unread: [ctx.elements['swarm-perms-identity-unread'].classList.contains('hidden'), ctx.elements['swarm-perms-identity-retry'].textContent],
    }).toEqual({
      sent: 2,
      feeds: true,
      note: "The identity was not changed: this site's identities couldn't be read (Vault must be unlocked to derive publisher keys). Feed auto-approve is on.",
      unread: [false, 'Unlock'],
    });
  });

  // Main reads the signer itself: B picked while B is the site's signer
  // comes back without `feedAutoApprove: 'off'`, its rule as it was.
  test('the identities read failing, then B picked while main has B: kept, the note says B is active, feeds still on', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx, selector, note } = await change({ reread: B_FEEDS_ON });
    const store = global.window.swarmFeedStore;
    store.getOriginIdentities.mockRejectedValueOnce(new Error("Error invoking remote method 'swarm:get-origin-identities': Error: The feed store is unreadable"));
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: false, feeds: true } });
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    expect(selector.state.activeIdentityId).toBeNull();
    store.activateFeedIdentity.mockResolvedValueOnce({ activeIdentityId: 'b', identities: [...IDENTITIES] });
    await selector.handlers.onSelect({ id: 'b' });
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect({
      sent: store.activateFeedIdentity.mock.calls.length,
      selected: selector.state.activeIdentityId,
      feeds: [feeds.checked, feeds.disabled],
      note: note(),
      unread: ctx.elements['swarm-perms-identity-unread'].classList.contains('hidden'),
    }).toEqual({ sent: 2, selected: 'b', feeds: [true, false], note: 'Identity B is active. Feed auto-approve is on.', unread: true });
  });

  // The sidebar closed (wallet-ui.js closes every screen) while Unlock's
  // first read waits: that opening is dropped, as with Back, so no unlock
  // prompt opens the sidebar again.
  test('the sidebar closed while Unlock reads the site: no unlock prompt, the sidebar stays closed', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const showVaultUnlock = jest.fn().mockResolvedValue(undefined);
    const { ctx } = await change({
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, feeds: false } }),
      extra: { vaultUnlock: { showVaultUnlock } },
    });
    global.window.swarmFeedStore.getOriginIdentities.mockRejectedValue(new Error(LOCKED_READ));
    global.window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: false, feeds: false } });
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    expect(ctx.elements['swarm-perms-identity-retry'].textContent).toBe('Unlock');
    let answer;
    global.window.swarmPermissions.getPermission.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve({ origin: 'bzz://aaaa', autoApprove: {} })))
    );
    const opens = ctx.openSidebarPanel.mock.calls.length;
    const unlocking = ctx.elements['swarm-perms-identity-retry'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    ctx.mod.closeSwarmPerms();
    answer();
    await unlocking;
    expect({
      unlockPrompts: showVaultUnlock.mock.calls.length,
      opens: ctx.openSidebarPanel.mock.calls.length - opens,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
    }).toEqual({ unlockPrompts: 0, opens: 0, shown: false });
  });

  // The note's feed sentence is said again at each later reading: turning
  // feeds off after a refusal says it's off.
  test("a refusal's note, then feeds turned off: the note says the rule is off", async () => {
    const { ctx, shown, note } = await change({ activation: Promise.reject(new Error(REFUSED)), reread: READS_ON });
    expect(note()).toMatch(/ Feed auto-approve is on\.$/);
    READS_OFF(global.window.swarmPermissions.getPermission);
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    toggle.checked = false;
    await toggle.fire('change');
    expect({ shown: shown(), note: note() }).toEqual({
      shown: [false, true],
      note: "The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable) Identity A is active. Feed auto-approve is off.",
    });
  });

  // Main takes the rule off before it makes an identity; if the making then
  // fails, the switches are read again all the same.
  test('the screen making an identity, refused after main took the rule off: the switch as main reads it', async () => {
    const ctx = await loadPermissionManage();
    let asked = false;
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: !asked } })),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: null, identities: [] }),
      createAppScopedIdentity: jest.fn(async () => {
        asked = true;
        throw new Error('Vault must be unlocked to derive publisher keys Feed auto-approve was turned off first, and stays off.');
      }),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
  });

  test('a switch the core failed after main took the rule off: the note says it failed, then the site as read', async () => {
    const { shown, note } = await change({
      reread: READS_OFF,
      activation: Promise.reject(
        new Error(
          "Error invoking remote method 'swarm:activate-feed-identity': Error: Vault must be unlocked to derive publisher keys Feed auto-approve was turned off first, and stays off."
        )
      ),
    });
    expect({ shown: shown(), note: note() }).toEqual({
      shown: [false, true],
      note: "Couldn't change the identity: Vault must be unlocked to derive publisher keys Feed auto-approve was turned off first, and stays off. Identity A is active. Feed auto-approve is off.",
    });
  });

  test('the create dialog answering nothing: every switch and the identities read again, no note', async () => {
    const { shown, note, ctx, identitiesReadAfter } = await change({ create: true, created: null, reread: READS_OFF });
    expect({
      shown: shown(),
      note: note(),
      identitiesReadAgain: identitiesReadAfter() > 0,
      shownAgain: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
    }).toEqual({ shown: [false, true], note: '', identitiesReadAgain: true, shownAgain: true });
  });

  // A site with no identity, its feed rule on: the screen asks main for one
  // only if the site still has none (`ifNoIdentity`); main takes the rule
  // off first, and the screen reads its switches again.
  test('the screen making an identity for a site with none: ifNoIdentity, then the switches as main reads them', async () => {
    const ctx = await loadPermissionManage();
    const identities = [{ id: 'a', label: 'Identity A', mode: 'app-scoped', stored: true }];
    let made = false;
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: !made } })),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: null, identities: [] }),
      createAppScopedIdentity: jest.fn(async () => {
        made = true;
        return { activeIdentityId: 'a', identities, feedAutoApprove: 'off' };
      }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect(global.window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledWith('bzz://aaaa', { ifNoIdentity: true });
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
  });

  // The real create dialog: Back while its Save is out answers nothing; the
  // screen reads the site again, and those reads (ordered behind the Save
  // by main's lock) show what the Save made.
  test('Back during the real dialog\'s Save: the screen shows what main made, read after it', async () => {
    const ctx = await loadPermissionManage({
      identitySelector: {
        ...jest.requireActual('./publisher-identity-selector.js'),
        renderPublisherIdentitySelector: (_element, state, handlers) => {
          ctx_selector.state = state;
          ctx_selector.handlers = handlers;
        },
      },
    });
    const create = await import('./publisher-identity-create.js');
    create.initPublisherIdentityCreate();
    let saved;
    const save = new Promise((resolve) => (saved = resolve));
    let current = { activeIdentityId: 'a', identities: [{ id: 'a', label: 'Identity A', mode: 'app-scoped', stored: true }] };
    const afterSave = async (read) => {
      await save;
      return read();
    };
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: current.activeIdentityId === 'a' } })),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async () => current),
      createAppScopedIdentity: jest.fn(async () => {
        await save;
        current = { activeIdentityId: 'c', identities: [...current.identities, { id: 'c', label: 'Saved', mode: 'app-scoped', stored: true }] };
        return { ...current, feedAutoApprove: 'off' };
      }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    // From here, the screen's reads answer only after the Save: main's lock.
    global.window.swarmPermissions.getPermission.mockImplementation(() =>
      afterSave(async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: current.activeIdentityId === 'a' } }))
    );
    global.window.swarmFeedStore.getOriginIdentities.mockImplementation(() => afterSave(async () => current));
    const creating = ctx_selector.handlers.onCreateAppScoped();
    ctx.elements['publisher-identity-create-label'].value = 'Saved';
    const saving = ctx.elements['publisher-identity-create-save'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    await ctx.elements['publisher-identity-create-back'].fire('click');
    saved();
    await Promise.all([creating, saving]);
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect({ active: ctx_selector.state.activeIdentityId, feeds: [toggle.checked, toggle.disabled], note: ctx.elements['swarm-perms-identity-note'].textContent }).toEqual({
      active: 'c',
      feeds: [false, true],
      note: '',
    });
  });
});

// The test above's selector, as the screen last rendered it.
const ctx_selector = { state: null, handlers: null };

// The switches come from one reading of the site's permission, and a
// refresh that a later change began after drops its reading.
describe('permission-manage: one reading for every Swarm switch', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const READING = Object.freeze({ origin: 'bzz://aaaa', autoApprove: { publish: true }, messaging: { grantedAt: 1 } });

  async function showSwarm(ctx, overrides) {
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue(READING),
      setAutoApprove: jest.fn().mockResolvedValue(true),
      revokeMessaging: jest.fn().mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core")),
      ...overrides,
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    return {
      publish: ctx.elements['swarm-perms-publish-toggle'],
      messaging: ctx.elements['swarm-perms-messaging-toggle'],
    };
  }

  // While a publish revoke queued meanwhile is out, main hides the whole
  // grant: a separate messaging read could find none, so there is none.
  test('messaging, after a revoke that failed, shows from the reading the rules come from', async () => {
    const ctx = await loadPermissionManage();
    const { messaging } = await showSwarm(ctx);
    expect(messaging.checked).toBe(true);
    messaging.checked = false;
    await messaging.fire('change');
    expect([messaging.checked, messaging.disabled]).toEqual([true, false]);
  });

  // Every change ends with main's confirmed reading, and only the newest
  // renders: a later change can't leave an earlier one's switch unpainted.
  test('publish failing with its read out, then messaging turned off: publish ends shown as main reads it', async () => {
    const ctx = await loadPermissionManage();
    const { publish, messaging } = await showSwarm(ctx);
    const { getPermission, setAutoApprove, revokeMessaging } = global.window.swarmPermissions;
    // The core made publish's change, but its answer was lost.
    setAutoApprove.mockRejectedValue(new Error('The identity core restarted'));
    revokeMessaging.mockResolvedValue(true);
    const reads = [];
    getPermission.mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
    publish.checked = false;
    const publishing = publish.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    // Publish is back on while its read is out; messaging is turned off.
    expect([publish.checked, reads.length]).toEqual([true, 1]);
    messaging.checked = false;
    const revoking = messaging.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads.length).toBe(2);
    // Both reads answer with the core's state: publish and messaging off.
    const after = { origin: 'bzz://aaaa', autoApprove: { publish: false } };
    for (const answer of reads) answer(after);
    await Promise.all([publishing, revoking]);
    expect({ publish: [publish.checked, publish.disabled], messaging: [messaging.checked, messaging.disabled] }).toEqual({
      publish: [false, true],
      messaging: [false, true],
    });
  });
});

// Each opening of the Swarm screen is its own: a step begun for one site
// (an identity change, an ACT rule removed) that finishes after the user
// has moved to another neither shows there nor cancels its reads.
describe('permission-manage: a step begun for one site never shows on another', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const A = 'bzz://aaaa';
  const B = 'bzz://bbbb';
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const ACT = Object.freeze({ publicKey: `02${'a'.repeat(64)}`, address: '0xabc', grantedAt: 1 });

  /**
   * Two sites' screens on one sidebar. `reading[origin]` is main's reading
   * of a site: a value, or a function giving a promise to hold it.
   */
  async function twoSites({ reading, actGrants = {}, manifests = {} }) {
    const selector = { handlers: null };
    const identities = [
      { id: 'a', label: 'Identity A', mode: 'app-scoped', stored: true },
      { id: 'b', label: 'Identity B', mode: 'app-scoped', stored: true },
    ];
    const createIdentity = jest.fn().mockResolvedValue({
      activeIdentityId: 'c',
      identities: [{ id: 'c', label: 'Identity C', mode: 'app-scoped', stored: true }],
      feedAutoApprove: 'off',
    });
    const showVaultUnlock = jest.fn().mockResolvedValue(undefined);
    const ctx = await loadPermissionManage({
      identityCreate: { showPublisherIdentityCreate: createIdentity },
      vaultUnlock: { showVaultUnlock },
      identitySelector: {
        ...jest.requireActual('./publisher-identity-selector.js'),
        BEE_WALLET_IDENTITY_ID: 'bee-wallet',
        getActivePublisherIdentity: (state) => state?.identities?.find((identity) => identity.id === state.activeIdentityId) ?? null,
        identityLabel: (identity) => identity?.label ?? 'Identity',
        renderPublisherIdentitySelector: (_element, _state, handlers) => {
          selector.handlers = handlers;
        },
      },
    });
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn((origin) => (typeof reading[origin] === 'function' ? reading[origin]() : Promise.resolve(reading[origin]))),
      getActGrants: jest.fn(async (origin) => actGrants[origin] || []),
      setAutoApprove: jest.fn().mockResolvedValue(true),
      revokeAct: jest.fn().mockResolvedValue(true),
    });
    global.window.swarmManifest = {
      get: jest.fn(async (origin) => {
        const record = manifests[origin];
        if (record instanceof Error) throw record;
        return record || null;
      }),
      useIndividual: jest.fn().mockResolvedValue({}),
    };
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities }),
      activateFeedIdentity: jest.fn().mockResolvedValue({ activeIdentityId: 'b', identities, feedAutoApprove: 'off' }),
      createAppScopedIdentity: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities }),
    };
    return { ctx, selector, createIdentity, showVaultUnlock, identities };
  }

  /** A promise and the function that settles it. */
  const held = () => {
    let settle;
    const promise = new Promise((resolve) => (settle = resolve));
    return { promise, settle };
  };

  // Main makes the switch and its feed write whatever the screen shows
  // (feed-store.js `switchingSigner`, tested there): here, whether held at
  // the switch itself or at the read after it, nothing of A's change shows
  // on B, and the renderer writes nothing.
  test.each([
    ['activating', 'the switch itself', false],
    ['activating', 'the read after it', false],
    ['creating', 'the switch itself', true],
    ['creating', 'the read after it', true],
  ])('%s an identity on A, held at %s, while B opens: B shows no note of it, and its own switch', async (_name, holdAt, create) => {
    const reading = {
      [A]: { origin: A, autoApprove: { feeds: true } },
      [B]: { origin: B, autoApprove: { feeds: true } },
    };
    const { ctx, selector, createIdentity, identities } = await twoSites({ reading });
    await ctx.mod.showSwarmPermissions(A);
    const onA = selector.handlers;
    const hold = held();
    const answer = create
      ? { activeIdentityId: 'c', identities: [{ id: 'c', label: 'Identity C', mode: 'app-scoped', stored: true }], feedAutoApprove: 'off' }
      : { activeIdentityId: 'b', identities, feedAutoApprove: 'off' };
    if (holdAt === 'the switch itself') {
      if (create) createIdentity.mockReturnValue(hold.promise.then(() => answer));
      else global.window.swarmFeedStore.activateFeedIdentity.mockReturnValue(hold.promise.then(() => answer));
    } else {
      reading[A] = () => hold.promise.then(() => ({ origin: A, autoApprove: { feeds: false } }));
    }
    const changing = create ? onA.onCreateAppScoped() : onA.onSelect({ id: 'b' });
    await tick();
    // Back, then B, whose feed rule is on.
    ctx.mod.closeSwarmPerms();
    await ctx.mod.showSwarmPermissions(B);
    hold.settle();
    await changing;
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect({
      site: ctx.elements['swarm-perms-site'].textContent,
      feeds: [toggle.checked, toggle.disabled],
      note: ctx.elements['swarm-perms-identity-note'].textContent,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
      rendererWrites: global.window.swarmPermissions.setAutoApprove.mock.calls,
    }).toEqual({ site: B, feeds: [true, false], note: '', shown: true, rendererWrites: [] });
  });

  test('no identity is made for a site the user left before its lookup answered', async () => {
    const reading = {
      [A]: { origin: A, autoApprove: { feeds: true } },
      [B]: { origin: B, autoApprove: { feeds: true } },
    };
    const { ctx, identities } = await twoSites({ reading });
    const lookupA = held();
    global.window.swarmFeedStore.getOriginIdentities.mockImplementation((origin) =>
      origin === A ? lookupA.promise.then(() => ({ activeIdentityId: null, identities: [] })) : Promise.resolve({ activeIdentityId: 'a', identities })
    );
    const openingA = ctx.mod.showSwarmPermissions(A);
    await tick();
    ctx.mod.closeSwarmPerms();
    await ctx.mod.showSwarmPermissions(B);
    lookupA.settle();
    await openingA;
    expect(global.window.swarmFeedStore.createAppScopedIdentity).not.toHaveBeenCalled();
    expect(ctx.elements['swarm-perms-site'].textContent).toBe(B);
  });

  // B's opening begins while A's is still on its way: A neither makes an
  // identity nor shows, even though its view is the screen's until B's
  // first read answers.
  test("A's lookup finding no identity while B's first read is held: A makes none, and never shows", async () => {
    const reading = {
      [A]: { origin: A, autoApprove: { feeds: true } },
      [B]: { origin: B, autoApprove: { feeds: true } },
    };
    const { ctx, identities } = await twoSites({ reading });
    const screen = ctx.elements['sidebar-swarm-permissions'];
    screen.classList.add('hidden');
    const lookupA = held();
    global.window.swarmFeedStore.getOriginIdentities.mockImplementation((origin) =>
      origin === A ? lookupA.promise.then(() => ({ activeIdentityId: null, identities: [] })) : Promise.resolve({ activeIdentityId: 'a', identities })
    );
    const openingA = ctx.mod.showSwarmPermissions(A);
    await tick();
    const readB = held();
    reading[B] = () => readB.promise.then(() => ({ origin: B, autoApprove: { feeds: true } }));
    const openingB = ctx.mod.showSwarmPermissions(B);
    await tick();
    lookupA.settle();
    await openingA;
    expect({
      created: global.window.swarmFeedStore.createAppScopedIdentity.mock.calls,
      shown: !screen.classList.contains('hidden'),
    }).toEqual({ created: [], shown: false });
    readB.settle();
    await openingB;
    expect({ site: ctx.elements['swarm-perms-site'].textContent, shown: !screen.classList.contains('hidden') }).toEqual({
      site: B,
      shown: true,
    });
  });

  test('Back while an opening reads the vault status: it never opens', async () => {
    const { ctx } = await twoSites({ reading: { [A]: { origin: A, autoApprove: {} } } });
    const screen = ctx.elements['sidebar-swarm-permissions'];
    screen.classList.add('hidden');
    const statusA = held();
    global.window.identity.getStatus.mockImplementationOnce(() => statusA.promise.then(() => ({ isUnlocked: true })));
    const openingA = ctx.mod.showSwarmPermissions(A);
    await tick();
    await ctx.elements['swarm-perms-back'].fire('click');
    statusA.settle();
    await openingA;
    expect({
      shown: !screen.classList.contains('hidden'),
      reads: global.window.swarmPermissions.getPermission.mock.calls.length,
    }).toEqual({ shown: false, reads: 1 });
  });

  // Disconnect closes only the screen it was pressed on: A's, finishing
  // after the user opened B, leaves B's open.
  test("A's disconnect finishing after B opened: B's screen stays", async () => {
    const reading = {
      [A]: { origin: A, autoApprove: { publish: true } },
      [B]: { origin: B, autoApprove: { publish: true } },
    };
    const { ctx } = await twoSites({ reading });
    await ctx.mod.showSwarmPermissions(A);
    const done = held();
    ctx.disconnectSwarmApp.mockReturnValue(done.promise);
    const disconnecting = ctx.elements['swarm-perms-disconnect'].fire('click');
    await tick();
    await ctx.mod.showSwarmPermissions(B);
    done.settle();
    await disconnecting;
    expect({
      disconnected: ctx.disconnectSwarmApp.mock.calls,
      site: ctx.elements['swarm-perms-site'].textContent,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
    }).toEqual({ disconnected: [[A]], site: B, shown: true });
  });

  test('no unlock prompt for an opening a later one replaced', async () => {
    const reading = {
      [A]: { origin: A, autoApprove: {} },
      [B]: { origin: B, autoApprove: {} },
    };
    const { ctx, showVaultUnlock } = await twoSites({ reading });
    const statusA = held();
    global.window.identity.getStatus
      .mockImplementationOnce(() => statusA.promise.then(() => ({ isUnlocked: false })))
      .mockResolvedValue({ isUnlocked: true });
    const openingA = ctx.mod.showSwarmPermissions(A);
    await tick();
    await ctx.mod.showSwarmPermissions(B);
    statusA.settle();
    await openingA;
    expect(showVaultUnlock).not.toHaveBeenCalled();
    expect(ctx.elements['swarm-perms-site'].textContent).toBe(B);
  });

  test('A\'s ACT removal finishing during B\'s "Ask each time" read: B\'s switches as main reads B', async () => {
    const reading = {
      [A]: { origin: A, autoApprove: {}, act: { [ACT.publicKey]: { grantedAt: 1 } } },
      [B]: { origin: B, autoApprove: { publish: true } },
    };
    const { ctx } = await twoSites({
      reading,
      actGrants: { [A]: [ACT] },
      manifests: { [B]: { acknowledged: { publish: { decision: 'managed' } } } },
    });
    await ctx.mod.showSwarmPermissions(A);
    // A's Remove, its revoke held.
    let finishRevoke = null;
    global.window.swarmPermissions.revokeAct.mockImplementation(() => new Promise((resolve) => (finishRevoke = resolve)));
    const removeA = ctx.elements['swarm-perms-act-list'].children[0].children[1];
    const removing = removeA.fire('click');
    await tick();
    expect(finishRevoke).toEqual(expect.any(Function));
    // Back, then B: "Ask each time" for publish, its read held.
    ctx.mod.closeSwarmPerms();
    await ctx.mod.showSwarmPermissions(B);
    let answerB = null;
    reading[B] = () => new Promise((resolve) => (answerB = resolve));
    const askB = ctx.elements['swarm-perms-manifest-list'].children[0].children[1];
    const asking = askB.fire('click');
    await tick();
    expect(answerB).toEqual(expect.any(Function));
    // A's removal finishes now, then B's read answers: publish off.
    finishRevoke(true);
    await removing;
    answerB({ origin: B, autoApprove: { publish: false } });
    await asking;
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    expect({ site: ctx.elements['swarm-perms-site'].textContent, publish: [publish.checked, publish.disabled] }).toEqual({
      site: B,
      publish: [false, true],
    });
  });

  test("a manifest record that can't be read when the screen opens: it opens, saying it couldn't read the site", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx } = await twoSites({
      reading: { [A]: { origin: A, autoApprove: { publish: true } } },
      manifests: { [A]: new Error("Couldn't read the manifest record") },
    });
    await ctx.mod.showSwarmPermissions(A);
    const error = ctx.elements['swarm-perms-error'];
    expect({
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
      switches: !ctx.elements['swarm-perms-switches'].classList.contains('hidden'),
      publish: ctx.elements['swarm-perms-publish-toggle'].checked,
      error: [error.classList.contains('hidden'), error.textContent],
    }).toEqual({
      shown: true,
      switches: true,
      publish: true,
      error: [false, "Couldn't read this site's permissions from the identity core. What's shown may be out of date."],
    });
  });

  // Each manifest row as shown: its label, and its button's text and title.
  const manifestRows = (ctx) =>
    ctx.elements['swarm-perms-manifest-list'].children
      .filter((row) => row.className === 'perms-toggle-row')
      .map((row) => row.children.map((child) => (child.tagName === 'BUTTON' ? [child.textContent, child.title] : child.textContent)));

  // A manifest's publish allow, then the user turned publish off and picked
  // "Always allow" on a later publish prompt: the rule is the site's own
  // (detached from the manifest), the managed acknowledgement stays.
  // Releasing the manifest leaves that rule on, so the row says so before
  // and after, and its button says it removes the manifest's allow only.
  test("a manifest row whose rule is the user's own says so, before and after the manifest's allow is removed", async () => {
    const reading = { [A]: { origin: A, autoApprove: { publish: true } } };
    const manifests = {
      [A]: {
        managed: { connection: ['publish'] },
        acknowledged: { publish: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
        detached: { 'autoApprove.publish': true },
        revision: 2,
      },
    };
    const { ctx } = await twoSites({ reading, manifests });
    global.window.swarmManifest.useIndividual.mockImplementation(async () => {
      manifests[A] = {
        managed: {},
        acknowledged: { publish: { decision: 'individual', source: 'sheet', decidedAt: 2 } },
        detached: { 'autoApprove.publish': true, connection: true },
        revision: 3,
      };
      return true;
    });
    await ctx.mod.showSwarmPermissions(A);
    expect(manifestRows(ctx)).toEqual([
      [
        'publish · allowed by manifest · always allowed by you',
        ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: “Always allow”."],
      ],
    ]);
    await ctx.elements['swarm-perms-manifest-list'].children[0].children[1].fire('click');
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    expect({
      released: global.window.swarmManifest.useIndividual.mock.calls,
      rows: manifestRows(ctx),
      publish: [publish.checked, publish.disabled],
    }).toEqual({
      released: [[A, 'publish']],
      rows: [['publish · individual approvals · always allowed by you']],
      publish: [true, false],
    });
    // The rule's own switch turns it off, and the row follows.
    reading[A] = { origin: A, autoApprove: { publish: false } };
    publish.checked = false;
    await publish.fire('change');
    expect(manifestRows(ctx)).toEqual([['publish · individual approvals']]);
  });

  // A's screen, Back, then B's, whose first read answers and whose second
  // times out: nothing of A shows on B, and no control of A's, held from
  // before or on B's screen, writes A.
  test("A's rows never show on B, and nothing clickable writes A, even with B's second read timing out", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const MANAGED = {
      managed: { connection: ['publish'], 'autoApprove.publish': ['publish'] },
      acknowledged: { publish: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
      revision: 1,
    };
    let readsOfB = 0;
    const reading = {
      [A]: { origin: A, autoApprove: { publish: true }, act: { [ACT.publicKey]: { grantedAt: 1 } } },
      [B]: () => {
        readsOfB += 1;
        return readsOfB === 1
          ? Promise.resolve({ origin: B, autoApprove: { publish: true } })
          : Promise.reject(new Error("Couldn't read this site's Swarm permission from the identity core (timed out)"));
      },
    };
    const { ctx, selector, createIdentity } = await twoSites({ reading, actGrants: { [A]: [ACT] }, manifests: { [A]: MANAGED, [B]: MANAGED } });
    await ctx.mod.showSwarmPermissions(A);
    const askA = ctx.elements['swarm-perms-manifest-list'].children[0].children[1];
    const removeA = ctx.elements['swarm-perms-act-list'].children[0].children[1];
    const onA = selector.handlers;
    expect([askA.textContent, removeA.textContent]).toEqual(['Ask each time', 'Remove']);
    await ctx.elements['swarm-perms-back'].fire('click');
    const manifestList = ctx.elements['swarm-perms-manifest-list'];
    // Back clears A's rows.
    expect({
      rows: manifestList.children.length,
      manifest: ctx.elements['swarm-perms-manifest-section'].classList.contains('hidden'),
      actRows: ctx.elements['swarm-perms-act-list'].children.length,
    }).toEqual({ rows: 0, manifest: true, actRows: 0 });
    // B's own manifest read failing too: still none of A's.
    global.window.swarmManifest.get.mockRejectedValueOnce(new Error("Couldn't read the manifest record"));
    await ctx.mod.showSwarmPermissions(B);
    expect({ rows: manifestList.children.length, actRows: ctx.elements['swarm-perms-act-list'].children.length }).toEqual({ rows: 0, actRows: 0 });
    readsOfB = 0;
    await ctx.mod.showSwarmPermissions(B);
    expect({
      site: ctx.elements['swarm-perms-site'].textContent,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
      error: !ctx.elements['swarm-perms-error'].classList.contains('hidden'),
      switches: !ctx.elements['swarm-perms-switches'].classList.contains('hidden'),
      rows: manifestRows(ctx),
      actRows: ctx.elements['swarm-perms-act-list'].children.length,
      reads: readsOfB,
    }).toEqual({
      site: B,
      shown: true,
      error: true,
      switches: false,
      // B's own record, nothing claimed of B's own allows.
      rows: [['publish · allowed by manifest', ['Remove manifest allow', "Removes only the manifest's allow: anything you allowed yourself stays on."]]],
      actRows: 0,
      reads: 2,
    });
    expect(manifestList.children.some((row) => row.children.includes(askA))).toBe(false);
    // Every control A's screen had, then every one on B's.
    await askA.fire('click');
    await removeA.fire('click');
    await onA.onSelect({ id: 'b' });
    await onA.onCreateAppScoped();
    for (const row of manifestList.children) for (const child of row.children) if (child.tagName === 'BUTTON') await child.fire('click');
    await selector.handlers.onSelect({ id: 'b' });
    const store = global.window.swarmFeedStore;
    const writes = [
      ...global.window.swarmManifest.useIndividual.mock.calls,
      ...global.window.swarmPermissions.revokeAct.mock.calls,
      ...global.window.swarmPermissions.setAutoApprove.mock.calls,
      ...store.activateFeedIdentity.mock.calls,
      ...store.createAppScopedIdentity.mock.calls,
      ...createIdentity.mock.calls,
    ];
    expect(writes.filter(([origin]) => origin === A)).toEqual([]);
    expect(global.window.swarmManifest.useIndividual.mock.calls).toEqual([[B, 'publish']]);
  });

  // Each piece a request needs to go without a prompt, and whose it is:
  // "always allowed by you" only when every piece is on and the user's
  // own; the button says what of the user's stays on after the manifest's
  // allow goes, or asks each time when nothing does.
  test.each([
    [
      // The send rule goes with the access the manifest holds.
      'messaging: the grant the manifest holds, the send rule the user\'s own',
      'messaging',
      { messagingGrant: ['messaging'] },
      { messaging: true, autoApprove: { messaging: true } },
      ['messaging · allowed by manifest', ['Ask each time', '']],
    ],
    [
      'messaging: the grant the user\'s own, the send rule off',
      'messaging',
      {},
      { messaging: true, autoApprove: { messaging: false } },
      ['messaging · allowed by manifest', ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: messaging access."]],
    ],
    [
      'messaging: the grant and the send rule both the user\'s own',
      'messaging',
      {},
      { messaging: true, autoApprove: { messaging: true } },
      [
        'messaging · allowed by manifest · always allowed by you',
        ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: messaging access, “Always allow” for sends."],
      ],
    ],
    [
      'messaging: both the manifest\'s',
      'messaging',
      { messagingGrant: ['messaging'], 'autoApprove.messaging': ['messaging'] },
      { messaging: true, autoApprove: { messaging: true } },
      ['messaging · allowed by manifest', ['Ask each time', '']],
    ],
    [
      'storage: the grant the user\'s own, the rule the manifest holds',
      'storage',
      { 'autoApprove.storage': ['storage'] },
      { storage: { grantedAt: 1 }, autoApprove: { storage: true } },
      ['storage · allowed by manifest', ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: storage access."]],
    ],
    [
      'storage: the grant and the rule both the user\'s own',
      'storage',
      {},
      { storage: { grantedAt: 1 }, autoApprove: { storage: true } },
      [
        'storage · allowed by manifest · always allowed by you',
        ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: storage access, “Always allow” for storage."],
      ],
    ],
  ])('%s', async (_name, capability, managed, permission, row) => {
    const { ctx } = await twoSites({
      reading: { [A]: { origin: A, ...permission } },
      manifests: {
        [A]: {
          managed: { connection: [capability], ...managed },
          acknowledged: { [capability]: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
          revision: 1,
        },
      },
    });
    await ctx.mod.showSwarmPermissions(A);
    expect(manifestRows(ctx)).toEqual([row]);
  });

  // Feed writes need the feed grant as well as the rule: with the manifest
  // owning the last feed grant, the rule the user turned on again isn't an
  // allow of the user's alone.
  test.each([
    [
      'the manifest owns the last feed grant, the user turned the rule on again',
      { feedGrant: ['feeds'] },
      ['feeds · allowed by manifest', ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: “Always allow”."]],
    ],
    [
      'the feed grant and the rule both the user\'s own',
      {},
      [
        'feeds · allowed by manifest · always allowed by you',
        ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: feed access, “Always allow”."],
      ],
    ],
  ])('feeds: %s', async (_name, managed, row) => {
    const { ctx, identities } = await twoSites({
      reading: { [A]: { origin: A, autoApprove: { feeds: true } } },
      manifests: {
        [A]: {
          managed: { connection: ['feeds'], identity: ['feeds'], ...managed },
          acknowledged: { feeds: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
          detached: { 'autoApprove.feeds': true },
          revision: 2,
        },
      },
    });
    global.window.swarmFeedStore.getOriginIdentities.mockResolvedValue({ activeIdentityId: 'a', identities, feedGranted: true });
    await ctx.mod.showSwarmPermissions(A);
    expect(manifestRows(ctx)).toEqual([row]);
  });

  test('a manifest row whose rule the manifest holds: "Ask each time", nothing said of the user', async () => {
    const { ctx } = await twoSites({
      reading: { [A]: { origin: A, autoApprove: { publish: true } } },
      manifests: {
        [A]: {
          managed: { connection: ['publish'], 'autoApprove.publish': ['publish'] },
          acknowledged: { publish: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
          revision: 1,
        },
      },
    });
    await ctx.mod.showSwarmPermissions(A);
    expect(manifestRows(ctx)).toEqual([['publish · allowed by manifest', ['Ask each time', '']]]);
  });
});

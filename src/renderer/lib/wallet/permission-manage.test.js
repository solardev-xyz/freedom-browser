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
  'swarm-perms-act-list',
  'swarm-perms-manifest-section',
  'swarm-perms-manifest-list',
  'swarm-perms-disconnect',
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
  if (options.identitySelector) jest.doMock('./publisher-identity-selector.js', () => options.identitySelector);
  if (options.identityCreate) jest.doMock('./publisher-identity-create.js', () => options.identityCreate);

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

// Activating another identity turns the site's feed rule off (its signer
// changed), as its switch does: the note says so only once main has it off.
describe('permission-manage: activating a Swarm identity turns feed auto-approve off, truthfully', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  /**
   * The site's screen, its feed rule on, with identities A and B; then
   * `act`: B activated (the default), or an app-scoped identity C created.
   * `reread(getPermission)` sets what main reads of the site after the
   * screen showed.
   */
  async function activate(setAutoApprove, { reread = null, create = false } = {}) {
    const selector = { handlers: null };
    const created = {
      activeIdentityId: 'c',
      identities: [{ id: 'c', label: 'Identity C', mode: 'app-scoped', stored: true }],
    };
    const ctx = await loadPermissionManage({
      identityCreate: { showPublisherIdentityCreate: jest.fn().mockResolvedValue(created) },
      identitySelector: {
        BEE_WALLET_IDENTITY_ID: 'bee-wallet',
        getActivePublisherIdentity: (state) => state?.identities?.find((identity) => identity.id === state.activeIdentityId) ?? null,
        identityLabel: (identity) => identity?.label ?? 'Identity',
        renderPublisherIdentitySelector: (_element, _state, handlers) => {
          selector.handlers = handlers;
        },
      },
    });
    const identities = [
      { id: 'a', label: 'Identity A', mode: 'app-scoped', stored: true },
      { id: 'b', label: 'Identity B', mode: 'app-scoped', stored: true },
    ];
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: true } }),
      setAutoApprove,
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities }),
      activateFeedIdentity: jest.fn().mockResolvedValue({ activeIdentityId: 'b', identities }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    expect(toggle.checked).toBe(true);
    reread?.(global.window.swarmPermissions.getPermission);
    if (create) {
      await selector.handlers.onCreateAppScoped();
    } else {
      await selector.handlers.onSelect({ id: 'b' });
      expect(global.window.swarmFeedStore.activateFeedIdentity).toHaveBeenCalledWith('bzz://aaaa', 'b');
    }
    expect(setAutoApprove).toHaveBeenCalledWith('bzz://aaaa', 'feeds', false);
    return {
      toggle,
      note: ctx.elements['swarm-perms-identity-note'].textContent,
      closed: ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
    };
  }

  test('turned off: the switch shows it, and the note says so', async () => {
    const { toggle, note } = await activate(jest.fn().mockResolvedValue(true), {
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: false } }),
    });
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(note).toBe('Identity B is now active. Feed auto-approve was turned off.');
  });

  test("one main can't confirm keeps the switch on, and the note says it isn't off", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, note } = await activate(
      jest.fn().mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core"))
    );
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    expect(note).toBe('Identity B is now active. Feed auto-approve could not be turned off: try its switch again.');
  });

  // The note says what main's reading after the failure shows, or that
  // there was none: never "try again" for a rule main reads off.
  test('one that failed after the core made it: the switch and the note say the rule is off', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, note } = await activate(jest.fn().mockRejectedValue(new Error('The identity core restarted')), {
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: false } }),
    });
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(note).toBe('Identity B is now active. Feed auto-approve is off.');
  });

  test('one that failed, with a read of the site after that fails: the note says it could not be confirmed', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, note } = await activate(
      jest.fn().mockRejectedValue(new Error("Couldn't read this site's Swarm permission from the identity core")),
      { reread: (getPermission) => getPermission.mockRejectedValue(new Error('gone')) }
    );
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    expect(note).toBe('Identity B is now active. Freedom could not confirm feed auto-approve is off: try its switch again.');
  });

  // Main answers false for a site the core holds no connection for. The
  // switch and the note follow main's reading after; a read that fails is
  // no reason to skip the note, or to close the screen after an identity
  // was made.
  test.each([
    ['activating', false, 'Identity B is now active.'],
    ['creating', true, 'Identity C was created and selected.'],
  ])('%s, main answering false, then a read that fails: the switch back on, the note unconfirmed, the screen stays', async (_name, create, lead) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { toggle, note, closed } = await activate(jest.fn().mockResolvedValue(false), {
      create,
      reread: (getPermission) => getPermission.mockRejectedValue(new Error('gone')),
    });
    expect({ shown: [toggle.checked, toggle.disabled], note, closed }).toEqual({
      shown: [true, false],
      note: `${lead} Freedom could not confirm feed auto-approve is off: try its switch again.`,
      closed: false,
    });
  });

  test.each([
    ['off', { feeds: false }, [false, true], 'Feed auto-approve is off.'],
    ['on', { feeds: true }, [true, false], 'Feed auto-approve could not be turned off: try its switch again.'],
  ])('main answering false, then a reading with the rule %s: the switch and the note follow it', async (_name, autoApprove, shown, said) => {
    const { toggle, note } = await activate(jest.fn().mockResolvedValue(false), {
      reread: (getPermission) => getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove }),
    });
    expect({ shown: [toggle.checked, toggle.disabled], note }).toEqual({ shown, note: `Identity B is now active. ${said}` });
  });
});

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
    const ctx = await loadPermissionManage({
      identityCreate: {
        showPublisherIdentityCreate: jest.fn().mockResolvedValue({
          activeIdentityId: 'c',
          identities: [{ id: 'c', label: 'Identity C', mode: 'app-scoped', stored: true }],
        }),
      },
      identitySelector: {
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
      activateFeedIdentity: jest.fn().mockResolvedValue({ activeIdentityId: 'b', identities }),
    };
    return { ctx, selector };
  }

  test.each([
    ['activating', false],
    ['creating', true],
  ])('%s an identity on A, its read out while B opens: B shows no note of it, and its own switch', async (_name, create) => {
    const reading = {
      [A]: { origin: A, autoApprove: { feeds: true } },
      [B]: { origin: B, autoApprove: { feeds: true } },
    };
    const { ctx, selector } = await twoSites({ reading });
    await ctx.mod.showSwarmPermissions(A);
    const onA = selector.handlers;
    // Main turns A's feed rule off; its read of A after is held.
    let answerA = null;
    reading[A] = () => new Promise((resolve) => (answerA = resolve));
    const changing = create ? onA.onCreateAppScoped() : onA.onSelect({ id: 'b' });
    await tick();
    expect(answerA).toEqual(expect.any(Function));
    // Back, then B, whose feed rule is on.
    ctx.mod.closeSwarmPerms();
    await ctx.mod.showSwarmPermissions(B);
    answerA({ origin: A, autoApprove: { feeds: false } });
    await changing;
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    const note = ctx.elements['swarm-perms-identity-note'];
    expect({
      site: ctx.elements['swarm-perms-site'].textContent,
      feeds: [toggle.checked, toggle.disabled],
      note: note.textContent,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
    }).toEqual({ site: B, feeds: [true, false], note: '', shown: true });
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
});

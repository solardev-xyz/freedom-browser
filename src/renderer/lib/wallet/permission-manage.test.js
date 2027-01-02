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

  setAttribute(name, value) {
    (this.attributes ||= new Map()).set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes?.delete(name);
  }

  getAttribute(name) {
    return this.attributes?.get(name) ?? null;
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
  'dapp-perms-error',
  'sidebar-swarm-permissions',
  'swarm-perms-back',
  'swarm-perms-site',
  'swarm-perms-error',
  'swarm-perms-switches',
  'swarm-perms-publish-toggle',
  'swarm-perms-feeds-toggle',
  'swarm-perms-signing-toggle',
  'swarm-perms-feeds-reason',
  'swarm-perms-feeds-reason-text',
  'swarm-perms-feeds-remove',
  'swarm-perms-signing-reason',
  'swarm-perms-signing-reason-text',
  'swarm-perms-signing-remove',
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

// The Swarm screen reads a site with main's confirmed read (#1629,
// swarm:get-permission): the record, messaging, storage and the ACT
// publishers in it; null for no connection; a rejection when the core
// can't confirm it. #1599's tests had one read that said whether it was
// made (`{ read, permission }`): this answers getPermission as that read
// did.
const SWARM_READ_FAILED = "Couldn't read this site's Swarm permission from the identity core";
function confirmedSwarmRead(answer) {
  return jest.fn(async () => {
    if (answer?.read !== true) throw new Error(SWARM_READ_FAILED);
    return answer.permission;
  });
}

// What the Swarm screen says when its read of the site fails (#1629).
const SWARM_UNREADABLE = "Couldn't read this site's permissions from the identity core. What's shown may be out of date.";

// Another screen taking the sidebar, as wallet-state's screens do: every
// registered hider runs (hideAllSubscreens), the turn moves to it, and it
// covers the home. The merged Swarm screen knows it was left by its hider
// having closed it (#1629's openings).
function takeOverSidebar(ctx) {
  for (const [hide] of ctx.registerScreenHider.mock.calls) hide();
  ctx.sidebar.turn += 1;
  ctx.sidebar.successor = true;
  ctx.identityView.classList.add('hidden');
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
  const disconnectDapp = jest.fn().mockResolvedValue(true);
  const disconnectSwarmApp = jest.fn().mockResolvedValue(true);
  const disconnectX402 = jest.fn().mockResolvedValue(true);
  const permission = options.permission || createPermission();

  document.elements['sidebar-x402-permissions'].classList.add('hidden');
  document.elements['x402-perms-error'].classList.add('hidden');
  document.elements['dapp-perms-error'].classList.add('hidden');
  document.elements['swarm-perms-error'].classList.add('hidden');

  global.document = document;
  // The window's events (`tokens:changed`), for a test to fire.
  const windowListeners = {};
  global.window = {
    addEventListener: (type, fn) => {
      (windowListeners[type] ||= []).push(fn);
    },
    wallet: {
      confirmSigning: jest.fn().mockResolvedValue(
        options.mintResult || { success: true, token: 'cap-edit-token', expiresAt: 0 }
      ),
    },
    dappPermissions: {
      getPermission: jest.fn().mockResolvedValue(null),
      // Main's answer: true once the rule is turned off.
      setSigningAutoApprove: jest.fn().mockResolvedValue(true),
      removeTransactionAutoApprove: jest.fn().mockResolvedValue(true),
      // The read that says whether it was made: as the plain read answers,
      // read (#1599).
      readPermission: jest.fn(async (origin) => ({ read: true, permission: await global.window.dappPermissions.getPermission(origin) })),
    },

    electronAPI: {
      x402GetAllPermissions: jest.fn().mockResolvedValue({
        success: true,
        permissions: [permission],
      }),
      x402UpdatePermission: jest.fn().mockResolvedValue(
        options.updateResult || { success: true }
      ),
      // One site's caps, read (#1599): as the whole list has them.
      x402ReadPermissions: jest.fn(async (origin) => ({
        read: true,
        permissions: ((await global.window.electronAPI.x402GetAllPermissions())?.permissions || []).filter((p) => p.origin === origin),
      })),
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
    swarmPermissions: {
      getPermission: jest.fn().mockResolvedValue(null),
      setAutoApprove: jest.fn().mockResolvedValue({ success: true }),
      getActGrants: jest.fn().mockResolvedValue([]),
    },
  };

  // The sidebar's turn: one more each time a screen takes it.
  const sidebar = { turn: 0 };
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView },
    hideAllSubscreens,
    registerScreenHider,
    currentSidebarTurn: jest.fn(() => sidebar.turn),
    startNavigation: jest.fn(() => ++sidebar.turn),
    // As wallet-state's: the home again unless a screen took the sidebar
    // (`sidebar.successor`, set by a test's takeover).
    showHomeIfUnowned: jest.fn(() => {
      if (!sidebar.successor) identityView.classList.remove('hidden');
    }),
    holdSidebar: jest.fn(() => () => {}),
    takeSidebar: jest.fn(() => { sidebar.turn += 1; identityView.classList.add('hidden'); return true; }),
  }));
  jest.doMock('../sidebar.js', () => ({ open: openSidebarPanel }));
  jest.doMock('./dapp-connect.js', () => ({
    updateConnectionBanner,
    disconnectDapp,
  }));
  const noteSwarmManageRead = jest.fn();
  const swarmDisconnectNote = jest.fn(() => null);
  jest.doMock('./swarm-connect.js', () => ({
    updateSwarmConnectionBanner,
    disconnectSwarmApp,
    noteSwarmManageRead,
    swarmDisconnectNote,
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
    sidebar,
    document,
    fireWindow: (type) => (windowListeners[type] || []).forEach((fn) => fn()),
    elements: document.elements,
    identityView,
    hideAllSubscreens,
    registerScreenHider,
    openSidebarPanel,
    updateX402ConnectionBanner,
    disconnectX402,
    disconnectDapp,
    disconnectSwarmApp,
    noteSwarmManageRead,
    swarmDisconnectNote,
    electronAPI: global.window.electronAPI,
    wallet: global.window.wallet,
    window: global.window,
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
    // The pane says the cap can only be lowered here.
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
      // The token the amount's units were computed with (freedom-core #784).
      token: { chainId: 8453, address: '0xUSDC', decimals: 6, symbol: 'USDC' },
    });
    expect(ctx.updateX402ConnectionBanner).toHaveBeenCalledWith('https://pay.example');
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(true);
  });

  // #1589: caps below one token are normal for x402 (prices are often below
  // a cent). The field shows the stored cap exactly and saves what is typed
  // (a lower cap: the pane only narrows).
  test('shows a cap below one token exactly and saves a decimal edit as typed', async () => {
    const ctx = await loadPermissionManage({
      permission: createPermission({ capAmount: '20000', spentAmount: '0' }),
    });

    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');
    expect(capInput.value).toBe('0.02');

    capInput.value = '0.01';
    await capInput.fire('change');

    expect(ctx.electronAPI.x402UpdatePermission).toHaveBeenCalledWith({
      origin: 'https://pay.example',
      chainId: 8453,
      asset: '0xUSDC',
      capAmount: '10000',
      token: { chainId: 8453, address: '0xUSDC', decimals: 6, symbol: 'USDC' },
    });
  });

  // Codex on freedom-browser #1663, B5: a cap of 20 drawn while the token
  // had 18 decimals, lowered to "10" after it became 6. The edit names the
  // token it computed with; main refuses it (ASSET_CHANGED), and the pane
  // reads the caps again with the token as it is now. A new token snapshot
  // while the screen is up reads them again too.
  test('a lower cap computed with decimals that changed since: refused by main, and the caps read again', async () => {
    const changed = "This token's details changed since the cap was shown, so the cap was not changed. Check it again.";
    const ctx = await loadPermissionManage({
      permission: createPermission({ capAmount: '20000000000000000000', spentAmount: '0' }),
      token: { chainId: 8453, address: '0xUSDC', symbol: 'USDC', decimals: 18 },
      updateResult: { success: false, error: changed, code: 'ASSET_CHANGED' },
    });
    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');
    expect(capInput.value).toBe('20');
    const reads = ctx.electronAPI.x402ReadPermissions.mock.calls.length;
    // The wallet now has the token at 6 decimals.
    ctx.window.tokens.getToken.mockResolvedValue({ success: true, token: { chainId: 8453, address: '0xUSDC', symbol: 'USDC', decimals: 6 } });
    capInput.value = '10';
    await capInput.fire('change');
    expect(ctx.electronAPI.x402UpdatePermission).toHaveBeenCalledWith(
      expect.objectContaining({ capAmount: '10000000000000000000', token: { chainId: 8453, address: '0xUSDC', decimals: 18, symbol: 'USDC' } })
    );
    expect(ctx.elements['x402-perms-error'].textContent).toBe(changed);
    expect(ctx.electronAPI.x402ReadPermissions.mock.calls.length).toBeGreaterThan(reads);
    // Read again with 6 decimals: the stored cap shows as it is now.
    const redrawn = ctx.elements['x402-perms-list'].children[0].querySelector('input');
    expect(redrawn.value).toBe('20000000000000');

    // A new snapshot while the screen is up: read again.
    const before = ctx.electronAPI.x402ReadPermissions.mock.calls.length;
    ctx.fireWindow('tokens:changed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.electronAPI.x402ReadPermissions.mock.calls.length).toBe(before + 1);
  });

  test('an invalid cap edit is not saved, not replaced, and says why', async () => {
    const ctx = await loadPermissionManage();

    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');

    for (const typed of ['0', 'abc', '0.0000001', '', '1e3', '-1']) {
      capInput.value = typed;
      await capInput.fire('change');
      expect(capInput.value).toBe(typed);
      expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(false);
      expect(ctx.elements['x402-perms-error'].textContent).toMatch(/not changed/);
    }
    expect(ctx.electronAPI.x402UpdatePermission).not.toHaveBeenCalled();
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

  test("a cap edit on A refused after B's screen opened: no error on B, and B's list isn't redrawn", async () => {
    const ctx = await loadPermissionManage();
    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = ctx.elements['x402-perms-list'].children[0].querySelector('input');
    let answer;
    ctx.electronAPI.x402UpdatePermission.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    capInput.value = '5';
    const editing = capInput.fire('change');
    await Promise.resolve();
    await ctx.mod.showX402Permissions('https://other.example');
    const reads = ctx.electronAPI.x402GetAllPermissions.mock.calls.length;
    answer({ success: false, error: 'Not a narrowing.' });
    await editing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.electronAPI.x402GetAllPermissions.mock.calls.length).toBe(reads);
  });

  // Codex's seventh review of #1599, §3: a Disconnect main doesn't confirm
  // keeps the screen up, says so, and shows the caps as main reads them.
  test.each([
    ['unreadable (the core away)', { read: false }, (list) => expect(list.children.map((c) => c.textContent)).toEqual(["Couldn't read this site's auto-pay allowances.", 'Try again'])],
    ['read, the cap still there', null, (list) => expect(list.children.length).toBeGreaterThan(0)],
    ['read, none left after all', { read: true, permissions: [] }, (list) => expect(list.innerHTML).toMatch(/No active auto-pay caps/)],
  ])("a revoke-all main refuses, the caps then %s: the screen stays, says so, and shows only what a read could tell", async (_label, answer, listed) => {
    const ctx = await loadPermissionManage();
    await ctx.mod.showX402Permissions('https://pay.example');
    const list = ctx.elements['x402-perms-list'];
    expect(list.children.length).toBeGreaterThan(0);
    const stillThere = (await ctx.electronAPI.x402GetAllPermissions()).permissions.filter((p) => p.origin === 'https://pay.example');
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => answer ?? { read: true, permissions: stillThere });
    // The ordinary list reads the site's caps as gone (its key hidden, or
    // unread), as main's mirror does while it can't tell.
    ctx.electronAPI.x402GetAllPermissions = jest.fn(async () => ({ success: true, permissions: [] }));
    ctx.disconnectX402.mockResolvedValueOnce(false);
    await ctx.elements['x402-perms-revoke-all'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['sidebar-x402-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-perms-error'].textContent).toMatch(/Couldn't disconnect/);
    expect(ctx.electronAPI.x402ReadPermissions).toHaveBeenCalledWith('https://pay.example');
    listed(list);
    expect(ctx.elements['x402-perms-revoke-all'].disabled).not.toBe(true);
  });

  // Codex's second review of #1599: a screen that took the sidebar while the
  // revoke ran keeps it; the home isn't put back over it.
  test('a revoke answered after another screen took the sidebar leaves the home hidden', async () => {
    const ctx = await loadPermissionManage();
    await ctx.mod.showX402Permissions('https://pay.example');
    let done;
    ctx.disconnectX402.mockImplementation(() => new Promise((resolve) => (done = resolve)));
    const revoking = ctx.elements['x402-perms-revoke-all'].fire('click');
    // A Send the user opened: its takeover runs the screen hiders, then
    // hides the home under the Send.
    ctx.sidebar.turn += 1;
    ctx.mod.closeX402Perms();
    ctx.identityView.classList.add('hidden');
    // A Disconnect that went through, late: it closes nothing of the new screen.
    done(true);
    await revoking;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
  });

  // Codex's tenth review of #1599, blocker 1: what an earlier read drew
  // (a confirmed "no caps", a field the user edited) never stands in for a
  // read that can't be made, on the same site or after Back.
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const UNKNOWN = ["Couldn't read this site's auto-pay allowances.", 'Try again'];
  const texts = (list) => list.children.map((child) => child.textContent);

  test('a site read with no caps, Back, then reopened while its caps can\'t be read: unknown with Try again, which finds the new cap', async () => {
    const ctx = await loadPermissionManage();
    const list = ctx.elements['x402-perms-list'];
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: true, permissions: [] }));
    await ctx.mod.showX402Permissions('https://pay.example');
    expect(list.innerHTML).toMatch(/No active auto-pay caps/);
    await ctx.elements['x402-perms-back'].fire('click');
    expect(list.innerHTML).toBe('');

    // A cap approved since; the core away when Manage opens again.
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: false }));
    await ctx.mod.showX402Permissions('https://pay.example');
    expect(ctx.elements['sidebar-x402-permissions'].classList.contains('hidden')).toBe(false);
    expect(list.innerHTML).not.toMatch(/No active auto-pay caps/);
    expect(texts(list)).toEqual(UNKNOWN);
    expect(list.children[1].tagName).toBe('BUTTON');

    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({
      read: true,
      permissions: [createPermission({ capAmount: '7000000', spentAmount: '0' })],
    }));
    await list.children[1].fire('click');
    await flush();
    expect(list.children).toHaveLength(1);
    expect(list.children[0].querySelector('.x402-perm-usage-summary').textContent).toBe('0 of 7 USDC spent');
    expect(list.children[0].querySelector('input').value).toBe('7');
  });

  test("a refused narrowing, then reads that can't be made: no field keeps the typed amount, and the list says it can't tell", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage({ updateResult: { success: false, error: 'Not a narrowing.' } });
    const list = ctx.elements['x402-perms-list'];
    await ctx.mod.showX402Permissions('https://pay.example');
    const capInput = list.children[0].querySelector('input');
    const readable = ctx.electronAPI.x402ReadPermissions;
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: false }));

    capInput.value = '5';
    await capInput.fire('change');
    // The edit's refresh, unreadable: the refusal, and no field with 5.
    expect(ctx.elements['x402-perms-error'].textContent).toBe('Not a narrowing.');
    expect(list.querySelector('input')).toBeNull();
    expect(texts(list)).toEqual(UNKNOWN);

    // Try again, still unreadable: the same.
    await list.children[1].fire('click');
    await flush();
    expect(ctx.electronAPI.x402ReadPermissions).toHaveBeenCalledTimes(2);
    expect(list.querySelector('input')).toBeNull();
    expect(texts(list)).toEqual(UNKNOWN);

    // Back and in again during the outage: unknown, the refusal gone with
    // its visit, and still no field.
    await ctx.elements['x402-perms-back'].fire('click');
    await ctx.mod.showX402Permissions('https://pay.example');
    expect(ctx.elements['x402-perms-error'].classList.contains('hidden')).toBe(true);
    expect(list.querySelector('input')).toBeNull();
    expect(texts(list)).toEqual(UNKNOWN);

    // The read made: the cap as the core holds it, 10.
    ctx.electronAPI.x402ReadPermissions = readable;
    await list.children[1].fire('click');
    await flush();
    expect(list.children[0].querySelector('input').value).toBe('10');
    expect(list.children[0].querySelector('.x402-perm-usage-summary').textContent).toBe('2 of 10 USDC spent');
  });

  // Codex's eleventh review of #1599: Try again reads for the Manage visit,
  // not the opener's turn.
  test("Try again after a card's read took the sidebar's turn and showed nothing: it still reads, and draws", async () => {
    const ctx = await loadPermissionManage();
    const list = ctx.elements['x402-perms-list'];
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: false }));
    await ctx.mod.showX402Permissions('https://pay.example');
    expect(texts(list)).toEqual(UNKNOWN);
    ctx.sidebar.turn += 1; // a card's read took the turn, then failed without a screen
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: true, permissions: [createPermission({ capAmount: '7000000', spentAmount: '0' })] }));
    await list.children[1].fire('click');
    await flush();
    expect(ctx.electronAPI.x402ReadPermissions).toHaveBeenCalledWith('https://pay.example');
    expect(list.children).toHaveLength(1);
    expect(list.children[0].querySelector('input').value).toBe('7');
  });

  test('two list reads answering in reverse: the later read\'s list stands', async () => {
    const ctx = await loadPermissionManage();
    const list = ctx.elements['x402-perms-list'];
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: false }));
    await ctx.mod.showX402Permissions('https://pay.example');
    const answers = [];
    ctx.electronAPI.x402ReadPermissions = jest.fn(() => new Promise((resolve) => answers.push(resolve)));
    await list.children[1].fire('click'); // the first Try again
    await list.children[1].fire('click'); // and a second, before it answers
    expect(answers).toHaveLength(2);
    answers[1]({ read: true, permissions: [createPermission({ capAmount: '7000000', spentAmount: '0' })] });
    await flush();
    answers[0]({ read: true, permissions: [createPermission({ capAmount: '10000000', spentAmount: '0' })] });
    await flush();
    expect(list.children).toHaveLength(1);
    expect(list.children[0].querySelector('input').value).toBe('7');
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

  // Codex's fourth review of #1599: a late answer for site A changes
  // nothing on site B's screen, opened meanwhile.
  test("A's signing rule turned off, answered after B's screen opened: B's control is left as B's", async () => {
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: true } });
    await ctx.mod.showDappPermissions('https://a.example');
    let answer;
    global.window.dappPermissions.setSigningAutoApprove = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    toggle.checked = false;
    const turningOff = toggle.fire('change');
    await ctx.mod.showDappPermissions('https://b.example');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    answer({ success: true });
    await turningOff;
    await Promise.resolve();
    expect(global.window.dappPermissions.setSigningAutoApprove).toHaveBeenCalledWith('https://a.example', false);
    expect(toggle.disabled).toBe(false);
  });

  test("A's transaction rule removed, its list answering after B's screen opened: B's rules stay on screen", async () => {
    const ctx = await loadPermissionManage();
    const rule = { to: '0x' + '12'.repeat(20), selector: '0xa9059cbb', chainId: 100 };
    const ruleB = { to: '0x' + '34'.repeat(20), selector: '0x095ea7b3', chainId: 100 };
    const withRules = (rules) => ({ walletIndex: 0, autoApprove: { signing: false, transactions: rules } });
    global.window.dappPermissions.getPermission.mockResolvedValue(withRules([rule]));
    await ctx.mod.showDappPermissions('https://a.example');
    const list = ctx.elements['dapp-perms-tx-list'];
    const removeA = list.children.at(-1).children.at(-1);
    let reread;
    global.window.dappPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve) => (reread = resolve)));
    const removing = removeA.fire ? removeA.fire('click') : removeA.dispatch('click');
    await Promise.resolve();
    global.window.dappPermissions.getPermission.mockResolvedValue(withRules([ruleB]));
    await ctx.mod.showDappPermissions('https://b.example');
    const rowsB = list.children.length;
    reread(withRules([]));
    await removing;
    await new Promise((resolve) => setImmediate(resolve));
    expect(global.window.dappPermissions.removeTransactionAutoApprove).toHaveBeenCalledWith('https://a.example', rule.to, rule.selector, rule.chainId);
    expect(list.children.length).toBe(rowsB);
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

  // Codex's seventh review of #1599, §3: a turn-off main doesn't confirm
  // shows the rule as main reads it, with the switch there to try again.
  test.each([
    ['answered false, the rule still on', async () => false, { signing: true }, true],
    ['refused, the rule still on', async () => { throw new Error('core busy'); }, { signing: true }, true],
    ['answered false, the rule already off', async () => false, { signing: false }, false],
  ])('a turn-off %s: the switch shows it', async (_label, answer, rules, on) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: true } });
    await ctx.mod.showDappPermissions('https://app.example');
    global.window.dappPermissions.setSigningAutoApprove = jest.fn(answer);
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: rules });
    toggle.checked = false;
    await toggle.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    expect(toggle.checked).toBe(on);
    expect(toggle.disabled).toBe(!on);
    if (on) expect(toggle.title).toMatch(/try again/i);
    if (on) {
      // The retry goes through.
      global.window.dappPermissions.setSigningAutoApprove = jest.fn(async () => true);
      toggle.checked = false;
      await toggle.fire('change');
      await new Promise((resolve) => setImmediate(resolve));
      expect(toggle.disabled).toBe(true);
    }
  });

  // Codex's eighth review of #1599, §4: a failed write with a read that
  // can't be made (main's plain read answers null then) keeps the switch on
  // to try again, and says so; the retry that goes through clears it all.
  test('a turn-off failing with the core away, its read failing too: on, usable, said so; a retry that goes through clears it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const toggle = ctx.elements['dapp-perms-signing-toggle'];
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: true } });
    await ctx.mod.showDappPermissions('https://app.example');
    global.window.dappPermissions.setSigningAutoApprove = jest.fn(async () => false);
    // Main's plain read answers null when the core can't: the read that says so is used.
    global.window.dappPermissions.getPermission.mockResolvedValue(null);
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: false }));
    toggle.checked = false;
    await toggle.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.title).toMatch(/try again/i);
    expect(ctx.elements['dapp-perms-error'].classList.contains('hidden')).toBe(false);
    global.window.dappPermissions.setSigningAutoApprove = jest.fn(async () => true);
    toggle.checked = false;
    await toggle.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).not.toMatch(/try again/i);
    expect(ctx.elements['dapp-perms-error'].classList.contains('hidden')).toBe(true);
  });

  // Codex's eighth and ninth reviews of #1599, §4: a contract rule's Remove
  // is reconciled against a list a read could tell.
  const ruleA = { to: '0x' + '12'.repeat(20), selector: '0xa9059cbb', chainId: 100 };
  const withRules = (rules) => ({ walletIndex: 0, autoApprove: { signing: false, transactions: rules } });
  test.each([
    ['refused, the list unreadable', async () => false, async () => ({ read: false }), 1, /may still stand/],
    ['refused, the rule read still there', async () => false, async () => ({ read: true, permission: withRules([ruleA]) }), 1, /still stands/],
    ['thrown, the rule read still there', async () => { throw new Error('core away'); }, async () => ({ read: true, permission: withRules([ruleA]) }), 1, /still stands/],
    ['refused, the rule read gone (removed elsewhere)', async () => false, async () => ({ read: true, permission: withRules([]) }), 'empty', null],
    ['removed, the list unreadable', async () => true, async () => ({ read: false }), 'empty', /couldn't be read again/],
  ])("a contract rule's Remove %s: the list and the screen say what a read could tell", async (_label, remove, read, rows, error) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    global.window.dappPermissions.getPermission.mockResolvedValue(withRules([ruleA]));
    await ctx.mod.showDappPermissions('https://app.example');
    const list = ctx.elements['dapp-perms-tx-list'];
    global.window.dappPermissions.removeTransactionAutoApprove = jest.fn(remove);
    global.window.dappPermissions.readPermission = jest.fn(read);
    const removeBtn = list.children.at(-1).children.at(-1);
    await (removeBtn.fire ? removeBtn.fire('click') : removeBtn.dispatch('click'));
    await new Promise((resolve) => setImmediate(resolve));
    if (rows === 'empty') expect(list.innerHTML).toMatch(/No auto-approved calls/);
    else {
      expect(list.children.length).toBe(rows);
      expect(list.innerHTML).not.toMatch(/No auto-approved calls/);
    }
    if (error) expect(ctx.elements['dapp-perms-error'].textContent).toMatch(error);
    else expect(ctx.elements['dapp-perms-error'].classList.contains('hidden')).toBe(true);
  });

  test('a site Disconnect main doesn\'t confirm: the screen stays and says so', async () => {
    const ctx = await loadPermissionManage();
    global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: false } });
    await ctx.mod.showDappPermissions('https://app.example');
    ctx.disconnectDapp.mockResolvedValueOnce(false);
    await ctx.elements['dapp-perms-disconnect'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['sidebar-dapp-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['dapp-perms-error'].textContent).toMatch(/Couldn't disconnect this site/);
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

  // Codex's second review of #1599: each read of the screen is written only
  // while its load is the screen's. Messaging comes in the site's one read
  // now (#1629): the first site's read is the one that answers late.
  test("two sites' screens asked in turn: the first one's late messaging read writes nothing on the second's", async () => {
    const ctx = await loadPermissionManage();
    let firstGrant;
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest
        .fn()
        .mockImplementationOnce(
          () => new Promise((resolve) => (firstGrant = (granted) => resolve({ origin: 'bzz://aaaa', autoApprove: {}, ...(granted ? { messaging: { grantedAt: 1 } } : {}) })))
        )
        .mockImplementation(async (origin) => ({ origin, autoApprove: {} })),
      revokeMessaging: jest.fn().mockResolvedValue(true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    const first = ctx.mod.showSwarmPermissions('bzz://aaaa');
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(firstGrant).toEqual(expect.any(Function));
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    const toggle = ctx.elements['swarm-perms-messaging-toggle'];
    expect(toggle.checked).toBe(false);
    firstGrant(true);
    await first;
    expect(toggle.checked).toBe(false);
    expect(ctx.elements['swarm-perms-site'].textContent).toBe('bzz://bbbb');
  });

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

  // Codex's eighth review of #1599, §4: a revoke that fails, or writes
  // nothing, leaves the box on and usable, and says so. The switch shows
  // main's reading after it (#1629), and its own note says it couldn't be
  // turned off, until its own next outcome clears it (#1599).
  test.each([
    ['refused', async () => { throw new Error('core away'); }],
    ['writing nothing', async () => false],
  ])('a revoke %s: the box stays on to try again, and the screen says so', async (_label, revoke) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.revokeMessaging = jest.fn(revoke);
    toggle.checked = false;
    await toggle.fire('change');
    // Main still reads messaging granted: on, usable, and its note says so.
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
    global.window.swarmPermissions.revokeMessaging = jest.fn(async () => true);
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    // The retry went through: its note goes, the off switch says how it comes back.
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(toggle.title).toBe('This site asks for messaging access when it first sends or receives a message');
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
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

  // `also`: more of the site's read, messaging say (#1629: one read).
  async function showSwarm(ctx, granted, also = {}) {
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({
        origin: 'bzz://aaaa',
        autoApprove: {},
        ...(granted ? { storage: { grantedAt: 1, batches: {} } } : {}),
        ...also,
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

  // Codex's ninth review of #1599, §4: each control's error is its own, and
  // every one goes with the visit. Since #1629 a switch shows main's reading
  // after the change; its own note says what came of it (#1599).
  test('a storage revoke writing nothing: the box stays on, and says so', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    global.window.swarmPermissions.revokeStorage = jest.fn(async () => false);
    toggle.checked = false;
    await toggle.fire('change');
    // Main still reads storage granted: on, and its note says so.
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
    // Its own retry going through clears it.
    global.window.swarmPermissions.revokeStorage = jest.fn(async () => true);
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} });
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled]).toEqual([false, true]);
    expect(toggle.title).toBe('This site asks for storage access when it first adds storage or signs you in');
  });

  // Main turned messaging off but couldn't save it (swarm-permissions.js
  // `RULE_NOT_SAVED`): off as main reads it, and said on the switch and the
  // screen's error line, for it comes back at a restart.
  test("a failed messaging revoke's error: kept by another control's success, gone with the visit", async () => {
    const ctx = await loadPermissionManage();
    // Messaging granted too, in the same read (#1629).
    const storage = await showSwarm(ctx, true, { messaging: { grantedAt: 1 } });
    const both = { origin: 'bzz://aaaa', autoApprove: {}, storage: { grantedAt: 1, batches: {} }, messaging: { grantedAt: 1 } };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.revokeMessaging = jest.fn(async () => {
      throw new Error(
        "Error invoking remote method 'swarm:revoke-messaging': Error: Messaging access was turned off, but the change couldn't be saved: it would come back at the next start"
      );
    });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ ...both, messaging: null });
    const messaging = ctx.elements['swarm-perms-messaging-toggle'];
    const error = ctx.elements['swarm-perms-error'];
    const UNSAVED = 'Messaging access was turned off, but not saved: it may come back after a restart.';
    expect(messaging.checked).toBe(true);
    messaging.checked = false;
    await messaging.fire('change');
    expect([messaging.checked, messaging.disabled]).toEqual([false, true]);
    expect(messaging.title).toBe('Turned off, but not saved: it may come back after a restart.');
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([false, UNSAVED]);
    // Storage goes through: messaging's error, and its switch's note, stay.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ ...both, messaging: null, storage: null });
    storage.checked = false;
    await storage.fire('change');
    expect([storage.checked, storage.disabled]).toEqual([false, true]);
    expect(messaging.title).toBe('Turned off, but not saved: it may come back after a restart.');
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([false, UNSAVED]);
    // Back, and another site: nothing of it.
    ctx.mod.closeSwarmPerms();
    global.window.swarmPermissions.getPermission = jest.fn().mockResolvedValue({ origin: 'bzz://bbbb', autoApprove: {} });
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    expect(error.classList.contains('hidden')).toBe(true);
    expect(error.textContent).toBe('');
    expect(messaging.title).toBe('This site asks for messaging access when it first sends or receives a message');
  });

  test('a revoke that fails: the box stays on to try again, and the screen says so', async () => {
    const ctx = await loadPermissionManage();
    // A manifest row too, another control on the screen.
    let decision = 'managed';
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision } } })),
      useIndividual: jest.fn(async () => {
        decision = 'individual';
        return true;
      }),
    };
    const toggle = await showSwarm(ctx, true);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.revokeStorage = jest.fn(async () => { throw new Error('core away'); });
    toggle.checked = false;
    await toggle.fire('change');
    // Main still reads storage granted: on, usable, and its note says so.
    expect([toggle.checked, toggle.disabled]).toEqual([true, false]);
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
    // Another control's change, and its read of the site: the note stays.
    await ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    expect(ctx.elements['swarm-perms-manifest-list'].children[0].children[0].textContent).toBe('publish · individual approvals');
    expect([toggle.checked, toggle.title]).toEqual([true, "Couldn't turn this off: it is still on. Try again."]);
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

  // freedom-cored 0.49.0 (freedom-core #753): a feed or signing rule covers
  // only the publisher identity it was turned on for. One that covers none
  // shows off, its row saying why (no publisher recorded, or another one),
  // tied to the switch, with Remove; one the core can't check now (the vault
  // locked) shows on, its row saying it's unconfirmed.
  test.each([
    ['feeds', 'another publisher', { Signer: `0x${'ab'.repeat(20)}`, SignerMatches: false }, false, 'Saved for another publisher identity', true],
    ['signing', 'another publisher', { Signer: `0x${'ab'.repeat(20)}`, SignerMatches: false }, false, 'Saved for another publisher identity', true],
    ['feeds', 'no publisher (null)', { Signer: null, SignerMatches: false }, false, 'Saved with no publisher identity', true],
    ['signing', 'no publisher (absent)', { SignerMatches: false }, false, 'Saved with no publisher identity', true],
    ['feeds', 'a match the core can\'t tell', { Signer: `0x${'ab'.repeat(20)}` }, true, 'Unconfirmed: unlock your vault', false],
    ['feeds', 'its own publisher', { Signer: `0x${'ab'.repeat(20)}`, SignerMatches: true }, true, null, false],
  ])('%s on for %s: the switch, and a reason on its row', async (type, _what, fields, on, reason, removable) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, type);
    const permission = { origin: 'bzz://aaaa', autoApprove: { [type]: true } };
    for (const [field, value] of Object.entries(fields)) permission[`${type}${field}`] = value;
    global.window.swarmPermissions.getPermission.mockResolvedValue(permission);
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    expect({ checked: toggle.checked, disabled: toggle.disabled }).toEqual({ checked: on, disabled: !on });
    const row = ctx.elements[`swarm-perms-${type}-reason`];
    const text = ctx.elements[`swarm-perms-${type}-reason-text`];
    const remove = ctx.elements[`swarm-perms-${type}-remove`];
    expect(row.classList.contains('hidden')).toBe(reason === null);
    if (reason) {
      expect(text.textContent.startsWith(reason)).toBe(true);
      expect(toggle.getAttribute('aria-describedby')).toBe(`swarm-perms-${type}-reason-text`);
    } else {
      expect(toggle.getAttribute('aria-describedby')).toBeNull();
    }
    expect(remove.classList.contains('hidden')).toBe(!removable);
    if (!removable) return;
    // Remove turns the saved rule off, as its switch would.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { [type]: false } });
    await remove.fire('click');
    expect(global.window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('bzz://aaaa', type, false);
    expect(row.classList.contains('hidden')).toBe(true);
    expect(toggle.checked).toBe(false);
  });

  // Codex's second look: a feed rule saved for another identity doesn't come
  // back by switching to it here, which clears feed auto-approval; a signing
  // rule does come back.
  test.each([
    ['feeds', 'Switching identities here clears feed auto-approval; “Always allow” on a feed request allows the selected identity again.'],
    ['signing', 'It applies again if that identity becomes this site’s active one.'],
  ])('a %s rule for another publisher says how it comes back', async (type, said) => {
    const ctx = await loadPermissionManage();
    await showSwarm(ctx, true, type);
    global.window.swarmPermissions.getPermission.mockResolvedValue({
      origin: 'bzz://aaaa',
      autoApprove: { [type]: true },
      [`${type}Signer`]: `0x${'ab'.repeat(20)}`,
      [`${type}SignerMatches`]: false,
    });
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    expect(ctx.elements[`swarm-perms-${type}-reason-text`].textContent).toContain(said);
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

  // Codex's sixth review of #1599, §7: the retry the screens point to works:
  // a turn-off that fails, or writes nothing, leaves the box on to try again.
  // On as main reads it after (#1629), its own note saying so till the retry
  // goes through (#1599).
  test.each([
    ['refused', async () => { throw new Error('main busy'); }],
    ['writing nothing', async () => false],
  ])('feeds: a turn-off %s leaves the box on and usable, and a retry that goes through turns it off', async (_label, fail) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, 'feeds');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.setAutoApprove = jest.fn(fail);
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: false } });
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe('Turn this on with “Always allow” on a feed request from this site');
  });

  // Main turned the rule off but couldn't save it (swarm-permissions.js
  // `RULE_NOT_SAVED`), for each of the five switches: off as main reads it,
  // said on the switch and the screen's error line, kept through another
  // control's change; with the read failing too, off as main answered.
  const UNSAVED_REJECTION = (what) =>
    new Error(`Error invoking remote method 'swarm:x': Error: ${what} was turned off, but the change couldn't be saved: it would come back at the next start`);
  test.each([
    ['publish', 'Publish auto-approve', (w, write) => { w.swarmPermissions.setAutoApprove = jest.fn(write); }, (p) => { p.autoApprove.publish = false; }],
    ['feeds', 'Feed auto-approve', (w, write) => { w.swarmPermissions.setAutoApprove = jest.fn(write); }, (p) => { p.autoApprove.feeds = false; }],
    ['signing', 'Signing auto-approve', (w, write) => { w.swarmPermissions.setAutoApprove = jest.fn(write); }, (p) => { p.autoApprove.signing = false; }],
    ['messaging', 'Messaging access', (w, write) => { w.swarmPermissions.revokeMessaging = jest.fn(write); }, (p) => { p.messaging = null; }],
    ['storage', 'Storage access', (w, write) => { w.swarmPermissions.revokeStorage = jest.fn(write); }, (p) => { p.storage = null; }],
  ])('%s turned off but not saved: off, said on the switch and the screen till its own next outcome', async (type, name, wire, off) => {
    const ctx = await loadPermissionManage();
    const allOn = () => ({
      origin: 'bzz://aaaa',
      autoApprove: { publish: true, feeds: true, signing: true },
      messaging: { grantedAt: 1 },
      storage: { grantedAt: 1, batches: {} },
    });
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision: 'managed' } } })),
      useIndividual: jest.fn(async () => true),
    };
    await showSwarm(ctx, true, type);
    global.window.swarmPermissions.getPermission.mockResolvedValue(allOn());
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const toggle = ctx.elements[`swarm-perms-${type}-toggle`];
    const error = ctx.elements['swarm-perms-error'];
    const said = `${name} was turned off, but not saved: it may come back after a restart.`;
    wire(global.window, async () => { throw UNSAVED_REJECTION(name); });
    const after = allOn();
    off(after);
    global.window.swarmPermissions.getPermission.mockResolvedValue(after);
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled, toggle.title]).toEqual([false, true, 'Turned off, but not saved: it may come back after a restart.']);
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([false, said]);
    // Another control's change, read with the site unreadable: still said.
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: false });
    await ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    expect([toggle.checked, toggle.title]).toEqual([false, 'Turned off, but not saved: it may come back after a restart.']);
    expect(error.textContent).toContain(SWARM_UNREADABLE);
    expect(error.textContent).toContain(said);
  });

  test('a rule turned off but not saved, the read after it failing: off as main answered, and said so', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true, 'publish');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => { throw UNSAVED_REJECTION('Auto-approve publish'); });
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: false });
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.disabled, toggle.title]).toEqual([false, true, 'Turned off, but not saved: it may come back after a restart.']);
    expect(ctx.elements['swarm-perms-error'].textContent).toBe(
      `${SWARM_UNREADABLE} Publish auto-approve was turned off, but not saved: it may come back after a restart.`
    );
  });
});

// Codex round 19 on #1599, finding 8: a permission screen whose data comes
// late leaves a screen that took the sidebar meanwhile in charge.
describe('permission screens that load before they show', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
  });
  const visible = (ctx, id) => !ctx.elements[id].classList.contains('hidden');

  test('dapp permissions read after another screen took the sidebar show nothing', async () => {
    const ctx = await loadPermissionManage();
    let answer;
    global.window.dappPermissions.getPermission = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    ctx.elements['sidebar-dapp-permissions'].classList.add('hidden');
    const opening = ctx.mod.showDappPermissions('https://app.example');
    ctx.sidebar.turn += 1; // a Send the user started, say
    answer({ walletIndex: 0, autoApprove: { signing: false } });
    await opening;
    expect(visible(ctx, 'sidebar-dapp-permissions')).toBe(false);
    expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();
  });

  test("x402 caps claim the sidebar before loading; a screen that takes it meanwhile keeps it, the home staying hidden behind it", async () => {
    const ctx = await loadPermissionManage();
    let answer;
    ctx.electronAPI.x402GetAllPermissions = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    ctx.elements['sidebar-x402-permissions'].classList.add('hidden');
    const opening = ctx.mod.showX402Permissions('https://pay.example');
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    ctx.sidebar.turn += 1;
    ctx.sidebar.successor = true;
    answer({ success: true, permissions: [] });
    await opening;
    expect(visible(ctx, 'sidebar-x402-permissions')).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
  });

  // Codex's third review of #1599, 4: a turn lost to something that took
  // no screen (an account committed during the read) leaves the sidebar
  // usable, not empty.
  test.each([
    ['x402 caps', (ctx) => {
      let answer;
      ctx.electronAPI.x402GetAllPermissions = jest.fn(() => new Promise((resolve) => (answer = resolve)));
      return { opening: ctx.mod.showX402Permissions('https://pay.example'), finish: () => answer({ success: true, permissions: [] }), id: 'sidebar-x402-permissions' };
    }],
    ['Swarm permissions', (ctx) => {
      let identities;
      Object.assign(global.window.swarmPermissions, {
        getPermission: jest.fn(async (origin) => ({ origin, autoApprove: {} })),
      });
      global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
      global.window.swarmFeedStore = { getOriginIdentities: jest.fn(() => new Promise((resolve) => (identities = resolve))) };
      return {
        opening: ctx.mod.showSwarmPermissions('bzz://aaaa'),
        finish: () => identities({ activeIdentityId: 'a', identities: [] }),
        id: 'sidebar-swarm-permissions',
        waits: true,
      };
    }],
  ])('%s whose turn is lost to an account change mid-load give the home back', async (_label, start) => {
    const ctx = await loadPermissionManage();
    ctx.elements['sidebar-x402-permissions'].classList.add('hidden');
    ctx.elements['sidebar-swarm-permissions'].classList.add('hidden');
    const { opening, finish, id, waits } = start(ctx);
    if (waits) for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    ctx.sidebar.turn += 1; // the account committed: no screen took over
    finish();
    await opening;
    expect(visible(ctx, id)).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  // Codex's review of #1599's merge of #1629, §1: the turn moves while the
  // opening's own identities lookup (its second, after the switches' read)
  // is out, and nothing hides the screen: an account change, or a site
  // payment's read that takes the turn before it has a card to show. The
  // lookup finds no identity: none is made, nothing renders, and the
  // abandoned opening's rows go, while the sidebar goes to whoever has it.
  test.each([
    ['an account change', (ctx) => { ctx.sidebar.turn += 1; }, null],
    [
      "a site payment's read",
      (ctx) => { ctx.sidebar.turn += 1; },
      // Its card shows after the opening has given up: the hiders run.
      (ctx) => takeOverSidebar(ctx),
    ],
  ])("Swarm Manage whose turn goes to %s during its identities lookup: no identity made, nothing shown", async (_label, moveTurn, afterwards) => {
    const ctx = await loadPermissionManage();
    const screen = ctx.elements['sidebar-swarm-permissions'];
    screen.classList.add('hidden');
    const PUBLISHER = '02' + 'ab'.repeat(32);
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true }, act: { [PUBLISHER]: { grantedAt: 1 } } })),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    let lookup = null;
    global.window.swarmFeedStore = {
      getOriginIdentities: jest
        .fn()
        // The switches' read of the identities answers at once.
        .mockResolvedValueOnce({ activeIdentityId: null, identities: [] })
        // The opening's own lookup is held.
        .mockImplementationOnce(() => new Promise((resolve) => (lookup = resolve)))
        .mockResolvedValue({ activeIdentityId: null, identities: [] }),
      createAppScopedIdentity: jest.fn(async () => ({ activeIdentityId: 'c', identities: [{ id: 'c', mode: 'app-scoped', stored: true }] })),
    };
    const opening = ctx.mod.showSwarmPermissions('bzz://aaaa');
    for (let i = 0; i < 8 && !lookup; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(lookup).toEqual(expect.any(Function));
    expect(ctx.elements['swarm-perms-act-list'].children).toHaveLength(1);
    moveTurn(ctx);
    lookup({ activeIdentityId: null, identities: [] });
    await opening;
    afterwards?.(ctx);
    expect({
      created: global.window.swarmFeedStore.createAppScopedIdentity.mock.calls,
      shown: !screen.classList.contains('hidden'),
      opened: ctx.openSidebarPanel.mock.calls.length,
      rows: ctx.elements['swarm-perms-act-list'].children.length,
      switches: !ctx.elements['swarm-perms-switches'].classList.contains('hidden'),
      home: !ctx.identityView.classList.contains('hidden'),
    }).toEqual({ created: [], shown: false, opened: 0, rows: 0, switches: false, home: !afterwards });
    // The abandoned opening's controls act on nothing: Disconnect sends none.
    await ctx.elements['swarm-perms-disconnect'].fire('click');
    expect(ctx.disconnectSwarmApp).not.toHaveBeenCalled();
  });

  test('x402 caps whose details fail to load, the claim still standing, give the home back rather than an empty sidebar', async () => {
    const ctx = await loadPermissionManage();
    global.window.tokens.getToken = jest.fn().mockRejectedValue(new Error('main busy'));
    ctx.elements['sidebar-x402-permissions'].classList.add('hidden');
    await expect(ctx.mod.showX402Permissions('https://pay.example')).rejects.toThrow('main busy');
    expect(visible(ctx, 'sidebar-x402-permissions')).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  // Codex's ninth review of #1599, §4: Manage lists a site's caps only from
  // a read that could be made; one that can't says so, with Try again,
  // never "no caps" from main's mirror.
  test.each([
    ['refused', async () => ({ read: false })],
    ['thrown', async () => { throw new Error('main busy'); }],
  ])("Manage opened while the site's caps can't be read (%s): unknown, with Try again, never \"no caps\"", async (_label, read) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    // The mirror has dropped the site's caps (unread, or a revoke running).
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [] });
    ctx.electronAPI.x402ReadPermissions = jest.fn(read);
    await ctx.mod.showX402Permissions('https://pay.example');
    const list = ctx.elements['x402-perms-list'];
    expect(visible(ctx, 'sidebar-x402-permissions')).toBe(true);
    expect(list.innerHTML).not.toMatch(/No active auto-pay caps/);
    expect(list.children[0].textContent).toMatch(/Couldn't read this site's auto-pay allowances/);
    // Try again, the read now made: the cap as it stands.
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: true, permissions: [{ origin: 'https://pay.example', chainId: 8453, asset: '0xabc', capAmount: '10000000', spentAmount: '0', windowSeconds: 3600 }] }));
    await list.children[1].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(list.innerHTML).not.toMatch(/Couldn't read/);
    expect(list.children.length).toBe(1);
    expect(list.children[0].querySelector('.x402-perm-asset-name').textContent).toBe('USDC');
    expect(list.children[0].querySelector('.x402-perm-usage-summary').textContent).toBe('0 of 10 USDC spent');
  });
});

// Codex round 19 on #1599, finding 10: the Swarm permission screen's return
// from creating a publisher identity goes through the handoff, and a
// dismissal by another screen leaves that screen in charge.
describe('back from creating a publisher identity', () => {
  afterEach(() => {
    jest.dontMock('./publisher-identity-selector.js');
    jest.dontMock('./publisher-identity-create.js');
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // The selector and the create dialog as the screen's options (#1629's
  // harness drops a module mock a test doesn't pass).
  async function openSwarmWithCreate() {
    let createApp = null;
    let child = null;
    let sidebar = null;
    const ctx = await loadPermissionManage({
      identitySelector: {
        ...jest.requireActual('./publisher-identity-selector.js'),
        BEE_WALLET_IDENTITY_ID: 'bee',
        getActivePublisherIdentity: jest.fn(() => null),
        identityLabel: jest.fn(() => 'Identity'),
        renderPublisherIdentitySelector: jest.fn((_el, _state, options) => (createApp = options.onCreateAppScoped)),
      },
      identityCreate: {
        ...jest.requireActual('./publisher-identity-create.js'),
        // The creation screen takes the sidebar, as the real one does.
        showPublisherIdentityCreate: jest.fn(() => {
          sidebar.turn += 1;
          return new Promise((resolve, reject) => (child = { resolve, reject }));
        }),
      },
    });
    sidebar = ctx.sidebar;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // The site's feed rule on, which a creation's switch takes off.
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: true } }),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    const creating = createApp();
    return { ...ctx, creating, child: () => child };
  }

  test('dismissed by another screen taking the sidebar: the home stays hidden behind that screen', async () => {
    const ctx = await openSwarmWithCreate();
    takeOverSidebar(ctx); // a Send from an ethereum: link, say
    ctx.child().reject({ code: 4001, message: 'User dismissed publisher identity creation' });
    await ctx.creating;
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(true);
  });

  // Codex's fifth and sixth reviews of #1599, §7: a creation says what its
  // feed rule is. Since #1629 main turns it off, confirmed, before the
  // switch, and answers `feedAutoApprove: 'off'`; the screen says what came
  // of the save, then the rule as main reads it after: on (another tab's
  // "Always allow" since), off with no connection, or nothing claimed of it
  // when the read fails, the switch then off as main answered.
  const created = (feedAutoApprove) => ({ activeIdentityId: 'b', identities: [{ id: 'b', mode: 'app-scoped', stored: true }], feedAutoApprove });
  test.each([
    ['still on', async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: true } }), [true, false], 'Identity was created. Feed auto-approve is on.', false],
    ['unknown, the mirror empty', async () => null, [false, true], 'Identity was created. Feed auto-approve is off.', false],
    ['unknown, the controls read failing', async () => { throw new Error('ipc gone'); }, [false, true], 'Identity was created.', true],
  ])('saved, the feed rule %s: the screen says what main reads after, and the toggle shows it', async (_label, read, shown, note, unreadable) => {
    const ctx = await openSwarmWithCreate();
    global.window.swarmPermissions.getPermission = jest.fn(read);
    ctx.child().resolve(created('off'));
    await ctx.creating;
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    const error = ctx.elements['swarm-perms-error'];
    expect({
      shown: [toggle.checked, toggle.disabled],
      note: ctx.elements['swarm-perms-identity-note'].textContent,
      error: error.classList.contains('hidden') ? '' : error.textContent,
    }).toEqual({ shown, note, error: unreadable ? SWARM_UNREADABLE : '' });
  });

  test('saved, the feed rule read back off: the screen says it was turned off', async () => {
    const ctx = await openSwarmWithCreate();
    global.window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { feeds: false } });
    ctx.child().resolve(created('off'));
    await ctx.creating;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('Identity was created. Feed auto-approve is off.');
  });

  // Codex's fourth review of #1599, §7: the account changed while the
  // child was up (the turn moved, nothing took the screen): the sidebar
  // isn't left empty.
  test.each([
    ['cancelled', (child) => child.resolve(null)],
    ['saved', (child) => child.resolve({ activeIdentityId: 'b', identities: [{ id: 'b', mode: 'app-scoped', stored: true }] })],
  ])('%s after the account changed while the child was up: the home comes back', async (_label, finish) => {
    const ctx = await openSwarmWithCreate();
    ctx.sidebar.turn += 1; // the account committed: no screen took over
    finish(ctx.child());
    await ctx.creating;
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  test('dismissed by a tab change (the sidebar left with nobody taking it): back to the home', async () => {
    const ctx = await openSwarmWithCreate();
    ctx.child().reject({ code: 4001, message: 'User dismissed publisher identity creation' });
    await ctx.creating;
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  test('saved: the permission screen comes back through the handoff', async () => {
    const ctx = await openSwarmWithCreate();
    const turn = ctx.sidebar.turn;
    ctx.child().resolve({ activeIdentityId: 'b', identities: [] });
    await ctx.creating;
    expect(ctx.sidebar.turn).toBe(turn + 1);
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
  });
});

// Codex's third review of #1599, 7: a Swarm screen's follow-up acts for the
// site it started on: activating an identity on A turns off A's feed rule,
// never the rule of B, whose screen opened meanwhile, and paints nothing on
// B's screen. Since #1629 main turns the rule off itself, confirmed, before
// it switches the signer (feed-store.js `switchingSigner`), and answers
// `feedAutoApprove: 'off'`; the renderer writes no rule, and its note says
// what the screen's reads after find.
describe("a Swarm identity follow-up keeps to its own site", () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  // The selector as the screen renders it, each render kept.
  const recordingSelector = (renders, label = () => 'Identity') => ({
    ...jest.requireActual('./publisher-identity-selector.js'),
    BEE_WALLET_IDENTITY_ID: 'bee',
    getActivePublisherIdentity: jest.fn((state) => state?.identities?.[0] ?? null),
    identityLabel: jest.fn(label),
    renderPublisherIdentitySelector: jest.fn((_el, state, options) => renders.push({ state, options })),
  });

  test("A's activation answering after B's screen opened: A's rule turned off, B's left, and B's screen shows B", async () => {
    const renders = [];
    const ctx = await loadPermissionManage({ identitySelector: recordingSelector(renders) });
    const feedsFor = { 'bzz://aaaa': true, 'bzz://bbbb': true };
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: feedsFor[origin] } })),
      setAutoApprove: jest.fn(async (origin, type, enabled) => {
        if (type === 'feeds') feedsFor[origin] = enabled;
        return true;
      }),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    let activated;
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      // Main: the site's rule off first, then the switch.
      activateFeedIdentity: jest.fn(
        (origin, id) =>
          new Promise((resolve) => {
            activated = () => {
              feedsFor[origin] = false;
              resolve({ origin, activeIdentityId: id, identities: [{ id, mode: 'app-scoped', stored: true }], feedAutoApprove: 'off' });
            };
          })
      ),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const onA = renders.at(-1).options;
    const activating = onA.onSelect({ id: 'y' });
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    const rendersBefore = renders.length;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    activated();
    await activating;
    // The change went for A alone, and the renderer wrote no rule.
    expect(global.window.swarmFeedStore.activateFeedIdentity.mock.calls).toEqual([['bzz://aaaa', 'y']]);
    expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
    expect(feedsFor).toEqual({ 'bzz://aaaa': false, 'bzz://bbbb': true });
    // B's screen: B's site, B's toggle, nothing rendered for A.
    expect(ctx.elements['swarm-perms-site'].textContent).toBe('bzz://bbbb');
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    expect(renders.length).toBe(rendersBefore);
  });

  // Codex's seventh review of #1599, §3 follow-up: two activations on one
  // visit, the older finishing last, and an activation finishing after the
  // same site's screen was opened again, write nothing of theirs.
  // Main's side of the site (`main`): its feed rule and active identity, as
  // the screen's reads find them, or reads that fail (`readFails`). A pick is
  // made in the order sent (main's lock) and answered when a test says
  // (`activations[id]()`); main turns the rule off first (#1629).
  async function swarmScreenWithActivations(options = {}) {
    const renders = [];
    const ctx = await loadPermissionManage({ identitySelector: recordingSelector(renders, (identity) => identity?.id ?? 'Identity'), ...options });
    const main = { feeds: false, active: 'x', readFails: false };
    const identitiesOf = (origin) => ({ origin, activeIdentityId: main.active, identities: [{ id: main.active, mode: 'app-scoped', stored: true }] });
    const activations = {};
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => {
        if (main.readFails) throw new Error(SWARM_READ_FAILED);
        return { origin, autoApprove: { feeds: main.feeds } };
      }),
      setAutoApprove: jest.fn(async (_origin, type, enabled) => {
        if (type === 'feeds') main.feeds = enabled;
        return true;
      }),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => identitiesOf(origin)),
      activateFeedIdentity: jest.fn((origin, id) => {
        main.feeds = false;
        main.active = id;
        const answer = { ...identitiesOf(origin), feedAutoApprove: 'off' };
        return new Promise((resolve) => (activations[id] = () => resolve(answer)));
      }),
    };
    const open = (site = 'bzz://aaaa') => ctx.mod.showSwarmPermissions(site);
    await open();
    return { ...ctx, renders, activations, open, main };
  }

  // The next read of the site answers only when the returned function is
  // called, and then as the rule stood before: on.
  const holdNextRead = () => {
    let answer;
    global.window.swarmPermissions.getPermission.mockImplementationOnce(
      (origin) => new Promise((resolve) => (answer = () => resolve({ origin, autoApprove: { feeds: true } })))
    );
    return () => answer();
  };

  // Codex's ninth review of #1599, Publisher: the latest selection and the
  // latest feed outcome are each their own. A hand turn-off of the feed
  // switch while Y activates replaces Y's feed result, never Y itself. Since
  // #1629 a read older than the newest change's renders nothing: here the
  // first read after the pick answers last, saying the rule is on.
  test.each([
    ['pressed before the activation answers', true],
    ['pressed after it answered, its feed read still on its way', false],
  ])('Y selected, the feed switch turned off by hand %s: Y is shown active, and the switch stays off', async (_label, pressFirst) => {
    const ctx = await swarmScreenWithActivations();
    ctx.main.feeds = true;
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    const readBack = holdNextRead();
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    const pressOff = () => {
      feeds.checked = false;
      return feeds.fire('change');
    };
    // Pressed first, the press's read is the one held.
    const pressedFirst = pressFirst ? pressOff() : null;
    await flush();
    ctx.activations.y();
    await flush();
    if (!pressFirst) await pressOff();
    readBack();
    await activating;
    await pressedFirst;
    await flush();
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect(feeds.checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('y is now active. Feed auto-approve is off.');
  });

  test("a creation cancelled while an earlier activation finished: the activation's identity and feed result stand", async () => {
    let child = null;
    const ctx = await swarmScreenWithActivations({
      identityCreate: {
        ...jest.requireActual('./publisher-identity-create.js'),
        showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
      },
    });
    const onA = ctx.renders.at(-1).options;
    const activating = onA.onSelect({ id: 'y' });
    const creating = onA.onCreateAppScoped();
    ctx.activations.y();
    await activating;
    await flush();
    // The identities read on cancel answers the snapshot from before Y.
    let identities;
    global.window.swarmFeedStore.getOriginIdentities.mockImplementationOnce(() => new Promise((resolve) => (identities = resolve)));
    child(null);
    await flush();
    // A newer selection meanwhile, then the old snapshot.
    const selecting = ctx.renders.at(-1).options.onSelect({ id: 'z' });
    ctx.activations.z?.();
    await selecting;
    identities({ origin: 'bzz://aaaa', activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] });
    await creating;
    await flush();
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('z');
  });

  // Codex's eighth review of #1599, Publisher follow-up: a feed rule read as
  // unknown shows only the feed switch so; the site's other rules stay as
  // drawn, whatever an ordinary read of the grant answers meanwhile. Since
  // #1629: the switch made (main's rule off first), then the site's read
  // failing: every other switch as drawn, the feed switch off as main
  // answered, and nothing claimed of the rule.
  test('an activation reading the feed rule as unknown, the grant unreadable: publishing and signing stay as they were', async () => {
    const renders = [];
    const ctx = await loadPermissionManage({ identitySelector: recordingSelector(renders) });
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { publish: true, feeds: true, signing: true } })),
      setAutoApprove: jest.fn(async () => false),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn(async (origin, id) => ({ origin, activeIdentityId: id, identities: [{ id, mode: 'app-scoped', stored: true }], feedAutoApprove: 'off' })),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    // The grant now unreadable (the core away): main's read fails.
    global.window.swarmPermissions.getPermission = jest.fn(async () => {
      throw new Error(SWARM_READ_FAILED);
    });
    await renders.at(-1).options.onSelect({ id: 'y' });
    await flush();
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-signing-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-publish-toggle'].disabled).toBe(false);
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect([feeds.checked, feeds.disabled]).toEqual([false, true]);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('Identity is now active.');
    expect(ctx.elements['swarm-perms-error'].textContent).toBe(SWARM_UNREADABLE);
    expect(global.window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
  });

  test("an activation's feed read finishing after the feed switch was turned off by hand: the switch stays off, and its note says so", async () => {
    const ctx = await swarmScreenWithActivations();
    ctx.main.feeds = true;
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    // An activation whose read after it answers late, as still on.
    const readBack = holdNextRead();
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await flush();
    // The user turns it off by hand, and that goes through.
    feeds.checked = false;
    await feeds.fire('change');
    expect(feeds.checked).toBe(false);
    readBack();
    await activating;
    await flush();
    expect(feeds.checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('y is now active. Feed auto-approve is off.');
  });

  // Since #1629 the rule may still be on only when main couldn't confirm it
  // off first: it refuses the switch, unsent, saying why.
  const REFUSED =
    "Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable)";
  const REFUSED_SAID = "The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable)";

  test('a feed note saying the rule may still be on, then the switch turned off by hand: the note says it was turned off', async () => {
    const ctx = await swarmScreenWithActivations();
    ctx.main.feeds = true;
    await ctx.open();
    global.window.swarmFeedStore.activateFeedIdentity.mockRejectedValueOnce(new Error(REFUSED));
    await ctx.renders.at(-1).options.onSelect({ id: 'y' });
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe(`${REFUSED_SAID} x is active. Feed auto-approve is on.`);
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    feeds.checked = false;
    await feeds.fire('change');
    // The change's sentence stays; the feed rule's says what is so now.
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe(`${REFUSED_SAID} x is active. Feed auto-approve is off.`);
  });

  // Codex's tenth review of #1599: the feed rule's switch, title, error and
  // note come from one outcome, so none of them says otherwise. Since #1629
  // the switch shows main's reading; its own note says what came of its own
  // turn-off, until the rule's next outcome: a switch main made turns the
  // rule off, confirmed, so the note goes with it.
  test("a hand turn-off of the feed rule refused, then Y selected turning it off: the error and the switch's note go with it", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await swarmScreenWithActivations();
    ctx.main.feeds = true;
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => false);
    feeds.checked = false;
    await feeds.fire('change');
    // Main still reads it on: its note says so.
    expect([feeds.checked, feeds.disabled]).toEqual([true, false]);
    expect(feeds.title).toBe("Couldn't turn this off: it is still on. Try again.");

    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await activating;
    expect(feeds.checked).toBe(false);
    expect(feeds.title).toBe('Turn this on with “Always allow” on a feed request from this site');
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('y is now active. Feed auto-approve is off.');
  });

  // Codex's tenth review of #1599: Cancel reads nothing new of the feed rule,
  // so Y's warning stays while Y is still the active identity. Since #1629
  // the rule unknown is the site's read failing, which the screen says;
  // Cancel reads the site again, with no note of its own.
  test("Y selected, its feed rule unknown, then a creation cancelled with Y still active: Y's warning stays", async () => {
    let child = null;
    const ctx = await swarmScreenWithActivations({
      identityCreate: {
        ...jest.requireActual('./publisher-identity-create.js'),
        showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
      },
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.main.readFails = true;
    ctx.activations.y();
    await activating;
    const note = ctx.elements['swarm-perms-identity-note'];
    const error = ctx.elements['swarm-perms-error'];
    expect(note.textContent).toBe('y is now active.');
    expect(error.textContent).toBe(SWARM_UNREADABLE);
    const creating = ctx.renders.at(-1).options.onCreateAppScoped();
    await flush();
    child(null);
    await creating;
    await flush();
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect([note.textContent, note.classList.contains('hidden')]).toEqual(['', true]);
    expect([error.textContent, error.classList.contains('hidden')]).toEqual([SWARM_UNREADABLE, false]);
  });

  // Codex's tenth review of #1599: Cancel selects nothing, so it moves no
  // number: an activation started before it still shows when it answers.
  test("Y's activation answering after a creation was cancelled: Y is shown, with its note", async () => {
    let child = null;
    const ctx = await swarmScreenWithActivations({
      identityCreate: {
        ...jest.requireActual('./publisher-identity-create.js'),
        showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
      },
    });
    const onX = ctx.renders.at(-1).options;
    const activating = onX.onSelect({ id: 'y' });
    const creating = onX.onCreateAppScoped();
    await flush();
    child(null);
    await creating;
    await flush();
    ctx.activations.y();
    await activating;
    await flush();
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^y is now active\./);
  });

  // #1599 on #1629's screen: a create dialog that answered nothing changed
  // nothing, so its re-read, answering after a newer pick's, writes no note
  // over that pick's.
  test("a cancelled creation's re-read answering after Y's pick: Y's note stays", async () => {
    let child = null;
    const ctx = await swarmScreenWithActivations({
      identityCreate: {
        ...jest.requireActual('./publisher-identity-create.js'),
        showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
      },
    });
    const onX = ctx.renders.at(-1).options;
    const creating = onX.onCreateAppScoped();
    await flush();
    // The cancel's re-read of the site, held.
    const releaseCancelRead = holdNextRead();
    child(null);
    await flush();
    // Y picked meanwhile, and its outcome shown.
    const activating = onX.onSelect({ id: 'y' });
    ctx.activations.y();
    await activating;
    await flush();
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^y is now active\./);
    releaseCancelRead();
    await creating;
    await flush();
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^y is now active\./);
  });

  // Codex's review of #1599's merge of #1629, identity nit: each pick is
  // numbered from its click through its final lookup. Y's pick, refused
  // with words of its own, then Z's pick going through: Y's refusal, or Y's
  // final lookup, answering after Z's outcome was shown writes nothing over
  // it, though both read the same final state.
  const REFUSED_Y =
    "Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: Y's store is busy";
  test.each([
    ["Y's final lookup answering after Z's outcome", true],
    ["Y's refusal answering after Z's outcome", false],
  ])('%s: the note says Z', async (_label, refusedFirst) => {
    const ctx = await swarmScreenWithActivations();
    const onX = ctx.renders.at(-1).options;
    let refuseY;
    global.window.swarmFeedStore.activateFeedIdentity.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (refuseY = () => reject(new Error(REFUSED_Y))))
    );
    let finishLookupY = null;
    if (refusedFirst) {
      // Y's outcome: its read of the site answers, its final lookup is held.
      global.window.swarmFeedStore.getOriginIdentities
        .mockImplementationOnce(async (origin) => ({ origin, activeIdentityId: ctx.main.active, identities: [{ id: ctx.main.active, mode: 'app-scoped', stored: true }] }))
        .mockImplementationOnce(
          (origin) =>
            new Promise((resolve) => {
              finishLookupY = () => resolve({ origin, activeIdentityId: ctx.main.active, identities: [{ id: ctx.main.active, mode: 'app-scoped', stored: true }] });
            })
        );
    }
    const pickingY = onX.onSelect({ id: 'y' });
    if (refusedFirst) {
      refuseY();
      for (let i = 0; i < 6 && !finishLookupY; i += 1) await flush();
      expect(finishLookupY).toEqual(expect.any(Function));
    }
    const pickingZ = onX.onSelect({ id: 'z' });
    ctx.activations.z();
    await pickingZ;
    await flush();
    const note = ctx.elements['swarm-perms-identity-note'];
    expect(note.textContent).toBe('z is now active. Feed auto-approve is off.');
    if (refusedFirst) finishLookupY();
    else refuseY();
    await pickingY;
    await flush();
    expect(note.textContent).toBe('z is now active. Feed auto-approve is off.');
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('z');
  });

  test('two activations on one visit, the older finishing last: the newer note and switch stay', async () => {
    const ctx = await swarmScreenWithActivations();
    const onA = ctx.renders.at(-1).options;
    const older = onA.onSelect({ id: 'y' });
    const newer = onA.onSelect({ id: 'z' });
    ctx.activations.z();
    await newer;
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^z is now active/);
    // The newer read showed the rule off.
    ctx.elements['swarm-perms-feeds-toggle'].checked = false;
    ctx.activations.y();
    await older;
    await flush();
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^z is now active/);
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
  });

  test("an activation finishing after the same site's screen was opened again writes nothing on the new visit", async () => {
    const ctx = await swarmScreenWithActivations();
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    await ctx.open();
    const reads = global.window.swarmPermissions.getPermission.mock.calls.length;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
    ctx.activations.y();
    await activating;
    await flush();
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
    expect(global.window.swarmPermissions.getPermission.mock.calls.length).toBe(reads);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).not.toMatch(/is now active/);
  });

  // Codex's sixth review of #1599, §7: an activation says its feed rule as
  // read back too: one the core couldn't read is never said to be off. Since
  // #1629 the rule is read with the site after the switch main made: read
  // off, the note says so; unreadable, it claims nothing of the rule, the
  // switch off as main answered, and the screen says it couldn't read.
  test.each([
    ['read back off', async (origin) => ({ origin, autoApprove: { feeds: false } }), 'Identity is now active. Feed auto-approve is off.', ''],
    [
      'unreadable (the core away)',
      async () => {
        throw new Error(SWARM_READ_FAILED);
      },
      'Identity is now active.',
      SWARM_UNREADABLE,
    ],
  ])('an activation on its own screen, the rule %s: the note and the toggle say so', async (_label, readAfter, note, error) => {
    const renders = [];
    const ctx = await loadPermissionManage({ identitySelector: recordingSelector(renders) });
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true } })),
      setAutoApprove: jest.fn(async () => true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn(async (origin) => ({ origin, activeIdentityId: 'y', identities: [{ id: 'y', mode: 'app-scoped', stored: true }], feedAutoApprove: 'off' })),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    global.window.swarmPermissions.getPermission = jest.fn(readAfter);
    await renders.at(-1).options.onSelect({ id: 'y' });
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    const shownError = ctx.elements['swarm-perms-error'];
    expect({
      feeds: [feeds.checked, feeds.disabled],
      note: ctx.elements['swarm-perms-identity-note'].textContent,
      error: shownError.classList.contains('hidden') ? '' : shownError.textContent,
      rendererWrites: global.window.swarmPermissions.setAutoApprove.mock.calls,
    }).toEqual({ feeds: [false, true], note, error, rendererWrites: [] });
  });
});

// Codex's ninth review of #1599, §4: the Swarm screen's other ways to take a
// grant away say what happened.
describe('the Swarm screen: Disconnect, ACT Remove and Ask each time say what happened', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });
  const PUBLISHER = '02' + 'ab'.repeat(32);
  async function showSwarm(ctx, extra = {}) {
    Object.assign(global.window.swarmPermissions, {
      // The publisher in the site's read (#1629), its address from the list.
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true }, act: { [PUBLISHER]: { grantedAt: 1 } } }),
      getActGrants: jest.fn().mockResolvedValue([{ publicKey: PUBLISHER, address: '0x' + 'cd'.repeat(20), grantedAt: 1 }]),
      ...extra,
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
  }

  test("a Disconnect main doesn't confirm: the screen stays and says so", async () => {
    const ctx = await loadPermissionManage();
    await showSwarm(ctx);
    const { disconnectSwarmApp } = await import('./swarm-connect.js');
    disconnectSwarmApp.mockResolvedValueOnce(false);
    await ctx.elements['swarm-perms-disconnect'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't disconnect this site/);
  });

  // cored 0.48.0: what main said came of a Disconnect beyond yes or no
  // (swarm-connect.js `swarmDisconnectNote`): why it is still connected or
  // that it couldn't tell, on the error line; disconnected with the rest
  // unfinished or unsaved, said with the screen kept, never closed as done.
  test.each([
    [false, "Couldn't disconnect: Swarm couldn't apply the change yet. Check the site's permissions and try again.", false],
    [false, "Couldn't confirm the site was disconnected. Check again in a moment.", false],
    [true, "Disconnected, but Freedom couldn't finish removing this site's manifest permissions or confirm it was saved: the connection could come back after a restart.", false],
    [true, "Disconnected. Freedom couldn't confirm that cleanup and saving finished.", false],
    [true, null, true],
  ])('a Disconnect answering %s with its note "%s": said on the screen; closed only when it is all done', async (disconnected, note, closes) => {
    const ctx = await loadPermissionManage();
    await showSwarm(ctx);
    ctx.disconnectSwarmApp.mockResolvedValueOnce(disconnected);
    ctx.swarmDisconnectNote.mockReturnValue(note);
    await ctx.elements['swarm-perms-disconnect'].fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.swarmDisconnectNote).toHaveBeenCalledWith('bzz://aaaa');
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(closes);
    if (note) expect(ctx.elements['swarm-perms-error'].textContent).toBe(note);
    // Pressed once: no second Disconnect.
    expect(ctx.disconnectSwarmApp).toHaveBeenCalledTimes(1);
  });

  // cored 0.48.0 (freedom-core #701, #704): "Ask each time" and "Remove
  // manifest allow" refused for an unread store or a waiting change say
  // which, the manifest read still allowing it.
  test.each([
    [
      "Error invoking remote method 'swarm:manifest-use-individual': Error: Swarm couldn't apply this change yet. Check the site's permissions and try again.",
      "Couldn't switch publish to asking each time: Swarm couldn't apply the change yet. Check the site's permissions and try again.",
    ],
    [
      "Error invoking remote method 'swarm:manifest-use-individual': Error: Freedom can't read the permission files right now. Try again in a moment.",
      "Couldn't switch publish to asking each time: Freedom can't read the permission files right now. Try again in a moment.",
    ],
    ['Error: the identity core went away', "Couldn't switch publish to asking each time: the manifest still allows it. Try again."],
  ])('"Ask each time" refused (%s): the error line says why', async (refused, line) => {
    const ctx = await loadPermissionManage();
    const record = {
      origin: 'bzz://aaaa',
      managed: { connection: ['publish'], 'autoApprove.publish': ['publish'] },
      acknowledged: { publish: { decision: 'managed', source: 'sheet', whyShown: 'Publish', decidedAt: 1 } },
      revision: 1,
    };
    global.window.swarmManifest = {
      get: jest.fn().mockResolvedValue(record),
      useIndividual: jest.fn().mockRejectedValue(new Error(refused)),
    };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await showSwarm(ctx);
    const button = ctx.elements['swarm-perms-manifest-list'].children
      .flatMap((row) => row.children ?? [])
      .find((child) => child.textContent === 'Ask each time');
    await button.fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(global.window.swarmManifest.useIndividual).toHaveBeenCalledTimes(1);
    expect(ctx.elements['swarm-perms-error'].textContent).toBe(line);
  });

  // The read after the Remove is the site's confirmed read (#1629). One that
  // fails leaves the list as drawn, but for a publisher main confirmed
  // removed, whose row goes (#1599); one it didn't confirm keeps its row, its
  // Remove there to try again. The screen says it couldn't read the site,
  // beside the publisher's own error.
  test.each([
    [
      'refused, the grant read still allowing it',
      async () => false,
      { read: true, permission: { act: { [PUBLISHER]: { grantedAt: 1 } } } },
      /still allowed/,
      1,
    ],
    ['removed, the grant unreadable', async () => true, { read: false }, /was removed, but the list couldn't be read again/, 0],
    ['refused, the grant unreadable', async () => { throw new Error('core away'); }, { read: false }, /may still be allowed/, 1],
  ])('an ACT Remove %s: the list and the screen say what a read could tell', async (_label, revoke, read, error, rows) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    await showSwarm(ctx);
    const list = ctx.elements['swarm-perms-act-list'];
    global.window.swarmPermissions.revokeAct = jest.fn(revoke);
    global.window.swarmPermissions.getPermission = confirmedSwarmRead(read);
    const removeBtn = list.children.at(-1).children.at(-1);
    await removeBtn.fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    if (rows) expect(list.children.at(-1).children.at(-1).textContent).toBe('Remove');
    else expect(list.children[0].textContent).toBe('No publishers allowed without asking');
    if (error) expect(ctx.elements['swarm-perms-error'].textContent).toMatch(error);
    else expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    if (!read.read) expect(ctx.elements['swarm-perms-error'].textContent).toContain(SWARM_UNREADABLE);
  });

  test("Ask each time, the rules then unreadable: every switch stays as drawn, and the screen says so", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest.fn().mockResolvedValue({ acknowledged: { publish: { decision: 'managed' } } }),
      useIndividual: jest.fn().mockResolvedValue({}),
    };
    await showSwarm(ctx);
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    // The site's read now fails (#1629: main's confirmed read).
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: false });
    const ask = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1);
    await ask.fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-error'].textContent).toContain(SWARM_UNREADABLE);
  });
});

// Codex's tenth review of #1599: the Swarm screen draws every control from
// one read of the site, never main's mirror; each row's outcome is its own;
// and a contract rule's error is its rule's.
describe('the Swarm screen from one read of the site, and outcomes by rule', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const PUBLISHER = '02' + 'ab'.repeat(32);
  const OTHER = '03' + 'cd'.repeat(32);
  const grantOf = (publicKey) => ({ publicKey, address: '0x' + publicKey.slice(2, 42), grantedAt: 1 });
  // The site as the core holds it.
  const held = ({ publish = true, feeds = false, publishers = [PUBLISHER] } = {}) => ({
    read: true,
    permission: {
      origin: 'bzz://aaaa',
      autoApprove: { publish, feeds, signing: false },
      messaging: { grantedAt: 1 },
      storage: { grantedAt: 1 },
      act: Object.fromEntries(publishers.map((key) => [key, { grantedAt: 1 }])),
    },
    actGrants: publishers.map(grantOf),
  });
  // Main's mirror with the site's key hidden (a write running, a read that
  // failed): none of it. Since #1629 the screen reads only the site's
  // confirmed read for what's allowed; the listed ACT rules, hidden here,
  // only name each publisher's address.
  const mirrorHidden = () => ({
    getActGrants: jest.fn().mockResolvedValue([]),
  });
  // The site read as the core holds it (#1629: getPermission is that read),
  // and the listed ACT rules the same.
  const mirrorOf = (answer) => ({
    getPermission: confirmedSwarmRead(answer),
    getActGrants: jest.fn().mockResolvedValue(answer.actGrants),
  });
  async function openSwarm(ctx, perms) {
    Object.assign(global.window.swarmPermissions, perms);
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
  }
  const actKeys = (ctx) =>
    ctx.elements['swarm-perms-act-list'].children.map((row) => row.querySelector?.('.perms-act-key')?.textContent ?? row.textContent);
  // A manifest's record of publish, as main has it since #1629: managed, it
  // holds the site's publish rule (`managed`); let go, the rule goes with it.
  const publishRecord = (decision, extra = {}) => ({
    managed: decision === 'managed' ? { 'autoApprove.publish': ['publish'] } : {},
    acknowledged: { publish: { decision } },
    ...extra,
  });

  test("opened while main's mirror has the site hidden: every control as the site's read has it", async () => {
    const ctx = await loadPermissionManage();
    await openSwarm(ctx, { ...mirrorHidden(), getPermission: confirmedSwarmRead(held()) });
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-messaging-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-storage-toggle'].checked).toBe(true);
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
  });

  // Codex's review of #1599's merge of #1629, §5: the publishers come from
  // the confirmed record alone, a record with no `act` field allowing none,
  // whatever main's mirror lists (a grant another tab made between the two
  // reads, say); each one's address is main's own from that record
  // (`actGrants`, swarm:get-permission), the mirror naming none.
  test("the publishers from the site's confirmed record alone: none without an act field, whatever the mirror lists", async () => {
    const ctx = await loadPermissionManage();
    const { act: _act, ...withoutAct } = held().permission;
    await openSwarm(ctx, {
      getPermission: confirmedSwarmRead({ read: true, permission: withoutAct }),
      getActGrants: jest.fn().mockResolvedValue([grantOf(PUBLISHER), grantOf(OTHER)]),
    });
    expect(actKeys(ctx)).toEqual(['No publishers allowed without asking']);
    // The record allowing one, named in its own answer; the mirror empty.
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({
      read: true,
      permission: { ...held().permission, actGrants: [grantOf(PUBLISHER)] },
    });
    global.window.swarmPermissions.getActGrants = jest.fn().mockResolvedValue([]);
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const row = ctx.elements['swarm-perms-act-list'].children[0];
    expect([row.querySelector('.perms-act-key').textContent, row.querySelector('.perms-tx-chain').textContent]).toEqual([
      PUBLISHER,
      grantOf(PUBLISHER).address,
    ]);
    expect(global.window.swarmPermissions.getActGrants).not.toHaveBeenCalled();
  });

  // Since #1629 a site the core can't be asked about still opens: no
  // switches, and the screen says it couldn't read the site.
  test("opened while the site can't be read: it opens saying so, and its banner is told", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    ctx.elements['sidebar-swarm-permissions'].classList.add('hidden');
    await openSwarm(ctx, { ...mirrorOf(held()), getPermission: confirmedSwarmRead({ read: false }) });
    const error = ctx.elements['swarm-perms-error'];
    expect({
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
      opened: ctx.openSidebarPanel.mock.calls.length,
      switches: !ctx.elements['swarm-perms-switches'].classList.contains('hidden'),
      error: [error.classList.contains('hidden'), error.textContent],
    }).toEqual({ shown: true, opened: 1, switches: false, error: [false, SWARM_UNREADABLE] });
    expect(ctx.noteSwarmManageRead).toHaveBeenCalledWith('bzz://aaaa', false);
  });

  // Codex's review of #1599's merge of #1629, unreadable Manage: the banner
  // says what the latest opening's reads found. An opening the user left,
  // or a newer one replaced, neither sets its warning nor clears it.
  test.each([
    ['left, its read then failing', (ctx) => ctx.mod.closeSwarmPerms(), (finish) => finish.reject(new Error(SWARM_READ_FAILED)), []],
    [
      "replaced by one that couldn't read the site, its read then answering",
      async (ctx) => {
        global.window.swarmPermissions.getPermission.mockRejectedValue(new Error(SWARM_READ_FAILED));
        await ctx.mod.showSwarmPermissions('bzz://aaaa');
      },
      (finish) => finish.resolve(held().permission),
      [false],
    ],
    // An account change moves the sidebar's turn alone, the opening number
    // left as it was.
    ['whose turn an account change took, its read then failing', (ctx) => { ctx.sidebar.turn += 1; }, (finish) => finish.reject(new Error(SWARM_READ_FAILED)), []],
  ])('an opening %s: its read says nothing on the banner', async (_label, supersede, settle, said) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    let finish;
    await openSwarm(ctx, { ...mirrorOf(held()) });
    ctx.noteSwarmManageRead.mockClear();
    global.window.swarmPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve, reject) => (finish = { resolve, reject })));
    const opening = ctx.mod.showSwarmPermissions('bzz://aaaa');
    await flush();
    expect(finish).toEqual(expect.any(Object));
    await supersede(ctx);
    settle(finish);
    await opening;
    await flush();
    expect([...new Set(ctx.noteSwarmManageRead.mock.calls.map(([key, read]) => `${key} ${read}`))]).toEqual(said.map((read) => `bzz://aaaa ${read}`));
  });

  // The opening's effective read is the screen's newest: a first read that
  // failed, then the screen's own read finding the site, leaves the banner
  // unwarned; a later read for a change that fails warns it again.
  test("the screen's newest read says whether Manage could read the site, on the banner", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const read = confirmedSwarmRead(held());
    read.mockRejectedValueOnce(new Error(SWARM_READ_FAILED));
    await openSwarm(ctx, { getPermission: read });
    expect(ctx.noteSwarmManageRead.mock.calls).toEqual([
      ['bzz://aaaa', false],
      ['bzz://aaaa', true],
    ]);
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: false });
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    expect(ctx.noteSwarmManageRead.mock.calls.at(-1)).toEqual(['bzz://aaaa', false]);
  });

  test("Ask each time, the mirror then hiding the site: messaging, storage and the publishers as the site's read has them", async () => {
    const ctx = await loadPermissionManage();
    let decision = 'managed';
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision } } })),
      useIndividual: jest.fn(async () => {
        decision = 'individual';
        return true;
      }),
    };
    await openSwarm(ctx, mirrorOf(held()));
    Object.assign(global.window.swarmPermissions, mirrorHidden(), { getPermission: confirmedSwarmRead(held({ publish: false })) });
    await ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(false);
    expect(ctx.elements['swarm-perms-messaging-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-storage-toggle'].checked).toBe(true);
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
  });

  test("an ACT Remove refused, the mirror hiding the site: the row and what the screen says both from the site's read", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    await openSwarm(ctx, mirrorOf(held()));
    Object.assign(global.window.swarmPermissions, mirrorHidden(), {
      revokeAct: jest.fn(async () => false),
      getPermission: confirmedSwarmRead(held()),
    });
    await ctx.elements['swarm-perms-act-list'].children[0].children.at(-1).fire('click');
    await flush();
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/still allowed/);
  });

  test.each([
    ['resolved false, the manifest still managing it', async () => false, async () => 'managed', /the manifest still allows it/],
    ['resolved false, the manifest asking each time', async () => false, async () => 'individual', null],
    ['thrown, the manifest unreadable', async () => { throw new Error('core away'); }, async () => { throw new Error('core away'); }, /may still allow it/],
    ['resolved false, the manifest unreadable', async () => false, async () => { throw new Error('core away'); }, /may still allow it/],
    // Said only of the manifest's allow: the publish rule read on with it
    // may be the user's own (Codex's review of #1599's merge, §4).
    ['gone through, the manifest unreadable', async () => true, async () => { throw new Error('core away'); }, /The manifest no longer allows publish, but its decisions couldn't be read again\./],
  ])('Ask each time %s: the screen says what a read of the manifest could tell', async (_label, write, decisionAfter, error) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    let after = null;
    const decision = async () => (after ? after() : 'managed');
    global.window.swarmManifest = {
      get: jest.fn(async () => publishRecord(await decision())),
      useIndividual: jest.fn(async () => {
        after = decisionAfter;
        return write();
      }),
    };
    // The site's publish rule on while the manifest holds it.
    await openSwarm(ctx, {
      ...mirrorOf(held()),
      getPermission: jest.fn(async () => held({ publish: (await decision().catch(() => 'managed')) === 'managed' }).permission),
    });
    const list = ctx.elements['swarm-perms-manifest-list'];
    const ask = list.children[0].children.at(-1);
    await ask.fire('click');
    await flush();
    if (error) expect(ctx.elements['swarm-perms-error'].textContent).toMatch(error);
    else expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    // The manifest read again after the write, its rows drawn from that read;
    // one that can't be read leaves this visit's rows as drawn, shown, each
    // button there to try again (#1599).
    expect(global.window.swarmManifest.get).toHaveBeenCalledTimes(2);
    expect(ctx.elements['swarm-perms-manifest-section'].classList.contains('hidden')).toBe(false);
    const label = list.children[0].children[0].textContent;
    const decided = await decisionAfter().catch(() => null);
    if (decided === 'individual') {
      expect(label).toBe('publish · individual approvals');
      return;
    }
    // Unread: a decision main said it changed isn't claimed either way; one
    // main didn't change stays as read (Codex's second look, #1599).
    const wrote = await Promise.resolve().then(write).then((answer) => answer !== false, () => false);
    expect(label).toBe(wrote ? 'publish · manifest decision unknown' : 'publish · allowed by manifest');
    // Try again, the write and the read now going through: it asks each time.
    after = async () => 'individual';
    global.window.swarmManifest.useIndividual = jest.fn(async () => true);
    await list.children[0].children.at(-1).fire('click');
    await flush();
    expect(global.window.swarmManifest.useIndividual).toHaveBeenCalledWith('bzz://aaaa', 'publish');
    expect(list.children[0].children[0].textContent).toBe('publish · individual approvals');
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
  });

  // Codex's eleventh review of #1599: a new visit shows none of an earlier
  // visit's manifest decisions, and an old row sends nothing.
  test("A's manifest decisions, Back, then B with its manifest unreadable: none of A's shown, A's old button sends nothing, and B's next open acts on B", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const manifests = {
      'bzz://aaaa': async () => publishRecord('managed', { receipts: [{ outcome: 'approved', decidedAt: 1 }] }),
      'bzz://bbbb': async () => { throw new Error('manifest store away'); },
    };
    global.window.swarmManifest = {
      get: jest.fn((origin) => manifests[origin]()),
      useIndividual: jest.fn(async () => true),
    };
    await openSwarm(ctx, mirrorOf(held()));
    const section = ctx.elements['swarm-perms-manifest-section'];
    const list = ctx.elements['swarm-perms-manifest-list'];
    expect(section.classList.contains('hidden')).toBe(false);
    const askA = list.children[0].children.at(-1);
    expect(askA.textContent).toBe('Ask each time');
    await ctx.elements['swarm-perms-back'].fire('click');

    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-perms-site'].textContent).toBe('bzz://bbbb');
    // Since #1629 a manifest record that can't be read is the site unread.
    expect(ctx.elements['swarm-perms-error'].textContent).toBe(SWARM_UNREADABLE);
    expect(list.children).toHaveLength(0);
    expect(section.classList.contains('hidden')).toBe(true);
    await askA.fire('click');
    expect(global.window.swarmManifest.useIndividual).not.toHaveBeenCalled();

    // B's manifest readable again: its next open acts on B alone.
    manifests['bzz://bbbb'] = async () => publishRecord('managed');
    await ctx.elements['swarm-perms-back'].fire('click');
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    await list.children[0].children.at(-1).fire('click');
    await flush();
    expect(global.window.swarmManifest.useIndividual).toHaveBeenCalledTimes(1);
    expect(global.window.swarmManifest.useIndividual).toHaveBeenCalledWith('bzz://bbbb', 'publish');
  });

  // Codex's eleventh review of #1599: a refresh's read from before a switch
  // was pressed never draws over that press, for every switch, and a press
  // that goes through shows off whatever was drawn meanwhile.
  test.each([
    ['publish', 'swarm-perms-publish-toggle', (w, write) => { w.swarmPermissions.setAutoApprove = jest.fn(write); }],
    ['signing', 'swarm-perms-signing-toggle', (w, write) => { w.swarmPermissions.setAutoApprove = jest.fn(write); }],
    ['messaging', 'swarm-perms-messaging-toggle', (w, write) => { w.swarmPermissions.revokeMessaging = jest.fn(write); }],
    ['storage', 'swarm-perms-storage-toggle', (w, write) => { w.swarmPermissions.revokeStorage = jest.fn(write); }],
  ])("Ask each time's read answering after %s was pressed off, the write then going through: the switch shows off", async (type, id, wire) => {
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { feeds: { decision: 'managed' } } })),
      useIndividual: jest.fn(async () => true),
    };
    const allOn = { ...held(), permission: { ...held().permission, autoApprove: { publish: true, feeds: false, signing: true } } };
    await openSwarm(ctx, mirrorOf(allOn));
    const toggle = ctx.elements[id];
    expect(toggle.checked).toBe(true);
    // Ask each time's read of the site, held (#1629: getPermission).
    let readBack;
    global.window.swarmPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve) => (readBack = resolve)));
    const asking = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    let write;
    wire(global.window, () => new Promise((resolve) => (write = resolve)));
    toggle.checked = false;
    const pressing = toggle.fire('change');
    readBack(allOn.permission);
    await asking;
    await flush();
    expect(toggle.checked).toBe(false);
    // Main's reading once the write has gone through: that switch off.
    const after = structuredClone(allOn.permission);
    if (type === 'messaging' || type === 'storage') after[type] = null;
    else after.autoApprove[type] = false;
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: true, permission: after });
    write(true);
    await pressing;
    await flush();
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
  });

  // #1599 on #1629's screen: a change's outcome is said only from its own
  // read. One a newer change's read superseded says nothing, for it can't
  // tell; one whose manifest was read says what the manifest holds, though
  // the permission read failed.
  test("Ask each time, a switch pressed while its read was out: no 'couldn't be read' for a manifest that was read", async () => {
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { feeds: { decision: 'individual' } } })),
      useIndividual: jest.fn(async () => true),
    };
    const allOn = { ...held(), permission: { ...held().permission, autoApprove: { publish: true, feeds: false, signing: true } } };
    global.window.swarmManifest.get = jest
      .fn()
      .mockResolvedValueOnce({ acknowledged: { feeds: { decision: 'managed' } } })
      .mockResolvedValue({ acknowledged: { feeds: { decision: 'individual' } } });
    await openSwarm(ctx, mirrorOf(allOn));
    let readBack;
    global.window.swarmPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve) => (readBack = resolve)));
    const asking = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    const toggle = ctx.elements['swarm-perms-publish-toggle'];
    toggle.checked = false;
    await toggle.fire('change');
    readBack(allOn.permission);
    await asking;
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).not.toMatch(/couldn't be read again|may still allow it/);
  });

  test("Ask each time gone through, the permission read failing but the manifest read: the manifest's answer, not 'couldn't be read'", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest
        .fn()
        .mockResolvedValueOnce({ acknowledged: { publish: { decision: 'managed' } } })
        .mockResolvedValue({ acknowledged: { publish: { decision: 'individual' } } }),
      useIndividual: jest.fn(async () => true),
    };
    await openSwarm(ctx, mirrorOf(held()));
    global.window.swarmPermissions.getPermission = confirmedSwarmRead({ read: false });
    await ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    const error = ctx.elements['swarm-perms-error'].textContent;
    expect(error).toContain(SWARM_UNREADABLE);
    expect(error).not.toMatch(/couldn't be read again|may still allow it|still allows it/);
  });

  test('Swarm Manage holds the sidebar through the vault status read, and lets go after', async () => {
    const ctx = await loadPermissionManage();
    const { holdSidebar } = await import('./wallet-state.js');
    const released = jest.fn();
    holdSidebar.mockImplementation(() => released);
    Object.assign(global.window.swarmPermissions, mirrorOf(held()));
    let status;
    global.window.identity = { getStatus: jest.fn(() => new Promise((resolve) => (status = resolve))) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped', stored: true }] }),
    };
    const opening = ctx.mod.showSwarmPermissions('bzz://aaaa');
    for (let i = 0; i < 4; i += 1) await flush();
    expect(global.window.identity.getStatus).toHaveBeenCalled();
    expect(released).not.toHaveBeenCalled();
    status({ isUnlocked: true });
    await opening;
    expect(released).toHaveBeenCalled();
  });

  test("two publishers: one's Remove refused, the other's then going through: the first one's error stays", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    await openSwarm(ctx, mirrorOf(held({ publishers: [PUBLISHER, OTHER] })));
    const removeOf = (key) => ctx.elements['swarm-perms-act-list'].children.find((row) => row.querySelector('.perms-act-key')?.textContent === key).children.at(-1);
    Object.assign(global.window.swarmPermissions, { revokeAct: jest.fn(async () => false), getPermission: confirmedSwarmRead(held({ publishers: [PUBLISHER, OTHER] })) });
    await removeOf(PUBLISHER).fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/still allowed/);
    Object.assign(global.window.swarmPermissions, { revokeAct: jest.fn(async () => true), getPermission: confirmedSwarmRead(held({ publishers: [PUBLISHER] })) });
    await removeOf(OTHER).fire('click');
    await flush();
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/still allowed/);
  });

  test("two capabilities: one's Ask each time refused, the other's then going through: the first one's error stays", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const decisions = { publish: 'managed', feeds: 'managed' };
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision: decisions.publish }, feeds: { decision: decisions.feeds } } })),
      useIndividual: jest.fn(async (_origin, capability) => {
        if (capability === 'publish') return false;
        decisions.feeds = 'individual';
        return true;
      }),
    };
    await openSwarm(ctx, mirrorOf(held()));
    const askOf = (capability) =>
      ctx.elements['swarm-perms-manifest-list'].children.find((row) => row.children[0]?.textContent.startsWith(capability)).children.at(-1);
    // The site's own publish rule is on with no manifest holding it: its
    // button removes the manifest's allow, and its error says so (#1599).
    expect(askOf('publish').textContent).toBe('Remove manifest allow');
    await askOf('publish').fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't remove the manifest's allow for publish/);
    await askOf('feeds').fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't remove the manifest's allow for publish/);
  });

  // Codex's review of #1599's merge of #1629, §6: a refused change whose
  // read is still out when the user turns Publish off. Publish's read, the
  // newest, says both outcomes; the first read, answering last, nothing.
  test.each([
    [
      "a publisher's Remove",
      () => {
        global.window.swarmPermissions.revokeAct = jest.fn(async () => false);
      },
      (ctx) => ctx.elements['swarm-perms-act-list'].children[0].children.at(-1),
      /Couldn't remove that publisher: it is still allowed\. Try again\./,
    ],
    [
      "a capability's Ask each time",
      () => {
        global.window.swarmManifest = {
          get: jest.fn(async () => ({ managed: { 'autoApprove.feeds': ['feeds'] }, acknowledged: { feeds: { decision: 'managed' } } })),
          useIndividual: jest.fn(async () => false),
        };
      },
      (ctx) => ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1),
      /Couldn't switch feeds to asking each time: the manifest still allows it\. Try again\./,
    ],
  ])('%s refused, its read held while Publish is turned off: both outcomes said', async (_label, wire, button, error) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    wire();
    await openSwarm(ctx, mirrorOf(held()));
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    expect(publish.checked).toBe(true);
    // Main's reading from here: the publisher still allowed, publish off.
    let firstRead;
    global.window.swarmPermissions.getPermission = confirmedSwarmRead(held({ publish: false }));
    global.window.swarmPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve) => (firstRead = resolve)));
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    const first = button(ctx).fire('click');
    await flush();
    expect(firstRead).toEqual(expect.any(Function));
    publish.checked = false;
    await publish.fire('change');
    firstRead(held().permission);
    await first;
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(error);
    expect([publish.checked, publish.disabled, publish.title]).toEqual([
      false,
      true,
      'Turn this on with “Always allow” on a publish request from this site',
    ]);
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
  });

  test("two contract rules: one's Remove refused, the other's then going through: the first one's error stays", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const ruleA = { to: '0x' + '12'.repeat(20), selector: '0xa9059cbb', chainId: 100 };
    const ruleB = { to: '0x' + '34'.repeat(20), selector: '0x095ea7b3', chainId: 100 };
    const withRules = (rules) => ({ walletIndex: 0, autoApprove: { signing: false, transactions: rules } });
    global.window.dappPermissions.getPermission.mockResolvedValue(withRules([ruleA, ruleB]));
    await ctx.mod.showDappPermissions('https://app.example');
    const list = ctx.elements['dapp-perms-tx-list'];
    const removeOf = (rule) => list.children.find((row) => row.querySelector('.perms-tx-addr')?.title === rule.to).children.at(-1);
    global.window.dappPermissions.removeTransactionAutoApprove = jest.fn(async () => false);
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: true, permission: withRules([ruleA, ruleB]) }));
    await removeOf(ruleA).fire('click');
    await flush();
    expect(ctx.elements['dapp-perms-error'].textContent).toMatch(/still stands/);
    global.window.dappPermissions.removeTransactionAutoApprove = jest.fn(async () => true);
    global.window.dappPermissions.readPermission = jest.fn(async () => ({ read: true, permission: withRules([ruleA]) }));
    await removeOf(ruleB).fire('click');
    await flush();
    expect(list.children).toHaveLength(1);
    expect(ctx.elements['dapp-perms-error'].textContent).toMatch(/still stands/);
  });

  test('Ask each time, its read of the rules answering after the feed switch was turned off by hand: the switch stays off', async () => {
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision: 'managed' } } })),
      useIndividual: jest.fn(async () => true),
    };
    await openSwarm(ctx, mirrorOf(held({ feeds: true })));
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    // Ask each time's read of the site, held (#1629: getPermission).
    let readBack;
    global.window.swarmPermissions.getPermission.mockImplementationOnce(() => new Promise((resolve) => (readBack = resolve)));
    const asking = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    expect(readBack).toEqual(expect.any(Function));
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    // Main's reading once the turn-off has gone through: the rule off.
    global.window.swarmPermissions.getPermission.mockResolvedValue(held({ feeds: false }).permission);
    feeds.checked = false;
    await feeds.fire('change');
    expect(feeds.checked).toBe(false);
    readBack(held({ feeds: true }).permission);
    await asking;
    await flush();
    expect(feeds.checked).toBe(false);
  });
});

// Codex's tenth review of #1599: a screen still reading before it shows
// holds the sidebar, so a request a signature held back waits for it.
describe('permission screens hold the sidebar while they read', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });
  test.each([
    ['dApp Manage', (ctx, read) => {
      global.window.dappPermissions.getPermission = jest.fn(read);
      return ctx.mod.showDappPermissions('https://app.example');
    }],
    ['Swarm Manage', (ctx, read) => {
      global.window.swarmPermissions.getPermission = jest.fn(read);
      return ctx.mod.showSwarmPermissions('bzz://aaaa');
    }],
  ])('%s holds it through its read, and lets go after', async (_label, open) => {
    const ctx = await loadPermissionManage();
    const { holdSidebar } = await import('./wallet-state.js');
    const released = jest.fn();
    holdSidebar.mockImplementation(() => released);
    let answer;
    const opening = open(ctx, () => new Promise((resolve) => (answer = resolve)));
    await Promise.resolve();
    expect(holdSidebar).toHaveBeenCalledTimes(1);
    expect(released).not.toHaveBeenCalled();
    answer(null);
    await opening;
    expect(released).toHaveBeenCalled();
  });
});

// Codex's twelfth review of #1599: a site payment's read that takes the
// sidebar's turn and fails leaves the Manage screen up; a Disconnect
// answering then is still that screen's. A real takeover keeps the sidebar.
describe("a Manage Disconnect answering after the sidebar's turn moved", () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const SCREENS = [
    [
      'dApp',
      'sidebar-dapp-permissions',
      'dapp-perms-disconnect',
      'dapp-perms-error',
      (ctx) => ctx.disconnectDapp,
      async (ctx) => {
        global.window.dappPermissions.getPermission.mockResolvedValue({ walletIndex: 0, autoApprove: { signing: false, transactions: [] } });
        await ctx.mod.showDappPermissions('https://app.example');
      },
      (ctx) => ctx.mod.closeDappPerms(),
    ],
    [
      'Swarm',
      'sidebar-swarm-permissions',
      'swarm-perms-disconnect',
      'swarm-perms-error',
      (ctx) => ctx.disconnectSwarmApp,
      async (ctx) => {
        Object.assign(global.window.swarmPermissions, { getPermission: jest.fn(async (origin) => ({ origin, autoApprove: {} })) });
        global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
        global.window.swarmFeedStore = { getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [] }) };
        await ctx.mod.showSwarmPermissions('bzz://aaaa');
      },
      (ctx) => ctx.mod.closeSwarmPerms(),
    ],
    [
      'x402',
      'sidebar-x402-permissions',
      'x402-perms-revoke-all',
      'x402-perms-error',
      (ctx) => ctx.disconnectX402,
      async (ctx) => {
        await ctx.mod.showX402Permissions('https://pay.example');
      },
      (ctx) => ctx.mod.closeX402Perms(),
    ],
  ];

  test.each(SCREENS)("%s: a card read took the turn and failed, the screen still up: the answer is the screen's, both ways", async (_label, screenId, buttonId, errorId, disconnectOf, open) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const outcome of [false, true]) {
      const ctx = await loadPermissionManage();
      await open(ctx);
      expect(ctx.elements[screenId].classList.contains('hidden')).toBe(false);
      let answer;
      disconnectOf(ctx).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const pressing = ctx.elements[buttonId].fire('click');
      ctx.sidebar.turn += 1; // the card's read: its turn taken, then nothing shown
      answer(outcome);
      await pressing;
      await flush();
      if (outcome) {
        expect(ctx.elements[screenId].classList.contains('hidden')).toBe(true);
        expect(ctx.identityView.classList.contains('hidden')).toBe(false);
      } else {
        expect(ctx.elements[screenId].classList.contains('hidden')).toBe(false);
        expect(ctx.elements[errorId].textContent).toMatch(/Couldn't disconnect this site/);
      }
    }
  });

  test.each(SCREENS)('%s: a screen took over meanwhile: the answer changes nothing of it', async (_label, screenId, buttonId, errorId, disconnectOf, open, close) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const outcome of [false, true]) {
      const ctx = await loadPermissionManage();
      await open(ctx);
      let answer;
      disconnectOf(ctx).mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const pressing = ctx.elements[buttonId].fire('click');
      // A Send the user opened: the hiders run, the home goes under it.
      ctx.sidebar.turn += 1;
      close(ctx);
      ctx.identityView.classList.add('hidden');
      answer(outcome);
      await pressing;
      await flush();
      expect(ctx.elements[screenId].classList.contains('hidden')).toBe(true);
      expect(ctx.identityView.classList.contains('hidden')).toBe(true);
      expect(ctx.elements[errorId].textContent).toBe('');
    }
  });

  // Codex's review of #1599's merge of #1629, §3: Disconnect pressed, then
  // the real create dialog opened before it answers. The dialog hides the
  // Swarm screen and takes a turn of its own without closing it, so the
  // screen's opening is still the one the Disconnect began on. Its answer,
  // either way, leaves the dialog in charge: no home under the form, no
  // error on the hidden screen.
  test.each([[true], [false]])('Swarm: the create dialog opened while Disconnect runs, which answers %s: the dialog keeps the sidebar', async (outcome) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const selector = { handlers: null };
    const ctx = await loadPermissionManage({
      identitySelector: {
        ...jest.requireActual('./publisher-identity-selector.js'),
        renderPublisherIdentitySelector: (_element, _state, handlers) => {
          selector.handlers = handlers;
        },
      },
    });
    const create = await import('./publisher-identity-create.js');
    create.initPublisherIdentityCreate();
    const dialog = ctx.elements['sidebar-publisher-identity-create'];
    dialog.classList.add('hidden');
    Object.assign(global.window.swarmPermissions, { getPermission: jest.fn(async (origin) => ({ origin, autoApprove: {} })) });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn().mockResolvedValue({ activeIdentityId: 'a', identities: [{ id: 'a', label: 'A', mode: 'app-scoped', stored: true }] }),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const screen = ctx.elements['sidebar-swarm-permissions'];
    expect(screen.classList.contains('hidden')).toBe(false);
    let answer;
    ctx.disconnectSwarmApp.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const pressing = ctx.elements['swarm-perms-disconnect'].fire('click');
    const creating = selector.handlers.onCreateAppScoped();
    expect({ dialog: !dialog.classList.contains('hidden'), screen: !screen.classList.contains('hidden') }).toEqual({ dialog: true, screen: false });
    answer(outcome);
    await pressing;
    await flush();
    expect({
      dialog: !dialog.classList.contains('hidden'),
      screen: !screen.classList.contains('hidden'),
      home: !ctx.identityView.classList.contains('hidden'),
      error: ctx.elements['swarm-perms-error'].textContent,
    }).toEqual({ dialog: true, screen: false, home: false, error: '' });
    // The dialog's own Cancel still answers it.
    await ctx.elements['publisher-identity-create-cancel'].fire('click');
    await creating;
  });
});

// #1629's tests of the same toggles, in their own describe beside #1599's.
describe('the Swarm auto-approve toggles, as main reads them after each change (#1629)', () => {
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
    // Its own note beside it (#1599): main still reads it on.
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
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
    expect(toggle.title).toBe("Couldn't turn this off: it is still on. Try again.");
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
    // Off as main reads it: nothing of its own to say (#1599).
    expect(toggle.title).not.toMatch(/Couldn't|not saved/);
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
    expect(toggle.title).toBe('Turn this on with “Always allow” on a publish request from this site');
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
    // Unread, as main answered: its own note says it may still be on (#1599).
    expect(toggle.title).toBe("Couldn't turn this off: it may still be on. Try again.");
    const error = ctx.elements['swarm-perms-error'];
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([
      false,
      "Couldn't read this site's permissions from the identity core. What's shown may be out of date.",
    ]);
    // The next reading clears the unreadable message. The retry main
    // refused, read still on, is said on the error line instead (#1599).
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true } });
    setAutoApprove.mockResolvedValue(false);
    toggle.checked = false;
    await toggle.fire('change');
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([
      false,
      "Couldn't turn off Publish auto-approve: it is still on. Try again.",
    ]);
    expect([toggle.checked, toggle.title]).toEqual([true, "Couldn't turn this off: it is still on. Try again."]);
  });

  // cored 0.48.0 (freedom-core #701, #704): a turn-off the core refused for
  // an unread store or a waiting change says why on the error line, in main's words
  // (core/grants.js STORE_UNREAD, CHANGE_WAITS), the two told apart.
  test.each([
    [
      "Freedom can't read the permission files right now. Try again in a moment.",
      "Couldn't turn off Publish auto-approve: Freedom can't read the permission files right now. Try again in a moment.",
    ],
    [
      "Swarm couldn't apply this change yet. Check the site's permissions and try again.",
      "Couldn't turn off Publish auto-approve: Swarm couldn't apply the change yet. Check the site's permissions and try again.",
    ],
    [
      'Swarm is still starting. Try again in a moment.',
      "Couldn't turn off Publish auto-approve: Swarm is still starting. Try again in a moment.",
    ],
  ])('a turn-off refused, read still on: the error line says why (%s)', async (refused, line) => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true } });
    // As Electron hands main's rejection to the renderer.
    setAutoApprove.mockRejectedValue(new Error(`Error invoking remote method 'swarm:set-auto-approve': Error: ${refused}`));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    toggle.checked = false;
    await toggle.fire('change');
    expect([toggle.checked, toggle.title]).toEqual([true, "Couldn't turn this off: it is still on. Try again."]);
    const error = ctx.elements['swarm-perms-error'];
    expect([error.classList.contains('hidden'), error.textContent]).toEqual([false, line]);
  });

  // #1599 on #1629: a turn-off a confirmed read shows still on is said on
  // the error line, each switch on its own, not only in its title.
  test('two turn-offs refused, both read still on: the error line says each switch', async () => {
    const ctx = await loadPermissionManage();
    const publish = await showSwarm(ctx, true);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    getPermission.mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true, signing: true } });
    setAutoApprove.mockResolvedValue(false);
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const signing = ctx.elements['swarm-perms-signing-toggle'];
    publish.checked = false;
    await publish.fire('change');
    signing.checked = false;
    await signing.fire('change');
    const error = ctx.elements['swarm-perms-error'];
    expect(error.classList.contains('hidden')).toBe(false);
    expect(error.textContent).toContain("Couldn't turn off Publish auto-approve: it is still on. Try again.");
    expect(error.textContent).toContain("Couldn't turn off Signing auto-approve: it is still on. Try again.");
  });

  // #1599 on #1629: a newer confirmed reading showing the switch off, as the
  // user asked (another tab turned it off), drops its "still on" note and
  // error. A not-saved note stays: that off can come back after a restart.
  test("a refused turn-off's note, then a reading with the rule off: the note and its error go; a not-saved note stays", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const publish = await showSwarm(ctx, true);
    const { getPermission, setAutoApprove } = global.window.swarmPermissions;
    const reading = (autoApprove, messaging = { grantedAt: 1 }) => ({ origin: 'bzz://aaaa', autoApprove, messaging });
    getPermission.mockResolvedValue(reading({ publish: true, signing: true }));
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const signing = ctx.elements['swarm-perms-signing-toggle'];
    const messaging = ctx.elements['swarm-perms-messaging-toggle'];
    const error = ctx.elements['swarm-perms-error'];
    // Publish refused, read still on.
    setAutoApprove.mockResolvedValue(false);
    publish.checked = false;
    await publish.fire('change');
    expect(publish.title).toBe("Couldn't turn this off: it is still on. Try again.");
    // Signing turned off but not saved.
    setAutoApprove.mockRejectedValue(new Error("Auto-approve signing was turned off, but the change couldn't be saved: it would come back at the next start"));
    getPermission.mockResolvedValue(reading({ publish: true, signing: false }));
    signing.checked = false;
    await signing.fire('change');
    expect(signing.title).toBe('Turned off, but not saved: it may come back after a restart.');
    expect(error.textContent).toContain("Couldn't turn off Publish auto-approve");
    // Another tab turns Publish off. Messaging's change brings the screen's
    // next reading, which shows it.
    global.window.swarmPermissions.revokeMessaging = jest.fn(async () => true);
    getPermission.mockResolvedValue(reading({ publish: false, signing: false }, null));
    messaging.checked = false;
    await messaging.fire('change');
    expect([publish.checked, publish.title]).toEqual([false, 'Turn this on with “Always allow” on a publish request from this site']);
    expect(error.textContent).not.toContain("Couldn't turn off Publish auto-approve");
    expect(signing.title).toBe('Turned off, but not saved: it may come back after a restart.');
    expect(error.textContent).toContain('Signing auto-approve was turned off, but not saved');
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

  // Codex's second look at #1599's merge of #1629: main turned the feed
  // rule off (saved or not), and the read after it failed. The note's feed
  // sentence says it off, never the earlier reading's "on" beside an off
  // switch.
  test.each([
    ['gone through', (setAutoApprove) => setAutoApprove.mockResolvedValue(true)],
    [
      'turned off but not saved',
      (setAutoApprove) =>
        setAutoApprove.mockRejectedValue(new Error("Auto-approve feeds was turned off, but the change couldn't be saved: it would come back at the next start")),
    ],
  ])("a refusal's note, then feeds turned off (%s) and the next read failing: the note says the rule is off, never on", async (_label, answer) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { ctx, note } = await change({ activation: Promise.reject(new Error(REFUSED)), reread: READS_ON });
    expect(note()).toMatch(/ Feed auto-approve is on\.$/);
    answer(global.window.swarmPermissions.setAutoApprove);
    global.window.swarmPermissions.getPermission.mockRejectedValue(new Error(SWARM_READ_FAILED));
    const toggle = ctx.elements['swarm-perms-feeds-toggle'];
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(note()).not.toMatch(/Feed auto-approve is on/);
    expect(note()).toMatch(/ Feed auto-approve is off\.$/);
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
  // after the user opened B, leaves B's open, and says nothing on it,
  // whether main confirmed it or not (Codex's review of #1599's merge).
  test.each([
    ['confirmed', true],
    ['not confirmed', false],
  ])("A's disconnect finishing after B opened, %s: B's screen stays, with no error of A's", async (_label, outcome) => {
    const reading = {
      [A]: { origin: A, autoApprove: { publish: true } },
      [B]: { origin: B, autoApprove: { publish: true } },
    };
    const { ctx } = await twoSites({ reading });
    await ctx.mod.showSwarmPermissions(A);
    let answer;
    ctx.disconnectSwarmApp.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const disconnecting = ctx.elements['swarm-perms-disconnect'].fire('click');
    await tick();
    await ctx.mod.showSwarmPermissions(B);
    answer(outcome);
    await disconnecting;
    await tick();
    const error = ctx.elements['swarm-perms-error'];
    expect({
      disconnected: ctx.disconnectSwarmApp.mock.calls,
      site: ctx.elements['swarm-perms-site'].textContent,
      shown: !ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden'),
      home: !ctx.identityView.classList.contains('hidden'),
      error: [error.classList.contains('hidden'), error.textContent],
    }).toEqual({ disconnected: [[A]], site: B, shown: true, home: false, error: [true, ''] });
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

  // Codex's review of #1599's merge of #1629, §4: "Remove manifest allow" on
  // that row, the manifest's record then unreadable. What the screen says is
  // only of the manifest's allow, never that publish asks each time, for the
  // user's own "Always allow" stays on; and the row stays, its button there
  // to try again within the opening.
  test.each([
    // Gone through: the manifest's decision unknown till a read says it,
    // never "allowed by manifest" beside main saying it no longer is.
    ['gone through', async () => true, "The manifest no longer allows publish, but its decisions couldn't be read again.", 'publish · manifest decision unknown · always allowed by you'],
    [
      'failing',
      async () => {
        throw new Error('core away');
      },
      "Couldn't remove the manifest's allow for publish: the manifest may still allow it. Try again.",
      'publish · allowed by manifest · always allowed by you',
    ],
  ])("Remove manifest allow %s, the manifest then unreadable: said of the manifest's allow alone, the user's own stays on, and a retry works", async (_label, write, said, label) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const reading = { [A]: { origin: A, autoApprove: { publish: true } } };
    const managed = {
      managed: { connection: ['publish'] },
      acknowledged: { publish: { decision: 'managed', source: 'sheet', decidedAt: 1 } },
      detached: { 'autoApprove.publish': true },
      revision: 2,
    };
    const released = {
      managed: {},
      acknowledged: { publish: { decision: 'individual', source: 'sheet', decidedAt: 2 } },
      detached: { 'autoApprove.publish': true, connection: true },
      revision: 3,
    };
    const manifests = { [A]: managed };
    const { ctx } = await twoSites({ reading, manifests });
    await ctx.mod.showSwarmPermissions(A);
    const section = ctx.elements['swarm-perms-manifest-section'];
    const error = ctx.elements['swarm-perms-error'];
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    expect(manifestRows(ctx)[0][1][0]).toBe('Remove manifest allow');
    global.window.swarmManifest.useIndividual.mockImplementationOnce(write);
    manifests[A] = new Error("Couldn't read the manifest record");
    await ctx.elements['swarm-perms-manifest-list'].children[0].children[1].fire('click');
    expect({
      section: !section.classList.contains('hidden'),
      rows: manifestRows(ctx),
      publish: [publish.checked, publish.disabled],
    }).toEqual({
      section: true,
      rows: [[label, ['Remove manifest allow', "Removes only the manifest's allow. Your own stays on: “Always allow”."]]],
      publish: [true, false],
    });
    expect(error.textContent).toBe(`${SWARM_UNREADABLE} ${said}`);
    expect(error.textContent).not.toMatch(/asking each time/);
    // Try again, the manifest readable now: released, the user's own allow on.
    global.window.swarmManifest.useIndividual.mockImplementationOnce(async () => {
      manifests[A] = released;
      return true;
    });
    await ctx.elements['swarm-perms-manifest-list'].children[0].children[1].fire('click');
    expect({
      released: global.window.swarmManifest.useIndividual.mock.calls,
      rows: manifestRows(ctx),
      publish: [publish.checked, publish.disabled],
      error: error.classList.contains('hidden'),
    }).toEqual({
      released: [[A, 'publish'], [A, 'publish']],
      rows: [['publish · individual approvals · always allowed by you']],
      publish: [true, false],
      error: true,
    });
  });

  // Codex's second look at #1599's merge of #1629: the user's own Publish
  // rule turned off, confirmed by the permission reading, while the
  // manifest's record can't be read. The row drawn again from the opening's
  // record claims no "always allowed by you" the reading contradicts.
  test("the user's own Publish rule turned off, the manifest then unreadable: the row no longer says always allowed by you", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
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
    await ctx.mod.showSwarmPermissions(A);
    expect(manifestRows(ctx)[0][0]).toBe('publish · allowed by manifest · always allowed by you');
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => {
      reading[A] = { origin: A, autoApprove: { publish: false } };
      return true;
    });
    manifests[A] = new Error("Couldn't read the manifest record");
    const publish = ctx.elements['swarm-perms-publish-toggle'];
    publish.checked = false;
    await publish.fire('change');
    await new Promise((resolve) => setImmediate(resolve));
    expect([publish.checked, ctx.elements['swarm-perms-manifest-section'].classList.contains('hidden')]).toEqual([false, false]);
    expect(manifestRows(ctx)[0][0]).toBe('publish · allowed by manifest');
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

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
  'dapp-perms-error',
  'sidebar-swarm-permissions',
  'swarm-perms-back',
  'swarm-perms-site',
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
  'swarm-perms-error',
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

// A Swarm site's one read, as the separate getters a test sets answer it:
// the screen draws every control from this read alone (#1599).
async function composeSwarmRead(perms, origin) {
  const permission = await perms.getPermission?.(origin);
  if (!permission) return { read: true, permission: null, actGrants: [] };
  const messaging = perms.hasMessagingGrant ? (await perms.hasMessagingGrant(origin)) === true : Boolean(permission.messaging);
  const storage = perms.hasStorageGrant ? (await perms.hasStorageGrant(origin)) === true : Boolean(permission.storage?.grantedAt);
  const actGrants = (await perms.getActGrants?.(origin)) || [];
  return {
    read: true,
    permission: {
      ...permission,
      messaging: messaging ? { grantedAt: 1 } : null,
      storage: storage ? { grantedAt: 1 } : null,
      act: Object.fromEntries(actGrants.map((grant) => [grant.publicKey, { grantedAt: grant.grantedAt }])),
    },
    actGrants,
  };
}

// Whatever Swarm permissions a test puts in place get that read, unless
// they bring their own.
function withSwarmRead(perms) {
  if (perms && !perms.readPermission) perms.readPermission = jest.fn((origin) => composeSwarmRead(perms, origin));
  return perms;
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
  global.window = {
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
  };

  let swarmPermissions = withSwarmRead({
    getPermission: jest.fn().mockResolvedValue(null),
    setAutoApprove: jest.fn().mockResolvedValue({ success: true }),
    getActGrants: jest.fn().mockResolvedValue([]),
  });
  Object.defineProperty(global.window, 'swarmPermissions', {
    configurable: true,
    enumerable: true,
    get: () => swarmPermissions,
    set: (perms) => {
      swarmPermissions = withSwarmRead(perms);
    },
  });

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
  jest.doMock('./swarm-connect.js', () => ({
    updateSwarmConnectionBanner,
    disconnectSwarmApp,
    noteSwarmManageRead,
  }));
  jest.doMock('./dapp-x402.js', () => ({
    updateX402ConnectionBanner,
    disconnectX402,
  }));

  const mod = await import('./permission-manage.js');
  mod.initPermissionManage();

  return {
    mod,
    sidebar,
    document,
    elements: document.elements,
    identityView,
    hideAllSubscreens,
    openSidebarPanel,
    updateX402ConnectionBanner,
    disconnectX402,
    disconnectDapp,
    disconnectSwarmApp,
    noteSwarmManageRead,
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
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} }),
      hasMessagingGrant: jest.fn().mockResolvedValue(granted),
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
  // while its load is the screen's.
  test("two sites' screens asked in turn: the first one's late messaging read writes nothing on the second's", async () => {
    const ctx = await loadPermissionManage();
    let firstGrant;
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: {} })),
      hasMessagingGrant: jest
        .fn()
        .mockImplementationOnce(() => new Promise((resolve) => (firstGrant = resolve)))
        .mockResolvedValue(false),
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
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.revokeMessaging).toHaveBeenCalledWith('bzz://aaaa');
    expect(toggle.disabled).toBe(true);
  });

  // Codex's eighth review of #1599, §4: a revoke that fails, or writes
  // nothing, leaves the box on and usable, and says so.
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
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(false);
    global.window.swarmPermissions.revokeMessaging = jest.fn(async () => true);
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.disabled).toBe(true);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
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
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} }),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
      hasStorageGrant: jest.fn().mockResolvedValue(granted),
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
    expect(global.window.swarmPermissions.hasStorageGrant).toHaveBeenCalledWith('bzz://aaaa');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.revokeStorage).toHaveBeenCalledWith('bzz://aaaa');
    expect(toggle.disabled).toBe(true);
  });

  // Codex's ninth review of #1599, §4: each control's error is its own, and
  // every one goes with the visit.
  test('a storage revoke writing nothing: the box stays on, and says so', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    global.window.swarmPermissions.revokeStorage = jest.fn(async () => false);
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/storage access/);
  });

  test("a failed messaging revoke's error: kept by another control's success, gone with the visit", async () => {
    const ctx = await loadPermissionManage();
    Object.assign(global.window.swarmPermissions, { hasMessagingGrant: jest.fn().mockResolvedValue(true) });
    const storage = await showSwarm(ctx, true);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.revokeMessaging = jest.fn(async () => { throw new Error('core away'); });
    const messaging = ctx.elements['swarm-perms-messaging-toggle'];
    messaging.checked = false;
    await messaging.fire('change');
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/messaging/);
    // Storage goes through: messaging's error, and its switch's note, stay.
    storage.checked = false;
    await storage.fire('change');
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/messaging/);
    expect(messaging.title).toMatch(/try again/i);
    // Back, and another site: nothing of it.
    ctx.mod.closeSwarmPerms();
    global.window.swarmPermissions.getPermission = jest.fn().mockResolvedValue({ origin: 'bzz://bbbb', autoApprove: {} });
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-perms-error'].textContent).toBe('');
  });

  test('a revoke that fails: the box stays on to try again, and the screen says so', async () => {
    const ctx = await loadPermissionManage();
    const toggle = await showSwarm(ctx, true);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    global.window.swarmPermissions.revokeStorage = jest.fn(async () => { throw new Error('core away'); });
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(true);
    expect(toggle.disabled).toBe(false);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/storage access/);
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
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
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
    toggle.checked = false;
    await toggle.fire('change');
    expect(global.window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('bzz://aaaa', type, false);
    expect(toggle.disabled).toBe(true);
  });

  // Codex's sixth review of #1599, §7: the retry the screens point to works:
  // a turn-off that fails, or writes nothing, leaves the box on to try again.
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
    expect(toggle.title).toMatch(/try again/i);
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    toggle.checked = false;
    await toggle.fire('change');
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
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

  async function openSwarmWithCreate() {
    let createApp = null;
    let child = null;
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn(() => null),
      identityLabel: jest.fn(() => 'Identity'),
      renderPublisherIdentitySelector: jest.fn((_el, _state, options) => (createApp = options.onCreateAppScoped)),
    }));
    let sidebar = null;
    jest.doMock('./publisher-identity-create.js', () => ({
      ...jest.requireActual('./publisher-identity-create.js'),
      // The creation screen takes the sidebar, as the real one does.
      showPublisherIdentityCreate: jest.fn(() => {
        sidebar.turn += 1;
        return new Promise((resolve, reject) => (child = { resolve, reject }));
      }),
    }));
    const ctx = await loadPermissionManage();
    sidebar = ctx.sidebar;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: {} }),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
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
    ctx.sidebar.turn += 1; // a Send from an ethereum: link, say
    ctx.sidebar.successor = true;
    ctx.child().reject({ code: 4001, message: 'User dismissed publisher identity creation' });
    await ctx.creating;
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(true);
  });

  // Codex's fifth and sixth reviews of #1599, §7: a creation says what its
  // feed rule is as read back. Still on, or unknown (the core away), the
  // toggle is there to turn it off again, even when the other controls'
  // read comes back empty or fails.
  const created = (feedAutoApprove) => ({ activeIdentityId: 'b', identities: [{ id: 'b', mode: 'app-scoped', stored: true }], feedAutoApprove });
  test.each([
    ['still on', 'on', async () => ({ origin: 'bzz://aaaa', autoApprove: { feeds: true } }), /could not be turned off: turn it off above/],
    ['unknown, the mirror empty', 'unknown', async () => null, /couldn't be checked, so it may still be on: turn it off above/],
    ['unknown, the controls read failing', 'unknown', async () => { throw new Error('ipc gone'); }, /couldn't be checked/],
  ])('saved, the feed rule %s: the screen says so, and the toggle offers turning it off', async (_label, rule, read, note) => {
    const ctx = await openSwarmWithCreate();
    global.window.swarmPermissions.getPermission = jest.fn(read);
    ctx.child().resolve(created(rule));
    await ctx.creating;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-feeds-toggle'].disabled).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(note);
  });

  test('saved, the feed rule read back off: the screen says it was turned off', async () => {
    const ctx = await openSwarmWithCreate();
    ctx.child().resolve(created('off'));
    await ctx.creating;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/Feed auto-approve was turned off\./);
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
// B's screen.
describe("a Swarm identity follow-up keeps to its own site", () => {
  afterEach(() => {
    jest.dontMock('./publisher-identity-selector.js');
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test("A's activation answering after B's screen opened: A's rule turned off, B's left, and B's screen shows B", async () => {
    const renders = [];
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn((state) => state?.identities?.[0] ?? null),
      identityLabel: jest.fn(() => 'Identity'),
      renderPublisherIdentitySelector: jest.fn((_el, state, options) => renders.push({ state, options })),
    }));
    const ctx = await loadPermissionManage();
    const feedsFor = { 'bzz://aaaa': true, 'bzz://bbbb': true };
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: feedsFor[origin] } })),
      readPermission: jest.fn(async (origin) => ({ read: true, permission: { origin, autoApprove: { feeds: feedsFor[origin] } } })),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
      setAutoApprove: jest.fn(async (origin, type, enabled) => {
        if (type === 'feeds') feedsFor[origin] = enabled;
        return true;
      }),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    let activated;
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn(() => new Promise((resolve) => (activated = resolve))),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    const onA = renders.at(-1).options;
    const activating = onA.onSelect({ id: 'y' });
    await ctx.mod.showSwarmPermissions('bzz://bbbb');
    const rendersBefore = renders.length;
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    activated({ origin: 'bzz://aaaa', activeIdentityId: 'y', identities: [{ id: 'y', mode: 'app-scoped', stored: true }] });
    await activating;
    expect(window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('bzz://aaaa', 'feeds', false);
    expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalledWith('bzz://bbbb', expect.anything(), expect.anything());
    expect(feedsFor['bzz://bbbb']).toBe(true);
    // B's screen: B's site, B's toggle, nothing rendered for A.
    expect(ctx.elements['swarm-perms-site'].textContent).toBe('bzz://bbbb');
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    expect(renders.length).toBe(rendersBefore);
  });

  // Codex's seventh review of #1599, §3 follow-up: two activations on one
  // visit, the older finishing last, and an activation finishing after the
  // same site's screen was opened again, write nothing of theirs.
  async function swarmScreenWithActivations() {
    const renders = [];
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn((state) => state?.identities?.[0] ?? null),
      identityLabel: jest.fn((identity) => identity?.id ?? 'Identity'),
      renderPublisherIdentitySelector: jest.fn((_el, state, options) => renders.push({ state, options })),
    }));
    const ctx = await loadPermissionManage();
    const activations = {};
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: false } })),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
      setAutoApprove: jest.fn(async () => true),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn((origin, id) => new Promise((resolve) => (activations[id] = () => resolve({ origin, activeIdentityId: id, identities: [{ id, mode: 'app-scoped', stored: true }] })))),
    };
    // The site read as the getters answer it while the screen opens (#1599);
    // the feed rule's read back after it unreadable, unless a test says.
    const readable = () => {
      global.window.swarmPermissions.readPermission = jest.fn((origin) => composeSwarmRead(global.window.swarmPermissions, origin));
    };
    const open = async (site = 'bzz://aaaa') => {
      readable();
      await ctx.mod.showSwarmPermissions(site);
      global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: false }));
    };
    await open();
    return { ...ctx, renders, activations, open };
  }

  // Codex's ninth review of #1599, Publisher: the latest selection and the
  // latest feed outcome are each their own. A hand turn-off of the feed
  // switch while Y activates replaces Y's feed result, never Y itself.
  test.each([
    ['pressed before the activation answers', true],
    ['pressed after it answered, its feed read still on its way', false],
  ])('Y selected, the feed switch turned off by hand %s: Y is shown active, and the switch stays off', async (_label, pressFirst) => {
    const ctx = await swarmScreenWithActivations();
    global.window.swarmPermissions.getPermission = jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true } }));
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    let readBack;
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => (readBack = resolve)));
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    const pressOff = async () => {
      global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
      feeds.checked = false;
      await feeds.fire('change');
    };
    if (pressFirst) await pressOff();
    ctx.activations.y();
    await new Promise((resolve) => setImmediate(resolve));
    if (!pressFirst) await pressOff();
    readBack({ read: true, permission: { autoApprove: { feeds: true } } });
    await activating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect(feeds.checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^y is now active\. Feed auto-approve was turned off\.$/);
  });

  test("a creation cancelled while an earlier activation finished: the activation's identity and feed result stand", async () => {
    let child = null;
    jest.doMock('./publisher-identity-create.js', () => ({
      ...jest.requireActual('./publisher-identity-create.js'),
      showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
    }));
    const ctx = await swarmScreenWithActivations();
    const onA = ctx.renders.at(-1).options;
    const activating = onA.onSelect({ id: 'y' });
    const creating = onA.onCreateAppScoped();
    ctx.activations.y();
    await activating;
    await new Promise((resolve) => setImmediate(resolve));
    // The identities read on cancel answers the snapshot from before Y.
    let identities;
    global.window.swarmFeedStore.getOriginIdentities = jest.fn(() => new Promise((resolve) => (identities = resolve)));
    child(null);
    await new Promise((resolve) => setImmediate(resolve));
    // A newer selection meanwhile, then the old snapshot.
    const selecting = ctx.renders.at(-1).options.onSelect({ id: 'z' });
    ctx.activations.z?.();
    await selecting;
    identities({ origin: 'bzz://aaaa', activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] });
    await creating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('z');
    jest.dontMock('./publisher-identity-create.js');
  });

  // Codex's eighth review of #1599, Publisher follow-up: a feed rule read as
  // unknown shows only the feed switch so; the site's other rules stay as
  // drawn, whatever an ordinary read of the grant answers meanwhile.
  test('an activation reading the feed rule as unknown, the grant unreadable: publishing and signing stay as they were', async () => {
    const renders = [];
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn((state) => state?.identities?.[0] ?? null),
      identityLabel: jest.fn(() => 'Identity'),
      renderPublisherIdentitySelector: jest.fn((_el, state, options) => renders.push({ state, options })),
    }));
    const ctx = await loadPermissionManage();
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { publish: true, feeds: true, signing: true } })),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
      setAutoApprove: jest.fn(async () => false),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn(async (origin, id) => ({ origin, activeIdentityId: id, identities: [{ id, mode: 'app-scoped', stored: true }] })),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: false }));
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    // The grant now unreadable (the core away): main's mirror answers none.
    global.window.swarmPermissions.getPermission = jest.fn(async () => null);
    await renders.at(-1).options.onSelect({ id: 'y' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-signing-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-publish-toggle'].disabled).toBe(false);
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/couldn't be checked/);
  });

  test("an activation's feed read finishing after the feed switch was turned off by hand: the switch stays off, and its note says so", async () => {
    const ctx = await swarmScreenWithActivations();
    global.window.swarmPermissions.getPermission = jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true } }));
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    // An activation whose feed read answers late, as still on.
    let readBack;
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => (readBack = resolve)));
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await new Promise((resolve) => setImmediate(resolve));
    // The user turns it off by hand, and that goes through.
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    feeds.checked = false;
    await feeds.fire('change');
    expect(feeds.checked).toBe(false);
    readBack({ read: true, permission: { autoApprove: { feeds: true } } });
    await activating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(feeds.checked).toBe(false);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).not.toMatch(/could not be turned off/);
  });

  test('a feed note saying the rule may still be on, then the switch turned off by hand: the note says it was turned off', async () => {
    const ctx = await swarmScreenWithActivations();
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await activating;
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/couldn't be checked/);
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    expect(feeds.checked).toBe(true);
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    feeds.checked = false;
    await feeds.fire('change');
    // Y's sentence stays; the feed rule's says what is so now (#1599).
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('y is now active. Feed auto-approve was turned off.');
  });

  // Codex's tenth review of #1599: the feed rule's switch, title, error and
  // note come from one outcome, so none of them says otherwise.
  test("a hand turn-off of the feed rule refused, then Y selected turning it off: the error and the switch's note go with it", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await swarmScreenWithActivations();
    global.window.swarmPermissions.getPermission = jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true } }));
    await ctx.open();
    const feeds = ctx.elements['swarm-perms-feeds-toggle'];
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => false);
    feeds.checked = false;
    await feeds.fire('change');
    expect(feeds.checked).toBe(true);
    expect(feeds.title).toBe("Couldn't turn this off. Try again.");
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't turn the feeds rule off/);

    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } }));
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await activating;
    expect(feeds.checked).toBe(false);
    expect(feeds.title).not.toMatch(/Couldn't/);
    expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toBe('y is now active. Feed auto-approve was turned off.');
  });

  // Codex's tenth review of #1599: Cancel reads nothing new of the feed rule,
  // so Y's warning stays while Y is still the active identity.
  test("Y selected, its feed rule unknown, then a creation cancelled with Y still active: Y's warning stays", async () => {
    let child = null;
    jest.doMock('./publisher-identity-create.js', () => ({
      ...jest.requireActual('./publisher-identity-create.js'),
      showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
    }));
    const ctx = await swarmScreenWithActivations();
    const activating = ctx.renders.at(-1).options.onSelect({ id: 'y' });
    ctx.activations.y();
    await activating;
    const note = ctx.elements['swarm-perms-identity-note'];
    expect(note.textContent).toMatch(/^y is now active\. Feed auto-approve couldn't be checked, so it may still be on/);
    global.window.swarmFeedStore.getOriginIdentities = jest.fn(async (origin) => ({ origin, activeIdentityId: 'y', identities: [{ id: 'y', mode: 'app-scoped', stored: true }] }));
    const creating = ctx.renders.at(-1).options.onCreateAppScoped();
    await new Promise((resolve) => setImmediate(resolve));
    child(null);
    await creating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect(note.textContent).toMatch(/^y is now active\. Feed auto-approve couldn't be checked, so it may still be on/);
    expect(note.classList.contains('hidden')).toBe(false);
    jest.dontMock('./publisher-identity-create.js');
  });

  // Codex's tenth review of #1599: Cancel selects nothing, so it moves no
  // number: an activation started before it still shows when it answers.
  test("Y's activation answering after a creation was cancelled: Y is shown, with its note", async () => {
    let child = null;
    jest.doMock('./publisher-identity-create.js', () => ({
      ...jest.requireActual('./publisher-identity-create.js'),
      showPublisherIdentityCreate: jest.fn(() => new Promise((resolve) => (child = resolve))),
    }));
    const ctx = await swarmScreenWithActivations();
    const onX = ctx.renders.at(-1).options;
    const activating = onX.onSelect({ id: 'y' });
    const creating = onX.onCreateAppScoped();
    await new Promise((resolve) => setImmediate(resolve));
    child(null);
    await creating;
    await new Promise((resolve) => setImmediate(resolve));
    ctx.activations.y();
    await activating;
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.renders.at(-1).state.activeIdentityId).toBe('y');
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(/^y is now active\./);
    jest.dontMock('./publisher-identity-create.js');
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
    await new Promise((resolve) => setImmediate(resolve));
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
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(false);
    expect(global.window.swarmPermissions.getPermission.mock.calls.length).toBe(reads);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).not.toMatch(/is now active/);
  });

  // Codex's sixth review of #1599, §7: an activation says its feed rule as
  // read back too: one the core couldn't read is never said to be off.
  test.each([
    ['read back off', { read: true, permission: { autoApprove: { feeds: false } } }, false, /is now active\. Feed auto-approve was turned off\./],
    ["unreadable (the core away)", { read: false }, true, /couldn't be checked, so it may still be on: turn it off above/],
  ])('an activation on its own screen, the rule %s: the note and the toggle say so', async (_label, readBack, checked, note) => {
    const renders = [];
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn((state) => state?.identities?.[0] ?? null),
      identityLabel: jest.fn(() => 'Identity'),
      renderPublisherIdentitySelector: jest.fn((_el, state, options) => renders.push({ state, options })),
    }));
    const ctx = await loadPermissionManage();
    Object.assign(global.window.swarmPermissions, {
      getPermission: jest.fn(async (origin) => ({ origin, autoApprove: { feeds: true } })),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
      setAutoApprove: jest.fn(async () => readBack.read),
    });
    global.window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    global.window.swarmFeedStore = {
      getOriginIdentities: jest.fn(async (origin) => ({ origin, activeIdentityId: 'x', identities: [{ id: 'x', mode: 'app-scoped', stored: true }] })),
      activateFeedIdentity: jest.fn(async (origin) => ({ origin, activeIdentityId: 'y', identities: [{ id: 'y', mode: 'app-scoped', stored: true }] })),
    };
    await ctx.mod.showSwarmPermissions('bzz://aaaa');
    global.window.swarmPermissions.readPermission = jest.fn(async () => readBack);
    await renders.at(-1).options.onSelect({ id: 'y' });
    expect(ctx.elements['swarm-perms-feeds-toggle'].checked).toBe(checked);
    expect(ctx.elements['swarm-perms-feeds-toggle'].disabled).toBe(!checked);
    expect(ctx.elements['swarm-perms-identity-note'].textContent).toMatch(note);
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
      getPermission: jest.fn().mockResolvedValue({ origin: 'bzz://aaaa', autoApprove: { publish: true } }),
      hasMessagingGrant: jest.fn().mockResolvedValue(false),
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

  test.each([
    [
      'refused, the grant read still allowing it',
      async () => false,
      async () => ({ read: true, permission: { act: { [PUBLISHER]: { grantedAt: 1 } } }, actGrants: [{ publicKey: PUBLISHER, address: '0x' + 'cd'.repeat(20), grantedAt: 1 }] }),
      /still allowed/,
      1,
    ],
    ['removed, the grant unreadable', async () => true, async () => ({ read: false }), /was removed, but the list couldn't be read again/, 0],
    ['refused, the grant unreadable', async () => { throw new Error('core away'); }, async () => ({ read: false }), /may still be allowed/, 1],
  ])('an ACT Remove %s: the list and the screen say what a read could tell', async (_label, revoke, read, error, rows) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    await showSwarm(ctx);
    const list = ctx.elements['swarm-perms-act-list'];
    global.window.swarmPermissions.revokeAct = jest.fn(revoke);
    global.window.swarmPermissions.readPermission = jest.fn(read);
    const removeBtn = list.children.at(-1).children.at(-1);
    await removeBtn.fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    if (rows) expect(list.children.at(-1).children.at(-1).textContent).toBe('Remove');
    else expect(list.children[0].textContent).toBe('No publishers allowed without asking');
    if (error) expect(ctx.elements['swarm-perms-error'].textContent).toMatch(error);
    else expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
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
    // The grant hidden by the write, or unread: the mirror answers none.
    global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: false }));
    global.window.swarmPermissions.getPermission = jest.fn().mockResolvedValue(null);
    const ask = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1);
    await ask.fire('click');
    await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't read this site's rules again/);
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
  // failed): none of it.
  const mirrorHidden = () => ({
    getPermission: jest.fn().mockResolvedValue(null),
    hasMessagingGrant: jest.fn().mockResolvedValue(false),
    hasStorageGrant: jest.fn().mockResolvedValue(false),
    getActGrants: jest.fn().mockResolvedValue([]),
  });
  // The mirror as the core holds it, the site read the same.
  const mirrorOf = (answer) => ({
    getPermission: jest.fn().mockResolvedValue(answer.permission),
    hasMessagingGrant: jest.fn().mockResolvedValue(true),
    hasStorageGrant: jest.fn().mockResolvedValue(true),
    getActGrants: jest.fn().mockResolvedValue(answer.actGrants),
    readPermission: jest.fn(async () => answer),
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

  test("opened while main's mirror has the site hidden: every control as the site's read has it", async () => {
    const ctx = await loadPermissionManage();
    await openSwarm(ctx, { ...mirrorHidden(), readPermission: jest.fn(async () => held()) });
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-perms-publish-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-messaging-toggle'].checked).toBe(true);
    expect(ctx.elements['swarm-perms-storage-toggle'].checked).toBe(true);
    expect(actKeys(ctx)).toEqual([PUBLISHER]);
  });

  test("opened while the site can't be read: nothing opens, and its banner is told", async () => {
    const ctx = await loadPermissionManage();
    ctx.elements['sidebar-swarm-permissions'].classList.add('hidden');
    await openSwarm(ctx, { ...mirrorOf(held()), readPermission: jest.fn(async () => ({ read: false })) });
    expect(ctx.elements['sidebar-swarm-permissions'].classList.contains('hidden')).toBe(true);
    expect(ctx.openSidebarPanel).not.toHaveBeenCalled();
    expect(ctx.noteSwarmManageRead).toHaveBeenCalledWith('bzz://aaaa', false);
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
    Object.assign(global.window.swarmPermissions, mirrorHidden(), { readPermission: jest.fn(async () => held({ publish: false })) });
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
      readPermission: jest.fn(async () => held()),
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
    ['gone through, the manifest unreadable', async () => true, async () => { throw new Error('core away'); }, /was switched to asking each time, but the manifest couldn't be read again/],
  ])('Ask each time %s: the screen says what a read of the manifest could tell', async (_label, write, decisionAfter, error) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    let after = null;
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { publish: { decision: after ? await after() : 'managed' } } })),
      useIndividual: jest.fn(async () => {
        after = decisionAfter;
        return write();
      }),
    };
    await openSwarm(ctx, mirrorOf(held()));
    const list = ctx.elements['swarm-perms-manifest-list'];
    const ask = list.children[0].children.at(-1);
    await ask.fire('click');
    await flush();
    if (error) expect(ctx.elements['swarm-perms-error'].textContent).toMatch(error);
    else expect(ctx.elements['swarm-perms-error'].classList.contains('hidden')).toBe(true);
    // The manifest read again after the write, its rows drawn from that read;
    // one that can't be read leaves this visit's rows as drawn.
    expect(global.window.swarmManifest.get).toHaveBeenCalledTimes(2);
    const label = list.children[0].children[0].textContent;
    const decided = await decisionAfter().catch(() => null);
    if (decided === 'individual') expect(label).toBe('publish · individual approvals');
    else expect(label).toBe('publish · allowed by manifest');
  });

  // Codex's eleventh review of #1599: a new visit shows none of an earlier
  // visit's manifest decisions, and an old row sends nothing.
  test("A's manifest decisions, Back, then B with its manifest unreadable: none of A's shown, A's old button sends nothing, and B's next open acts on B", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await loadPermissionManage();
    const manifests = {
      'bzz://aaaa': async () => ({ acknowledged: { publish: { decision: 'managed' } }, receipts: [{ outcome: 'approved', decidedAt: 1 }] }),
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
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't read this site's manifest decisions/);
    expect(list.children).toHaveLength(0);
    expect(section.classList.contains('hidden')).toBe(true);
    await askA.fire('click');
    expect(global.window.swarmManifest.useIndividual).not.toHaveBeenCalled();

    // B's manifest readable again: its next open acts on B alone.
    manifests['bzz://bbbb'] = async () => ({ acknowledged: { publish: { decision: 'managed' } } });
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
  ])("Ask each time's read answering after %s was pressed off, the write then going through: the switch shows off", async (_type, id, wire) => {
    const ctx = await loadPermissionManage();
    global.window.swarmManifest = {
      get: jest.fn(async () => ({ acknowledged: { feeds: { decision: 'managed' } } })),
      useIndividual: jest.fn(async () => true),
    };
    const allOn = { ...held(), permission: { ...held().permission, autoApprove: { publish: true, feeds: false, signing: true } } };
    await openSwarm(ctx, mirrorOf(allOn));
    const toggle = ctx.elements[id];
    expect(toggle.checked).toBe(true);
    let readBack;
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => (readBack = resolve)));
    const asking = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    let write;
    wire(global.window, () => new Promise((resolve) => (write = resolve)));
    toggle.checked = false;
    const pressing = toggle.fire('change');
    readBack(allOn);
    await asking;
    await flush();
    expect(toggle.checked).toBe(false);
    write(true);
    await pressing;
    await flush();
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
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
    Object.assign(global.window.swarmPermissions, { revokeAct: jest.fn(async () => false), readPermission: jest.fn(async () => held({ publishers: [PUBLISHER, OTHER] })) });
    await removeOf(PUBLISHER).fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/still allowed/);
    Object.assign(global.window.swarmPermissions, { revokeAct: jest.fn(async () => true), readPermission: jest.fn(async () => held({ publishers: [PUBLISHER] })) });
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
    await askOf('publish').fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't switch publish/);
    await askOf('feeds').fire('click');
    await flush();
    expect(ctx.elements['swarm-perms-error'].textContent).toMatch(/Couldn't switch publish/);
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
    let readBack;
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => (readBack = resolve)));
    const asking = ctx.elements['swarm-perms-manifest-list'].children[0].children.at(-1).fire('click');
    await flush();
    expect(readBack).toEqual(expect.any(Function));
    global.window.swarmPermissions.setAutoApprove = jest.fn(async () => true);
    feeds.checked = false;
    await feeds.fire('change');
    expect(feeds.checked).toBe(false);
    readBack(held({ feeds: true }));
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
      global.window.swarmPermissions.readPermission = jest.fn(read);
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
});

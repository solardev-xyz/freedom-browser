describe('dapp-x402 renderer helpers', () => {
  test('normalizes cap-consumed origins the same way as permission banner keys', async () => {
    const mod = await import('./dapp-x402-utils.js');

    expect(mod.normalizeX402BannerOrigin('bzz://Paywall.eth/article')).toBe('paywall.eth');
    expect(mod.normalizeX402BannerOrigin('ipfs://QmRootCid/path')).toBe('ipfs://QmRootCid');
    expect(mod.normalizeX402BannerOrigin('https://api.example/paid')).toBe('https://api.example');
  });

  test('shows the chooser when a pinned selected option becomes unfundable', async () => {
    const mod = await import('./dapp-x402-utils.js');

    expect(mod.shouldShowChooserForSelection(1, true)).toBe(false);
    expect(mod.shouldShowChooserForSelection(1, false)).toBe(true);
    expect(mod.shouldShowChooserForSelection(2, true)).toBe(true);
  });

  test('detects selected balance or fundability changes for full card rerender', async () => {
    const mod = await import('./dapp-x402-utils.js');
    const before = [
      { balance: '10000', fundable: true },
      { balance: '50000', fundable: true },
    ];

    expect(mod.selectedAcceptChanged(before, [
      { balance: '10000', fundable: true },
      { balance: '0', fundable: false },
    ], 0)).toBe(false);

    expect(mod.selectedAcceptChanged(before, [
      { balance: '0', fundable: false },
      { balance: '50000', fundable: true },
    ], 0)).toBe(true);
  });
});

const originalWindow = global.window;
const originalDocument = global.document;
const originalHtmlInputElement = global.HTMLInputElement;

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
    this.dataset = {};
    this.classList = new FakeClassList(this);
    this._className = '';
    this._innerHTML = '';
    this._textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.title = '';
    this.name = '';
    this.type = '';
    this.focus = jest.fn();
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

class FakeInputElement extends FakeElement {
  constructor() {
    super('input');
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

function createDocument(ids) {
  const elements = {};
  const documentListeners = new Map();

  for (const id of ids) {
    elements[id] = new FakeElement();
  }

  return {
    elements,
    createElement: jest.fn((tagName) =>
      tagName === 'input' ? new FakeInputElement() : new FakeElement(tagName)
    ),
    getElementById: jest.fn((id) => elements[id] || null),
    addEventListener: jest.fn((event, handler) => {
      if (!documentListeners.has(event)) documentListeners.set(event, []);
      documentListeners.get(event).push(handler);
    }),
  };
}

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve());
}

const dappX402ElementIds = [
  'sidebar-x402-approval',
  'x402-approval-back',
  'x402-approval-site',
  'x402-approval-amount',
  'x402-approval-to',
  'x402-approval-network',
  'x402-approval-url',
  'x402-approval-details',
  'x402-approval-chooser',
  'x402-approval-chooser-options',
  'x402-approval-insufficient',
  'x402-approval-insufficient-list',
  'x402-approval-insufficient-footer',
  'x402-approval-insufficient-refresh',
  'x402-approval-warning',
  'x402-approval-warning-text',
  'x402-approval-warning-reserve',
  'x402-approval-unlock',
  'x402-approval-touchid-btn',
  'x402-approval-password-link',
  'x402-approval-password-section',
  'x402-approval-password-input',
  'x402-approval-password-submit',
  'x402-approval-unlock-error',
  'x402-approval-error',
  'x402-approval-grant-row',
  'x402-approval-grant-toggle',
  'x402-approval-grant-cap-input',
  'x402-approval-grant-cap-symbol',
  'x402-approval-grant-cap-error',
  'x402-approval-grant-cap-error-reserve',
  'x402-approval-grant-window-select',
  'x402-approval-ledger-note',
  'x402-approval-reject',
  'x402-approval-approve',
  'x402-connection-banner',
  'x402-connection-manage',
  'x402-connection-site',
  'x402-connection-remaining',
  'x402-connection-disconnect',
  'address-input',
];

function createAccept(overrides = {}) {
  return {
    accept: {
      amount: '2500000',
      asset: '0xUSDC',
      network: 'base',
      payTo: '0x1111111111111111111111111111111111111111',
    },
    tuple: { amount: '2500000', chainId: 8453 },
    balanceKey: '8453:0xUSDC',
    asset: { symbol: 'USDC', decimals: 6 },
    balance: '5000000',
    fundable: true,
    ...overrides,
  };
}

async function loadDappX402(options = {}) {
  jest.resetModules();

  const document = createDocument(dappX402ElementIds);
  document.querySelectorAll = jest.fn((selector) =>
    selector === 'webview' ? options.webviews || [] : []
  );
  const identityView = new FakeElement();
  const approvalNeededHandlers = [];
  const approvalResultHandlers = [];
  const balancesUpdatedHandlers = [];
  const hideAllSubscreens = jest.fn();
  const screenHiders = [];
  const openSidebarPanel = jest.fn();
  const updatePermissionSubscreen = jest.fn();
  const refreshBalances = jest.fn().mockResolvedValue(undefined);

  document.elements['sidebar-x402-approval'].classList.add('hidden');
  document.elements['x402-approval-chooser'].classList.add('hidden');
  document.elements['x402-approval-insufficient'].classList.add('hidden');
  document.elements['x402-approval-warning'].classList.add('hidden');
  document.elements['x402-approval-unlock'].classList.add('hidden');
  document.elements['x402-approval-error'].classList.add('hidden');
  document.elements['x402-approval-grant-row'].classList.add('hidden');
  document.elements['x402-approval-ledger-note'].classList.add('hidden');
  document.elements['x402-connection-banner'].classList.add('hidden');

  const details = options.details || {
    success: true,
    detectionId: 'det-1',
    url: 'https://pay.example/article',
    accepts: [createAccept()],
    initialSelectionIndex: 0,
  };

  const electronAPI = {
    onX402ApprovalNeeded: jest.fn((handler) => approvalNeededHandlers.push(handler)),
    onX402ApprovalResult: jest.fn((handler) => approvalResultHandlers.push(handler)),
    onX402UnlockNeeded: jest.fn(),
    onX402CapConsumed: jest.fn(),
    onX402BalancesUpdated: jest.fn((handler) => balancesUpdatedHandlers.push(handler)),
    x402GetDetails: jest.fn().mockResolvedValue(details),
    x402Approve: jest.fn().mockResolvedValue(options.approveResult || { success: true }),
    // Main's answer for the card's own page: cleared, and still the page
    // that asked (#1599).
    x402Cancel: jest.fn().mockResolvedValue({ success: true, current: true }),
    x402Reject: jest.fn().mockResolvedValue({ success: true }),
    x402RefreshBalances: jest.fn().mockResolvedValue({ success: true }),
    x402GetAllPermissions: jest.fn().mockResolvedValue({ success: true, permissions: [] }),
    x402RevokeAllForOrigin: jest.fn().mockResolvedValue({ success: true }),
  };
  // One site's caps, read (#1599): as the whole list has them, unless a test
  // says otherwise.
  electronAPI.x402ReadPermissions = jest.fn(async (origin) => ({
    read: true,
    permissions: ((await electronAPI.x402GetAllPermissions())?.permissions || []).filter((p) => p.origin === origin),
  }));

  // Main's `wallet:confirm-signing`: the token Pay mints for the payment.
  const wallet = {
    confirmSigning: jest.fn().mockResolvedValue(
      options.confirmResult || { success: true, token: 'x402-token-1', expiresAt: 1 }
    ),
  };

  global.window = {
    electronAPI,
    wallet,
    identity: {
      getStatus: jest.fn().mockResolvedValue(options.identityStatus || { isUnlocked: true }),
      getVaultMeta: jest.fn().mockResolvedValue({ userKnowsPassword: true }),
      unlock: jest.fn().mockResolvedValue({ success: true }),
    },
    quickUnlock: {
      canUseTouchId: jest.fn().mockResolvedValue(false),
      isEnabled: jest.fn().mockResolvedValue(false),
      unlock: jest.fn().mockResolvedValue({ success: true, password: 'pw' }),
    },
    tokens: {
      getToken: jest.fn().mockResolvedValue({ success: true, token: { symbol: 'USDC', decimals: 6 } }),
    },
    addEventListener: jest.fn(),
  };
  global.document = document;
  global.HTMLInputElement = FakeInputElement;

  // The sidebar's turn: one more each time a screen takes it.
  const sidebar = { turn: 0 };
  // Each card claim's release (holdPromptClaim).
  const claims = [];
  // `realWalletState`: the real sidebar turns, claims and home (#1599).
  if (options.realWalletState) {
    jest.dontMock('./wallet-state.js');
    const real = await import('./wallet-state.js');
    Object.assign(real.walletState, {
      identityView,
      viewMode: 'identity',
      registeredChains: { 8453: { name: 'Base' } },
      ...(options.walletState || {}),
    });
  } else jest.doMock('./wallet-state.js', () => ({
    walletState: {
      identityView,
      registeredChains: { 8453: { name: 'Base' } },
      ...(options.walletState || {}),
    },
    registerScreenHider: jest.fn((fn) => screenHiders.push(fn)),
    hideAllSubscreens,
    currentSidebarTurn: jest.fn(() => sidebar.turn),
    startNavigation: jest.fn(() => ++sidebar.turn),
    holdPromptClaim: jest.fn(() => {
      const release = jest.fn();
      claims.push(release);
      return release;
    }),
    showHomeIfUnowned: jest.fn(),
    sidebarClaimPending: jest.fn(() => false),
    takeSidebar: jest.fn(() => { sidebar.turn += 1; identityView.classList.add('hidden'); return true; }),
  }));
  jest.doMock('../sidebar.js', () => ({
    open: openSidebarPanel,
    isVisible: jest.fn(() => true),
  }));
  jest.doMock('./permission-manage.js', () => ({
    showX402Permissions: updatePermissionSubscreen,
  }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances }));
  jest.doMock('../dapp-provider.js', () => ({
    getActivePageUrl: jest.fn(() => ''),
  }));
  jest.doMock('./vault-unlock.js', () => ({
    showVaultUnlock: jest.fn().mockResolvedValue(undefined),
  }));

  const mod = await import('./dapp-x402.js');
  mod.initDappX402();

  return {
    mod,
    sidebar,
    claims,
    document,
    elements: document.elements,
    electronAPI,
    wallet,
    approvalNeededHandlers,
    approvalResultHandlers,
    balancesUpdatedHandlers,
    identityView,
    hideAllSubscreens,
    screenHiders,
    openSidebarPanel,
    refreshBalances,
    updatePermissionSubscreen,
  };
}

// Codex's fifth review of #1599, §7: the home banner's site, remaining
// summary and the key its buttons act on come from one read, for the page
// in front.
describe('the x402 connection banner', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
  });

  test("A's read answering after B's banner was drawn: B's site, summary and key stay", async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    const perm = (origin, asset) => ({ origin, chainId: 8453, asset, capAmount: '10000000', spentAmount: '0' });
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({
      success: true,
      permissions: [perm('https://a.example', '0xAAA'), perm('https://b.example', '0xBBB')],
    });
    let tokenA;
    global.window.tokens.getToken = jest.fn((key) =>
      key.endsWith('0xAAA') ? new Promise((resolve) => (tokenA = resolve)) : Promise.resolve({ success: true, token: { symbol: 'BBB', decimals: 6 } })
    );
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    const reading = ctx.mod.updateX402ConnectionBanner();
    await flushMicrotasks();
    provider.getActivePageUrl.mockReturnValue('https://b.example/page');
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://b.example');
    const remainingB = ctx.elements['x402-connection-remaining'].textContent;
    tokenA({ success: true, token: { symbol: 'AAA', decimals: 6 } });
    await reading;
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://b.example');
    expect(ctx.elements['x402-connection-remaining'].textContent).toBe(remainingB);
    // The key its buttons act on is B's too (Codex's sixth review).
    await ctx.elements['x402-connection-manage'].fire('click');
    expect(ctx.updatePermissionSubscreen).toHaveBeenCalledWith('https://b.example');
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    expect(ctx.electronAPI.x402RevokeAllForOrigin).toHaveBeenCalledWith({ origin: 'https://b.example' });
  });

  // Codex's sixth review of #1599: an older read failing after a newer
  // banner was drawn leaves it; a read from before a Disconnect can't bring
  // the banner back.
  const perm = (origin) => ({ origin, chainId: 8453, asset: '0xAAA', capAmount: '10000000', spentAmount: '0' });

  test("A's read failing after B's banner was drawn: B's banner and key stay", async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    let failA;
    ctx.electronAPI.x402GetAllPermissions = jest
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failA = reject)))
      .mockResolvedValue({ success: true, permissions: [perm('https://b.example')] });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    const reading = ctx.mod.updateX402ConnectionBanner();
    provider.getActivePageUrl.mockReturnValue('https://b.example/page');
    await ctx.mod.updateX402ConnectionBanner();
    failA(new Error('ipc gone'));
    await reading;
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://b.example');
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    expect(ctx.electronAPI.x402RevokeAllForOrigin).toHaveBeenCalledWith({ origin: 'https://b.example' });
  });

  // Codex's seventh review of #1599, §3: a Disconnect main doesn't confirm
  // leaves the banner, its key and its buttons up, and says so.
  test.each([
    ['refused', async () => ({ success: false, error: 'core busy' })],
    ['thrown', async () => { throw new Error('ipc gone'); }],
  ])('a Disconnect %s: the banner stays, says so, and can be pressed again', async (_label, revoke) => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [perm('https://a.example')] });
    await ctx.mod.updateX402ConnectionBanner();
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(revoke);
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-connection-remaining'].textContent).toMatch(/Couldn't disconnect\. Try again\.$/);
    await ctx.elements['x402-connection-manage'].fire('click');
    expect(ctx.updatePermissionSubscreen).toHaveBeenCalledWith('https://a.example');
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(async () => ({ success: true }));
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    expect(ctx.electronAPI.x402RevokeAllForOrigin).toHaveBeenCalledWith({ origin: 'https://a.example' });
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  // Codex's eighth review of #1599, §4: a refresh while the Disconnect runs
  // (the site's caps hidden meanwhile) changes nothing; a failed one keeps
  // the banner until a read with its standing says what stands.
  test('a refresh while a Disconnect runs, the Disconnect then failing: the banner stays, and shows what a read that can tell says', async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [perm('https://a.example')] });
    await ctx.mod.updateX402ConnectionBanner();
    let revoked;
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(() => new Promise((resolve) => (revoked = resolve)));
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: false }));
    const disconnecting = ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    // While it runs, the site's caps read as none (hidden by the revoke).
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [] });
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    revoked({ success: false, error: 'the identity core is not running' });
    await disconnecting;
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-connection-remaining'].textContent).toMatch(/Couldn't disconnect\. Try again\.$/);
    // A later refresh that still can't tell leaves it; one that can shows the caps standing.
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: true, permissions: [perm('https://a.example')] }));
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-connection-remaining'].textContent).toMatch(/left\. Couldn't disconnect\. Try again\.$/);
    await ctx.elements['x402-connection-manage'].fire('click');
    expect(ctx.updatePermissionSubscreen).toHaveBeenCalledWith('https://a.example');
  });

  test('a Disconnect failing whose caps a read then finds gone: the banner goes', async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [perm('https://a.example')] });
    await ctx.mod.updateX402ConnectionBanner();
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(async () => ({ success: false, error: 'not saved' }));
    ctx.electronAPI.x402ReadPermissions = jest.fn(async () => ({ read: true, permissions: [] }));
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  // Codex's ninth review of #1599, §4: the banner is its site's. Back on A
  // while A's Disconnect runs, or after it failed with A unreadable, it is
  // A's banner, with A's buttons, never B's left over.
  test.each([
    ['while A\'s Disconnect runs', false],
    ['after A\'s Disconnect failed, A still unreadable', true],
  ])('A → B → A %s: the banner is A\'s, and its buttons act on A', async (_label, failFirst) => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const caps = { 'https://a.example': [perm('https://a.example')], 'https://b.example': [perm('https://b.example')] };
    let unreadable = false;
    ctx.electronAPI.x402ReadPermissions = jest.fn(async (origin) => (unreadable && origin === 'https://a.example' ? { read: false } : { read: true, permissions: caps[origin] || [] }));
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    await ctx.mod.updateX402ConnectionBanner();
    let revoked;
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(() => new Promise((resolve) => (revoked = resolve)));
    const disconnecting = ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    if (failFirst) {
      unreadable = true;
      revoked({ success: false, error: 'core away' });
      await disconnecting;
      await flushMicrotasks();
    }
    provider.getActivePageUrl.mockReturnValue('https://b.example/page');
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://b.example');
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://a.example');
    await ctx.elements['x402-connection-manage'].fire('click');
    expect(ctx.updatePermissionSubscreen).toHaveBeenLastCalledWith('https://a.example');
    if (failFirst) expect(ctx.elements['x402-connection-remaining'].textContent).toMatch(/Couldn't disconnect/);
    if (!failFirst) {
      revoked({ success: true });
      await disconnecting;
    }
  });

  // Codex's tenth review of #1599: B in front, its read on its way, A's
  // banner still up acts on nothing.
  test("A's banner still up when B is in front, B's read on its way: Manage and Disconnect act on nothing; then they act on B", async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    ctx.electronAPI.x402ReadPermissions = jest.fn(async (origin) => ({ read: true, permissions: [perm(origin)] }));
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://a.example');
    provider.getActivePageUrl.mockReturnValue('https://b.example/page');
    const reads = [];
    ctx.electronAPI.x402ReadPermissions = jest.fn(() => new Promise((resolve) => reads.push(resolve)));
    const refreshing = ctx.mod.updateX402ConnectionBanner();
    ctx.electronAPI.x402RevokeAllForOrigin = jest.fn(async () => ({ success: true }));
    await ctx.elements['x402-connection-manage'].fire('click');
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    expect(ctx.updatePermissionSubscreen).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402RevokeAllForOrigin).not.toHaveBeenCalled();
    for (const resolve of reads) resolve({ read: true, permissions: [perm('https://b.example')] });
    await refreshing;
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-site'].textContent).toBe('https://b.example');
    await ctx.elements['x402-connection-manage'].fire('click');
    expect(ctx.updatePermissionSubscreen).toHaveBeenCalledWith('https://b.example');
    expect(ctx.updatePermissionSubscreen).not.toHaveBeenCalledWith('https://a.example');
  });

  test('a read from before a Disconnect, answering after it, leaves the banner hidden', async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue('https://a.example/page');
    ctx.electronAPI.x402GetAllPermissions = jest.fn().mockResolvedValue({ success: true, permissions: [perm('https://a.example')] });
    await ctx.mod.updateX402ConnectionBanner();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(false);
    const reads = [];
    ctx.electronAPI.x402ReadPermissions = jest.fn(() => new Promise((resolve) => reads.push(resolve)));
    const reading = ctx.mod.updateX402ConnectionBanner();
    await ctx.elements['x402-connection-disconnect'].fire('click', { stopPropagation: () => {} });
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(true);
    // The read from before answers with the cap; the one after, none.
    reads[0]({ read: true, permissions: [perm('https://a.example')] });
    await reading;
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(true);
    reads[1]?.({ read: true, permissions: [] });
    await flushMicrotasks();
    expect(ctx.elements['x402-connection-banner'].classList.contains('hidden')).toBe(true);
  });
});

describe('dapp-x402 approval card lifecycle', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
  });

  // Codex round 19 on #1599, finding 8: the card claims the sidebar before
  // its unlock state is read; a screen that takes it meanwhile keeps it.
  test('a screen that takes the sidebar while the card reads its unlock state keeps it: the card shows nothing, is answered, and the home stays hidden', async () => {
    const ctx = await loadDappX402();
    let status;
    global.window.identity.getStatus = jest.fn(() => new Promise((resolve) => (status = resolve)));
    ctx.elements['sidebar-x402-approval'].classList.add('hidden');
    const opening = ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'image',
    });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    ctx.sidebar.turn += 1; // an ethereum: link's Send, say
    status({ isUnlocked: true });
    await opening;
    await flushMicrotasks();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'det-1' });
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    expect(ctx.openSidebarPanel).not.toHaveBeenCalled();
  });

  // Codex's second review of #1599, B: a card's request takes its turn
  // before its details are read. A newer request, a screen the user opened
  // or a dismissal overtakes it: no screen is hidden for it, its own
  // detection is answered, and the card up now is left alone.
  const settleAll = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const twoOffers = () => [
    createAccept(),
    createAccept({
      accept: { amount: '3000000000000000000', asset: '0xDAI', network: 'base', payTo: '0x1111111111111111111111111111111111111111' },
      tuple: { amount: '3000000000000000000', chainId: 8453 },
      balanceKey: '8453:0xDAI',
      asset: { symbol: 'DAI', decimals: 18 },
      balance: '9000000000000000000',
    }),
  ];
  const detailsFor = (input) => ({
    success: true,
    detectionId: input.detectionId,
    url: `https://pay.example/${input.detectionId}`,
    accepts: [createAccept()],
    initialSelectionIndex: 0,
  });

  test.each([
    ['a subresource', 'image', (ctx) => expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'late' })],
    ['a page', 'mainFrame', (ctx) => expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled()],
  ])("%s's card whose details land after another screen took the sidebar hides nothing and shows nothing", async (_label, resourceType, answered) => {
    const ctx = await loadDappX402();
    let read;
    ctx.electronAPI.x402GetDetails = jest.fn(() => new Promise((resolve) => (read = resolve)));
    const opening = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'late', url: 'https://pay.example/late', resourceType });
    await flushMicrotasks();
    ctx.sidebar.turn += 1; // a Send the user opened, or a tab picked
    read(detailsFor({ detectionId: 'late' }));
    await opening;
    await settleAll();
    expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.openSidebarPanel).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    answered(ctx);
  });

  test('two card reads answered in reverse: the newer card stays up, and the older one, answered on its own detection, hides nothing', async () => {
    const ctx = await loadDappX402();
    const reads = {};
    ctx.electronAPI.x402GetDetails = jest.fn((input) => new Promise((resolve) => (reads[input.detectionId] = () => resolve(detailsFor(input)))));
    const older = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'image' });
    const newer = ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'image' });
    await flushMicrotasks();
    reads.newer();
    await newer;
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/newer');
    expect(ctx.hideAllSubscreens).toHaveBeenCalledTimes(1);
    reads.older();
    await older;
    await settleAll();
    expect(ctx.hideAllSubscreens).toHaveBeenCalledTimes(1);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/newer');
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'older' });
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalledWith({ detectionId: 'newer' });
  });

  test("an older card's unlock state, read after a newer card showed, writes nothing on the newer card", async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor(input));
    let olderStatus;
    global.window.identity.getStatus = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (olderStatus = resolve)))
      .mockResolvedValue({ isUnlocked: true });
    const older = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'image' });
    await settleAll();
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'image' });
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-unlock'].classList.contains('hidden')).toBe(true);
    olderStatus({ isUnlocked: false });
    await older;
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('is-locked')).toBe(false);
    expect(ctx.elements['x402-approval-unlock'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/newer');
  });

  // Codex's third review of #1599, 2: an older card on the same tab never
  // cancels the newer one's page. Two page (mainFrame) 402s on one tab, the
  // real hiders run by hideAllSubscreens, in both orders.
  const sameTabCards = async (ctx) => {
    ctx.hideAllSubscreens.mockImplementation(() => ctx.screenHiders.forEach((hide) => hide()));
    const webview = { getWebContentsId: () => 7, canGoBack: jest.fn(() => true), goBack: jest.fn() };
    ctx.document.querySelectorAll.mockImplementation((selector) => (selector === 'webview' ? [webview] : []));
    const details = {};
    ctx.electronAPI.x402GetDetails = jest.fn(
      (input) => new Promise((resolve) => (details[input.detectionId] = () => resolve(detailsFor(input))))
    );
    let olderStatus;
    global.window.identity.getStatus = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (olderStatus = resolve)))
      .mockResolvedValue({ isUnlocked: true });
    const older = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'mainFrame' });
    await flushMicrotasks();
    details.older();
    await settleAll();
    expect(global.window.identity.getStatus).toHaveBeenCalledTimes(1);
    const newer = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'mainFrame' });
    await flushMicrotasks();
    return { older, newer, details, webview, olderStatus: (answer) => olderStatus(answer) };
  };
  const newerPayable = async (ctx, webview) => {
    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    expect(webview.goBack).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/newer');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith(expect.objectContaining({ webContentsId: 7, detectionId: 'newer' }));
  };

  test("the same tab's newer page 402 whose details land first: the older card's hider steps nothing back, and the newer card is payable", async () => {
    const ctx = await loadDappX402();
    const { older, newer, details, webview, olderStatus } = await sameTabCards(ctx);
    details.newer();
    await newer;
    await settleAll();
    olderStatus({ isUnlocked: false });
    await older;
    await settleAll();
    await newerPayable(ctx, webview);
  });

  test("the same tab's older card's unlock read answering first, the newer page 402 still reading: nothing stepped back, and the newer card is payable", async () => {
    const ctx = await loadDappX402();
    const { older, newer, details, webview, olderStatus } = await sameTabCards(ctx);
    olderStatus({ isUnlocked: true });
    await older;
    await settleAll();
    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    details.newer();
    await newer;
    await settleAll();
    await newerPayable(ctx, webview);
  });

  test.each([
    ['answered', async (input) => detailsFor(input)],
    ['failed', async () => ({ success: false, error: 'No pending x402 payment for this tab' })],
    ['thrown', async () => { throw new Error('ipc gone'); }],
  ])('a newer card holds the sidebar from the start of its details read, %s or not, and lets go after it', async (_label, details) => {
    const ctx = await loadDappX402();
    let read;
    ctx.electronAPI.x402GetDetails = jest.fn((input) => new Promise((resolve, reject) => (read = () => details(input).then(resolve, reject))));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'image' });
    await flushMicrotasks();
    expect(ctx.claims).toHaveLength(1);
    expect(ctx.claims[0]).not.toHaveBeenCalled();
    read();
    await settleAll();
    expect(ctx.claims[0]).toHaveBeenCalled();
  });

  test("a card still reading its unlock state when a hider takes it down releases its claim then, not when the read ends", async () => {
    const ctx = await loadDappX402();
    let status;
    global.window.identity.getStatus = jest.fn(() => new Promise((resolve) => (status = resolve)));
    const opening = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'image' });
    await settleAll();
    // The read's reservation (released once read), then the card's claim.
    expect(ctx.claims).toHaveLength(2);
    expect(ctx.claims[0]).toHaveBeenCalled();
    expect(ctx.claims[1]).not.toHaveBeenCalled();
    ctx.screenHiders.forEach((hide) => hide());
    expect(ctx.claims[1]).toHaveBeenCalled();
    status({ isUnlocked: true });
    await opening;
  });

  // Refused at Pay because the page was left, or (Codex's sixth review)
  // because another 402 replaced it before it was signed, at Pay or at the
  // approvals panel: the tab's own payment is offered, read once, as itself.
  const refusals = {
    'left while it was signed': (ctx) =>
      ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, code: 'X402_STALE_AUTO_PAY', error: 'Not paid: the tab left the page while the payment was signed' }),
    'replaced before it was signed, at Pay': (ctx) =>
      ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' }),
    'replaced before it was signed, at the approvals panel': (ctx) =>
      ctx.wallet.confirmSigning.mockResolvedValueOnce({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' }),
    'left before it was signed, at the approvals panel': (ctx) =>
      ctx.wallet.confirmSigning.mockResolvedValueOnce({ success: false, code: 'X402_STALE_AUTO_PAY', error: 'Not paid: the tab left the page that asked for this payment' }),
  };
  test.each([
    ["a page's", 'mainFrame', (ctx) => expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith(expect.objectContaining({ detectionId: 'newer' }))],
    ["a held subresource's", 'image', (ctx) => expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'newer' })],
  ].flatMap((row) => Object.keys(refusals).map((why) => [why, ...row])))("a payment refused, %s: the tab's own newer 402 (%s) is offered as itself", async (why, _label, kind, answered) => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) =>
      input.detectionId === null
        ? { ...detailsFor({ detectionId: 'newer' }), resourceType: kind }
        : { ...detailsFor(input), resourceType: input.detectionId === 'newer' ? kind : 'mainFrame' }
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'mainFrame' });
    await settleAll();
    refusals[why](ctx);
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(2);
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenLastCalledWith({ webContentsId: 7, detectionId: null });
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/newer');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    // Its Reject answers it as its own kind.
    await ctx.elements['x402-approval-reject'].fire('click');
    await settleAll();
    answered(ctx);
  });

  // Codex's seventh review of #1599, §2: a request a signature kept off the
  // sidebar is offered once the signature ends, however it ends; a card
  // nothing replaced stays payable.
  const detailsFor7 = (input, kind) => ({ ...detailsFor(input), resourceType: kind });
  test.each([
    ['declined in the approvals panel', async (ctx, decide) => decide.confirm({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' })],
    ['failed at Pay', async (ctx, decide) => {
      decide.confirm({ success: true, token: 't', expiresAt: 1 });
    }],
  ])("B's 402 held back while A's signature was asked, A then %s: B is offered, A isn't offered Pay again", async (label, end) => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, input.detectionId === 'held-b' ? 'image' : 'mainFrame'));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    const decide = {};
    ctx.wallet.confirmSigning = jest.fn(() => new Promise((resolve) => (decide.confirm = resolve)));
    if (label === 'failed at Pay') ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, error: 'The identity core is busy' });
    void ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    // B's 402 comes while A's signature is asked: held back.
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/page-a');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await end(ctx, decide);
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenLastCalledWith({ webContentsId: 7, detectionId: 'held-b' });
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    // Its own Reject answers B.
    await ctx.elements['x402-approval-reject'].fire('click');
    await settleAll();
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
  });

  // Codex's eighth review of #1599, 1a–1c: one queue, by arrival, across
  // tabs and every way out of a signature; a read on its way that would
  // offer the request is never undercut by an older one; and a prompt that
  // took the sidebar as the signature ended keeps it.
  async function payPending(ctx) {
    const decide = {};
    ctx.wallet.confirmSigning = jest.fn(() => new Promise((resolve) => (decide.confirm = resolve)));
    void ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    return decide;
  }
  const supersede = (ctx, decide) => {
    ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' });
    decide.confirm({ success: true, token: 't', expiresAt: 1 });
  };

  test("A replaced while its signature was asked, the tab's slot then a cap charge's: B, held back, is found by its own id and offered", async () => {
    const ctx = await loadDappX402();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) =>
      input.detectionId === null
        ? { ...detailsFor({ detectionId: 'unused' }), detectionId: null, resourceType: 'image' } // the cap charge: no card id
        : detailsFor7(input, input.detectionId === 'held-b' ? 'image' : 'mainFrame')
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    const decide = await payPending(ctx);
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    supersede(ctx, decide);
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenLastCalledWith({ webContentsId: 7, detectionId: 'held-b' });
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
  });

  test('held back on two tabs, B (tab 8) then C (tab 7), A superseded: the newest, C, is offered; B alone is answered', async () => {
    const ctx = await loadDappX402();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, input.detectionId?.startsWith('held') ? 'image' : 'mainFrame'));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    const decide = await payPending(ctx);
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-c', url: 'https://pay.example/held-c', resourceType: 'image' });
    await settleAll();
    supersede(ctx, decide);
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-c');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalledWith({ detectionId: 'held-c' });
  });

  test('an older read answering under the lock after a newer event: the newer is offered, by arrival, not by answer', async () => {
    const ctx = await loadDappX402();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    let readE1;
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === 'held-e1'
        ? new Promise((resolve) => (readE1 = () => resolve(detailsFor7(input, 'image'))))
        : Promise.resolve(detailsFor7(input, input.detectionId?.startsWith('held') ? 'image' : 'mainFrame'))
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    void ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'held-e1', url: 'https://pay.example/held-e1', resourceType: 'image' });
    await settleAll();
    const decide = await payPending(ctx);
    await ctx.approvalNeededHandlers[0]({ webContentsId: 9, detectionId: 'held-e2', url: 'https://pay.example/held-e2', resourceType: 'image' });
    await settleAll();
    readE1();
    await settleAll();
    decide.confirm({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' });
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-e2');
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-e1' });
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalledWith({ detectionId: 'held-e2' });
  });

  test("B's read on its way when A's Pay finds A replaced: B's own read offers it, and nothing refuses B", async () => {
    const ctx = await loadDappX402();
    let readB;
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === 'held-b'
        ? new Promise((resolve) => (readB = () => resolve(detailsFor7(input, 'image'))))
        : Promise.resolve(detailsFor7(input, input.detectionId === null ? 'image' : 'mainFrame'))
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    // Pay on A, still on screen: the panel's request finds A replaced.
    ctx.wallet.confirmSigning = jest.fn(async () => ({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' }));
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    readB();
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
  });

  test('a prompt that took the sidebar as another signature ended (an unlock): B waits for it, nothing is hidden, then B is offered once', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ctx = await loadDappX402();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, 'image'));
      const flight = await import('./signature-flight.js');
      const speedUp = {};
      flight.beginSignatureFlight(speedUp);
      await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
      await settleAll();
      // The speed-up's signature ends, and in the same continuation its
      // vault unlock takes the sidebar.
      const unlock = { id: 'sidebar-vault-unlock' };
      let unlockUp = false;
      global.document.querySelectorAll = jest.fn((selector) =>
        selector === '#sidebar .sidebar-subscreen:not(.hidden)' ? (unlockUp ? [unlock] : []) : []
      );
      flight.endSignatureFlight(speedUp);
      ctx.sidebar.turn += 1;
      unlockUp = true;
      await settleAll();
      jest.advanceTimersByTime(2000);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();
      expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();
      expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
      // The user finishes the unlock: B now, once.
      unlockUp = false;
      jest.advanceTimersByTime(1000);
      await settleAll();
      jest.advanceTimersByTime(1000);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(1);
      expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex's ninth review of #1599: one arbiter, by arrival, for every way a
  // card can come up (an event, a retry, a read answering), and a refusal
  // only ever for an older request.
  const screenUp = () => {
    const up = { id: 'sidebar-send' };
    const state = { up: true };
    global.document.querySelectorAll = jest.fn((selector) =>
      selector === '#sidebar .sidebar-subscreen:not(.hidden)' ? (state.up ? [up] : []) : []
    );
    return state;
  };

  test.each([
    ['its read finished', true],
    ['its read still on its way', false],
  ])('B held back behind a Send result, C arriving after Done and before the retry (%s): C is offered and kept, and only B is answered', async (_label, cFinishes) => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ctx = await loadDappX402();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let readC;
      ctx.electronAPI.x402GetDetails = jest.fn((input) =>
        input.detectionId === 'held-c' && !cFinishes
          ? new Promise((resolve) => (readC = () => resolve(detailsFor7(input, 'image'))))
          : Promise.resolve(detailsFor7(input, 'image'))
      );
      const flight = await import('./signature-flight.js');
      const send = {};
      flight.beginSignatureFlight(send);
      await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
      await settleAll();
      const result = screenUp();
      flight.endSignatureFlight(send);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();
      // Done on the result, then C before the retry's tick.
      result.up = false;
      void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-c', url: 'https://pay.example/held-c', resourceType: 'image' });
      await settleAll();
      jest.advanceTimersByTime(600);
      await settleAll();
      if (!cFinishes) readC();
      await settleAll();
      expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-c');
      expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
      expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
      expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalledWith({ detectionId: 'held-c' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('B read while A is up, C held back during A\'s signature, the panel declining A before B answers: C is offered, B never shown (real claims)', async () => {
    const ctx = await loadDappX402({ realWalletState: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    let readB;
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === 'held-b'
        ? new Promise((resolve) => (readB = () => resolve(detailsFor7(input, 'image'))))
        : Promise.resolve(detailsFor7(input, input.detectionId?.startsWith('held') ? 'image' : 'mainFrame'))
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    const decide = {};
    ctx.wallet.confirmSigning = jest.fn(() => new Promise((resolve) => (decide.confirm = resolve)));
    void ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'held-c', url: 'https://pay.example/held-c', resourceType: 'image' });
    await settleAll();
    decide.confirm({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' });
    await settleAll();
    readB();
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-c');
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalledWith({ detectionId: 'held-c' });
  });

  test("B's read overtaken (a collapse and reopen), A's Pay finding A replaced, the tab's own read still in main when B's first read answers: B isn't refused, and is offered", async () => {
    const ctx = await loadDappX402();
    const reads = [];
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === 'page-a'
        ? Promise.resolve(detailsFor7(input, 'mainFrame'))
        : new Promise((resolve) => reads.push(() => resolve(detailsFor7({ detectionId: 'held-b' }, 'image'))))
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    ctx.sidebar.turn += 1; // the sidebar collapsed and reopened, A's card kept
    ctx.wallet.confirmSigning = jest.fn(async () => ({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' }));
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    // The tab's own read is in main now; B's first read answers first.
    expect(reads).toHaveLength(2);
    reads[0]();
    await settleAll();
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    reads[1]();
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
  });

  // Codex's tenth review of #1599: the same order, the tab's own read
  // failing. The refusal B's first read held for it is decided once that
  // read has gone: B, still waiting in main, is answered, not left unseen.
  test.each([
    ['thrown', (reject) => reject(new Error('ipc gone'))],
    ['refused', (_reject, resolve) => resolve({ success: false, error: 'No pending x402 payment for this tab' })],
  ])("B's read overtaken, A's Pay finding A replaced, the tab's own read %s after B's first read answers: B is answered once", async (_label, fail) => {
    const ctx = await loadDappX402();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const reads = [];
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === 'page-a'
        ? Promise.resolve(detailsFor7(input, 'mainFrame'))
        : new Promise((resolve, reject) =>
            reads.push({ ok: () => resolve(detailsFor7({ detectionId: 'held-b' }, 'image')), fail: () => fail(reject, resolve) })
          )
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    ctx.sidebar.turn += 1; // the sidebar collapsed and reopened, A's card kept
    ctx.wallet.confirmSigning = jest.fn(async () => ({ success: false, code: 'X402_SUPERSEDED', error: 'Approval is stale — the detection has been superseded' }));
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(reads).toHaveLength(2);
    reads[0].ok();
    await settleAll();
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    // The tab's own read, naming no detection.
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenLastCalledWith({ webContentsId: 7, detectionId: null });
    reads[1].fail();
    await settleAll();
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledTimes(1);
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
  });

  test.each([
    ['thrown', async () => { throw new Error('ipc gone'); }],
    ['refused', async () => ({ success: false, error: 'This payment is no longer pending' })],
  ])("a held request offered from the queue whose own read is %s: it is answered, not left waiting", async (_label, read) => {
    const ctx = await loadDappX402();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    ctx.electronAPI.x402GetDetails = jest.fn(read);
    const flight = await import('./signature-flight.js');
    const other = {};
    flight.beginSignatureFlight(other);
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    flight.endSignatureFlight(other);
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(1);
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'held-b' });
  });

  test("a card read started before a Send's Confirm, answering after it with the Send result up: the result stays; the card comes once it goes", async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ctx = await loadDappX402();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const reads = [];
      ctx.electronAPI.x402GetDetails = jest.fn((input) => new Promise((resolve) => reads.push(() => resolve(detailsFor7(input, 'image')))));
      void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-d', url: 'https://pay.example/held-d', resourceType: 'image' });
      await settleAll();
      const flight = await import('./signature-flight.js');
      const send = {};
      flight.beginSignatureFlight(send);
      flight.endSignatureFlight(send);
      const result = screenUp();
      reads[0]();
      await settleAll();
      expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();
      expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
      result.up = false;
      jest.advanceTimersByTime(600);
      await settleAll();
      reads[1]?.();
      await settleAll();
      expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-d');
      expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex's tenth review of #1599: the retry goes by the sidebar's turn too.
  // A screen opened after Done that is still reading at the tick (dApp
  // Manage) holds the sidebar, though it shows nothing yet.
  test("B held behind a Send result; Done, then a screen opened and still reading at the retry: it keeps the sidebar, and B comes once it goes", async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ctx = await loadDappX402();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, 'image'));
      const flight = await import('./signature-flight.js');
      const send = {};
      flight.beginSignatureFlight(send);
      await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
      const result = screenUp();
      flight.endSignatureFlight(send);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();

      // Done; dApp Manage opens, its read on its way at the tick.
      result.up = false;
      jest.advanceTimersByTime(300);
      ctx.sidebar.turn += 1;
      jest.advanceTimersByTime(300);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();
      expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();

      // Manage shows; then Back.
      const manage = screenUp();
      jest.advanceTimersByTime(600);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();
      manage.up = false;
      jest.advanceTimersByTime(600);
      await settleAll();
      expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledWith(expect.objectContaining({ detectionId: 'held-b' }));
      expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
      expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
      expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex's eleventh review of #1599: an opener holding the sidebar through
  // a long first read (Safe Send's waiting transaction, Swarm's vault status)
  // keeps it across more than one retry.
  test("B held behind a Send result; Done, then an opener holding the sidebar through two retries: B waits, then comes once it lets go (real claims)", async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const ctx = await loadDappX402({ realWalletState: true });
      const state = await import('./wallet-state.js');
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, 'image'));
      const flight = await import('./signature-flight.js');
      const send = {};
      flight.beginSignatureFlight(send);
      await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
      const result = screenUp();
      flight.endSignatureFlight(send);
      await settleAll();
      result.up = false;
      // The opener takes the sidebar and holds it while it reads.
      state.startNavigation();
      const release = state.holdSidebar();
      for (let tick = 0; tick < 3; tick += 1) {
        jest.advanceTimersByTime(600);
        await settleAll();
      }
      expect(ctx.electronAPI.x402GetDetails).not.toHaveBeenCalled();
      // Its read failed: it lets go, showing nothing.
      release();
      for (let tick = 0; tick < 2; tick += 1) {
        jest.advanceTimersByTime(600);
        await settleAll();
      }
      expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledWith(expect.objectContaining({ detectionId: 'held-b' }));
      expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    } finally {
      jest.useRealTimers();
    }
  });

  test("a held A paid while B's 402 was held back: B is offered once A's card closes", async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, 'image'));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-a', url: 'https://pay.example/held-a', resourceType: 'image' });
    await settleAll();
    ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: true, pending: true });
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held-b', url: 'https://pay.example/held-b', resourceType: 'image' });
    await settleAll();
    ctx.approvalResultHandlers[0]({ detectionId: 'held-a', success: true });
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/held-b');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
  });

  test('A declined in the panel with nothing held back: A stays, payable again', async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => detailsFor7(input, 'mainFrame'));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'page-a', url: 'https://pay.example/page-a', resourceType: 'mainFrame' });
    await settleAll();
    ctx.wallet.confirmSigning = jest.fn(async () => ({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' }));
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/page-a');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(1);
  });

  // Codex's sixth review of #1599, adjacent follow-up: a held request decided
  // after its page was left ends unpaid in main; its card isn't offered Pay
  // again, and hands over to the tab's own payment.
  test("a held request's result saying its page was left: the card hands over rather than offering Pay again", async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) =>
      input.detectionId === null
        ? { success: false, error: 'No pending x402 payment for this tab' }
        : { ...detailsFor(input), resourceType: 'image' }
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'held', url: 'https://pay.example/held', resourceType: 'image' });
    await settleAll();
    ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: true, pending: true });
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    ctx.approvalResultHandlers[0]({ detectionId: 'held', success: false, error: 'Not paid: the tab left the page', code: 'X402_STALE_AUTO_PAY' });
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenLastCalledWith({ webContentsId: 7, detectionId: null });
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  // Codex's sixth review of #1599, §4: the successor's first read has a turn
  // of its own. Overtaken while it reads, nothing opens: a held successor is
  // answered, and the sidebar is left as the user left it.
  test.each([
    ['the sidebar dismissed', (ctx) => { ctx.sidebar.turn += 1; }],
    ['a Send draft opened', (ctx) => { ctx.sidebar.turn += 1; ctx.identityView.classList.add('hidden'); }],
    ["another tab's card shown", async (ctx) => {
      await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'other', url: 'https://pay.example/other', resourceType: 'mainFrame' });
    }],
  ])("the tab's own payment read after a refused Pay, %s meanwhile: no card opens, and a held successor is answered", async (_label, overtake) => {
    const ctx = await loadDappX402();
    let probe;
    ctx.electronAPI.x402GetDetails = jest.fn((input) =>
      input.detectionId === null
        ? new Promise((resolve) => (probe = () => resolve({ ...detailsFor({ detectionId: 'newer' }), resourceType: 'image' })))
        : Promise.resolve({ ...detailsFor(input), resourceType: 'mainFrame' })
    );
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'mainFrame' });
    await settleAll();
    ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, code: 'X402_STALE_AUTO_PAY', error: 'Not paid' });
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    await overtake(ctx);
    await settleAll();
    const opened = ctx.openSidebarPanel.mock.calls.length;
    const shown = ctx.elements['x402-approval-url'].textContent;
    probe();
    await settleAll();
    expect(ctx.openSidebarPanel).toHaveBeenCalledTimes(opened);
    expect(ctx.elements['x402-approval-url'].textContent).toBe(shown);
    expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'newer' });
  });

  // Codex's sixth review of #1599, §4: a card displaced by a newer one whose
  // own read then ends without a card leaves the home, not an empty sidebar.
  test.each([
    ['fails', async () => ({ success: false, error: 'No pending x402 payment for this detectionId' })],
    ['throws', async () => { throw new Error('ipc gone'); }],
  ])("an older card displaced while a newer card read its details, the newer read then %s: the home comes back (real claims)", async (_label, newerDetails) => {
    const ctx = await loadDappX402({ realWalletState: true });
    const state = await import('./wallet-state.js');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    let status;
    global.window.identity.getStatus = jest.fn(() => new Promise((resolve) => (status = resolve)));
    const older = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'image' });
    await settleAll();
    // The older card has taken the sidebar and reads its unlock state.
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    let readNewer;
    ctx.electronAPI.x402GetDetails = jest.fn(() => new Promise((resolve, reject) => (readNewer = () => newerDetails().then(resolve, reject))));
    const newer = Promise.resolve(
      ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'image' })
    ).catch(() => {});
    await flushMicrotasks();
    status({ isUnlocked: true });
    await older;
    await settleAll();
    // Displaced, with the newer read holding the sidebar: no home yet.
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    readNewer();
    await newer;
    await settleAll();
    expect(state.sidebarClaimPending()).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
  });

  test.each([
    ['no detection left on the tab', async () => ({ success: false, error: 'No pending x402 payment for this tab' })],
    ['the same, old detection', async () => ({ ...detailsFor({ detectionId: 'older' }), resourceType: 'mainFrame' })],
  ])('a page payment refused because the tab moved on, with %s: no card is offered', async (_label, answer) => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => (input.detectionId === null ? answer() : { ...detailsFor(input), resourceType: 'mainFrame' }));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'older', url: 'https://pay.example/older', resourceType: 'mainFrame' });
    await settleAll();
    ctx.electronAPI.x402Approve.mockResolvedValueOnce({ success: false, code: 'X402_STALE_AUTO_PAY', error: 'Not paid' });
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
  });

  // Codex's fourth review of #1599, §3: a card read with no account (the
  // vault locked) reads itself again once the unlock opens one; Refresh
  // finding another account does too; and an edited grant never follows a
  // changed payer or offer.
  const A = { index: 0, address: '0x' + 'a1'.repeat(20) };
  const B = { index: 1, address: '0x' + 'b1'.repeat(20) };

  test("a card read locked, with no account and nothing fundable: unlocked, it is read again for the account and can pay", async () => {
    const ctx = await loadDappX402({ identityStatus: { isUnlocked: false } });
    let unlocked = false;
    global.window.identity.getStatus = jest.fn(async () => ({ isUnlocked: unlocked }));
    global.window.identity.unlock = jest.fn(async () => {
      unlocked = true;
      return { success: true };
    });
    ctx.electronAPI.x402GetDetails = jest
      .fn()
      .mockResolvedValueOnce({ ...detailsFor({ detectionId: 'det-a' }), accepts: [createAccept({ balance: null, fundable: false })], account: null })
      .mockResolvedValue({ ...detailsFor({ detectionId: 'det-a' }), account: A });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
    ctx.elements['x402-approval-password-input'].value = 'pw';
    await ctx.elements['x402-approval-password-submit'].fire('click');
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(2);
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.wallet.confirmSigning).toHaveBeenCalledWith('x402-payment', null, expect.any(Object), expect.objectContaining({ expectAccount: A }));
  });

  test('unlocked, but a newer card replaced it while it was read again: the newer card is left as it is', async () => {
    const ctx = await loadDappX402({ identityStatus: { isUnlocked: false } });
    let unlocked = false;
    global.window.identity.getStatus = jest.fn(async () => ({ isUnlocked: unlocked }));
    global.window.identity.unlock = jest.fn(async () => {
      unlocked = true;
      return { success: true };
    });
    let reread;
    ctx.electronAPI.x402GetDetails = jest
      .fn()
      .mockResolvedValueOnce({ ...detailsFor({ detectionId: 'det-a' }), account: null })
      .mockImplementationOnce(() => new Promise((resolve) => (reread = resolve)))
      .mockResolvedValue({ ...detailsFor({ detectionId: 'det-b' }), account: B });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    ctx.elements['x402-approval-password-input'].value = 'pw';
    void ctx.elements['x402-approval-password-submit'].fire('click');
    await settleAll();
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'det-b', url: 'https://pay.example/det-b', resourceType: 'image' });
    await settleAll();
    reread({ ...detailsFor({ detectionId: 'det-a' }), account: A });
    await settleAll();
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/det-b');
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.wallet.confirmSigning).toHaveBeenLastCalledWith('x402-payment', null, expect.objectContaining({ detectionId: 'det-b' }), expect.objectContaining({ expectAccount: B }));
  });

  test.each([
    ['succeeds', async () => ({ success: true })],
    ['fails', async () => ({ success: false, error: 'Incorrect password' })],
  ])("a password unlock pressed on card A that %s after card B replaced it changes nothing on B", async (_label, answer) => {
    const ctx = await loadDappX402({ identityStatus: { isUnlocked: false } });
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => ({ ...detailsFor(input), account: A }));
    let release;
    global.window.identity.unlock = jest.fn(() => new Promise((resolve) => (release = resolve)));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    ctx.elements['x402-approval-password-input'].value = 'pw-a';
    void ctx.elements['x402-approval-password-submit'].fire('click');
    await settleAll();
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'det-b', url: 'https://pay.example/det-b', resourceType: 'image' });
    await settleAll();
    ctx.elements['x402-approval-password-input'].value = 'typed-for-b';
    const statusCalls = global.window.identity.getStatus.mock.calls.length;
    release(await answer());
    await settleAll();
    expect(ctx.elements['x402-approval-password-input'].value).toBe('typed-for-b');
    expect(ctx.elements['x402-approval-unlock-error'].textContent || '').toBe('');
    expect(global.window.identity.getStatus.mock.calls.length).toBe(statusCalls);
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/det-b');
  });

  test("A's Refresh still on its way when B replaces A: B's Refresh is ready, and A's answer leaves it so", async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => ({ ...detailsFor(input), accepts: [createAccept({ fundable: false, balance: '0' })], account: A }));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    let answer;
    ctx.electronAPI.x402RefreshBalances = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    const refreshing = ctx.elements['x402-approval-insufficient-refresh'].fire('click');
    await flushMicrotasks();
    expect(ctx.elements['x402-approval-insufficient-refresh'].disabled).toBe(true);
    await ctx.approvalNeededHandlers[0]({ webContentsId: 8, detectionId: 'det-b', url: 'https://pay.example/det-b', resourceType: 'image' });
    await settleAll();
    expect(ctx.elements['x402-approval-insufficient-refresh'].disabled).toBe(false);
    ctx.elements['x402-approval-insufficient-refresh'].disabled = true; // B's own press
    answer({ success: true, address: A.address });
    await refreshing;
    await settleAll();
    expect(ctx.elements['x402-approval-insufficient-refresh'].disabled).toBe(true);
  });

  test("Refresh with main on another account than the card's: the card is read again for it", async () => {
    const ctx = await loadDappX402();
    let active = A;
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => ({
      ...detailsFor(input),
      accepts: [createAccept({ fundable: active === B, balance: active === B ? '9000000' : '0' })],
      account: active,
    }));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
    active = B;
    ctx.electronAPI.x402RefreshBalances.mockResolvedValue({ success: true, address: B.address });
    await ctx.elements['x402-approval-insufficient-refresh'].fire('click');
    await settleAll();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(2);
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(ctx.elements['x402-approval-error'].textContent).toContain('0xb1b1');
  });

  test.each([
    ['the payer changed, the offers the same', (input) => ({ ...detailsFor(input), accepts: twoOffers(), account: B }), 1],
    ['the same payer, the chosen offer gone', (input) => ({ ...detailsFor(input), accepts: [twoOffers()[0]], account: A }), 0],
  ])('read again with %s: the edited grant goes, and the chosen offer stays only while it is listed', async (_label, again, selected) => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest
      .fn()
      .mockImplementationOnce(async (input) => ({ ...detailsFor(input), accepts: twoOffers(), account: A }))
      .mockImplementation(async (input) => again(input));
    ctx.wallet.confirmSigning = jest
      .fn()
      .mockResolvedValueOnce({ success: false, code: 'ACCOUNT_CHANGED', error: 'changed' })
      .mockResolvedValue({ success: true, token: 't', expiresAt: 1 });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    // Pick the second offer, and edit a grant.
    const radio = new FakeInputElement();
    radio.name = 'x402-chooser';
    radio.value = '1';
    await ctx.elements['x402-approval-chooser-options'].fire('change', { target: radio });
    ctx.elements['x402-approval-grant-toggle'].checked = true;
    ctx.elements['x402-approval-grant-cap-input'].value = '10';
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.elements['x402-approval-grant-toggle'].checked).toBe(false);
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.wallet.confirmSigning).toHaveBeenLastCalledWith('x402-payment', null, expect.objectContaining({ acceptIndex: selected, grant: null }), expect.any(Object));
  });

  // Codex's eleventh review of #1599: a card read again for another payer
  // whose wait expires while its unlock state is read keeps the expiry's
  // reason, never "Press Pay again" over it.
  test('read again for another payer, the wait expiring while its unlock state is read: the expiry stands, Pay off', async () => {
    const ctx = await loadDappX402();
    ctx.electronAPI.x402GetDetails = jest
      .fn()
      .mockImplementationOnce(async (input) => ({ ...detailsFor(input), account: A }))
      .mockImplementation(async (input) => ({ ...detailsFor(input), account: B }));
    ctx.wallet.confirmSigning = jest.fn().mockResolvedValueOnce({ success: false, code: 'ACCOUNT_CHANGED', error: 'changed' });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    let status;
    global.window.identity.getStatus = jest.fn(() => new Promise((resolve) => (status = resolve)));
    const paying = ctx.elements['x402-approval-approve'].fire('click');
    for (let i = 0; i < 4 && typeof status !== 'function'; i += 1) await settleAll();
    expect(typeof status).toBe('function');
    ctx.approvalResultHandlers[0]({ detectionId: 'det-a', success: false, error: 'Approval expired. Reload the resource to retry.', code: 'X402_EXPIRED' });
    status({ isUnlocked: true });
    await paying;
    await settleAll();
    expect(ctx.elements['x402-approval-error'].textContent).toBe('Approval expired. Reload the resource to retry.');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
  });

  // Codex's third review of #1599, 3: Pay names the account the card was
  // read for; main refusing it (another account active) asks for nothing,
  // and the card is read again for the account active now.
  test("a card read for A, with B active by Pay: nothing asked for B, the card read again for B, and B's own Pay goes through", async () => {
    const ctx = await loadDappX402();
    const A = { index: 0, address: '0x' + 'a1'.repeat(20) };
    const B = { index: 1, address: '0x' + 'b1'.repeat(20) };
    let active = A;
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => ({ ...detailsFor(input), account: active }));
    const asked = [];
    ctx.wallet.confirmSigning = jest.fn(async (kind, _index, _payload, options) => {
      if (options?.expectAccount?.index !== active.index) {
        return { success: false, code: 'ACCOUNT_CHANGED', error: 'The active account changed.' };
      }
      asked.push(active.index);
      return { success: true, token: 'x402-token-1', expiresAt: 1 };
    });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    // Another window selects B.
    active = B;
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(asked).toEqual([]);
    expect(ctx.electronAPI.x402Approve).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(2);
    expect(ctx.elements['x402-approval-error'].textContent).toMatch(/active account changed/);
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    await ctx.elements['x402-approval-approve'].fire('click');
    await settleAll();
    expect(ctx.wallet.confirmSigning).toHaveBeenLastCalledWith('x402-payment', null, expect.any(Object), expect.objectContaining({ expectAccount: B }));
    expect(asked).toEqual([B.index]);
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledTimes(1);
  });

  test("balances read for another account than the card's are not applied to it", async () => {
    const ctx = await loadDappX402();
    const A = { index: 0, address: '0x' + 'a1'.repeat(20) };
    ctx.electronAPI.x402GetDetails = jest.fn(async (input) => ({ ...detailsFor(input), account: A }));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-a', url: 'https://pay.example/det-a', resourceType: 'image' });
    await settleAll();
    const before = ctx.elements['x402-approval-approve'].disabled;
    ctx.balancesUpdatedHandlers[0]({ webContentsId: 7, address: '0x' + 'b1'.repeat(20), balances: {} });
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(before);
    expect(ctx.elements['x402-approval-insufficient'].classList.contains('hidden')).toBe(true);
    // A's own empty balances do apply.
    ctx.balancesUpdatedHandlers[0]({ webContentsId: 7, address: A.address.toUpperCase().replace('0X', '0x'), balances: {} });
    expect(ctx.elements['x402-approval-insufficient'].classList.contains('hidden')).toBe(false);
  });

  // Codex on freedom-browser #1663 (A4): a card read with 18 decimals, the
  // list then adopted with 6: the card is read again and its allowance
  // typed afresh, so no cap of 10¹⁹ units goes to the approval for "10".
  test('a new token snapshot reads an open card again and clears its allowance', async () => {
    const ctx = await loadDappX402();
    const listeners = {};
    for (const [event, handler] of window.addEventListener.mock.calls) listeners[event] = handler;
    expect(typeof listeners['tokens:changed']).toBe('function');
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    ctx.elements['x402-approval-grant-toggle'].checked = true;
    ctx.elements['x402-approval-grant-cap-input'].value = '10';
    const reads = ctx.electronAPI.x402GetDetails.mock.calls.length;
    listeners['tokens:changed']({ detail: { version: 9 } });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(reads + 1);
    expect(ctx.elements['x402-approval-grant-toggle'].checked).toBe(false);
    expect(ctx.elements['x402-approval-error'].textContent).toContain("token details changed");
  });

  // Codex on freedom-browser #1663, B6: while the card is read again after
  // a token change, Pay is off and a click asks nothing; of two reads, the
  // older one's answer changes nothing; and an older read's delayed failure
  // never releases a signature begun since, nor gives Pay back under it.
  test('a reread after a token change: Pay off until it answers, older answers and failures change nothing', async () => {
    const ctx = await loadDappX402();
    const listeners = {};
    for (const [event, handler] of window.addEventListener.mock.calls) listeners[event] = handler;
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    const pay = ctx.elements['x402-approval-approve'];
    expect(pay.disabled).toBe(false);
    // Two reads out at once, answered in reverse: each held until released.
    const replies = [];
    ctx.electronAPI.x402GetDetails.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          replies.push({ resolve, reject });
        })
    );
    listeners['tokens:changed']({ detail: { version: 9 } });
    await flushMicrotasks();
    expect(pay.disabled).toBe(true);
    // A click while it reads asks nothing.
    await pay.fire('click');
    await flushMicrotasks();
    expect(ctx.wallet.confirmSigning).not.toHaveBeenCalled();
    listeners['tokens:changed']({ detail: { version: 10 } });
    await flushMicrotasks();
    expect(replies).toHaveLength(2);
    // The newer read answers first: drawn, Pay back.
    const six = createAccept();
    replies[1].resolve({ success: true, detectionId: 'event-det', url: 'https://pay.example/article', accepts: [six], initialSelectionIndex: 0 });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(pay.disabled).toBe(false);
    // Pay: a signature under way, its lock held.
    let answerSigning;
    ctx.wallet.confirmSigning.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerSigning = resolve;
        })
    );
    const paying = pay.fire('click');
    await flushMicrotasks();
    const flight = await import('./signature-flight.js');
    expect(flight.isSignatureInFlight()).toBe(true);
    expect(pay.disabled).toBe(true);
    // The older read fails late: nothing of it shows, the lock holds, and
    // Pay stays off under the signature.
    replies[0].resolve({ success: false, error: 'gone' });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(flight.isSignatureInFlight()).toBe(true);
    expect(pay.disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].textContent).not.toContain("couldn't be read again");
    answerSigning({ success: true, token: 'x402-token-1', expiresAt: 1 });
    await paying;
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledTimes(1);
  });

  // Codex on freedom-browser #1663, C3: Pay stays off until a reread's
  // unlock check is done, and an older read's unlock state, answering last,
  // never overrides the newer read's: unlocked then, locked now, the card
  // stays locked.
  test("a reread keeps Pay off through its unlock check; an older read's unlocked state changes nothing", async () => {
    const ctx = await loadDappX402();
    const listeners = {};
    for (const [event, handler] of window.addEventListener.mock.calls) listeners[event] = handler;
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    const pay = ctx.elements['x402-approval-approve'];
    const unlock = ctx.elements['x402-approval-unlock'];
    expect(pay.disabled).toBe(false);
    const details = [];
    ctx.electronAPI.x402GetDetails.mockImplementation(() => new Promise((resolve) => details.push(resolve)));
    const statuses = [];
    window.identity.getStatus.mockImplementation(() => new Promise((resolve) => statuses.push(resolve)));
    const answer = { success: true, detectionId: 'event-det', url: 'https://pay.example/article', accepts: [createAccept()], initialSelectionIndex: 0 };
    // The first read answers, and waits on its unlock check: Pay stays off.
    listeners['tokens:changed']({ detail: { version: 9 } });
    await flushMicrotasks();
    details[0](answer);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(statuses).toHaveLength(1);
    expect(pay.disabled).toBe(true);
    // A second read, whose unlock check finds the vault locked.
    listeners['tokens:changed']({ detail: { version: 10 } });
    await flushMicrotasks();
    details[1](answer);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(statuses).toHaveLength(2);
    statuses[1]({ isUnlocked: false });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(unlock.classList.contains('hidden')).toBe(false);
    expect(pay.disabled).toBe(true);
    // The first read's check answers last, unlocked: nothing of it applies.
    statuses[0]({ isUnlocked: true });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(unlock.classList.contains('hidden')).toBe(false);
    expect(pay.disabled).toBe(true);
  });

  // Codex on freedom-browser #1663, D2: the card's first unlock check and a
  // reread's share one generation. The first check answering after a token
  // reread's check is written over nothing, whichever it says: locked then
  // unlocked (Pay would come back over a locked vault), or the reverse
  // (Pay would go under an unlocked one).
  test.each([
    ['locked', 'unlocked'],
    ['unlocked', 'locked'],
  ])("a reread's unlock check (%s) stands over the card's first one answering after it (%s)", async (reread, first) => {
    const ctx = await loadDappX402();
    const listeners = {};
    for (const [event, handler] of window.addEventListener.mock.calls) listeners[event] = handler;
    const statuses = [];
    window.identity.getStatus.mockImplementation(() => new Promise((resolve) => statuses.push(resolve)));
    const showing = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    await flushMicrotasks();
    // The card's first unlock check is out.
    expect(statuses).toHaveLength(1);
    listeners['tokens:changed']({ detail: { version: 9 } });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(statuses).toHaveLength(2);
    const pay = ctx.elements['x402-approval-approve'];
    const unlock = ctx.elements['x402-approval-unlock'];
    statuses[1]({ isUnlocked: reread === 'unlocked' });
    await flushMicrotasks();
    await flushMicrotasks();
    const shown = () => ({ locked: !unlock.classList.contains('hidden'), pay: !pay.disabled });
    const after = reread === 'locked' ? { locked: true, pay: false } : { locked: false, pay: true };
    expect(shown()).toEqual(after);
    // The first check answers last: nothing of it is written.
    statuses[0]({ isUnlocked: first === 'unlocked' });
    await showing;
    await flushMicrotasks();
    expect(shown()).toEqual(after);
  });

  // Codex on freedom-browser #1663, E2: a token reread overtakes the card's
  // first unlock check, and its details read fails. Pay stays off, through
  // repaints, until a fresh status check answers; the first check's answer
  // is written over nothing. Pay then follows the fresh check.
  test.each([
    ['unlocked', { locked: false, pay: true }],
    ['locked', { locked: true, pay: false }],
  ])('a failed reread reads the vault afresh, Pay off until it answers (%s)', async (fresh, after) => {
    const ctx = await loadDappX402();
    const listeners = {};
    for (const [event, handler] of window.addEventListener.mock.calls) listeners[event] = handler;
    const statuses = [];
    window.identity.getStatus.mockImplementation(() => new Promise((resolve) => statuses.push(resolve)));
    const showing = ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(statuses).toHaveLength(1);
    ctx.electronAPI.x402GetDetails.mockResolvedValueOnce({ success: false, error: 'gone' });
    listeners['tokens:changed']({ detail: { version: 9 } });
    await flushMicrotasks();
    await flushMicrotasks();
    const pay = ctx.elements['x402-approval-approve'];
    const unlock = ctx.elements['x402-approval-unlock'];
    expect(ctx.elements['x402-approval-error'].textContent).toContain("couldn't be read again");
    // A fresh status check is out, and Pay is off, a repaint included.
    expect(statuses).toHaveLength(2);
    expect(pay.disabled).toBe(true);
    await ctx.elements['x402-approval-grant-toggle'].fire('change');
    expect(pay.disabled).toBe(true);
    // The first check answers "locked": overtaken, nothing of it written.
    statuses[0]({ isUnlocked: false });
    await showing;
    await flushMicrotasks();
    expect(pay.disabled).toBe(true);
    expect(unlock.classList.contains('hidden')).toBe(true);
    // The fresh one decides.
    statuses[1]({ isUnlocked: fresh === 'unlocked' });
    await flushMicrotasks();
    await flushMicrotasks();
    expect({ locked: !unlock.classList.contains('hidden'), pay: !pay.disabled }).toEqual(after);
    // The failure is still said: an unlocked answer's repaint doesn't clear
    // it (F1).
    expect(ctx.elements['x402-approval-error'].textContent).toContain("couldn't be read again");
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(false);
  });

  test("main's refusal of a changed token reads the card again, with nothing asked", async () => {
    const ctx = await loadDappX402();
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    ctx.wallet.confirmSigning.mockResolvedValueOnce({ success: false, code: 'ASSET_CHANGED', error: 'changed' });
    const reads = ctx.electronAPI.x402GetDetails.mock.calls.length;
    await ctx.elements['x402-approval-approve'].fire('click');
    await flushMicrotasks();
    expect(ctx.electronAPI.x402Approve).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledTimes(reads + 1);
    // The asset the card computed with went along.
    expect(ctx.wallet.confirmSigning.mock.calls[0][3]).toMatchObject({ asset: { decimals: 6 } });
  });

  test('renders an approval card from the approval-needed event and submits the selected grant', async () => {
    const ctx = await loadDappX402();

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();

    expect(ctx.electronAPI.x402GetDetails).toHaveBeenCalledWith({
      webContentsId: 7,
      detectionId: 'event-det',
    });
    expect(ctx.hideAllSubscreens).toHaveBeenCalled();
    expect(ctx.openSidebarPanel).toHaveBeenCalled();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.identityView.classList.contains('hidden')).toBe(true);
    expect(ctx.elements['x402-approval-site'].textContent).toBe('https://pay.example');
    expect(ctx.elements['x402-approval-url'].textContent).toBe('https://pay.example/article');
    expect(ctx.elements['x402-approval-amount'].textContent).toBe('2.5 USDC');
    // #1585: the chain's name, not the raw network id.
    expect(ctx.elements['x402-approval-network'].textContent).toBe('Base');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);

    ctx.elements['x402-approval-grant-toggle'].checked = true;
    ctx.elements['x402-approval-grant-cap-input'].value = '10';
    ctx.elements['x402-approval-grant-window-select'].value = String(30 * 24 * 60 * 60);

    await ctx.elements['x402-approval-approve'].fire('click');

    // Pay mints a token for the payment as shown, grant included…
    expect(ctx.wallet.confirmSigning).toHaveBeenCalledWith('x402-payment', null, {
      webContentsId: 7,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      acceptIndex: 0,
      accept: createAccept().accept,
      grant: {
        capAmount: '10000000',
        windowSeconds: 30 * 24 * 60 * 60,
      },
    }, expect.objectContaining({ expectAccount: null }));
    // …and hands it to the approval.
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith({
      webContentsId: 7,
      detectionId: 'det-1',
      selectedAcceptIndex: 0,
      grant: {
        capAmount: '10000000',
        windowSeconds: 30 * 24 * 60 * 60,
      },
      confirmation: 'x402-token-1',
    });
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toBe('Pay');
  });

  // #1589. In the browser, clicking Pay first blurs the cap field, which
  // fires `change`; the tests fire it too so a listener that rewrites the
  // field on the way to Pay is exercised.
  describe('spend cap', () => {
    const cheapDetails = {
      success: true,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      accepts: [
        createAccept({
          accept: {
            amount: '10000',
            asset: '0xUSDC',
            network: 'eip155:8453',
            payTo: '0x1111111111111111111111111111111111111111',
          },
          tuple: { amount: '10000', chainId: 8453 },
        }),
      ],
      initialSelectionIndex: 0,
    };

    async function openCard() {
      const ctx = await loadDappX402({ details: cheapDetails });
      await ctx.approvalNeededHandlers[0]({
        webContentsId: 7,
        detectionId: 'event-det',
        url: 'https://pay.example/article',
        resourceType: 'mainFrame',
      });
      await flushMicrotasks();
      return ctx;
    }

    async function typeCap(ctx, value) {
      ctx.elements['x402-approval-grant-cap-input'].value = value;
      await ctx.elements['x402-approval-grant-cap-input'].fire('input');
    }

    async function tickAutoPay(ctx) {
      ctx.elements['x402-approval-grant-toggle'].checked = true;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
    }

    test('unticked, the error a tick would show is held in place invisibly (#1624)', async () => {
      const ctx = await openCard();
      const errorEl = ctx.elements['x402-approval-grant-cap-error'];
      const reserveEl = ctx.elements['x402-approval-grant-cap-error-reserve'];
      await typeCap(ctx, '0.005');
      expect(errorEl.classList.contains('hidden')).toBe(true);
      expect(reserveEl.classList.contains('hidden')).toBe(false);
      expect(reserveEl.textContent).toMatch(/cover this payment/);

      await tickAutoPay(ctx);
      expect(errorEl.classList.contains('hidden')).toBe(false);
      expect(errorEl.textContent).toMatch(/cover this payment/);
      expect(reserveEl.classList.contains('hidden')).toBe(true);

      await typeCap(ctx, '0.02');
      expect(errorEl.classList.contains('hidden')).toBe(true);
      expect(reserveEl.classList.contains('hidden')).toBe(true);
    });

    test('a cap below one token is stored exactly as typed', async () => {
      const ctx = await openCard();
      await tickAutoPay(ctx);
      await typeCap(ctx, '0.02');

      expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
      expect(ctx.elements['x402-approval-grant-cap-error'].classList.contains('hidden')).toBe(true);

      await ctx.elements['x402-approval-grant-cap-input'].fire('change');
      expect(ctx.elements['x402-approval-grant-cap-input'].value).toBe('0.02');
      await ctx.elements['x402-approval-approve'].fire('click');

      expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith({
        webContentsId: 7,
        detectionId: 'det-1',
        selectedAcceptIndex: 0,
        grant: { capAmount: '20000', windowSeconds: 30 * 24 * 60 * 60 },
        confirmation: 'x402-token-1',
      });
    });

    test.each([
      ['0', /more than 0/],
      ['', /Enter a spend cap/],
      ['abc', /at most 6 decimals/],
      ['0.0000001', /at most 6 decimals/],
      ['1e3', /at most 6 decimals/],
      ['-1', /at most 6 decimals/],
      ['0.005', /cover this payment \(0\.01 USDC\)/],
    ])('an invalid cap %p keeps Pay disabled with a visible message', async (typed, message) => {
      const ctx = await openCard();
      await tickAutoPay(ctx);
      await typeCap(ctx, typed);
      await ctx.elements['x402-approval-grant-cap-input'].fire('change');

      const errorEl = ctx.elements['x402-approval-grant-cap-error'];
      expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
      expect(errorEl.classList.contains('hidden')).toBe(false);
      expect(errorEl.textContent).toMatch(message);
      expect(ctx.elements['x402-approval-grant-cap-input'].value).toBe(typed);

      // A click that reaches the handler anyway is refused too.
      await ctx.elements['x402-approval-approve'].fire('click');
      expect(ctx.electronAPI.x402Approve).not.toHaveBeenCalled();

      // Fixing the value re-enables Pay and clears the message.
      await typeCap(ctx, '0.5');
      expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
      expect(errorEl.classList.contains('hidden')).toBe(true);
    });

    test('the card names the chain instead of its CAIP-2 id (#1585)', async () => {
      const ctx = await openCard();
      expect(ctx.elements['x402-approval-network'].textContent).toBe('Base');
    });

    test('the cap only gates Pay while auto-pay is ticked', async () => {
      const ctx = await openCard();
      await typeCap(ctx, 'abc');
      expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);

      await tickAutoPay(ctx);
      expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);

      ctx.elements['x402-approval-grant-toggle'].checked = false;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
      expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);

      await ctx.elements['x402-approval-approve'].fire('click');
      expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith(
        expect.objectContaining({ grant: undefined })
      );
    });

    test('a failed payment does not re-enable Pay over an invalid cap', async () => {
      const ctx = await loadDappX402({
        details: cheapDetails,
        approveResult: { success: true, pending: true },
      });
      await ctx.approvalNeededHandlers[0]({
        webContentsId: 7,
        detectionId: 'event-det',
        url: 'https://pay.example/article',
        resourceType: 'image',
      });
      await flushMicrotasks();
      await tickAutoPay(ctx);
      await typeCap(ctx, '1');
      await ctx.elements['x402-approval-approve'].fire('click');

      ctx.elements['x402-approval-grant-cap-input'].value = '0';
      ctx.approvalResultHandlers[0]({ detectionId: 'det-1', success: false, error: 'Payment failed.' });

      expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
      expect(ctx.elements['x402-approval-grant-cap-error'].textContent).toMatch(/more than 0/);
    });
  });

  // #1609: the over-allowance text says what Pay does, for the box as it is.
  // Unticked, Pay sends no grant and the stored allowance is untouched (the
  // charge does not fit, so nothing is counted against it); ticked, the
  // grant replaces it and the charge is counted against the new one.
  describe('over the remaining allowance', () => {
    const overCapDetails = {
      success: true,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      accepts: [
        createAccept({
          autoPay: { kind: 'over-cap', remaining: '1000000', capAmount: '2000000', expiresAt: 1_900_000_000 },
        }),
      ],
      initialSelectionIndex: 0,
    };

    async function openCard(details = overCapDetails) {
      const ctx = await loadDappX402({ details });
      await ctx.approvalNeededHandlers[0]({
        webContentsId: 7,
        detectionId: 'event-det',
        url: 'https://pay.example/article',
        resourceType: 'mainFrame',
      });
      await flushMicrotasks();
      return ctx;
    }

    const warning = (ctx) => ({
      shown: !ctx.elements['x402-approval-warning'].classList.contains('hidden'),
      text: ctx.elements['x402-approval-warning-text'].textContent,
    });

    test('with Auto-pay unticked, says the allowance stays as it is', async () => {
      const ctx = await openCard();
      expect(warning(ctx)).toEqual({
        shown: true,
        text: 'This charge is more than your remaining allowance for this site. Paying covers this charge only; your allowance stays as it is.',
      });
      expect(warning(ctx).text).not.toMatch(/reset|30 days/);

      await ctx.elements['x402-approval-approve'].fire('click');
      expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith(expect.objectContaining({ grant: undefined }));
    });

    test('ticking Auto-pay rewords it to the new allowance, and unticking back', async () => {
      const ctx = await openCard();
      ctx.elements['x402-approval-grant-toggle'].checked = true;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
      expect(warning(ctx)).toEqual({
        shown: true,
        text: 'This charge is more than your remaining allowance for this site. Paying replaces that allowance with the spend cap below, starting now, and counts this charge against it.',
      });

      ctx.elements['x402-approval-grant-toggle'].checked = false;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
      expect(warning(ctx).text).toMatch(/covers this charge only/);
    });

    // The real layout is pinned in x402-spend-cap.spec.js; here, that the
    // invisible twin always holds the wording not shown (#1624).
    test('keeps the other wording laid out under the one shown', async () => {
      const ctx = await openCard();
      const reserve = () => ctx.elements['x402-approval-warning-reserve'].textContent;
      expect(reserve()).toMatch(/replaces that allowance/);
      ctx.elements['x402-approval-grant-toggle'].checked = true;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
      expect(reserve()).toMatch(/covers this charge only/);
      ctx.elements['x402-approval-grant-toggle'].checked = false;
      await ctx.elements['x402-approval-grant-toggle'].fire('change');
      expect(reserve()).toMatch(/replaces that allowance/);
    });

    test('no warning when the charge fits, or there is no allowance', async () => {
      for (const autoPay of [{ kind: 'cover' }, { kind: 'none' }]) {
        const ctx = await openCard({ ...overCapDetails, accepts: [createAccept({ autoPay })] });
        expect(warning(ctx).shown).toBe(false);
        ctx.elements['x402-approval-grant-toggle'].checked = true;
        await ctx.elements['x402-approval-grant-toggle'].fire('change');
        expect(warning(ctx).shown).toBe(false);
      }
    });
  });

  test('keeps subresource approvals open while signing and restores the card on async failure', async () => {
    const ctx = await loadDappX402({
      approveResult: { success: true, pending: true },
    });

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'image',
    });

    // Shown once its unlock check is written: Pay comes with it (E2).
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');

    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    expect(ctx.wallet.confirmSigning).toHaveBeenCalledWith(
      'x402-payment',
      null,
      expect.objectContaining({ detectionId: 'det-1', acceptIndex: 0, grant: null }),
      expect.objectContaining({ expectAccount: null })
    );
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith({
      webContentsId: 7,
      detectionId: 'det-1',
      grant: undefined,
      selectedAcceptIndex: 0,
      confirmation: 'x402-token-1',
    });

    ctx.approvalResultHandlers[0]({
      detectionId: 'det-1',
      success: false,
      error: 'Payment settlement failed.',
    });

    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toBe('Pay');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(ctx.elements['x402-approval-reject'].disabled).toBe(false);
    expect(ctx.elements['x402-approval-error'].textContent).toBe('Payment settlement failed.');
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(false);
  });

  // The card's own screen hider force-cancels the payment (x402:reject /
  // x402:cancel + card teardown). Firing it mid-signature would cancel the
  // detection in main while the device is still showing the payment the
  // user is confirming — so it must exempt an in-flight signature. The
  // global lock (signature-flight.js) stops hideAllSubscreens() from
  // reaching the hider at all; this covers a direct hider call.
  test('Pay confirms the entry the chooser has selected', async () => {
    const dai = createAccept({
      accept: {
        amount: '3000000000000000000',
        asset: '0xDAI',
        network: 'base',
        payTo: '0x1111111111111111111111111111111111111111',
      },
      balanceKey: '8453:0xDAI',
      asset: { symbol: 'DAI', decimals: 18 },
    });
    const ctx = await loadDappX402({
      details: {
        success: true,
        detectionId: 'det-1',
        url: 'https://pay.example/article',
        accepts: [createAccept(), dai],
        initialSelectionIndex: 0,
      },
    });
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();

    const radio = new FakeInputElement();
    radio.name = 'x402-chooser';
    radio.value = '1';
    await ctx.elements['x402-approval-chooser-options'].fire('change', { target: radio });
    await ctx.elements['x402-approval-approve'].fire('click');

    expect(ctx.wallet.confirmSigning).toHaveBeenCalledWith(
      'x402-payment',
      null,
      expect.objectContaining({ acceptIndex: 1, accept: dai.accept }),
      expect.objectContaining({ expectAccount: null })
    );
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith(
      expect.objectContaining({ selectedAcceptIndex: 1, confirmation: 'x402-token-1' })
    );
  });

  test('a refused confirmation approves nothing and gives the card back', async () => {
    const ctx = await loadDappX402({
      confirmResult: { success: false, error: 'Invalid detection id' },
    });
    const flight = await import('./signature-flight.js');
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();

    await ctx.elements['x402-approval-approve'].fire('click');

    expect(ctx.electronAPI.x402Approve).not.toHaveBeenCalled();
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toBe('Pay');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  test('a screen hider fired mid-payment leaves the card and the detection alone', async () => {
    const ctx = await loadDappX402({ approveResult: { success: true, pending: true } });
    // After loadDappX402's resetModules, so this is the same lock instance
    // the module under test holds.
    const flight = await import('./signature-flight.js');

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'image',
    });
    // Shown once its unlock check is written: Pay comes with it (E2).
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    // The payment owns the sidebar for the whole flight.
    expect(flight.isSignatureInFlight()).toBe(true);

    ctx.screenHiders.forEach((hide) => hide());

    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    expect(ctx.elements['x402-approval-reject'].disabled).toBe(true);
    expect(ctx.elements['x402-approval-back'].disabled).toBe(true);

    // Settling the payment releases the sidebar for the next surface.
    ctx.approvalResultHandlers[0]({ detectionId: 'det-1', success: true });
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  // The paying tab is chrome the lock deliberately doesn't cover, so it
  // can be closed while the device prompt is up. Main then reports the
  // request as cancelled — the card must tear itself down and hand the
  // sidebar back, otherwise the lock is held for the rest of the session
  // and every other surface (dApp requests, send, unlock) stays refused.
  test('a cancelled result tears the card down and releases the sidebar', async () => {
    const ctx = await loadDappX402({ approveResult: { success: true, pending: true } });
    const flight = await import('./signature-flight.js');
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'image',
    });
    // Shown once its unlock check is written: Pay comes with it (E2).
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(flight.isSignatureInFlight()).toBe(true);

    ctx.approvalResultHandlers[0]({
      detectionId: 'det-1',
      success: false,
      cancelled: true,
      error: 'The tab that requested this payment was closed.',
    });

    expect(flight.isSignatureInFlight()).toBe(false);
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toBe('Pay');
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    // No teardown IPC: the detection died with the tab, and x402:reject
    // would be aimed at a dead id.
    expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('The tab that requested this payment was closed.')
    );
  });

  // Codex's tenth review of #1599: a held request whose wait ran out in main
  // has ended; neither its error nor a repaint after it gives Pay back.
  test('a held request whose wait ran out: the card says so, no repaint gives it Pay, and Reject closes it', async () => {
    const ctx = await loadDappX402();
    const A = { index: 0, address: '0x' + 'a1'.repeat(20) };
    ctx.electronAPI.x402GetDetails = jest.fn(async () => ({
      success: true,
      detectionId: 'det-1',
      url: 'https://pay.example/article',
      accepts: [createAccept()],
      initialSelectionIndex: 0,
      account: A,
    }));
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'det-1', url: 'https://pay.example/article', resourceType: 'image' });
    await settleAll();
    const pay = ctx.elements['x402-approval-approve'];
    expect(pay.disabled).toBe(false);

    ctx.approvalResultHandlers[0]({
      detectionId: 'det-1',
      success: false,
      error: 'Approval expired. Reload the resource to retry.',
      code: 'X402_EXPIRED',
    });
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(pay.disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].textContent).toBe('Approval expired. Reload the resource to retry.');
    expect(ctx.elements['x402-approval-reject'].disabled).toBe(false);

    // Its payer's balance moves: the card repaints, Pay still off.
    ctx.balancesUpdatedHandlers[0]({ webContentsId: 7, address: A.address, balances: { '8453:0xUSDC': { raw: '9000000' } } });
    expect(pay.disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].textContent).toBe('Approval expired. Reload the resource to retry.');
    await pay.fire('click');
    expect(ctx.wallet.confirmSigning).not.toHaveBeenCalled();

    // The grant editor's events, each with a valid cap: Auto-pay ticked,
    // then the cap edited. Neither gives Pay back (Codex on #1648).
    const toggle = ctx.elements['x402-approval-grant-toggle'];
    const cap = ctx.elements['x402-approval-grant-cap-input'];
    toggle.checked = true;
    await toggle.fire('change');
    expect(pay.disabled).toBe(true);
    cap.value = '25';
    await cap.fire('input');
    expect(pay.disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].textContent).toBe('Approval expired. Reload the resource to retry.');
    await pay.fire('click');
    expect(ctx.wallet.confirmSigning).not.toHaveBeenCalled();

    await ctx.elements['x402-approval-reject'].fire('click');
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
  });

  // A cancelled event for some other tab's card must not touch this one.
  test('a cancelled result for a different detection is ignored', async () => {
    const ctx = await loadDappX402({ approveResult: { success: true, pending: true } });
    const flight = await import('./signature-flight.js');

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'image',
    });
    // Shown once its unlock check is written: Pay comes with it (E2).
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');

    ctx.approvalResultHandlers[0]({ detectionId: 'other-det', success: false, cancelled: true });

    expect(flight.isSignatureInFlight()).toBe(true);
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);

    // Clean up the lock so it can't bleed into another test.
    ctx.approvalResultHandlers[0]({ detectionId: 'det-1', success: true });
  });

  // The chooser radios stay live DOM while the authorization sits on the
  // device. Flipping one re-rendered the card, which re-derived Pay as
  // enabled — a second click then started a second, concurrent device
  // signature for a different accept, and whichever settled first
  // released the lock the other one was still holding.
  test('a chooser flip mid-signature cannot re-arm Pay or start a second signature', async () => {
    let releaseApprove;
    const approveGate = new Promise((resolve) => {
      releaseApprove = resolve;
    });
    const ctx = await loadDappX402({
      details: {
        success: true,
        detectionId: 'det-1',
        url: 'https://pay.example/article',
        accepts: [
          createAccept(),
          createAccept({
            balanceKey: '8453:0xDAI',
            asset: { symbol: 'DAI', decimals: 18 },
          }),
        ],
        initialSelectionIndex: 0,
      },
    });
    const flight = await import('./signature-flight.js');
    ctx.electronAPI.x402Approve.mockReturnValue(approveGate);

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();
    expect(ctx.elements['x402-approval-chooser'].classList.contains('hidden')).toBe(false);

    const paying = ctx.elements['x402-approval-approve'].fire('click');
    await flushMicrotasks();
    expect(flight.isSignatureInFlight()).toBe(true);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);

    const radio = new FakeInputElement();
    radio.name = 'x402-chooser';
    radio.value = '1';
    await ctx.elements['x402-approval-chooser-options'].fire('change', { target: radio });

    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    expect(ctx.elements['x402-approval-reject'].disabled).toBe(true);
    expect(ctx.elements['x402-approval-back'].disabled).toBe(true);
    // The rows are repainted from the pinned selection, so the radio can't
    // show an accept the device isn't holding.
    const rows = ctx.elements['x402-approval-chooser-options'].children;
    expect(rows).toHaveLength(2);
    expect(rows[0].innerHTML).toMatch(/value="0" checked/);
    expect(rows[1].innerHTML).not.toMatch(/checked/);

    // Even a click that gets through anyway (the button is shared DOM)
    // must not reach the device a second time.
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledTimes(1);
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith(
      expect.objectContaining({ selectedAcceptIndex: 0 })
    );

    releaseApprove({ success: true });
    await paying;
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  // The paying tab can die mid-signature, which tears the card down and
  // frees the sidebar for the next 402 — but the first card's approve()
  // is still parked on the device. Its continuation must settle only
  // itself, never the card that took the sidebar over.
  test('a stale approve failure cannot release or repaint the card that replaced it', async () => {
    const ctx = await loadDappX402();
    const flight = await import('./signature-flight.js');
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    let failFirstApprove;
    ctx.electronAPI.x402Approve.mockImplementationOnce(
      () => new Promise((_, reject) => { failFirstApprove = reject; })
    );

    // Card A pays; the device prompt is live.
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/a',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();
    const payingA = ctx.elements['x402-approval-approve'].fire('click');
    await flushMicrotasks();
    expect(flight.isSignatureInFlight()).toBe(true);

    // Its tab dies: main reports the request as cancelled, the card goes.
    ctx.approvalResultHandlers[0]({
      detectionId: 'det-1',
      success: false,
      cancelled: true,
      error: 'The tab that requested this payment was closed.',
    });
    expect(flight.isSignatureInFlight()).toBe(false);

    // Card B takes the sidebar and starts its own device confirmation.
    ctx.electronAPI.x402GetDetails.mockResolvedValue({
      success: true,
      detectionId: 'det-2',
      url: 'https://pay.example/b',
      accepts: [createAccept()],
      initialSelectionIndex: 0,
    });
    ctx.electronAPI.x402Approve.mockResolvedValue({ success: true, pending: true });
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 9,
      detectionId: 'det-2',
      url: 'https://pay.example/b',
      resourceType: 'image',
    });
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');
    expect(flight.isSignatureInFlight()).toBe(true);

    // The user finally clears card A's prompt on the device.
    failFirstApprove(new Error('Request rejected on the Ledger device.'));
    await payingA;
    await flushMicrotasks();

    expect(flight.isSignatureInFlight()).toBe(true);
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(true);

    // Card B settles normally afterwards.
    ctx.approvalResultHandlers[0]({ detectionId: 'det-2', success: true });
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  // Same staleness, opposite outcome: card A's payment succeeds after its
  // card is gone. Closing the screen here would hide card B while its own
  // signature is still live in main.
  test('a stale approve success cannot tear down the card that replaced it', async () => {
    const ctx = await loadDappX402();
    const flight = await import('./signature-flight.js');
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    let settleFirstApprove;
    ctx.electronAPI.x402Approve.mockImplementationOnce(
      () => new Promise((resolve) => { settleFirstApprove = resolve; })
    );

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/a',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();
    const payingA = ctx.elements['x402-approval-approve'].fire('click');
    await flushMicrotasks();

    ctx.approvalResultHandlers[0]({ detectionId: 'det-1', success: false, cancelled: true });

    ctx.electronAPI.x402GetDetails.mockResolvedValue({
      success: true,
      detectionId: 'det-2',
      url: 'https://pay.example/b',
      accepts: [createAccept()],
      initialSelectionIndex: 0,
    });
    ctx.electronAPI.x402Approve.mockResolvedValue({ success: true, pending: true });
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 9,
      detectionId: 'det-2',
      url: 'https://pay.example/b',
      resourceType: 'image',
    });
    await flushMicrotasks();
    await ctx.elements['x402-approval-approve'].fire('click');

    settleFirstApprove({ success: true });
    await payingA;
    await flushMicrotasks();

    expect(flight.isSignatureInFlight()).toBe(true);
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);

    ctx.approvalResultHandlers[0]({ detectionId: 'det-2', success: true });
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  // Once idle again the hider takes the card down as displaced (#1599):
  // answered on its own detection, never by the tab. A subresource's 402 is
  // refused by its detection id; a page's own 402 stays with main, with no
  // cancel and no Back, since a newer detection on that tab may be up.
  test.each([
    ['a subresource', 'image', (ctx) => {
      expect(ctx.electronAPI.x402Reject).toHaveBeenCalledWith({ detectionId: 'det-1' });
    }],
    ['a page', 'mainFrame', (ctx) => {
      expect(ctx.electronAPI.x402Reject).not.toHaveBeenCalled();
    }],
  ])("a screen hider fired on %s's unsigned card answers it on its own detection, never by the tab", async (_label, resourceType, answered) => {
    const ctx = await loadDappX402();

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType,
    });
    await flushMicrotasks();

    ctx.screenHiders.forEach((hide) => hide());
    await flushMicrotasks();

    expect(ctx.electronAPI.x402Cancel).not.toHaveBeenCalled();
    answered(ctx);
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
  });

  // A mainFrame Cancel's Back is main's, run in the same step as its last
  // check (#1599), and marked as a history traversal here before main is
  // asked: the gateway offer (#70) reads the traversal count to keep a
  // gateway page reached by Back where it is.
  const fakeWebview = (webContentsId, { canGoBack = true, url = 'https://pay.example/article' } = {}) => ({
    getWebContentsId: () => webContentsId,
    canGoBack: jest.fn(() => canGoBack),
    goBack: jest.fn(),
    url,
    getURL: jest.fn(function () {
      return this.url;
    }),
  });

  const cancelMainFrameCard = async (ctx) => {
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();
    await ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
  };

  test("Cancel on a mainFrame card marks the paying guest's traversal, then has main run the Back", async () => {
    const other = fakeWebview(3);
    const paying = fakeWebview(7);
    const unattached = {
      getWebContentsId: () => {
        throw new Error('not attached');
      },
    };
    const ctx = await loadDappX402({ webviews: [unattached, other, paying] });
    const traversal = await import('../history-traversal.js');
    let markedWhenAsked = null;
    ctx.electronAPI.x402Cancel.mockImplementation(async () => {
      markedWhenAsked = traversal.historyTraversalRequestCount(paying);
      return { success: true, current: true };
    });

    await cancelMainFrameCard(ctx);

    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({ webContentsId: 7, detectionId: 'det-1' });
    expect(markedWhenAsked).toBe(1);
    expect(paying.goBack).not.toHaveBeenCalled();
    expect(other.goBack).not.toHaveBeenCalled();
    expect(traversal.historyTraversalRequestCount(other)).toBe(0);
    expect(traversal.consumeHistoryTraversal(paying)).toBe(true);
  });

  test('Cancel leaves the navigation to main when the guest has no history, marking nothing', async () => {
    const paying = fakeWebview(7, { canGoBack: false });
    const ctx = await loadDappX402({ webviews: [paying] });
    const traversal = await import('../history-traversal.js');

    await cancelMainFrameCard(ctx);

    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({ webContentsId: 7, detectionId: 'det-1' });
    expect(paying.goBack).not.toHaveBeenCalled();
    expect(traversal.historyTraversalRequestCount(paying)).toBe(0);
  });

  // Codex's sixth review of #1599, §2: main's check and the Back are one
  // step. A reload of the same URL committing after main answered can't be
  // stepped back from by the renderer acting on that answer.
  test("Reject: main's answer that the tab is still on the page runs no Back here, so a reload landing after it stays", async () => {
    const paying = fakeWebview(7, { canGoBack: true });
    const ctx = await loadDappX402({ webviews: [paying] });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    let answer;
    ctx.electronAPI.x402Cancel.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const rejecting = ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
    // Main checked and answered; the same URL reloads, answering 200.
    answer({ success: true, current: true });
    await rejecting;
    await flushMicrotasks();
    expect(paying.goBack).not.toHaveBeenCalled();
  });

  // Codex's fourth review of #1599, §2: Reject on a visible card A, with B's
  // 402 already on the tab (its details still being read), ends nothing of
  // B: main is asked for A's detection only, and no Back runs.
  test.each([
    ['with history', true],
    ['without history', false],
  ])("Reject on a visible card whose tab has a newer 402 (%s): main is asked for its own detection, and nothing steps back", async (_label, canGoBack) => {
    const paying = fakeWebview(7, { canGoBack });
    const ctx = await loadDappX402({ webviews: [paying] });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    // B's 402 arrives on the tab; main has replaced the tab's record, and
    // B's details are still being read.
    let newerDetails;
    ctx.electronAPI.x402GetDetails = jest.fn(() => new Promise((resolve) => (newerDetails = resolve)));
    void ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'newer', url: 'https://pay.example/newer', resourceType: 'mainFrame' });
    ctx.electronAPI.x402Cancel.mockResolvedValue({ success: false, stale: true });
    await ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith(expect.objectContaining({ webContentsId: 7, detectionId: 'det-1' }));
    expect(paying.goBack).not.toHaveBeenCalled();
    newerDetails({ success: true, detectionId: 'newer', url: 'https://pay.example/newer', accepts: [createAccept()], initialSelectionIndex: 0 });
  });

  test("Reject whose cancel main answers without evidence the tab is still on the card's page (a same-URL reload answered 200): no Back", async () => {
    const paying = fakeWebview(7, { canGoBack: true });
    const ctx = await loadDappX402({ webviews: [paying] });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    ctx.electronAPI.x402Cancel.mockResolvedValueOnce({ success: true, current: false });
    await ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
    expect(paying.goBack).not.toHaveBeenCalled();
  });

  test("Reject while the tab is already on another page than the card's: no Back, and none asked of main", async () => {
    const paying = fakeWebview(7, { canGoBack: true, url: 'https://elsewhere.example/' });
    const ctx = await loadDappX402({ webviews: [paying] });
    const traversal = await import('../history-traversal.js');
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    await ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
    expect(paying.goBack).not.toHaveBeenCalled();
    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({ webContentsId: 7, detectionId: 'det-1', navigate: false });
    expect(traversal.historyTraversalRequestCount(paying)).toBe(0);
  });

  test('Reject whose cancel answers after the page navigated: no Back over the new page', async () => {
    const paying = fakeWebview(7, { canGoBack: true });
    const ctx = await loadDappX402({ webviews: [paying] });
    await ctx.approvalNeededHandlers[0]({ webContentsId: 7, detectionId: 'event-det', url: 'https://pay.example/article', resourceType: 'mainFrame' });
    await flushMicrotasks();
    let answer;
    ctx.electronAPI.x402Cancel.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const rejecting = ctx.elements['x402-approval-reject'].fire('click');
    await flushMicrotasks();
    paying.url = 'https://elsewhere.example/';
    answer({ success: true });
    await rejecting;
    await flushMicrotasks();
    expect(paying.goBack).not.toHaveBeenCalled();
  });
});

// X402-2b: a Ledger or phone account pays through the identity core's device
// path (cored 0.19.0, `x402.authorize { device }`): the core checks the token
// or charges the cap, and the device signs. The card keeps Pay on for one,
// says every payment is confirmed on the device, and mints the payment's
// confirmation as for any account.
describe('dapp-x402 approval card for a device account', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
  });

  const onAccount = (type) => ({
    activeWalletIndex: 3,
    derivedWallets: [{ index: 3, type, address: '0x3333333333333333333333333333333333333333' }],
  });

  async function showCard(ctx) {
    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();
  }

  test.each([
    ['ledger', 'your Ledger'],
    ['remote', 'your phone'],
  ])('%s: Pay is on, the card says each payment is confirmed on the device, and Pay mints its confirmation', async (type, where) => {
    const ctx = await loadDappX402({ walletState: onAccount(type) });
    await showCard(ctx);

    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(true);
    // Auto-pay is offered, and the card says it never skips the device.
    expect(ctx.elements['x402-approval-ledger-note'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-ledger-note'].textContent).toBe(
      `Auto-pay skips this dialog, but every payment still needs a confirmation on ${where}.`
    );
    expect(ctx.elements['x402-approval-grant-row'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-amount'].textContent).toBe('2.5 USDC');

    // No vault unlock is asked for: the device signs.
    expect(global.window.identity.getStatus).not.toHaveBeenCalled();

    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.wallet.confirmSigning).toHaveBeenCalledTimes(1);
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledTimes(1);
  });

  test('a device account short of funds sees the short-of-funds state, with no device-specific refusal', async () => {
    const ctx = await loadDappX402({
      walletState: onAccount('ledger'),
      details: {
        success: true,
        detectionId: 'det-1',
        url: 'https://pay.example/article',
        accepts: [createAccept({ balance: '0', fundable: false })],
        initialSelectionIndex: 0,
      },
    });
    await showCard(ctx);

    expect(ctx.elements['x402-approval-approve'].disabled).toBe(true);
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(true);
  });

  test("an account in the browser's own wallet keeps Pay on and pays", async () => {
    const ctx = await loadDappX402({ walletState: onAccount('mnemonic') });
    await showCard(ctx);

    expect(ctx.elements['x402-approval-approve'].disabled).toBe(false);
    expect(ctx.elements['x402-approval-error'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['x402-approval-grant-row'].classList.contains('hidden')).toBe(false);

    await ctx.elements['x402-approval-approve'].fire('click');
    expect(ctx.wallet.confirmSigning).toHaveBeenCalledTimes(1);
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledTimes(1);
  });
});

describe('disconnectX402', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
  });

  // A key from the permissions list can name an origin in another tab:
  // revoking it must leave the visible origin's auto-pay banner alone.
  test('hides the banner only when the revoked origin is the one it shows', async () => {
    const ctx = await loadDappX402();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue('https://visible.example/page');
    ctx.electronAPI.x402GetAllPermissions.mockResolvedValue({
      success: true,
      permissions: [{
        origin: 'https://visible.example',
        asset: '0xUSDC',
        chainId: 8453,
        capAmount: '10000000',
        spentAmount: '0',
      }],
    });
    const banner = ctx.elements['x402-connection-banner'];

    await ctx.mod.updateX402ConnectionBanner();
    expect(banner.classList.contains('hidden')).toBe(false);

    await ctx.mod.disconnectX402('https://background.example');
    expect(ctx.electronAPI.x402RevokeAllForOrigin).toHaveBeenCalledWith({ origin: 'https://background.example' });
    expect(banner.classList.contains('hidden')).toBe(false);

    await ctx.mod.disconnectX402('https://visible.example');
    expect(banner.classList.contains('hidden')).toBe(true);
  });
});

// payments:tx-recorded, from main's payment history (design 0013, PRF-6(c)):
// an x402 row, or `{ id: null }` (a clear, or writes whose answers a
// restart of the identity core lost, which main re-reads first), refreshes
// the x402 balance; another kind's row doesn't.
describe('dapp-x402 balance refresh on payments:tx-recorded', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
  });

  test.each([
    ['an x402 row', { id: 3, kind: 'x402', status: 'settled', txHash: '0x1' }, 1],
    ['the whole history to read again', { id: null }, 1],
    ['another kind of row', { id: 4, kind: 'wallet-send', status: 'pending', txHash: null }, 0],
    ['no detail', undefined, 0],
  ])('%s', async (_name, detail, refreshes) => {
    const ctx = await loadDappX402();
    const [, handler] = global.window.addEventListener.mock.calls.find(
      ([event]) => event === 'payments:tx-recorded'
    );
    ctx.refreshBalances.mockClear();
    handler({ detail });
    await flushMicrotasks();
    expect(ctx.refreshBalances).toHaveBeenCalledTimes(refreshes);
  });
});

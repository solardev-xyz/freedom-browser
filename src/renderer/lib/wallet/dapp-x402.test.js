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
    x402Cancel: jest.fn().mockResolvedValue({ success: true }),
    x402Reject: jest.fn().mockResolvedValue({ success: true }),
    x402RefreshBalances: jest.fn().mockResolvedValue({ success: true }),
    x402GetAllPermissions: jest.fn().mockResolvedValue({ success: true, permissions: [] }),
    x402RevokeAllForOrigin: jest.fn().mockResolvedValue({ success: true }),
  };

  global.window = {
    electronAPI,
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

  jest.doMock('./wallet-state.js', () => ({
    walletState: {
      identityView,
      registeredChains: { 8453: { name: 'Base' } },
    },
    registerScreenHider: jest.fn((fn) => screenHiders.push(fn)),
    hideAllSubscreens,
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
    document,
    elements: document.elements,
    electronAPI,
    approvalNeededHandlers,
    approvalResultHandlers,
    balancesUpdatedHandlers,
    identityView,
    hideAllSubscreens,
    screenHiders,
    openSidebarPanel,
  };
}

describe('dapp-x402 approval card lifecycle', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.HTMLInputElement = originalHtmlInputElement;
    jest.restoreAllMocks();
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

    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith({
      webContentsId: 7,
      detectionId: 'det-1',
      selectedAcceptIndex: 0,
      grant: {
        capAmount: '10000000',
        windowSeconds: 30 * 24 * 60 * 60,
      },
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

    await ctx.elements['x402-approval-approve'].fire('click');

    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['x402-approval-approve'].textContent).toMatch(/^Signing/);
    expect(ctx.electronAPI.x402Approve).toHaveBeenCalledWith({
      webContentsId: 7,
      detectionId: 'det-1',
      grant: undefined,
      selectedAcceptIndex: 0,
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

  // Once idle again the hider keeps its original meaning: an unanswered
  // card being replaced by another screen is a cancel.
  test('a screen hider fired on an unsigned card still cancels the payment', async () => {
    const ctx = await loadDappX402();

    await ctx.approvalNeededHandlers[0]({
      webContentsId: 7,
      detectionId: 'event-det',
      url: 'https://pay.example/article',
      resourceType: 'mainFrame',
    });
    await flushMicrotasks();

    ctx.screenHiders.forEach((hide) => hide());
    await flushMicrotasks();

    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({ webContentsId: 7 });
    expect(ctx.elements['sidebar-x402-approval'].classList.contains('hidden')).toBe(true);
  });

  // A mainFrame Cancel must step back through goBackInHistory, not a
  // main-process goBack(): the gateway offer (#70) reads the traversal
  // count to keep a gateway page reached by Back where it is.
  const fakeWebview = (webContentsId, { canGoBack = true } = {}) => ({
    getWebContentsId: () => webContentsId,
    canGoBack: jest.fn(() => canGoBack),
    goBack: jest.fn(),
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

  test('Cancel on a mainFrame card goes back through the traversal helper', async () => {
    const other = fakeWebview(3);
    const paying = fakeWebview(7);
    const unattached = {
      getWebContentsId: () => {
        throw new Error('not attached');
      },
    };
    const ctx = await loadDappX402({ webviews: [unattached, other, paying] });
    const traversal = await import('../history-traversal.js');

    await cancelMainFrameCard(ctx);

    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({
      webContentsId: 7,
      navigate: false,
    });
    expect(paying.goBack).toHaveBeenCalledTimes(1);
    expect(other.goBack).not.toHaveBeenCalled();
    expect(traversal.historyTraversalRequestCount(paying)).toBe(1);
    expect(traversal.consumeHistoryTraversal(paying)).toBe(true);
  });

  test('Cancel leaves the navigation to main when the guest has no history', async () => {
    const paying = fakeWebview(7, { canGoBack: false });
    const ctx = await loadDappX402({ webviews: [paying] });

    await cancelMainFrameCard(ctx);

    expect(ctx.electronAPI.x402Cancel).toHaveBeenCalledWith({ webContentsId: 7 });
    expect(paying.goBack).not.toHaveBeenCalled();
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

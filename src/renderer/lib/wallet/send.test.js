class FakeTextNode {
  constructor(text) {
    this.textContent = String(text);
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.className = '';
    this.textContent = '';
    this.title = '';
  }

  replaceChildren(...children) {
    this.children = children;
    this.textContent = children.map((child) => child?.textContent || '').join('');
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) || null;
  }
}

const ADDRESS = '0x1111111111111111111111111111111111111111';

const installDocument = () => {
  global.document = {
    createElement: (tagName) => new FakeElement(tagName),
    createTextNode: (text) => new FakeTextNode(text),
  };
};

const loadSendTestApi = async () => {
  jest.resetModules();
  jest.doMock('./wallet-state.js', () => ({
    walletState: {
      fullAddresses: { wallet: ADDRESS, swarm: '', ipfs: '', radicle: '' },
      identityView: null,
      registeredChains: {},
      registeredTokens: {},
      currentBalances: {},
    },
    registerScreenHider: jest.fn(),
    registerSendSessionEnder: jest.fn(),
  }));
  jest.doMock('./balance-display.js', () => ({
    refreshBalances: jest.fn(),
    balancesKnown: jest.fn(() => true),
    onBalancesShown: jest.fn(),
    getTokensWithBalance: jest.fn(() => []),
    getChainsWithBalance: jest.fn(() => []),
    sortTokens: jest.fn((tokens) => tokens),
  }));
  jest.doMock('../tabs.js', () => ({ createTab: jest.fn() }));

  const mod = await import('./send.js');
  return mod.__test__;
};

describe('send wallet review', () => {
  afterEach(() => {
    jest.dontMock('./wallet-state.js');
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
  });

  test('accepts DNS, subdomain and Unicode ENS candidates', async () => {
    installDocument();
    global.window = { location: { href: 'file:///app/index.html' }, internalPages: { routable: {} } };
    const { isEnsLikeName } = await loadSendTestApi();
    for (const name of ['ur.integration-tests.eth', 'test.offchaindemo.eth', 'gregskril.com', '🦇🔊.eth', 'RaFFY.eth']) {
      expect(isEnsLikeName(name)).toBe(true);
    }
    for (const name of ['name', '.eth', 'foo..eth', 'name.eth/path', 'https://a.com', 'a@b.com', 'a b.eth', 'a\u0000.eth']) {
      expect(isEnsLikeName(name)).toBe(false);
    }
  });

  test('maps unverified reverse lookup results to the warning render path', async () => {
    installDocument();
    global.window = {
      location: { href: 'file:///app/index.html' },
      internalPages: { routable: {} },
      electronAPI: {
        resolveEnsReverse: jest.fn().mockResolvedValue({
          success: false,
          reason: 'UNVERIFIED',
          claimedName: 'spoof.gwei',
        }),
      },
    };
    const { lookupPrimaryNameForAddress } = await loadSendTestApi();

    await expect(lookupPrimaryNameForAddress(ADDRESS)).resolves.toEqual({
      warning: 'unverified',
      claimedName: 'spoof.gwei',
      cause: null,
    });
  });

  test('carries an unnormalized primary name cause through to the review', async () => {
    installDocument();
    global.window = {
      location: { href: 'file:///app/index.html' },
      internalPages: { routable: {} },
      electronAPI: {
        resolveEnsReverse: jest.fn().mockResolvedValue({
          success: false,
          reason: 'UNVERIFIED',
          claimedName: 'vitaIik.eth',
          unverifiedCause: 'unnormalized',
        }),
      },
    };
    const { lookupPrimaryNameForAddress, renderRecipientReview } = await loadSendTestApi();

    const resolution = await lookupPrimaryNameForAddress(ADDRESS);
    expect(resolution).toEqual({
      warning: 'unverified',
      claimedName: 'vitaIik.eth',
      cause: 'unnormalized',
    });

    const container = new FakeElement('div');
    renderRecipientReview(container, ADDRESS, resolution);
    expect(container.textContent).not.toContain('vitaIik.eth');
    const warning = container.children.find((child) => child.className === 'send-review-warning');
    expect(warning.title).toContain('vitaIik.eth');
    expect(warning.title).toContain("isn't a normalized ENS name");
    expect(warning.title).not.toContain('forward-resolve');
  });

  test('hides unverified reverse claimed names behind the warning glyph', async () => {
    installDocument();
    global.window = {
      location: { href: 'file:///app/index.html' },
      internalPages: { routable: {} },
      electronAPI: {},
    };
    const { renderRecipientReview } = await loadSendTestApi();
    const container = new FakeElement('div');

    renderRecipientReview(container, ADDRESS, {
      warning: 'unverified',
      claimedName: 'spoof.gwei',
    });

    expect(container.textContent).toContain(ADDRESS);
    expect(container.textContent).not.toContain('spoof.gwei');

    const warning = container.children.find((child) => child.className === 'send-review-warning');
    expect(warning).toBeTruthy();
    expect(warning.title).toContain('spoof.gwei');
    expect(warning.getAttribute('aria-label')).toContain('spoof.gwei');
    expect(warning.title).toContain("doesn't forward-resolve back");
  });

  // cored 0.43.0 (freedom-core #643; design 0004, "Reverse on any EVM
  // chain"): off chain 1 an address's primary name is its chain's reverse,
  // else its default reverse for EVM chains, else its Ethereum one, and the
  // core names the one it used (`record`). Chain 1's answers carry none.
  const REVERSE_TRUST = { level: 'verified', quorum: { k: 3, m: 2, achieved: true } };

  test.each([
    ['chain', 100, null],
    ['default', 100, 'Primary name set for all EVM chains'],
    ['ethereum', 8453, 'Primary name set on Ethereum'],
    [undefined, 1, null],
    ['ethereum', 1, null],
  ])('a primary name from the %s reverse on chain %s: the note is %s', async (record, chainId, note) => {
    installDocument();
    const resolveEnsReverse = jest.fn().mockResolvedValue({
      success: true,
      address: ADDRESS,
      name: 'pay.eth',
      system: 'ens',
      ...(record ? { record } : {}),
      trust: REVERSE_TRUST,
    });
    global.window = {
      location: { href: 'file:///app/index.html' },
      internalPages: { routable: {} },
      electronAPI: { resolveEnsReverse },
    };
    const { lookupPrimaryNameForAddress } = await loadSendTestApi();

    await expect(lookupPrimaryNameForAddress(ADDRESS, chainId)).resolves.toEqual({
      name: 'pay.eth',
      trust: REVERSE_TRUST,
      note,
    });
    expect(resolveEnsReverse).toHaveBeenCalledWith(ADDRESS, chainId);
  });

  test('an unverified primary claim off chain 1 keeps the warning and gets no note', async () => {
    installDocument();
    global.window = {
      location: { href: 'file:///app/index.html' },
      internalPages: { routable: {} },
      electronAPI: {
        resolveEnsReverse: jest.fn().mockResolvedValue({
          success: false,
          address: ADDRESS,
          reason: 'UNVERIFIED',
          claimedName: 'pay.eth',
          trust: REVERSE_TRUST,
        }),
      },
    };
    const { lookupPrimaryNameForAddress, renderRecipientReview } = await loadSendTestApi();

    const resolution = await lookupPrimaryNameForAddress(ADDRESS, 100);
    expect(resolution).toEqual({ warning: 'unverified', claimedName: 'pay.eth', cause: null });

    const container = new FakeElement('div');
    renderRecipientReview(container, ADDRESS, resolution);
    expect(container.textContent).not.toContain('pay.eth');
    expect(container.children.some((child) => child.className === 'send-review-note')).toBe(false);
  });

  // Colibri verifies no name (#1076): a public RPC could have chosen the
  // address it returned. Main no longer asks it; a name that still claims
  // its proof gets no checkmark and the unverified warning.
  test('a recipient name with Colibri trust gets no checkmark', async () => {
    installDocument();
    global.window = { location: { href: 'file:///app/index.html' }, internalPages: { routable: {} } };
    const { renderRecipientReview } = await loadSendTestApi();
    const container = new FakeElement('div');

    renderRecipientReview(container, ADDRESS, {
      name: 'pay.eth',
      trust: { level: 'verified', method: 'colibri', prover: 'prover.example', proof: 'ZK sync-committee proof' },
    });

    expect(container.children.map((child) => child.className)).toEqual([
      'send-review-name',
      'send-review-warning',
      'send-review-recipient-address',
    ]);
    expect(container.textContent).toContain(ADDRESS);
    const warning = container.children.find((child) => child.className === 'send-review-warning');
    expect(warning.title).toContain('resolved without cryptographic or RPC quorum verification');
    expect(warning.title).not.toContain('prover.example');
  });

  test("the record note: the Ethereum and the default record's, none for the chain's own, chain 1 or anything else", async () => {
    installDocument();
    global.window = { location: { href: 'file:///app/index.html' }, internalPages: { routable: {} } };
    const { recordNote } = await loadSendTestApi();
    expect(recordNote('pay.eth', 'ethereum', 100)).toBe("Using pay.eth's Ethereum address");
    expect(recordNote('pay.eth', 'default', 8453)).toBe(
      "Using pay.eth's default address for EVM chains"
    );
    for (const [record, chainId] of [
      ['chain', 100],
      [undefined, 100],
      [null, 100],
      ['ethereum', 1],
      ['default', 1],
      ['toString', 100],
      ['__proto__', 100],
    ]) {
      const note = recordNote('pay.eth', record, chainId);
      expect([record, chainId, note]).toEqual([record, chainId, null]);
    }
  });

  test("the reverse record note: the default and the Ethereum reverse's, none for the chain's own, chain 1 or anything else", async () => {
    installDocument();
    global.window = { location: { href: 'file:///app/index.html' }, internalPages: { routable: {} } };
    const { reverseRecordNote } = await loadSendTestApi();
    expect(reverseRecordNote('default', 100)).toBe('Primary name set for all EVM chains');
    expect(reverseRecordNote('ethereum', 8453)).toBe('Primary name set on Ethereum');
    for (const [record, chainId] of [
      ['chain', 100],
      [undefined, 100],
      [null, 100],
      ['ethereum', 1],
      ['default', 1],
      ['toString', 100],
      ['__proto__', 100],
    ]) {
      const note = reverseRecordNote(record, chainId);
      expect([record, chainId, note]).toEqual([record, chainId, null]);
    }
  });

  test('a recipient name the quorum verified keeps its checkmark', async () => {
    installDocument();
    global.window = { location: { href: 'file:///app/index.html' }, internalPages: { routable: {} } };
    const { renderRecipientReview } = await loadSendTestApi();
    const container = new FakeElement('div');

    renderRecipientReview(container, ADDRESS, {
      name: 'pay.eth',
      trust: { level: 'verified', quorum: { k: 3, m: 2, achieved: true } },
    });

    expect(container.children.map((child) => child.className)).toEqual([
      'send-review-name',
      'send-review-verified',
      'send-review-recipient-address',
    ]);
    const badge = container.children.find((child) => child.className === 'send-review-verified');
    expect(badge.title).toBe('ENS resolution verified');
  });
});

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const SEND_ELEMENT_IDS = [
  'sidebar-send', 'send-back', 'send-input-view', 'send-review-view',
  'send-pending-view', 'send-success-view', 'send-error-view', 'send-recipient',
  'send-recipient-error', 'send-chain-selector', 'send-chain-btn', 'send-chain-logo',
  'send-chain-name', 'send-chain-dropdown', 'send-chain-list', 'send-asset-selector',
  'send-asset-btn', 'send-asset-logo', 'send-asset-name', 'send-asset-dropdown',
  'send-asset-list', 'send-amount', 'send-max-btn', 'send-balance-hint',
  'send-amount-error', 'send-continue-btn', 'send-general-error', 'send-review-to',
  'send-review-amount', 'send-review-network', 'send-review-fee-value',
  'send-review-total', 'send-edit-btn', 'send-confirm-btn', 'send-unlock-section',
  'send-touchid-btn', 'send-password-link', 'send-password-section',
  'send-password-input', 'send-password-submit', 'send-unlock-error',
  'send-review-error', 'send-explorer-link', 'send-done-btn', 'send-error-text',
  'send-retry-btn', 'wallet-send-btn', 'send-review-fee-max', 'send-review-fee-note',
  'send-fee-warning', 'send-fee-warning-text', 'send-pending-cancel',
  'wallet-send-error', 'wallet-send-error-text',
];

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Opens the send screen, continues to its review, and confirms there: the
 * review's fee check (design 0005, A) shows its verdict before Confirm
 * can sign.
 */
async function confirmFromReview(mod, elements, options = {}) {
  await mod.openSend({
    chainId: 100,
    tokenKey: 'gnosis-native',
    recipient: ADDRESS,
    amount: '0.45',
    ...options,
  });
  elements['send-continue-btn'].dispatch('click');
  for (let i = 0; i < 4; i += 1) await flush();
  elements['send-confirm-btn'].dispatch('click');
}

// The review recipient is painted either as bare text (no name known) or as
// a span list via replaceChildren; the fake DOM does not aggregate the two.
const reviewRecipientText = (elements) => {
  const el = elements['send-review-to'];
  return el.children.length
    ? el.children.map((child) => child.textContent || '').join('')
    : el.textContent;
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// Drives the real send screen against the real wallet-state/signature-flight
// modules, so the shared sidebar lock under test is the same instance every
// other approval surface would see.
async function loadSendScreen({
  chains = [{ chainId: 100, name: 'Gnosis' }],
  reverseLookup = null,
  accountType = 'ledger',
  // Main's account for the send: the window's own, unless another window
  // switched the active account since.
  mainAccountType = accountType,
  cancelSend = async () => ({ success: true }),
  // The assets with a balance on the chain: the native coin unless a test says.
  tokens = null,
  // Whether the account's balances are read yet (balance-display.js).
  balancesKnown = true,
  token: tokenOverride = null,
  extraTokens = [],
} = {}) {
  const balanceListeners = [];
  const failureListeners = [];
  const registryListeners = [];
  jest.resetModules();
  // The screen arms focus/balance-refresh timers we don't care about here;
  // faking them keeps no handles alive past the test.
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });

  // The screen and its views start hidden, as they do in index.html, so
  // that showing/hiding them is observable.
  const startsHidden = new Set([
    'sidebar-send', 'send-input-view', 'send-review-view', 'send-pending-view',
    'send-success-view', 'send-error-view', 'send-pending-cancel',
  ]);
  const elements = Object.fromEntries(
    SEND_ELEMENT_IDS.map((id) => [
      id,
      createElement('div', startsHidden.has(id) ? { classes: ['hidden'] } : {}),
    ])
  );
  global.document = createDocument({ elementsById: elements });

  const send = deferred();
  global.window = {
    location: { href: 'file:///app/index.html' },
    internalPages: { routable: {} },
    electronAPI: reverseLookup ? { resolveEnsReverse: reverseLookup } : {},
    wallet: {
      parseAmount: jest.fn().mockResolvedValue({ success: true, value: '1000' }),
      // Main says with the token whether its account for the send is a
      // Ledger's, as it does (wallet-ipc.js), and `mainAccountType` is it.
      confirmSigning: jest.fn(async (kind) => ({
        success: true,
        token: 'confirm-token',
        ...(kind === 'wallet-send' && mainAccountType === 'ledger' ? { cancellable: true } : {}),
      })),
      sendTransaction: jest.fn(() => send.promise),
      estimateGas: jest.fn().mockResolvedValue({ success: true, gasLimit: '21000' }),
      getGasPrice: jest.fn().mockResolvedValue({ success: true, type: 'legacy', gasPrice: '1' }),
      // The fee check at confirmation (design 0005, A): a fee like today's.
      feeCheck: jest.fn().mockResolvedValue({
        success: true,
        feeCheck: { maxCost: '21000', comparable: true, ratio: '1', above: false, autoApprove: true },
      }),
      formatUnits: jest.fn(() => '0.000021'),
      cancelSend: jest.fn(cancelSend),
      waitForTransaction: jest.fn().mockResolvedValue({ success: true, status: 'confirmed' }),
    },
    dispatchEvent: jest.fn(),
    CustomEvent: class {},
  };
  global.CustomEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };

  const token = tokenOverride || { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null };
  const refreshBalances = jest.fn();
  const display = {
    refreshBalances,
    forgetBalances: jest.fn(),
    balancesKnown: jest.fn(() => balancesKnown),
    onBalancesShown: jest.fn((fn) => balanceListeners.push(fn)),
    onBalancesFailed: jest.fn((fn) => failureListeners.push(fn)),
    onRegistryLoaded: jest.fn((fn) => registryListeners.push(fn)),
    getTokensWithBalance: jest.fn(() => tokens || [token, ...extraTokens]),
    getChainsWithBalance: jest.fn(() => chains),
    sortTokens: jest.fn((tokens) => tokens),
  };
  // The wallet's entry under a key now: the registry's when a test sets
  // one, else the asset the lists hand out (as a test sets them).
  display.tokenByKey = jest.fn((key) => {
    const entry = require('./wallet-state.js').walletState.registeredTokens?.[key];
    if (entry) return { key, ...entry };
    const listed = [undefined, ...chains.map((chain) => chain.chainId)]
      .flatMap((chainId) => display.getTokensWithBalance(chainId) || []);
    return listed.find((found) => found?.key === key) ?? null;
  });
  jest.doMock('./balance-display.js', () => display);
  jest.doMock('../tabs.js', () => ({ createTab: jest.fn() }));

  const state = await import('./wallet-state.js');
  const flight = await import('./signature-flight.js');
  state.walletState.fullAddresses.wallet = ADDRESS;
  state.walletState.identityView = createElement('div');
  state.walletState.selectedChainId = chains[0].chainId;
  state.walletState.registeredChains = Object.fromEntries(
    chains.map((chain) => [chain.chainId, { name: chain.name }])
  );
  // A hardware account: the send waits on a device prompt that cannot be
  // recalled, which is what makes the sidebar lock necessary.
  state.walletState.activeWalletIndex = 0;
  state.walletState.derivedWallets = [{ index: 0, type: accountType }];

  const mod = await import('./send.js');
  mod.initSend();

  return { mod, state, flight, elements, send, balanceListeners, failureListeners, registryListeners, refreshBalances };
}

describe('send screen sidebar ownership', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  test('a confirming send holds the shared sidebar lock until the device answers', async () => {
    const { mod, flight, elements, send } = await loadSendScreen();

    await confirmFromReview(mod, elements);
    await flush();
    expect(window.wallet.sendTransaction).toHaveBeenCalled();
    expect(flight.isSignatureInFlight()).toBe(true);
    // Main signs only against a confirmation minted for exactly these
    // fields (security audit O-7).
    const [txParams, , authorization] = window.wallet.sendTransaction.mock.calls[0];
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('wallet-send', null, txParams, {
      expectAccount: { index: 0, address: ADDRESS },
      // The token the amount's units were computed from (freedom-core #784).
      asset: expect.objectContaining({ address: null, decimals: 18 }),
    });
    expect(authorization).toEqual({ confirmation: 'confirm-token' });

    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  // LDG-3's PR 10 (freedom-core design 0016, deviation `cancel`).
  test("a Ledger's wait offers Cancel: main cancels, and the send says so, not sent", async () => {
    const { mod, flight, elements, send } = await loadSendScreen();
    const cancelBtn = elements['send-pending-cancel'];

    await confirmFromReview(mod, elements);
    await flush();
    expect(cancelBtn.classList.contains('hidden')).toBe(false);
    expect(cancelBtn.textContent).toBe('Cancel');
    cancelBtn.dispatch('click');
    await flush();
    expect(window.wallet.cancelSend).toHaveBeenCalledTimes(1);
    expect(cancelBtn.disabled).toBe(true);
    expect(cancelBtn.textContent).toBe('Cancelling…');
    // The send's own answer ends the flight, in main's words.
    const notice = 'Cancelled. If your Ledger still shows the request, reject it there.';
    send.resolve({ success: false, error: notice, code: 'LEDGER_CANCELLED' });
    await flush();
    expect(flight.isSignatureInFlight()).toBe(false);
    expect(elements['send-error-view'].classList.contains('hidden')).toBe(false);
    expect(elements['send-error-text'].textContent).toBe(notice);
    // Nothing was sent: Try Again goes back to the form.
    expect(elements['send-retry-btn'].textContent).toBe('Try Again');
  });

  test('a Cancel main refused (the device answered first) gives Cancel back while the send still waits', async () => {
    const { mod, elements, send } = await loadSendScreen({
      cancelSend: async () => ({ success: false, error: 'No send is waiting on a Ledger here' }),
    });
    const cancelBtn = elements['send-pending-cancel'];
    await confirmFromReview(mod, elements);
    await flush();
    cancelBtn.dispatch('click');
    await flush();
    expect(cancelBtn.disabled).toBe(false);
    expect(cancelBtn.textContent).toBe('Cancel');
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    expect(elements['send-success-view'].classList.contains('hidden')).toBe(false);
  });

  test("main's account decides Cancel, not this window's out-of-date one", async () => {
    // This window still thinks a software account is active; another window
    // switched to a Ledger, which main confirms and signs with.
    const stale = await loadSendScreen({ accountType: 'mnemonic', mainAccountType: 'ledger' });
    await confirmFromReview(stale.mod, stale.elements);
    await flush();
    expect(stale.elements['send-pending-cancel'].classList.contains('hidden')).toBe(false);
    stale.send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    // And the other way: this window thinks Ledger, main signs with software.
    const other = await loadSendScreen({ accountType: 'ledger', mainAccountType: 'mnemonic' });
    await confirmFromReview(other.mod, other.elements);
    await flush();
    expect(other.elements['send-pending-cancel'].classList.contains('hidden')).toBe(true);
    other.send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
  });

  test("a phone's wait offers no Cancel: nothing in main could stop it", async () => {
    const { mod, elements, send } = await loadSendScreen({ accountType: 'remote' });
    await confirmFromReview(mod, elements);
    await flush();
    expect(elements['send-pending-cancel'].classList.contains('hidden')).toBe(true);
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
  });

  test('a confirmed send reports what it paid, and close tells the opener', async () => {
    const { mod, elements, send } = await loadSendScreen();
    const onClose = jest.fn();

    await confirmFromReview(mod, elements, { onClose });
    await flush();
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();

    // The publish setup tracks only a payment that still goes to its node.
    const event = window.dispatchEvent.mock.calls
      .map(([e]) => e)
      .find((e) => e.type === 'wallet:tx-success');
    expect(event.detail).toEqual({
      hash: '0xfeedface',
      chainId: 100,
      asset: null,
      to: ADDRESS,
      value: '1000',
    });

    // Done is the user's own way out: the opener may come back.
    elements['send-done-btn'].dispatch('click');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ handedOff: false, back: true });
  });

  // #1585: a Send opened from a storage top-up said "Available: 0.35 xDAI"
  // after earlier payments had left 0.27, because the balances in hand were
  // only refreshed while the Wallet tab was on screen.
  // freedom-core #784: the identity core's built-in list takes the place of
  // a custom token at the same address. A review built on the custom entry's
  // 18 decimals must not go on once the registry says 6.
  describe('a selected asset whose entry changes', () => {
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const key = `1:${USDC.toLowerCase()}`;
    const custom = { key, chainId: 1, address: USDC, symbol: 'USDC', name: 'Mine', decimals: 18 };

    async function reviewing() {
      const screen = await loadSendScreen({ chains: [{ chainId: 1, name: 'Ethereum' }], token: custom });
      const { key: _key, ...entry } = custom;
      screen.state.walletState.registeredTokens = { [key]: entry };
      screen.state.walletState.currentBalances = { [key]: { formatted: '5', raw: '5000000000000000000' } };
      window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
      await screen.mod.openSend({ chainId: 1, tokenKey: key, recipient: ADDRESS, amount: '1' });
      screen.elements['send-continue-btn'].dispatch('click');
      for (let i = 0; i < 4; i += 1) await flush();
      expect(window.wallet.parseAmount).toHaveBeenLastCalledWith('1', 18);
      expect(screen.elements['send-review-view'].classList.contains('hidden')).toBe(false);
      return { ...screen, entry };
    }

    test('18 decimals becoming 6 closes the review: the send is picked and reviewed afresh', async () => {
      const { state, elements, registryListeners, entry } = await reviewing();
      state.walletState.registeredTokens = { [key]: { ...entry, name: 'USD Coin', decimals: 6, builtin: true } };
      registryListeners.forEach((fn) => fn());
      expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
      // Nothing built on the old review confirms.
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    });

    // The symbol the review showed is part of the asset too (Codex on
    // freedom-browser #1663): main checks it, so the form does.
    test('the same decimals under another symbol closes the review too', async () => {
      const { state, elements, registryListeners, entry } = await reviewing();
      state.walletState.registeredTokens = { [key]: { ...entry, symbol: 'USDC.x' } };
      registryListeners.forEach((fn) => fn());
      expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    });

    test('a reload during Confirm is remembered: the fee re-prompt goes to no review, and nothing parses 18 again', async () => {
      const { state, elements, registryListeners, entry } = await reviewing();
      const answer = deferred();
      window.wallet.confirmSigning.mockImplementationOnce(() => answer.promise);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
      // The list comes while main asks for approval: the Confirm goes on.
      state.walletState.registeredTokens = { [key]: { ...entry, name: 'USD Coin', decimals: 6, builtin: true } };
      registryListeners.forEach((fn) => fn());
      // Main asks for the fee again: not back to the review of 18 decimals.
      answer.resolve({
        success: false,
        code: 'FEE_CHECK_ASK_AGAIN',
        error: 'Confirm the fee again',
        feeCheck: { maxCost: '21000', comparable: true, ratio: '20', above: true, askAgain: true },
      });
      await flush();
      await flush();
      expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
      expect(elements['send-error-view'].classList.contains('hidden')).toBe(false);
      expect(elements['send-error-text'].textContent).toMatch(/details changed/);
      // A press on the old Confirm asks for nothing, and nothing parses 18 again.
      const parsed = window.wallet.parseAmount.mock.calls.length;
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
      expect(window.wallet.parseAmount.mock.calls.length).toBe(parsed);
      expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    });

    // Codex's third review of #788 (C1): the list comes while Confirm awaits
    // the amount's parse, or the transfer's encoding.
    test.each([
      ['the amount is parsed', 'parseAmount'],
      ['the transfer is encoded', 'buildErc20Data'],
    ])('18 decimals becoming 6 while %s: no approval is asked for the old units', async (_label, awaited) => {
      const { state, elements, registryListeners, entry } = await reviewing();
      const pending = deferred();
      const real = window.wallet[awaited].getMockImplementation();
      window.wallet[awaited].mockImplementationOnce(() => pending.promise);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet[awaited]).toHaveBeenCalled();
      state.walletState.registeredTokens = { [key]: { ...entry, name: 'USD Coin', decimals: 6, builtin: true } };
      registryListeners.forEach((fn) => fn());
      pending.resolve(await real());
      await flush();
      await flush();
      expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
      expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(elements['send-error-view'].classList.contains('hidden')).toBe(false);
      expect(elements['send-error-text'].textContent).toMatch(/details changed/);
    });

    test('an approval already asked for runs its course', async () => {
      const { state, elements, registryListeners, entry, send } = await reviewing();
      const approval = deferred();
      window.wallet.confirmSigning.mockImplementationOnce(() => approval.promise);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
      state.walletState.registeredTokens = { [key]: { ...entry, decimals: 6 } };
      registryListeners.forEach((fn) => fn());
      approval.resolve({ success: true, token: 'confirm-token' });
      await flush();
      expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
      send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
      await flush();
    });

    test('an asset picked from a list drawn before the reload is taken as the wallet has it now', async () => {
      const xdai = { key: 'gnosis-native', chainId: 100, address: null, symbol: 'xDAI', decimals: 18 };
      const usdc = { key: 'gnosis-usdc', chainId: 100, address: '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83', symbol: 'USDC', decimals: 18 };
      const screen = await loadSendScreen({ token: xdai, extraTokens: [usdc] });
      const { mod, state, elements, registryListeners } = screen;
      const { key: _x, ...xdaiEntry } = xdai;
      const { key: _u, ...usdcEntry } = usdc;
      state.walletState.registeredTokens = { [xdai.key]: xdaiEntry, [usdc.key]: usdcEntry };
      state.walletState.currentBalances = { [usdc.key]: { formatted: '5', raw: '5' } };
      window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
      await mod.openSend({ chainId: 100, tokenKey: xdai.key, recipient: ADDRESS, amount: '1' });
      // The asset list is drawn with the 18-decimal entry.
      elements['send-asset-btn'].dispatch('click');
      // The list as drawn: xDAI, then USDC.
      expect(elements['send-asset-list'].children).toHaveLength(2);
      const stale = elements['send-asset-list'].children[1];
      // The list comes: USDC is 6 decimals; xDAI, the selection, is unchanged.
      state.walletState.registeredTokens = { [xdai.key]: xdaiEntry, [usdc.key]: { ...usdcEntry, decimals: 6 } };
      registryListeners.forEach((fn) => fn());
      expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
      // A click already on its way on the old list's USDC: the pick is today's entry.
      stale.dispatch('click');
      elements['send-continue-btn'].dispatch('click');
      for (let i = 0; i < 4; i += 1) await flush();
      expect(window.wallet.parseAmount).toHaveBeenLastCalledWith('1', 6);
    });

    // Codex on freedom-browser #1663 (A3): a row drawn for Ethereum on a
    // Gnosis send is no pick, and nothing is approved for chain 100 at
    // Ethereum's contract.
    test("a stale Ethereum row on a Gnosis send picks nothing", async () => {
      const xdai = { key: '100:native', chainId: 100, address: null, symbol: 'xDAI', decimals: 18 };
      const usdcEth = { key: `1:${USDC.toLowerCase()}`, chainId: 1, address: USDC, symbol: 'USDC', decimals: 6 };
      const screen = await loadSendScreen({
        chains: [{ chainId: 100, name: 'Gnosis' }, { chainId: 1, name: 'Ethereum' }],
        token: xdai,
        extraTokens: [usdcEth],
      });
      const { mod, state, elements } = screen;
      const { key: _x, ...xdaiEntry } = xdai;
      const { key: _u, ...usdcEntry } = usdcEth;
      state.walletState.registeredTokens = { [xdai.key]: xdaiEntry, [usdcEth.key]: usdcEntry };
      state.walletState.currentBalances = { [xdai.key]: { formatted: '5', raw: '5000000000000000000' }, [usdcEth.key]: { formatted: '5', raw: '5000000' } };
      await mod.openSend({ chainId: 100, tokenKey: xdai.key, recipient: ADDRESS, amount: '1' });
      elements['send-asset-btn'].dispatch('click');
      elements['send-asset-list'].children.at(-1).dispatch('click');
      expect(elements['send-asset-name'].textContent).toBe('xDAI');
      elements['send-continue-btn'].dispatch('click');
      for (let i = 0; i < 4; i += 1) await flush();
      expect(window.wallet.parseAmount).toHaveBeenLastCalledWith('1', 18);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      await flush();
      const [, , txParams, options] = window.wallet.confirmSigning.mock.calls[0];
      expect(options.asset).toEqual({ chainId: 100, address: null, decimals: 18, symbol: 'xDAI' });
      expect(txParams.chainId).toBe(100);
      expect(txParams.to).not.toBe(USDC);
    });

    // Codex on freedom-browser #1663 (A2): main refuses an approval whose
    // token changed while the window's list was still being read again.
    test("main's refusal of a changed token shows as not sent, and nothing is signed", async () => {
      const { elements } = await reviewing();
      window.wallet.confirmSigning.mockResolvedValueOnce({
        success: false,
        code: 'ASSET_CHANGED',
        error: "This token's details changed since it was reviewed, so nothing was approved. Review it again.",
      });
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      await flush();
      expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(elements['send-error-view'].classList.contains('hidden')).toBe(false);
      expect(elements['send-error-text'].textContent).toMatch(/details changed/);
    });

    test('an entry read again as it was leaves the review', async () => {
      const { state, elements, registryListeners, entry } = await reviewing();
      state.walletState.registeredTokens = { [key]: { ...entry } };
      registryListeners.forEach((fn) => fn());
      expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
      expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    });
  });

  test('opening reads the balances afresh and repaints Available', async () => {
    const { mod, state, elements, refreshBalances } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.35' } };
    const fresh = deferred();
    refreshBalances.mockImplementation(async () => {
      await fresh.promise;
      state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.27' } };
    });

    await mod.openSend({ recipient: ADDRESS, chainId: 100 });
    expect(refreshBalances.mock.calls).toEqual([[true]]);
    expect(elements['send-balance-hint'].textContent).toBe('Available: 0.35 xDAI');

    fresh.resolve();
    await flush();
    expect(elements['send-balance-hint'].textContent).toBe('Available: 0.27 xDAI');
  });

  test('a refresh that lands after the screen closed paints nothing', async () => {
    const { mod, state, elements, refreshBalances } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.35' } };
    const fresh = deferred();
    refreshBalances.mockImplementation(async () => {
      await fresh.promise;
      state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.27' } };
    });

    await mod.openSend({ recipient: ADDRESS, chainId: 100 });
    mod.closeSend();
    const hint = elements['send-balance-hint'].textContent;
    fresh.resolve();
    await flush();
    expect(elements['send-balance-hint'].textContent).toBe(hint);
    expect(elements['send-balance-hint'].textContent).not.toBe('Available: 0.27 xDAI');
  });

  test('after a send, the balances are read once the transaction is mined', async () => {
    const { mod, elements, send, refreshBalances } = await loadSendScreen();
    const mined = deferred();
    window.wallet.waitForTransaction.mockReturnValue(mined.promise);

    await confirmFromReview(mod, elements);
    await flush();
    refreshBalances.mockClear();
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();

    expect(window.wallet.waitForTransaction).toHaveBeenCalledWith('0xfeedface', 100);
    // Not on a timer: a reading taken before the transaction is mined would
    // be cached as fresh for the next half minute.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(refreshBalances).not.toHaveBeenCalled();

    mined.resolve({ success: true, status: 'confirmed' });
    await flush();
    expect(refreshBalances).toHaveBeenCalledWith(true);
  });

  test('another screen taking the sidebar ends the opener\'s Send as handed off', async () => {
    const { mod, state } = await loadSendScreen();
    const onClose = jest.fn();

    await mod.openSend({ recipient: ADDRESS, chainId: 100, amount: '0.45', onClose });
    // A dApp prompt (connect, sign) hides every sub-screen.
    state.hideAllSubscreens();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ handedOff: true, back: false });

    // A later close (another Send, the coordinator) must not fire it again:
    // the publish setup would reopen over whatever the user went to.
    mod.closeSend();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Codex round 14 on #1571: an opener's amount is in the asset it named,
  // and a Swarm purchase's Send is recorded in History with its tag.
  test("an opener's amount for an asset the account doesn't hold isn't put on another asset: none is filled in, and the screen says why", async () => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' };
    const { mod, elements } = await loadSendScreen({ tokens: [xbzz] });
    await mod.openSend({ chainId: 100, tokenKey: '100:native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45' });
    expect(elements['send-amount'].value || '').toBe('');
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account, so no amount was filled in.");
    // With xDAI there, it is filled in.
    const own = await loadSendScreen();
    await own.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45' });
    expect(own.elements['send-amount'].value).toBe('0.45');
  });


  test("an opener's amount on a custom token that only shares the native coin's symbol isn't filled in either", async () => {
    const fake = { key: '100:0x' + 'cd'.repeat(20), symbol: 'xDAI', decimals: 18, address: '0x' + 'cd'.repeat(20) };
    const { mod, elements } = await loadSendScreen({ tokens: [fake] });
    await mod.openSend({ chainId: 100, tokenKey: '100:native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45' });
    expect(elements['send-amount'].value || '').toBe('');
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account, so no amount was filled in.");
  });

  // Codex round 15 on #1571: a payment an opener fills in for the user's own
  // Swarm node key goes out only while that key is still the identity's Bee
  // wallet, read right before it signs.
  test.each([
    ['still the identity\'s Bee wallet', ADDRESS, true],
    ['another key now (the vault changed)', '0x' + '99'.repeat(20), false],
    ['no identity to read', null, false],
  ])("an own-key payment whose recipient is %s", async (_label, beeWallet, sends) => {
    const { mod, elements, send } = await loadSendScreen();
    window.identity = { getStatus: jest.fn().mockResolvedValue(beeWallet ? { addresses: { beeWallet } } : null) };
    await confirmFromReview(mod, elements, { ownKey: true });
    await flush();
    expect(window.identity.getStatus).toHaveBeenCalled();
    if (sends) {
      expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
      send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
      await flush();
    } else {
      expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
      expect(elements['send-error-text'].textContent).toBe('This payment no longer goes to your own Swarm node wallet, so nothing was sent.');
    }
    delete window.identity;
  });

  test('an own-key payment the user made another (another recipient) is their own send: the key is not read', async () => {
    const { mod, elements, send } = await loadSendScreen();
    window.identity = { getStatus: jest.fn().mockResolvedValue({ addresses: { beeWallet: '0x' + '99'.repeat(20) } }) };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45', ownKey: true });
    elements['send-recipient'].value = '0x' + 'ab'.repeat(20);
    elements['send-recipient'].dispatch('input');
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();
    elements['send-confirm-btn'].dispatch('click');
    await flush();
    expect(window.identity.getStatus).not.toHaveBeenCalled();
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    delete window.identity;
  });

  // A Safe send holds no flight lock: the screen can go to another Send (or
  // another screen) while it awaits. It keeps the form it reviewed, and
  // stops once the screen is no longer its own (Codex rounds 13 and 15).
  const safeScreen = async () => {
    const screen = await loadSendScreen();
    screen.state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    screen.state.walletState.activeWalletIndex = 7;
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    window.wallet.safeSend = jest.fn().mockResolvedValue({ success: true });
    return screen;
  };
  const OTHER_FORM = { chainId: 100, tokenKey: 'gnosis-native', recipient: '0x' + 'ab'.repeat(20), amount: '9' };

  test("a Safe proposal saved after its screen moved to another Send: nothing more on that Send, and the pending row hears it", async () => {
    const { mod, elements } = await safeScreen();
    let saved;
    window.wallet.safeSend = jest.fn(() => new Promise((resolve) => (saved = resolve)));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 6; i += 1) await flush();
    expect(window.wallet.safeSend).toHaveBeenCalledTimes(1);
    mod.closeSend();
    await mod.openSend(OTHER_FORM);
    window.dispatchEvent.mockClear();
    saved({ success: true });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'wallet:send-closed' }));
    expect(elements['send-input-view'].classList.contains('hidden')).toBe(false);
  });

  test('a Safe send whose approval comes after the screen moved to another Send stops there: nothing of the other form is used or sent', async () => {
    const { mod, elements } = await safeScreen();
    let approve;
    window.wallet.confirmSigning = jest.fn((kind) => (kind === 'safe-send' ? new Promise((resolve) => (approve = resolve)) : Promise.resolve({ success: true, token: 't' })));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('safe-send', 7, expect.anything(), { asset: expect.objectContaining({ decimals: 18 }) });
    mod.closeSend();
    await mod.openSend(OTHER_FORM);
    approve({ success: true, token: 'safe-token' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.wallet.safeSend).not.toHaveBeenCalled();
    expect(elements['send-error-view'].classList.contains('hidden')).toBe(true);
  });

  // Codex's second review of #1599: a failed board is no failed proposal.
  test.each([
    ['ended before it showed', { success: true, opened: false, outcome: { outcome: 'closed', reason: 'cancelled' } }, null],
    ['refused by main', { success: false, opened: false, error: 'Too many prompts' }, 'Too many prompts'],
  ])("a Safe proposal saved whose board %s: the screen says it is saved and where to pick it up, and Done closes", async (_label, answer, said) => {
    const { mod, elements } = await safeScreen();
    elements['send-success-view'].appendChild(createElement('h3', { classes: ['send-success-title'] }));
    elements['send-success-view'].appendChild(createElement('p', { classes: ['send-success-text'] }));
    window.wallet.safeBoard = jest.fn(async () => answer);
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 8; i += 1) await flush();
    expect(window.wallet.safeSend).toHaveBeenCalledTimes(1);
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
    expect(elements['send-success-view'].classList.contains('hidden')).toBe(false);
    expect(elements['send-success-view'].querySelector('.send-success-title').textContent).toBe('Transaction saved');
    const text = elements['send-success-view'].querySelector('.send-success-text').textContent;
    expect(text).toContain('Unfinished transactions');
    if (said) expect(text).toContain(said);
    expect(elements['send-explorer-link'].classList.contains('hidden')).toBe(true);
    elements['send-done-btn'].dispatch('click');
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test('a Safe proposal whose board opened hands the screen over', async () => {
    const { mod, elements } = await safeScreen();
    window.wallet.safeBoard = jest.fn(async () => ({ success: true, opened: true, boardId: 'b1' }));
    window.wallet.safeBoardEnd = jest.fn(() => new Promise(() => {}));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 8; i += 1) await flush();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test('a Safe send whose screen another screen took (the hider alone) during its approval stops there', async () => {
    const { mod, state, elements } = await safeScreen();
    let approve;
    window.wallet.confirmSigning = jest.fn((kind) => (kind === 'safe-send' ? new Promise((resolve) => (approve = resolve)) : Promise.resolve({ success: true, token: 't' })));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 4; i += 1) await flush();
    state.hideAllSubscreens();
    approve({ success: true, token: 'safe-token' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.wallet.safeSend).not.toHaveBeenCalled();
  });

  test.each([['parsing the amount', 'parseAmount'], ['building the token calldata', 'buildErc20Data']])('a Safe send whose screen moves to another Send while %s keeps none of the other form, and stops', async (_label, step) => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' };
    const screen = await loadSendScreen({ tokens: [{ key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null }, xbzz] });
    screen.state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    screen.state.walletState.activeWalletIndex = 7;
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    window.wallet.safeSend = jest.fn().mockResolvedValue({ success: true });
    window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const original = window.wallet[step];
    window.wallet[step] = jest.fn(async (...args) => {
      await held;
      return original(...args);
    });
    // The amount parsed on the native coin (its next await is the approval), the calldata on a token.
    await confirmFromReview(screen.mod, screen.elements, step === 'buildErc20Data' ? { tokenKey: 'gnosis-xbzz' } : {});
    await flush();
    expect(window.wallet[step]).toHaveBeenCalled();
    screen.mod.closeSend();
    await screen.mod.openSend(OTHER_FORM);
    release();
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.wallet.confirmSigning).not.toHaveBeenCalledWith('safe-send', expect.anything(), expect.anything());
    expect(window.wallet.safeSend).not.toHaveBeenCalled();
  });

  test('Back: set up on every new screen, and never touched by a Safe flow the screen has moved on from', async () => {
    const { mod, elements } = await safeScreen();
    let approve;
    window.wallet.confirmSigning = jest.fn((kind) => (kind === 'safe-send' ? new Promise((resolve) => (approve = resolve)) : Promise.resolve({ success: true, token: 't' })));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-back'].disabled).toBe(true);
    // A new Send while the Safe waits: its own Back.
    mod.closeSend();
    await mod.openSend(OTHER_FORM);
    expect(elements['send-back'].disabled).toBe(false);
    // The new screen's own flow disables Back; the old Safe's late refusal leaves it be.
    elements['send-back'].disabled = true;
    approve({ success: false, error: 'refused' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-back'].disabled).toBe(true);
    expect(elements['send-error-view'].classList.contains('hidden')).toBe(true);
  });

  test("Back after a Safe send handed off to its board: the next Send's Back works", async () => {
    const { mod, elements } = await safeScreen();
    window.wallet.confirmSigning = jest.fn(async () => ({ success: true, token: 'safe-token' }));
    await confirmFromReview(mod, elements);
    for (let i = 0; i < 6; i += 1) await flush();
    expect(window.wallet.safeSend).toHaveBeenCalledTimes(1);
    await mod.openSend(OTHER_FORM);
    expect(elements['send-back'].disabled).toBe(false);
  });

  // Codex round 16 on #1571: an older Send's preparation, or an older
  // opening, writes nothing into a newer form.
  test('a name lookup from a Send the screen has moved on from lands nowhere: the new prefill keeps its recipient, and is what gets signed', async () => {
    const { mod, elements, send } = await loadSendScreen();
    let answer;
    window.electronAPI.resolveEnsAddress = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'shop.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalled();
    // The prefill takes the screen on the same chain while the lookup waits.
    mod.closeSend();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    answer({ success: true, address: '0x' + 'ab'.repeat(20), name: 'shop.eth' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-recipient'].value).toBe(ADDRESS);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-recipient-error'].textContent || '').toBe('');
    // Its own Continue and Confirm: the prefilled recipient is signed.
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();
    expect(reviewRecipientText(elements)).not.toContain('shop.eth');
    elements['send-confirm-btn'].dispatch('click');
    await flush();
    expect(window.wallet.sendTransaction.mock.calls[0][0].to).toBe(ADDRESS);
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
  });

  test('a name lookup that fails after the screen moved on paints no error on the new form', async () => {
    const { mod, elements } = await loadSendScreen();
    let answer;
    window.electronAPI.resolveEnsAddress = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'shop.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    mod.closeSend();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    answer({ success: false, reason: 'NO_ADDRESS' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-recipient-error'].textContent || '').toBe('');
    expect(elements['send-recipient'].value).toBe(ADDRESS);
  });

  test("a reverse name from a Send the screen has moved on from doesn't name the new recipient", async () => {
    let answerReverse;
    const reverseLookup = jest.fn(() => new Promise((resolve) => (answerReverse = resolve)));
    const { mod, elements } = await loadSendScreen({ reverseLookup });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: '0x' + 'ab'.repeat(20), amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    mod.closeSend();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    answerReverse({ success: true, name: 'old-friend.eth' });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    reverseLookup.mockResolvedValue({ success: false });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();
    expect(reviewRecipientText(elements)).not.toContain('old-friend.eth');
  });

  test.each([
    ['with no transaction waiting (it would reset the form)', { success: true, state: null }],
    ['with a transaction waiting (it would open its board)', { success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } }],
  ])("an older opening whose Safe state answers after a newer one opened does nothing, %s", async (_label, oldState) => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    let answerOld;
    window.wallet.safeState = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
      .mockResolvedValue({ success: true, state: null });
    const older = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: '0x' + 'ab'.repeat(20), amount: '1' });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    expect(elements['send-recipient'].value).toBe(ADDRESS);
    answerOld(oldState);
    await expect(older).resolves.toMatchObject({ opened: false });
    expect(elements['send-recipient'].value).toBe(ADDRESS);
    expect(elements['send-amount'].value).toBe('0.45');
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
  });

  test('nothing may hide the send screen while its signature is in flight', async () => {
    const { mod, state, elements, send } = await loadSendScreen();

    await confirmFromReview(mod, elements);
    await flush();

    // The shared teardown a dApp request would use (personal_sign,
    // eth_requestAccounts) must refuse rather than paint over the live
    // "Confirm on your Ledger" screen.
    expect(() => state.hideAllSubscreens()).toThrow(/already in progress/);
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
    expect(elements['send-pending-view'].classList.contains('hidden')).toBe(false);

    // Back / sidebar-close / closeAllSubscreens land on closeSend().
    mod.closeSend();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
    expect(elements['send-back'].disabled).toBe(true);

    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();

    // Once the device has answered the screen is ordinary again.
    expect(elements['send-success-view'].classList.contains('hidden')).toBe(false);
    expect(elements['send-back'].disabled).toBe(false);
    state.hideAllSubscreens();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test.each(['reverse', 'unlock'])('a network switch during %s preparation refuses the stale review', async (stage) => {
    const reverse = deferred();
    const { mod, state, elements } = await loadSendScreen({
      chains: [
        { chainId: 100, name: 'Gnosis' },
        { chainId: 8453, name: 'Base' },
      ],
      reverseLookup: jest.fn(() => stage === 'reverse'
        ? reverse.promise : Promise.resolve({ success: true, name: 'gnosis-only.eth' })),
    });
    if (stage === 'unlock') {
      state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
      window.identity = { getStatus: jest.fn(() => reverse.promise) };
    }

    await mod.openSend({
      chainId: 100,
      tokenKey: 'gnosis-native',
      recipient: ADDRESS,
      amount: '1',
    });

    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.electronAPI.resolveEnsReverse).toHaveBeenCalledWith(ADDRESS, 100);

    if (stage === 'unlock') expect(window.identity.getStatus).toHaveBeenCalled();
    // The user switches to Base while review preparation is still in flight.
    elements['send-chain-btn'].dispatch('click');
    elements['send-chain-list'].children[1].dispatch('click');

    reverse.resolve(stage === 'reverse'
      ? { success: true, name: 'gnosis-only.eth' } : { isUnlocked: true });
    await flush();

    // The switch ended the preparation: it writes nothing, no review, no
    // error, and Continue is ready for the new network.
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-general-error'].textContent).toBe('');
    expect(elements['send-continue-btn'].textContent).toBe('Continue');
    expect(elements['send-continue-btn'].disabled).toBe(false);
    expect(reviewRecipientText(elements)).not.toContain('gnosis-only.eth');
  });

  // cored 0.40.0 (freedom-core #623): off chain 1 a name's address is its
  // chain's own record, else its default for EVM chains, else its Ethereum
  // address, and the core names the one it used. The review says so,
  // quietly, for the last two.
  test.each([
    ['ethereum', 100, "Using pay.eth's Ethereum address"],
    ['default', 100, "Using pay.eth's default address for EVM chains"],
    ['chain', 100, null],
    [undefined, 100, null],
    [undefined, 1, null],
  ])("an ENS recipient's record %s on chain %s: the review's note is %s, and the send goes on", async (record, chainId, note) => {
    const { mod, elements } = await loadSendScreen({
      chains: [
        { chainId: 100, name: 'Gnosis' },
        { chainId: 1, name: 'Ethereum' },
      ],
    });
    window.electronAPI.resolveEnsAddress = jest.fn().mockResolvedValue({
      success: true,
      name: 'pay.eth',
      address: ADDRESS,
      trust: { level: 'verified', quorum: { k: 3, m: 2, achieved: true } },
      ...(record ? { record } : {}),
    });
    await mod.openSend({ chainId, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();

    expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalledWith('pay.eth', chainId);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    const shown = elements['send-review-to'].children;
    const notes = shown.filter((child) => child.className === 'send-review-note');
    expect(notes.map((child) => child.textContent)).toEqual(note ? [note] : []);
    expect(shown.map((child) => child.className)).toEqual([
      'send-review-name',
      'send-review-verified',
      'send-review-recipient-address',
      ...(note ? ['send-review-note'] : []),
    ]);
    // A note, not a warning: Confirm stays as it is.
    expect(elements['send-recipient-error'].textContent || '').toBe('');
    expect(elements['send-confirm-btn'].disabled).toBe(false);
  });

  // cored 0.43.0 (freedom-core #643): a recipient typed as an address gets
  // its primary name on the chain the send is on, which off chain 1 may come
  // from the default or the Ethereum reverse. The name shows as before; a
  // quiet note says where it was set.
  test.each([
    ['default', 100, 'Primary name set for all EVM chains'],
    ['ethereum', 100, 'Primary name set on Ethereum'],
    ['chain', 100, null],
    [undefined, 1, null],
  ])("an address recipient's primary name from the %s reverse on chain %s: the review's note is %s, and the send goes on", async (record, chainId, note) => {
    const { mod, elements } = await loadSendScreen({
      chains: [
        { chainId: 100, name: 'Gnosis' },
        { chainId: 1, name: 'Ethereum' },
      ],
      reverseLookup: jest.fn().mockResolvedValue({
        success: true,
        address: ADDRESS,
        name: 'pay.eth',
        system: 'ens',
        ...(record ? { record } : {}),
        trust: { level: 'verified', quorum: { k: 3, m: 2, achieved: true } },
      }),
    });
    await mod.openSend({ chainId, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();

    expect(window.electronAPI.resolveEnsReverse).toHaveBeenCalledWith(ADDRESS, chainId);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    const shown = elements['send-review-to'].children;
    expect(shown.map((child) => child.className)).toEqual([
      'send-review-name',
      'send-review-verified',
      'send-review-recipient-address',
      ...(note ? ['send-review-note'] : []),
    ]);
    expect(shown[0].textContent).toBe('pay.eth');
    expect(shown[2].textContent).toBe(` (${ADDRESS})`);
    const notes = shown.filter((child) => child.className === 'send-review-note');
    expect(notes.map((child) => child.textContent)).toEqual(note ? [note] : []);
    // Information, not a warning: no glyph, and Confirm stays as it is.
    expect(reviewRecipientText(elements)).not.toContain('⚠');
    expect(elements['send-recipient-error'].textContent || '').toBe('');
    expect(elements['send-confirm-btn'].disabled).toBe(false);
  });

  // cored 0.42.0 (freedom-core #636; design 0004, "Agreement across waves"):
  // a first wave that settles with one answer gets a second wave from any
  // endpoint left, judged with it. These are the core's answers for its two
  // outcomes, as naming.integration.test.js reads them from the real core:
  // the trust counts both waves' endpoints, and a conflict's dissenters are
  // all of them. The send screen takes the core's verdict as it comes.
  const BOTH_WAVES = ['a.rpc.example', 'b.rpc.example', 'c.rpc.example', 'd.rpc.example'];
  const WAVES_BLOCK = {
    number: 19999992,
    hash: '0x4be63f085f8ba370ebbda152ea166c706c7456e0a760e43dd99fa20a90bbb878',
  };

  test("a lone first-wave answer one more endpoint agrees with: the review shows the name verified, with no warning", async () => {
    const { mod, elements } = await loadSendScreen();
    window.electronAPI.resolveEnsAddress = jest.fn().mockResolvedValue({
      success: true,
      name: 'pay.eth',
      system: 'ens',
      address: ADDRESS,
      trust: {
        level: 'verified',
        system: 'ens',
        block: WAVES_BLOCK,
        agreed: ['a.rpc.example', 'd.rpc.example'],
        dissented: [],
        queried: BOTH_WAVES,
        quorum: { k: 4, m: 2, achieved: true },
      },
    });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();

    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    const shown = elements['send-review-to'].children;
    expect(shown.map((child) => child.className)).toEqual([
      'send-review-name',
      'send-review-verified',
      'send-review-recipient-address',
    ]);
    expect(shown[1].title).toBe('ENS resolution verified');
    expect(reviewRecipientText(elements)).not.toContain('⚠');
    expect(elements['send-confirm-btn'].disabled).toBe(false);
  });

  test('a conflict across both waves: no review, the recipient field says the RPCs disagreed, and nothing is estimated or signed', async () => {
    const { mod, elements } = await loadSendScreen();
    window.electronAPI.resolveEnsAddress = jest.fn().mockResolvedValue({
      success: false,
      name: 'pay.eth',
      system: 'ens',
      reason: 'CONFLICT',
      trust: {
        level: 'conflict',
        system: 'ens',
        block: WAVES_BLOCK,
        agreed: [],
        dissented: BOTH_WAVES,
        queried: BOTH_WAVES,
        quorum: { k: 4, m: 2, achieved: false },
      },
      groups: [
        { resolvedData: `0x${ADDRESS.slice(2).padStart(64, '0')}`, urls: ['a.rpc.example'] },
        { resolvedData: `0x${'cd'.repeat(20).padStart(64, '0')}`, urls: ['d.rpc.example'] },
      ],
    });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();

    expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalledWith('pay.eth', 100);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-recipient-error'].textContent).toBe(
      "The public RPCs gave different answers for pay.eth, so Freedom won't send to it."
    );
    expect(window.wallet.estimateGas).not.toHaveBeenCalled();
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(elements['send-continue-btn'].disabled).toBe(false);
  });

  // What the recipient field says for each way a name's address lookup
  // fails. A conflict carries no `error` from the core; one given anyway
  // doesn't replace the conflict's words. Every case stops before gas,
  // review and signing.
  test.each([
    [
      'a conflict',
      { success: false, reason: 'CONFLICT', trust: { level: 'conflict' }, groups: [] },
      "The public RPCs gave different answers for pay.eth, so Freedom won't send to it.",
    ],
    [
      'a conflict with an error text',
      { success: false, reason: 'CONFLICT', error: 'Providers disagreed', groups: [] },
      "The public RPCs gave different answers for pay.eth, so Freedom won't send to it.",
    ],
    ['no address record', { success: false, reason: 'NO_ADDRESS' }, 'No address set for pay.eth'],
    [
      'an error the core names',
      { success: false, reason: 'NO_RESOLVER', error: 'No resolver for pay.eth' },
      'No resolver for pay.eth',
    ],
    ['a failure with no text', { success: false }, 'Name resolution failed'],
    ['success with no address', { success: true, name: 'pay.eth' }, 'Name resolution failed'],
  ])('a name lookup that ends in %s: the recipient field says so', async (_label, result, message) => {
    const { mod, elements } = await loadSendScreen();
    window.electronAPI.resolveEnsAddress = jest.fn().mockResolvedValue(result);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();

    expect(elements['send-recipient-error'].textContent).toBe(message);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(window.wallet.estimateGas).not.toHaveBeenCalled();
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  test('a reverse-lookup name that settles on the same chain still shows', async () => {
    const { mod, elements } = await loadSendScreen({
      reverseLookup: jest.fn().mockResolvedValue({ success: true, name: 'stable.eth' }),
    });

    await mod.openSend({
      chainId: 100,
      tokenKey: 'gnosis-native',
      recipient: ADDRESS,
      amount: '1',
    });

    elements['send-continue-btn'].dispatch('click');
    await flush();
    await flush();

    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    expect(reviewRecipientText(elements)).toContain('stable.eth');
    expect(reviewRecipientText(elements)).toContain(ADDRESS);
  });

  test.each([
    ['gas', 'test.ses.eth'], ['unlock', 'test.ses.eth'], ['gas', ADDRESS],
  ])('a network switch during %s preparation refuses review for %s', async (stage, recipient) => {
    const pending = deferred();
    const { mod, state, elements } = await loadSendScreen({
      chains: [
        { chainId: 100, name: 'Gnosis' },
        { chainId: 8453, name: 'Base' },
      ],
    });
    window.electronAPI.resolveEnsAddress = jest.fn().mockResolvedValue({
      success: true, name: 'test.ses.eth', address: ADDRESS,
    });
    if (stage === 'gas') {
      window.wallet.estimateGas.mockImplementationOnce(() => pending.promise);
    } else {
      state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
      window.identity = { getStatus: jest.fn(() => pending.promise) };
    }
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    if (recipient !== ADDRESS) expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalledWith(recipient, 100);
    expect(stage === 'gas' ? window.wallet.estimateGas : window.identity.getStatus).toHaveBeenCalled();

    elements['send-chain-btn'].dispatch('click');
    elements['send-chain-list'].children[1].dispatch('click');
    pending.resolve(stage === 'gas' ? { success: true, gasLimit: '21000' } : { isUnlocked: true });
    await flush();

    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-general-error'].textContent).toBe('');
    expect(elements['send-continue-btn'].textContent).toBe('Continue');
    expect(elements['send-continue-btn'].disabled).toBe(false);
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  test.each([false, true])('automatic Touch ID waits for an accepted review (network changed: %s)', async (changeNetwork) => {
    const pending = deferred();
    const { mod, state, elements } = await loadSendScreen({
      chains: [{ chainId: 100, name: 'Gnosis' }, { chainId: 8453, name: 'Base' }],
    });
    state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    window.identity = {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }),
      getVaultMeta: jest.fn(() => pending.promise),
    };
    window.quickUnlock = {
      canUseTouchId: jest.fn().mockResolvedValue(true),
      isEnabled: jest.fn().mockResolvedValue(true),
      unlock: jest.fn().mockResolvedValue({ success: false, error: 'Touch ID cancelled' }),
    };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.identity.getVaultMeta).toHaveBeenCalled();
    if (changeNetwork) {
      elements['send-chain-btn'].dispatch('click');
      elements['send-chain-list'].children[1].dispatch('click');
    }
    pending.resolve({ userKnowsPassword: true });
    await flush();
    await jest.advanceTimersByTimeAsync(100);
    expect(window.quickUnlock.unlock).toHaveBeenCalledTimes(changeNetwork ? 0 : 1);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(changeNetwork);
  });

  test('editing a reviewed address and changing networks replaces its previous primary name', async () => {
    const { mod, elements } = await loadSendScreen({
      chains: [{ chainId: 100, name: 'Gnosis' }, { chainId: 8453, name: 'Base' }],
      reverseLookup: jest.fn()
        .mockResolvedValueOnce({ success: true, name: 'gnosis-only.eth' })
        .mockResolvedValueOnce({ success: true, name: 'base-only.eth' }),
    });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(reviewRecipientText(elements)).toContain('gnosis-only.eth');

    elements['send-edit-btn'].dispatch('click');
    elements['send-chain-btn'].dispatch('click');
    elements['send-chain-list'].children[1].dispatch('click');
    // Another network's currency: the amount is entered again (#1599).
    elements['send-amount'].value = '1';
    elements['send-amount'].dispatch('input');
    elements['send-continue-btn'].dispatch('click');
    await flush();

    expect(window.electronAPI.resolveEnsReverse).toHaveBeenLastCalledWith(ADDRESS, 8453);
    expect(reviewRecipientText(elements)).toContain('base-only.eth');
    expect(reviewRecipientText(elements)).not.toContain('gnosis-only.eth');
  });

  test('the send screen refuses to open over another surface\'s device confirmation', async () => {
    const { mod, flight, elements } = await loadSendScreen();

    // An x402 payment / dApp transaction is waiting on the device.
    const other = {};
    flight.beginSignatureFlight(other);

    mod.openSend();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
    expect(elements['send-input-view'].classList.contains('hidden')).toBe(true);

    // …and opens normally once the device has answered.
    flight.endSignatureFlight(other);
    mod.openSend();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
    expect(elements['send-input-view'].classList.contains('hidden')).toBe(false);
  });

  test('the explorer link opens a tab on click and on middle-click, never a popup', async () => {
    const { mod, elements, send } = await loadSendScreen();
    const { createTab } = await import('../tabs.js');

    await confirmFromReview(mod, elements);
    await flush();
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    const link = elements['send-explorer-link'];
    expect(link.href).toBe('https://ex/0xfeedface');

    const click = { button: 0, preventDefault: jest.fn() };
    link.dispatch('click', click);
    expect(click.preventDefault).toHaveBeenCalled();
    expect(createTab).toHaveBeenLastCalledWith('https://ex/0xfeedface', { background: false });

    // Middle-click arrives as auxclick; the chrome window denies the popup
    // target="_blank" would ask for, so without this it did nothing.
    const middle = { button: 1, preventDefault: jest.fn() };
    link.dispatch('auxclick', middle);
    expect(middle.preventDefault).toHaveBeenCalled();
    expect(createTab).toHaveBeenLastCalledWith('https://ex/0xfeedface', { background: true });
    expect(createTab).toHaveBeenCalledTimes(2);
  });
});

// freedom-core design 0016, SAFE-3: on the core's Safe backend, a deployed
// Safe whose setup the card's check didn't find unchanged (safe-status.js)
// can't send, as a Safe not yet activated can't.
describe("Send for a deployed Safe whose setup isn't settled", () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  test('blocked, saying why, while unsettled; available again once a check clears it', async () => {
    const { mod, state, elements } = await loadSendScreen();
    const utils = await import('./wallet-utils.js');
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    const button = elements['wallet-send-btn'];

    mod.updateSendAvailability();
    expect(button.disabled).toBe(false);

    const reason = "This account was changed outside Freedom, so Freedom can't sign for it.";
    utils.setSafeSetupUnsettled(7, reason);
    mod.updateSendAvailability();
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(reason);
    await expect(mod.openSend()).resolves.toEqual({ opened: false, reason });
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);

    // Another Safe's unsettled setup blocks only that Safe.
    utils.setSafeSetupUnsettled(7, null);
    utils.setSafeSetupUnsettled(8, reason);
    mod.updateSendAvailability();
    expect(button.disabled).toBe(false);
    expect(button.title).toBe('');

    // A Safe not yet activated says so first, as before.
    state.walletState.derivedWallets = [{ index: 8, type: 'safe', deployed: {} }];
    state.walletState.activeWalletIndex = 8;
    mod.updateSendAvailability();
    expect(button.title).toBe('Activate this account on Gnosis before sending');
  });
});

describe('send again after a failed send (5)', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const HELD = {
    intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1a01',
    chainId: 100,
    sender: ADDRESS,
    nonce: 7,
    hash: '0x' + 'ab'.repeat(32),
    state: 'held',
    attention: 'refused',
  };

  async function failedSend(reply) {
    const loaded = await loadSendScreen();
    const { mod, elements, send } = loaded;
    // The result views' titles, which the outcome rewrites.
    for (const [view, title] of [
      ['send-error-view', 'send-error-title'],
      ['send-success-view', 'send-success-title'],
    ]) {
      elements[view].appendChild(createElement('h3', { classes: [title] }));
    }
    window.wallet.intentResend = jest.fn();
    await confirmFromReview(mod, elements);
    await flush();
    send.resolve(reply);
    await flush();
    return loaded;
  }

  const title = (elements, view) =>
    elements[view].querySelector(`.${view.replace('-view', '-title')}`);

  test('a refused send says why, and Send again sends the same payment at its nonce', async () => {
    const { elements } = await failedSend({
      success: false,
      error: 'Insufficient funds for transaction',
      outcome: 'rejected',
      reasonClass: 'insufficient funds',
      intentId: HELD.intentId,
      intent: HELD,
    });
    expect(elements['send-error-view'].classList.contains('hidden')).toBe(false);
    expect(title(elements, 'send-error-view').textContent).toBe('Refused by the network');
    expect(elements['send-error-text'].textContent).toBe(
      'The network refused it: insufficient funds'
    );
    expect(elements['send-retry-btn'].textContent).toBe('Send again');

    window.wallet.intentResend.mockResolvedValue({
      success: true,
      outcome: 'sent',
      resent: true,
      explorerUrl: 'https://ex/0xab',
    });
    elements['send-retry-btn'].dispatch('click');
    await flush();

    // Confirmed as the held payment main reported, then sent again; no new
    // payment is signed.
    expect(window.wallet.confirmSigning).toHaveBeenLastCalledWith('intent-resend', null, {
      intentId: HELD.intentId,
      chainId: 100,
      sender: ADDRESS,
      nonce: 7,
      hash: HELD.hash,
    });
    expect(window.wallet.intentResend).toHaveBeenCalledWith(HELD.intentId, {
      confirmation: 'confirm-token',
    });
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    expect(elements['send-success-view'].classList.contains('hidden')).toBe(false);
    expect(title(elements, 'send-success-view').textContent).toBe('Transaction Sent');
  });

  test('a payment that never left is said so, and a second refusal keeps Send again', async () => {
    const { elements } = await failedSend({
      success: false,
      error: 'Myotis is not ready',
      outcome: 'not_sent',
      intentId: HELD.intentId,
      intent: { ...HELD, attention: 'not-sent' },
    });
    expect(title(elements, 'send-error-view').textContent).toBe('Not sent');
    expect(elements['send-error-text'].textContent).toBe('Not sent; nothing left this computer');

    window.wallet.intentResend.mockResolvedValue({
      success: false,
      error: 'Insufficient funds for transaction',
      outcome: 'rejected',
      reasonClass: 'insufficient funds',
      intent: HELD,
    });
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(elements['send-error-text'].textContent).toBe(
      'The network refused it: insufficient funds'
    );
    expect(elements['send-retry-btn'].textContent).toBe('Send again');
    expect(elements['send-retry-btn'].disabled).toBe(false);
  });

  test('a send that may have gone out is shown as sent, waiting', async () => {
    const { elements } = await failedSend({
      success: true,
      hash: HELD.hash,
      outcome: 'uncertain',
      intentId: HELD.intentId,
      explorerUrl: 'https://ex/0xab',
    });
    expect(elements['send-success-view'].classList.contains('hidden')).toBe(false);
    expect(title(elements, 'send-success-view').textContent).toBe('Sent, waiting for confirmation');
  });

  test('a failure before any payment existed goes back to the form, as before', async () => {
    const { elements } = await failedSend({ success: false, error: 'Rejected on the Ledger' });
    expect(elements['send-error-text'].textContent).toBe('Rejected on the Ledger');
    expect(elements['send-retry-btn'].textContent).toBe('Try Again');
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(window.wallet.intentResend).not.toHaveBeenCalled();
    expect(elements['send-input-view'].classList.contains('hidden')).toBe(false);
  });

  // 709-B1: once a send has an intent, Retry only ever sends that payment
  // again, or closes: it never goes back to the form, whose Confirm would
  // sign the payment again at the next nonce.
  const refused = { success: false, outcome: 'rejected', intentId: HELD.intentId, intent: HELD };
  const isShown = (elements, view) => !elements[view].classList.contains('hidden');
  const formReachable = (elements) =>
    isShown(elements, 'send-input-view') || isShown(elements, 'send-review-view');
  const resendBindings = () =>
    window.wallet.confirmSigning.mock.calls
      .filter(([kind]) => kind === 'intent-resend')
      .map(([, , payload]) => payload);

  test('an authorization refusal with no word on the payment keeps Send again, never the form', async () => {
    const { elements } = await failedSend(refused);
    // The reviewer's reply shape: the refusal names nothing.
    window.wallet.intentResend.mockResolvedValue({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
      error: 'Signing was not confirmed: confirmation expired',
    });
    for (let press = 0; press < 3; press += 1) {
      elements['send-retry-btn'].dispatch('click');
      await flush();
      expect(elements['send-retry-btn'].textContent).toBe('Send again');
      expect(formReachable(elements)).toBe(false);
    }
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(3);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a lapsed or stale confirmation is minted again against main's current hash, once", async () => {
    const { elements } = await failedSend(refused);
    const replaced = { ...HELD, hash: '0x' + 'cd'.repeat(32) };
    window.wallet.intentResend
      .mockResolvedValueOnce({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
        error: 'Signing was not confirmed',
        intentId: HELD.intentId,
        intent: replaced,
      })
      .mockResolvedValueOnce({ success: true, hash: replaced.hash, outcome: 'sent', resent: true });
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(resendBindings().map((binding) => binding.hash)).toEqual([HELD.hash, replaced.hash]);
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(2);
    expect(isShown(elements, 'send-success-view')).toBe(true);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  test('a refusal with the payment unchanged asks nothing more (APS-4), still offering Send again', async () => {
    const { elements } = await failedSend(refused);
    window.wallet.intentResend.mockResolvedValue({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
      error: 'Signing was not confirmed',
      intentId: HELD.intentId,
      intent: HELD,
    });
    elements['send-retry-btn'].dispatch('click');
    await flush();
    // The user decided in the panel: no second prompt they didn't cause.
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(1);
    expect(elements['send-retry-btn'].textContent).toBe('Send again');
    expect(formReachable(elements)).toBe(false);
  });

  test('no reply at all (a confirmation main refused to mint, a failed IPC) keeps the payment', async () => {
    const { elements } = await failedSend(refused);
    window.wallet.confirmSigning.mockResolvedValueOnce({
      success: false,
      error: 'Invalid transaction hash',
    });
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(window.wallet.intentResend).not.toHaveBeenCalled();
    expect(elements['send-retry-btn'].textContent).toBe('Send again');
    window.wallet.intentResend.mockRejectedValueOnce(new Error('IPC channel closed'));
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(elements['send-retry-btn'].textContent).toBe('Send again');
    expect(formReachable(elements)).toBe(false);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  test('a payment main reports settled or unknown closes: Retry closes the screen, never the form', async () => {
    for (const reply of [
      {
        success: false,
        code: 'INTENT_NOT_HELD',
        error: 'This payment is already settled.',
        intentId: HELD.intentId,
        intent: { ...HELD, state: 'settled' },
      },
      {
        success: false,
        code: 'INTENT_UNKNOWN',
        error: "This payment is not in the wallet's records.",
      },
    ]) {
      const { elements } = await failedSend(refused);
      window.wallet.intentResend.mockResolvedValue(reply);
      elements['send-retry-btn'].dispatch('click');
      await flush();
      expect(elements['send-error-text'].textContent).toBe(reply.error);
      expect(elements['send-retry-btn'].textContent).toBe('Close');
      elements['send-retry-btn'].dispatch('click');
      await flush();
      expect(isShown(elements, 'sidebar-send')).toBe(false);
      expect(formReachable(elements)).toBe(false);
      expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    }
  });

  // D13: a phone signs and broadcasts itself, so a lost answer leaves the
  // payment possibly sent. Trying again would ask the phone to pay again.
  test("a phone's lost answer is an unknown outcome: check the phone, then Close, never the form", async () => {
    const message =
      "No answer came back from your phone, so it's unknown whether this payment was sent. " +
      "Check your phone's wallet before you try again.";
    const { elements } = await failedSend({
      success: false,
      code: 'REMOTE_OUTCOME_UNKNOWN',
      error: message,
    });
    expect(title(elements, 'send-error-view').textContent).toBe('Outcome unknown');
    expect(elements['send-error-text'].textContent).toBe(message);
    expect(elements['send-retry-btn'].textContent).toBe('Close');

    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(isShown(elements, 'sidebar-send')).toBe(false);
    expect(formReachable(elements)).toBe(false);
    expect(window.wallet.intentResend).not.toHaveBeenCalled();
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a phone's own refusal is a known outcome and goes back to the form, as before", async () => {
    const { elements } = await failedSend({
      success: false,
      code: 'REMOTE_USER_REJECTED',
      error: 'Request rejected on your phone.',
    });
    expect(title(elements, 'send-error-view').textContent).toBe('Transaction Failed');
    expect(elements['send-retry-btn'].textContent).toBe('Try Again');
  });

  test('a first send naming a payment main no longer holds closes too', async () => {
    const { elements } = await failedSend({ ...refused, intent: { ...HELD, state: 'voided' } });
    expect(elements['send-retry-btn'].textContent).toBe('Close');
  });

  // 709-M1: a resend's late result belongs to the screen it started on.
  async function screenBWithItsOwnHeldPayment(loaded) {
    const { mod, elements } = loaded;
    mod.closeSend();
    await mod.openSend({ recipient: '0x' + '22'.repeat(20), chainId: 100, amount: '0.99' });
    const heldB = {
      ...HELD,
      intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1b02',
      nonce: 8,
      hash: '0x' + 'bc'.repeat(32),
    };
    window.wallet.sendTransaction.mockResolvedValueOnce({
      success: false,
      error: 'Refused B',
      outcome: 'rejected',
      intentId: heldB.intentId,
      intent: heldB,
    });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();
    elements['send-confirm-btn'].dispatch('click');
    await flush();
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(2);
    expect(elements['send-retry-btn'].textContent).toBe('Send again');
    return heldB;
  }

  test("a delayed refusal of A's resend leaves B's screen and its Send again alone", async () => {
    const loaded = await failedSend(refused);
    const { elements } = loaded;
    const later = deferred();
    window.wallet.intentResend.mockReturnValueOnce(later.promise);
    elements['send-retry-btn'].dispatch('click');
    await flush();

    const heldB = await screenBWithItsOwnHeldPayment(loaded);
    const textB = elements['send-error-text'].textContent;
    later.resolve({
      success: false,
      error: 'Refused A',
      outcome: 'rejected',
      intentId: HELD.intentId,
      intent: HELD,
    });
    await flush();
    expect(elements['send-error-text'].textContent).toBe(textB);
    expect(elements['send-retry-btn'].textContent).toBe('Send again');

    // B's Send again sends B.
    window.wallet.intentResend.mockResolvedValue({
      success: true,
      hash: heldB.hash,
      outcome: 'sent',
    });
    elements['send-retry-btn'].dispatch('click');
    await flush();
    expect(window.wallet.intentResend).toHaveBeenLastCalledWith(heldB.intentId, expect.any(Object));
    expect(resendBindings().at(-1)).toMatchObject({
      intentId: heldB.intentId,
      nonce: 8,
      hash: heldB.hash,
    });
  });

  test("a delayed success of A's resend doesn't paint into B's screen", async () => {
    const loaded = await failedSend(refused);
    const { elements } = loaded;
    const later = deferred();
    window.wallet.intentResend.mockReturnValueOnce(later.promise);
    elements['send-retry-btn'].dispatch('click');
    await flush();
    await screenBWithItsOwnHeldPayment(loaded);
    later.resolve({ success: true, hash: HELD.hash, outcome: 'sent', resent: true });
    await flush();
    expect(isShown(elements, 'send-success-view')).toBe(false);
    expect(isShown(elements, 'send-error-view')).toBe(true);
  });

  test('a delayed result after the screen closed paints nothing', async () => {
    const loaded = await failedSend(refused);
    const { mod, elements } = loaded;
    const later = deferred();
    window.wallet.intentResend.mockReturnValueOnce(later.promise);
    elements['send-retry-btn'].dispatch('click');
    await flush();
    mod.closeSend();
    // No outcome: a repaint would show this text.
    later.resolve({ success: false, error: 'Refused A', intentId: HELD.intentId, intent: HELD });
    await flush();
    expect(isShown(elements, 'sidebar-send')).toBe(false);
    expect(isShown(elements, 'send-error-view')).toBe(true); // as it was left: the screen itself is hidden
    expect(elements['send-error-text'].textContent).not.toBe('Refused A');
  });
});

describe('send review: a payment that would wait behind a held one (D11)', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const waiting = (overrides) => ({
    intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1a01',
    chainId: 100,
    sender: ADDRESS,
    nonce: 7,
    hash: '0x' + 'ab'.repeat(32),
    state: 'held',
    kind: 'wallet-send',
    walletIndex: 0,
    fields: {
      type: 0,
      to: ADDRESS,
      value: '450000000000000000',
      data: '0x',
      gasLimit: '21000',
      gasPrice: '1',
    },
    attention: 'refused',
    lastOutcome: { outcome: 'rejected', reasonClass: 'insufficient funds' },
    receipt: null,
    ...overrides,
  });

  async function review(intents) {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    elements['send-held-warning'] = createElement('div', { classes: ['hidden'] });
    elements['send-held-warning-text'] = createElement('span');
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    window.wallet.intentsList = jest.fn().mockResolvedValue({ success: true, intents });
    await mod.openSend({
      chainId: 100,
      tokenKey: 'gnosis-native',
      recipient: ADDRESS,
      amount: '0.45',
    });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    await flush();
    await flush();
    return elements;
  }

  const shown = (elements) => !elements['send-held-warning'].classList.contains('hidden');

  test('names the held payment and its nonce', async () => {
    const elements = await review([waiting()]);
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    expect(shown(elements)).toBe(true);
    expect(elements['send-held-warning-text'].textContent).toBe(
      "This payment will wait behind an earlier one that hasn't gone through yet: " +
        '0.45 xDAI to 0x1111…1111 (nonce 7). Send that one again or raise its fee first, ' +
        'from Payments waiting.'
    );
  });

  test('says nothing for a payment that is only waiting to be mined, mined, or elsewhere', async () => {
    for (const intents of [
      [],
      [waiting({ attention: 'uncertain' })],
      [waiting({ attention: 'sent' })],
      [waiting({ receipt: 'confirmed' })],
      [waiting({ chainId: 1 })],
      [waiting({ sender: '0x2222222222222222222222222222222222222222' })],
    ]) {
      const elements = await review(intents);
      expect({ intents, shown: shown(elements) }).toEqual({ intents, shown: false });
    }
  });

  // Codex's fourth review of #1599: a review left by Edit hears nothing of
  // its held-payment read.
  test('a held-payment read answering after Edit shows no warning on the form or a hidden review', async () => {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    elements['send-held-warning'] = createElement('div', { classes: ['hidden'] });
    elements['send-held-warning-text'] = createElement('span');
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    let answer;
    window.wallet.intentsList = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 3; i += 1) await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    elements['send-edit-btn'].dispatch('click');
    answer({ success: true, intents: [waiting()] });
    for (let i = 0; i < 3; i += 1) await flush();
    expect(shown(elements)).toBe(false);
  });

  test('a held-payment read answering after another screen took the sidebar shows no warning on the hidden review', async () => {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    elements['send-held-warning'] = createElement('div', { classes: ['hidden'] });
    elements['send-held-warning-text'] = createElement('span');
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    let answer;
    window.wallet.intentsList = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 3; i += 1) await flush();
    state.takeSidebar();
    answer({ success: true, intents: [waiting()] });
    for (let i = 0; i < 3; i += 1) await flush();
    expect(shown(elements)).toBe(false);
  });
});

describe('send review: the fee check at confirmation (design 0005, A)', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const ABOVE = {
    maxCost: '21000000000000000',
    comparable: true,
    ratio: '20',
    above: true,
    autoApprove: false,
  };

  async function review(verdict) {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    window.wallet.intentsList = jest.fn().mockResolvedValue({ success: true, intents: [] });
    if (verdict !== undefined) {
      window.wallet.feeCheck.mockResolvedValue({ success: true, feeCheck: verdict });
    }
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    await flush();
    await flush();
    return loaded;
  }

  const shown = (element) => !element.classList.contains('hidden');
  const confirm = async (elements) => {
    elements['send-confirm-btn'].dispatch('click');
    await flush();
    await flush();
  };

  test("a fee check answering after Edit writes nothing: no warning, no figure on a review that isn't up", async () => {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    window.wallet.intentsList = jest.fn().mockResolvedValue({ success: true, intents: [] });
    let answer;
    window.wallet.feeCheck = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 3; i += 1) await flush();
    elements['send-edit-btn'].dispatch('click');
    answer({ success: true, feeCheck: ABOVE });
    for (let i = 0; i < 3; i += 1) await flush();
    expect(shown(elements['send-fee-warning'])).toBe(false);
    expect(elements['send-fee-warning-text'].textContent).not.toContain('20×');
  });

  test('the review shows the most the payment can cost, and how its fee compares', async () => {
    const { elements } = await review();
    expect(window.wallet.feeCheck).toHaveBeenCalledWith({ chainId: 100, gasLimit: '21000', gasPrice: '1' });
    expect(elements['send-review-fee-max'].textContent).toBe('Up to 0.000000001 xDAI');
    expect(elements['send-review-fee-note'].textContent).toBe("About 1× today's network fee");
    expect(shown(elements['send-fee-warning'])).toBe(false);
    await confirm(elements);
    // One press sends, with no answer to the fee check.
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith(
      'wallet-send',
      null,
      expect.objectContaining({ gasPrice: '1', gasLimit: '21000' }),
      expect.any(Object)
    );
    // No answer to the fee check goes along: only the reviewed account (#1599).
    expect(window.wallet.confirmSigning.mock.calls[0][3]).toEqual({ expectAccount: { index: 0, address: ADDRESS }, asset: expect.objectContaining({ address: null, decimals: 18 }) });
  });

  // Review of #794, round 1: a press before main's verdict arrives signs
  // nothing; Confirm waits until the verdict is shown.
  test('Confirm waits for the fee check: a press before its answer signs nothing', async () => {
    let answer;
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    window.wallet.intentsList = jest.fn().mockResolvedValue({ success: true, intents: [] });
    window.wallet.feeCheck.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 3; i += 1) await flush();
    expect(window.wallet.feeCheck).toHaveBeenCalled();
    expect(elements['send-confirm-btn'].disabled).toBe(true);
    await confirm(elements);
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(shown(elements['send-review-view'])).toBe(true);

    answer({ success: true, feeCheck: { maxCost: '21000', comparable: true, ratio: '1', above: false } });
    await flush();
    expect(elements['send-review-fee-note'].textContent).toBe("About 1× today's network fee");
    expect(elements['send-confirm-btn'].disabled).toBe(false);
    await confirm(elements);
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
  });

  test("main's fee check failing: the most it can cost and couldn't compare, then Confirm", async () => {
    const loaded = await loadSendScreen();
    const { mod, state, elements } = loaded;
    state.walletState.registeredChains[100].nativeSymbol = 'xDAI';
    window.wallet.intentsList = jest.fn().mockResolvedValue({ success: true, intents: [] });
    window.wallet.feeCheck.mockRejectedValue(new Error('main gone'));
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['send-review-fee-max'].textContent).toBe('Up to 0.000000001 xDAI');
    expect(elements['send-review-fee-note'].textContent).toBe(
      "Couldn't compare this fee with today's network fee"
    );
    expect(elements['send-confirm-btn'].disabled).toBe(false);
    await confirm(elements);
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
  });

  test("no reference: the most it can cost, and that it couldn't be compared", async () => {
    const { elements } = await review({ maxCost: '21000', comparable: false, ratio: null, above: false });
    expect(elements['send-review-fee-note'].textContent).toBe(
      "Couldn't compare this fee with today's network fee"
    );
    await confirm(elements);
    expect(window.wallet.sendTransaction).toHaveBeenCalled();
  });

  test('a fee far above today’s goes to the approvals panel at the first press (APS-4)', async () => {
    const { elements } = await review(ABOVE);
    expect(shown(elements['send-fee-warning'])).toBe(true);
    expect(elements['send-fee-warning-text'].textContent).toBe(
      "This network fee is 20× today's network fee."
    );
    expect(elements['send-review-fee-max'].textContent).toBe('Up to 0.021 xDAI');
    // One press: main asks in the panel, twice for such a fee, and reads no
    // acknowledgement of the chrome's.
    await confirm(elements);
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
    expect(window.wallet.confirmSigning.mock.calls[0][0]).toBe('wallet-send');
    // No answer to the fee check goes along: only the reviewed account (#1599).
    expect(window.wallet.confirmSigning.mock.calls[0][3]).toEqual({ expectAccount: { index: 0, address: ADDRESS }, asset: expect.objectContaining({ address: null, decimals: 18 }) });
    expect(elements['send-confirm-btn'].textContent).toBe('Confirm & Send');
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });

  test("a fee newly above at the press: main mints nothing, and the review shows its verdict", async () => {
    const { elements } = await review();
    window.wallet.confirmSigning
      .mockResolvedValueOnce({
        success: false,
        code: 'FEE_CHECK_ASK_AGAIN',
        error: "The network fee is 20× today's network fee. Confirm it again to send.",
        feeCheck: { ...ABOVE, askAgain: true },
      })
      .mockResolvedValue({ success: true, token: 'confirm-token' });
    await confirm(elements);
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    // Back on the review, with main's verdict.
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    expect(elements['send-error-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-confirm-btn'].textContent).toBe('Confirm & Send');
    expect(elements['send-confirm-btn'].disabled).toBe(false);
    expect(elements['send-fee-warning-text'].textContent).toBe(
      "This network fee is 20× today's network fee."
    );
    // The next press goes on to main again, which asks in the panel.
    await confirm(elements);
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(2);
    // No answer to the fee check goes along: only the reviewed account (#1599).
    expect(window.wallet.confirmSigning.mock.calls[1][3]).toEqual({ expectAccount: { index: 0, address: ADDRESS }, asset: expect.objectContaining({ address: null, decimals: 18 }) });
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

// freedom-core design 0012, "Unverified payments": a phone account's payment
// whose transaction the wallet hasn't seen yet is sent from the phone, not
// checked, and the screen says so rather than "Transaction Sent".
describe("a phone payment's result", () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const { PHONE_CHECK } = require('./intent-texts.js');

  async function sent(reply) {
    const { mod, elements, send } = await loadSendScreen();
    const view = elements['send-success-view'];
    view.appendChild(createElement('h3', { classes: ['send-success-title'] }));
    view.appendChild(createElement('p', { classes: ['send-success-text'] }));
    await confirmFromReview(mod, elements);
    await flush();
    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface', ...reply });
    await flush();
    return {
      shown: !view.classList.contains('hidden'),
      title: view.querySelector('.send-success-title').textContent,
      text: view.querySelector('.send-success-text').textContent,
    };
  }

  test.each(['unverified', 'unknown'])('%s: sent from the phone, and not called checked', async (phoneCheck) => {
    const result = await sent({ phoneCheck });
    expect(result).toEqual({
      shown: true,
      title: PHONE_CHECK[phoneCheck].title,
      text: PHONE_CHECK[phoneCheck].note,
    });
    expect(result.title).not.toBe('Transaction Sent');
  });

  test('verified at the answer: sent, as any other payment', async () => {
    expect(await sent({ phoneCheck: 'verified' })).toEqual({
      shown: true,
      title: 'Transaction Sent',
      text: 'Your transaction has been broadcast to the network.',
    });
  });
});

describe('round 17, A: one Send session', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    jest.dontMock('./safe-signing.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const BALANCE = { formatted: '10', raw: '10000000000000000000' };

  test.each(['answers', 'fails'])('an old MAX whose gas price %s after a reopen writes nothing into the new prefill, and the new screen\'s MAX is ready', async (outcome) => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.getGasPrice = jest.fn(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    await flush();
    expect(elements['send-max-btn'].disabled).toBe(true);
    // Setup's prefill opens Send again, for the node's figure.
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    expect(elements['send-max-btn'].disabled).toBe(false);
    expect(elements['send-max-btn'].textContent).toBe('MAX');
    if (outcome === 'answers') gas.resolve({ gasPrice: '1' });
    else gas.reject(new Error('rpc down'));
    await flush();
    expect(elements['send-amount'].value).toBe('0.45');
    expect(elements['send-max-btn'].disabled).toBe(false);
  });

  test('a typed amount replaces a MAX still being worked out', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.getGasPrice = jest.fn(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    await flush();
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    gas.resolve({ gasPrice: '1' });
    await flush();
    expect(elements['send-amount'].value).toBe('2');
  });

  // Codex's eleventh review of #1599: a Safe Send still reading its waiting
  // transaction holds the sidebar, so a payment held back waits for it.
  test('a Safe opening holds the sidebar while it reads its waiting transaction, and lets go after', async () => {
    const { mod, state } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    const answer = deferred();
    window.wallet.safeState = jest.fn(() => answer.promise);
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await flush();
    expect(window.wallet.safeState).toHaveBeenCalled();
    expect(state.sidebarClaimPending()).toBe(true);
    answer.resolve({ success: false, error: 'node away' });
    await opening;
    expect(state.sidebarClaimPending()).toBe(false);
  });

  test.each([
    ['Receive', async () => { const receive = await import('./receive.js'); receive.openReceive().catch(() => {}); }],
    ['Wallet Settings', async (_mod, state) => state.endSendSession()],
    ['a wallet switch', async (_mod, state) => state.endSendSession()],
  ])("a Safe opening superseded by %s opens no board and touches no form", async (_label, takeOver) => {
    const safeBoard = jest.fn();
    jest.doMock('./safe-signing.js', () => ({ openSafeSigningBoard: safeBoard }));
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    const answer = deferred();
    window.wallet.safeState = jest.fn(() => answer.promise);
    elements['send-recipient'].value = 'untouched';
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await takeOver(mod, state);
    answer.resolve({ success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } });
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(safeBoard).not.toHaveBeenCalled();
    expect(elements['send-recipient'].value).toBe('untouched');
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test.each(['answers', 'fails'])('typing in the recipient while a name resolves ends that preparation, whether the lookup %s: no review, no error, Continue ready, and a later Continue stays busy', async (outcome) => {
    const { mod, elements } = await loadSendScreen();
    const lookup = deferred();
    const second = deferred();
    window.electronAPI.resolveEnsAddress = jest.fn().mockImplementationOnce(() => lookup.promise).mockImplementationOnce(() => second.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalled();
    elements['send-recipient'].value = 'pay.et';
    elements['send-recipient'].dispatch('input');
    expect(elements['send-continue-btn'].textContent).toBe('Continue');
    // A new Continue for the edited name, still resolving.
    elements['send-recipient'].value = 'pay2.eth';
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(elements['send-continue-btn'].disabled).toBe(true);
    if (outcome === 'answers') lookup.resolve({ success: false, error: 'No address found' });
    else lookup.resolve(Promise.reject(new Error('resolver down')));
    await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-recipient-error'].textContent).toBe('');
    // The old preparation's cleanup leaves the busy Continue be.
    expect(elements['send-continue-btn'].disabled).toBe(true);
    second.resolve({ success: false, error: 'No address found' });
    await flush();
    expect(elements['send-continue-btn'].disabled).toBe(false);
  });

  test('another asset picked while gas is read ends that preparation', async () => {
    const other = { key: 'gnosis-usdc', symbol: 'USDC', decimals: 6, address: '0x' + '2'.repeat(40), chainId: 100 };
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, elements } = await loadSendScreen({ tokens: [native, other] });
    const gas = deferred();
    window.wallet.estimateGas.mockImplementationOnce(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.wallet.estimateGas).toHaveBeenCalled();
    elements['send-asset-btn'].dispatch('click');
    elements['send-asset-list'].children[1].dispatch('click');
    gas.resolve({ success: true, gasLimit: '21000' });
    await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-general-error'].textContent).toBe('');
    expect(elements['send-continue-btn'].textContent).toBe('Continue');
  });

  test("an ethereum: link's amount goes on the chain's own coin, named by key, never a token picked first", async () => {
    const usdc = { key: '100:usdc', symbol: 'USDC', decimals: 6, address: '0x' + '2'.repeat(40), chainId: 100 };
    const native = { key: '100:native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, elements } = await loadSendScreen({ tokens: [usdc, native] });
    await mod.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '1' });
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('1');
    // No coin of that chain here: no amount on the token.
    const { mod: other, elements: els } = await loadSendScreen({ tokens: [usdc] });
    await other.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '1' });
    expect(els['send-amount'].value).toBe('');
  });

  test.each(['refused', 'failed'])('an unlock %s after another screen took the sidebar paints nothing', async (outcome) => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    const unlock = deferred();
    window.identity = {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }),
      getVaultMeta: jest.fn().mockResolvedValue({ userKnowsPassword: true }),
      unlock: jest.fn(() => unlock.promise),
    };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(false), isEnabled: jest.fn().mockResolvedValue(false) };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    for (let i = 0; i < 6; i += 1) await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    elements['send-password-input'].value = 'secret';
    elements['send-password-submit'].dispatch('click');
    await flush();
    expect(window.identity.unlock).toHaveBeenCalled();
    state.takeSidebar();
    if (outcome === 'refused') unlock.resolve({ success: false, error: 'Incorrect password' });
    else unlock.reject(new Error('vault busy'));
    await flush();
    expect(elements['send-unlock-error'].textContent).toBe('');
  });
});

// Codex round 18 on #1571: older Send work and the sidebar. One handoff
// (takeSidebar) ends the Send session for every screen that takes the
// sidebar, an opening is tied to its account, and every continuation
// checks the session, preparation or review it belongs to.
describe('round 18: one sidebar handoff, one review at a time', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    jest.dontMock('./safe-signing.js');
    jest.dontMock('./safe-status.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const BALANCE = { formatted: '10', raw: '10000000000000000000' };
  const settle = async (times = 6) => {
    for (let i = 0; i < times; i += 1) await flush();
  };
  const reviewShown = (elements) => !elements['send-review-view'].classList.contains('hidden');
  const continueToReview = async (elements) => {
    elements['send-continue-btn'].dispatch('click');
    await settle();
    expect(reviewShown(elements)).toBe(true);
  };
  const edit = (elements) => elements['send-edit-btn'].dispatch('click');
  // The real wallet selector on the same wallet state as the Send screen.
  const loadSelector = async () => {
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    return import('./wallet-selector.js');
  };
  // A vault account whose vault is locked: the review asks for an unlock.
  const lockedReview = async ({ touchId = false } = {}) => {
    const screen = await loadSendScreen();
    screen.state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    window.identity = {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }),
      getVaultMeta: jest.fn().mockResolvedValue({ userKnowsPassword: true }),
      unlock: jest.fn().mockResolvedValue({ success: false, error: 'Incorrect password' }),
    };
    window.quickUnlock = {
      canUseTouchId: jest.fn().mockResolvedValue(touchId),
      isEnabled: jest.fn().mockResolvedValue(touchId),
      unlock: jest.fn().mockResolvedValue({ success: false, error: 'Touch ID cancelled' }),
    };
    await screen.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(screen.elements);
    expect(screen.elements['send-unlock-section'].classList.contains('hidden')).toBe(false);
    return screen;
  };

  // 1 · Amount edits
  test.each([['changed', '0.5'], ['emptied', '']])("an amount %s while a name lookup succeeds slowly ends that preparation: no review of the old amount, and a fresh Continue takes the form as it is", async (_label, edited) => {
    const { mod, elements } = await loadSendScreen();
    const lookup = deferred();
    window.electronAPI.resolveEnsAddress = jest
      .fn()
      .mockImplementationOnce(() => lookup.promise)
      .mockResolvedValue({ success: true, name: 'pay.eth', address: ADDRESS });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '5' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    elements['send-amount'].value = edited;
    elements['send-amount'].dispatch('input');
    expect(elements['send-continue-btn'].disabled).toBe(false);
    expect(elements['send-continue-btn'].textContent).toBe('Continue');
    lookup.resolve({ success: true, name: 'pay.eth', address: ADDRESS });
    await settle();
    expect(reviewShown(elements)).toBe(false);
    expect(window.wallet.parseAmount).not.toHaveBeenCalled();

    elements['send-continue-btn'].dispatch('click');
    await settle();
    if (edited) {
      expect(window.wallet.parseAmount).toHaveBeenCalledTimes(1);
      expect(window.wallet.parseAmount).toHaveBeenCalledWith('0.5', 18);
      expect(elements['send-review-amount'].textContent).toBe('0.5 xDAI');
    } else {
      expect(window.wallet.parseAmount).not.toHaveBeenCalled();
      expect(elements['send-amount-error'].textContent).toBe('Amount is required');
      expect(reviewShown(elements)).toBe(false);
    }
  });

  test('MAX pressed while Continue prepares ends that preparation: the next Continue reviews MAX\'s figure, as the form shows it', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.estimateGas.mockImplementationOnce(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '5' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    expect(window.wallet.estimateGas).toHaveBeenCalledTimes(1);
    elements['send-max-btn'].dispatch('click');
    expect(elements['send-continue-btn'].disabled).toBe(false);
    await settle();
    const max = elements['send-amount'].value;
    expect(max).not.toBe('5');
    gas.resolve({ success: true, gasLimit: '21000' });
    await settle();
    expect(reviewShown(elements)).toBe(false);

    await continueToReview(elements);
    expect(window.wallet.parseAmount).toHaveBeenLastCalledWith(max, 18);
    // Continue fixes a native MAX from the gas it is sent with (#1608): the
    // review and the field show the same figure, MAX's estimate refined.
    expect(elements['send-review-amount'].textContent).toBe(`${elements['send-amount'].value} xDAI`);
  });

  test('Continue pressed while MAX works out its figure takes the amount on the form: MAX writes nothing after, and its button is ready', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.getGasPrice.mockImplementationOnce(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '2' });
    elements['send-max-btn'].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    await continueToReview(elements);
    expect(elements['send-max-btn'].disabled).toBe(false);
    expect(elements['send-max-btn'].textContent).toBe('MAX');
    expect(elements['send-review-amount'].textContent).toBe('2 xDAI');
    gas.resolve({ gasPrice: '1' });
    await settle();
    // Edit brings back what was reviewed.
    expect(elements['send-amount'].value).toBe('2');
  });

  test('Continue pressed while a second MAX works out its figure takes the first MAX on the form, fixed as a MAX', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    await settle();
    expect(elements['send-amount'].value).not.toBe('');
    const gas = deferred();
    window.wallet.getGasPrice.mockImplementationOnce(() => gas.promise);
    elements['send-max-btn'].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    await continueToReview(elements);
    // Still a MAX: its fee, the L1 fee included, is kept back from the gas
    // it is sent with, and the review and the field show the same figure.
    expect(window.wallet.estimateGas).toHaveBeenCalledWith(expect.objectContaining({ includeL1Fee: true }));
    expect(elements['send-review-amount'].textContent).toBe(`${elements['send-amount'].value} xDAI`);
    const reviewed = elements['send-amount'].value;
    gas.resolve({ gasPrice: '1' });
    await settle();
    expect(elements['send-amount'].value).toBe(reviewed);
  });

  // 2 · MAX left disabled
  test('a typed amount while MAX waits for its gas price frees MAX at once; the old answer neither writes nor frees a newer, busy MAX', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const first = deferred();
    const second = deferred();
    window.wallet.getGasPrice = jest.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    expect(elements['send-max-btn'].disabled).toBe(false);
    expect(elements['send-max-btn'].textContent).toBe('MAX');

    elements['send-max-btn'].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    first.resolve({ gasPrice: '1' });
    await settle();
    expect(elements['send-max-btn'].disabled).toBe(true);
    expect(elements['send-amount'].value).toBe('2');
    second.resolve({ gasPrice: '1' });
    await settle();
    expect(elements['send-max-btn'].disabled).toBe(false);
    expect(elements['send-amount'].value).not.toBe('2');
  });

  test.each(['asset', 'chain'])('another %s picked while MAX waits frees MAX at once, and its answer writes nothing', async (what) => {
    const usdc = { key: 'gnosis-usdc', symbol: 'USDC', decimals: 6, address: '0x' + '2'.repeat(40), chainId: 100 };
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements } = await loadSendScreen({
      tokens: [native, usdc],
      chains: [{ chainId: 100, name: 'Gnosis' }, { chainId: 8453, name: 'Base' }],
    });
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.getGasPrice = jest.fn(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    elements[`send-${what}-btn`].dispatch('click');
    elements[`send-${what}-list`].children[1].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(false);
    expect(elements['send-max-btn'].textContent).toBe('MAX');
    gas.resolve({ gasPrice: '1' });
    await settle();
    expect(elements['send-amount'].value).toBe('');
  });

  // 5 · No-op selections; and the ordinary flow: a slow, current lookup completes
  test.each(['asset', 'chain'])('picking the %s already selected leaves a slow name lookup be: it still reaches review', async (what) => {
    const { mod, elements } = await loadSendScreen({
      chains: [{ chainId: 100, name: 'Gnosis' }, { chainId: 8453, name: 'Base' }],
    });
    const lookup = deferred();
    window.electronAPI.resolveEnsAddress = jest.fn(() => lookup.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    elements[`send-${what}-btn`].dispatch('click');
    elements[`send-${what}-list`].children[0].dispatch('click');
    expect(elements['send-continue-btn'].disabled).toBe(true);
    lookup.resolve({ success: true, name: 'pay.eth', address: ADDRESS });
    await settle();
    expect(reviewShown(elements)).toBe(true);
    expect(elements['send-review-amount'].textContent).toBe('1 xDAI');
  });

  test('picking the asset already selected leaves a MAX on its way be', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    const gas = deferred();
    window.wallet.getGasPrice = jest.fn(() => gas.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    elements['send-asset-btn'].dispatch('click');
    elements['send-asset-list'].children[0].dispatch('click');
    expect(elements['send-max-btn'].disabled).toBe(true);
    gas.resolve({ gasPrice: '1' });
    await settle();
    expect(elements['send-amount'].value).not.toBe('');
    expect(elements['send-max-btn'].disabled).toBe(false);
  });

  // 4 · Wallet selection order, and the same account again
  const SAFE_A = { index: 7, type: 'safe', name: 'Safe A', address: '0x' + 'a7'.repeat(20), deployed: { 100: true } };
  const WALLET_B = { index: 1, type: 'ledger', name: 'Ledger B', address: '0x' + 'b1'.repeat(20) };
  const onSafeA = async () => {
    // Main says the board opened (safe-signing.js resolves `{ opened }`).
    const safeBoard = jest.fn(async () => ({ opened: true }));
    jest.doMock('./safe-signing.js', () => ({ openSafeSigningBoard: safeBoard }));
    const screen = await loadSendScreen();
    const selector = await loadSelector();
    screen.state.walletState.derivedWallets = [SAFE_A, WALLET_B];
    screen.state.walletState.activeWalletIndex = SAFE_A.index;
    screen.state.walletState.fullAddresses.wallet = SAFE_A.address;
    const lookup = deferred();
    window.wallet.safeState = jest.fn(() => lookup.promise);
    return { ...screen, selector, safeBoard, lookup };
  };

  test.each([
    ['no transaction waiting (it would set up the form)', { success: true, state: null }],
    ['a transaction waiting (it would open its board)', { success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } }],
  ])("Send pressed on Safe A while a switch to B was on its way: the switch lands first, and A's answer, with %s, opens nothing", async (_label, answer) => {
    const { mod, elements, selector, safeBoard, lookup } = await onSafeA();
    const switching = deferred();
    window.wallet.setActiveWallet = jest.fn(() => switching.promise);
    const selecting = selector.selectWallet(WALLET_B.index);
    elements['send-recipient'].value = 'untouched';
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    switching.resolve({ success: true });
    await selecting;
    lookup.resolve(answer);
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(safeBoard).not.toHaveBeenCalled();
    expect(elements['send-recipient'].value).toBe('untouched');
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test('an opening compares its account at the handoff: changed by any path while it waited, it opens nothing', async () => {
    const { mod, state, elements, lookup } = await onSafeA();
    elements['send-recipient'].value = 'untouched';
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    // An assignment that ends no session itself.
    state.walletState.activeWalletIndex = WALLET_B.index;
    state.walletState.fullAddresses.wallet = WALLET_B.address;
    lookup.resolve({ success: true, state: null });
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(elements['send-recipient'].value).toBe('untouched');
  });

  test.each([
    ['reselecting the current Safe', { success: true }],
    ['a switch main refuses', { success: false, error: 'No such account' }],
  ])('a Safe opening survives %s: the account never changed', async (_label, switched) => {
    const { mod, elements, selector, lookup } = await onSafeA();
    window.wallet.setActiveWallet = jest.fn().mockResolvedValue(switched);
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await selector.selectWallet(switched.success ? SAFE_A.index : WALLET_B.index);
    lookup.resolve({ success: true, state: null });
    await expect(opening).resolves.toEqual({ opened: true });
    expect(elements['send-recipient'].value).toBe(ADDRESS);
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(false);
  });

  test.each(['reselecting it', 'a reload of the account list'])('the same account again (%s) leaves a slow name lookup be: it reaches review', async (how) => {
    const { mod, state, elements } = await loadSendScreen();
    const selector = await loadSelector();
    const main = { index: 0, type: 'ledger', name: 'Main', address: ADDRESS };
    state.walletState.derivedWallets = [main];
    window.wallet.setActiveWallet = jest.fn().mockResolvedValue({ success: true });
    window.wallet.getDerivedWallets = jest.fn().mockResolvedValue({ success: true, wallets: [main] });
    window.wallet.getActiveIndex = jest.fn().mockResolvedValue({ success: true, index: 0 });
    const lookup = deferred();
    window.electronAPI.resolveEnsAddress = jest.fn(() => lookup.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: 'pay.eth', amount: '1' });
    elements['send-continue-btn'].dispatch('click');
    await flush();
    if (how === 'reselecting it') await selector.selectWallet(0);
    else await selector.loadDerivedWallets();
    lookup.resolve({ success: true, name: 'pay.eth', address: ADDRESS });
    await settle();
    expect(reviewShown(elements)).toBe(true);
  });

  test("another account while a Send form is up closes it: the form was the account before's, and its opener doesn't hear Back", async () => {
    const { mod, state, elements } = await loadSendScreen();
    const selector = await loadSelector();
    state.walletState.derivedWallets = [{ index: 0, type: 'ledger', name: 'Main', address: ADDRESS }, WALLET_B];
    window.wallet.setActiveWallet = jest.fn().mockResolvedValue({ success: true });
    const onClose = jest.fn();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1', onClose });
    await selector.selectWallet(WALLET_B.index);
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
    expect(state.walletState.identityView.classList.contains('hidden')).toBe(false);
    expect(onClose).toHaveBeenCalledWith({ handedOff: false, back: false });
  });

  // 3 · One handoff for every opener (wallet-state.js; every opener's use of
  // it is checked in sidebar-handoff.test.js)
  test('a screen taking the sidebar through the handoff while a Safe opening waits leaves it opening nothing, and hides the home', async () => {
    const { mod, state, elements, safeBoard, lookup } = await onSafeA();
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    // Create Wallet, Connect Ledger or Phone, Create Safe, Held Payments,
    // the pending list, Setup, Manage Storage, Deposit: each calls this.
    state.takeSidebar();
    expect(state.walletState.identityView.classList.contains('hidden')).toBe(true);
    lookup.resolve({ success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } });
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(safeBoard).not.toHaveBeenCalled();
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test("a Safe's waiting transaction goes to its board, and the opener hears so (`board`)", async () => {
    const { mod, safeBoard, lookup } = await onSafeA();
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    lookup.resolve({ success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } });
    await expect(opening).resolves.toMatchObject({ opened: false, board: true });
    expect(safeBoard).toHaveBeenCalledWith(SAFE_A.index);
  });

  // #1599: `board` only once main says the board opened.
  test("a board main couldn't open is a failure the opener hears, not a board to stay away from", async () => {
    const { mod, elements, safeBoard, lookup } = await onSafeA();
    safeBoard.mockResolvedValueOnce({ opened: false, error: 'Too many prompts' });
    elements['wallet-send-error'].classList.add('hidden');
    elements['wallet-send-btn'].dispatch('click');
    lookup.resolve({ success: true, state: { safeTxHash: '0x' + '1'.repeat(64) } });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(elements['wallet-send-error'].classList.contains('hidden')).toBe(false);
    expect(elements['wallet-send-error-text'].textContent).toContain("its board couldn't open");
    const again = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    safeBoard.mockResolvedValueOnce({ opened: false });
    await expect(again).resolves.toMatchObject({ opened: false, failed: true });
  });

  // A Safe state read that fails outright (#1599 follow-up): the opening
  // ends with an answer, never an exception its opener can't handle.
  test("a Safe opening whose state read is rejected resolves `failed`, saying why: no form, no board", async () => {
    const { mod, elements, safeBoard, lookup } = await onSafeA();
    elements['send-recipient'].value = 'untouched';
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    lookup.reject(new Error('IPC channel closed'));
    await expect(opening).resolves.toMatchObject({ opened: false, failed: true, reason: expect.stringContaining('Try again') });
    expect(safeBoard).not.toHaveBeenCalled();
    expect(elements['send-recipient'].value).toBe('untouched');
    expect(elements['sidebar-send'].classList.contains('hidden')).toBe(true);
  });

  test('a rejected Safe state read after another screen took the sidebar resolves `superseded`', async () => {
    const { mod, state, lookup } = await onSafeA();
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    // A site's prompt hides every screen, as its own takes the sidebar.
    state.hideAllSubscreens();
    lookup.reject(new Error('IPC channel closed'));
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
  });

  // 6 · One review identity per review, retired on Edit
  test.each(['refused', 'accepted', 'failed'])('a password answer %s for a review left by Edit writes nothing on the next review', async (outcome) => {
    const { elements } = await lockedReview();
    const unlock = deferred();
    window.identity.unlock = jest.fn(() => unlock.promise);
    elements['send-password-input'].value = 'secret';
    elements['send-password-submit'].dispatch('click');
    await flush();
    expect(window.identity.unlock).toHaveBeenCalledTimes(1);
    edit(elements);
    await continueToReview(elements);
    if (outcome === 'refused') unlock.resolve({ success: false, error: 'Incorrect password' });
    else if (outcome === 'accepted') unlock.resolve({ success: true });
    else unlock.reject(new Error('vault busy'));
    await settle();
    expect(elements['send-unlock-error'].classList.contains('hidden')).toBe(true);
    expect(elements['send-unlock-section'].classList.contains('hidden')).toBe(false);
    expect(elements['send-confirm-btn'].disabled).toBe(true);
  });

  test.each(['failed', 'accepted'])('a Touch ID answer %s for a review left by Edit writes nothing on the next review', async (outcome) => {
    const { elements } = await lockedReview({ touchId: true });
    const unlock = deferred();
    window.quickUnlock.unlock = jest.fn(() => unlock.promise);
    elements['send-touchid-btn'].dispatch('click');
    await flush();
    edit(elements);
    await continueToReview(elements);
    if (outcome === 'failed') unlock.resolve({ success: false, error: 'Touch ID failed' });
    else unlock.resolve({ success: true });
    await settle();
    expect(elements['send-unlock-error'].classList.contains('hidden')).toBe(true);
    expect(elements['send-unlock-section'].classList.contains('hidden')).toBe(false);
    expect(elements['send-confirm-btn'].disabled).toBe(true);
  });

  test("the delayed Touch ID prompt of a review left within its 100 ms doesn't fire on the next review: that one asks once, itself", async () => {
    const { elements } = await lockedReview({ touchId: true });
    edit(elements);
    await continueToReview(elements);
    await jest.advanceTimersByTimeAsync(100);
    expect(window.quickUnlock.unlock).toHaveBeenCalledTimes(1);
  });

  test('Enter and the button pressed together on one review ask for the password once; after a refusal it can be asked again', async () => {
    const { elements } = await lockedReview();
    const unlock = deferred();
    window.identity.unlock = jest.fn(() => unlock.promise);
    elements['send-password-input'].value = 'secret';
    elements['send-password-submit'].dispatch('click');
    elements['send-password-input'].dispatch('keydown', { key: 'Enter' });
    expect(window.identity.unlock).toHaveBeenCalledTimes(1);
    unlock.resolve({ success: false, error: 'Incorrect password' });
    await settle();
    expect(elements['send-unlock-error'].textContent).toBe('Incorrect password');
    elements['send-password-submit'].dispatch('click');
    expect(window.identity.unlock).toHaveBeenCalledTimes(2);
  });

  test("a Safe review's executor name that answers after Edit and a newer review goes on neither that review's fee line nor the cache", async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [
      { index: 7, type: 'safe', deployed: { 100: true } },
      { index: 4, type: 'remote', name: 'Owner Phone' },
      { index: 5, type: 'ledger', name: 'Old Owner' },
    ];
    state.walletState.activeWalletIndex = 7;
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    const first = deferred();
    const second = deferred();
    window.wallet.getSafeStatus = jest.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(elements);
    edit(elements);
    await continueToReview(elements);
    second.resolve({ success: true, status: { executorIndex: 4 } });
    await settle();
    expect(elements['send-review-fee-value'].textContent).toBe('Paid by Owner Phone');
    first.resolve({ success: true, status: { executorIndex: 5 } });
    await settle();
    expect(elements['send-review-fee-value'].textContent).toBe('Paid by Owner Phone');
    // A third review reads the cache: the current lookup's answer.
    edit(elements);
    await continueToReview(elements);
    await settle();
    expect(window.wallet.getSafeStatus).toHaveBeenCalledTimes(2);
    expect(elements['send-review-fee-value'].textContent).toBe('Paid by Owner Phone');
  });

  // 7 · Focus and Cancel
  test("a Send screen's focus timer focuses nothing once another screen replaced it, or it closed", async () => {
    const { mod, elements } = await loadSendScreen();
    elements['send-amount'].focus = jest.fn();
    elements['send-recipient'].focus = jest.fn();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native' });
    await jest.advanceTimersByTimeAsync(100);
    expect(elements['send-amount'].focus).not.toHaveBeenCalled();
    expect(elements['send-recipient'].focus).toHaveBeenCalledTimes(1);
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native' });
    mod.closeSend();
    await jest.advanceTimersByTimeAsync(100);
    expect(elements['send-recipient'].focus).toHaveBeenCalledTimes(1);
  });

  test("a refused Ledger Cancel that comes back once a later send waits leaves that send's Cancel be", async () => {
    const { mod, elements } = await loadSendScreen();
    const cancelBtn = elements['send-pending-cancel'];
    const sendA = deferred();
    const sendB = deferred();
    window.wallet.sendTransaction = jest.fn().mockImplementationOnce(() => sendA.promise).mockImplementationOnce(() => sendB.promise);
    const cancelA = deferred();
    window.wallet.cancelSend = jest.fn().mockImplementationOnce(() => cancelA.promise).mockImplementationOnce(() => new Promise(() => {}));
    await confirmFromReview(mod, elements);
    await settle(3);
    cancelBtn.dispatch('click');
    expect(cancelBtn.disabled).toBe(true);
    sendA.resolve({ success: true, hash: '0xa' });
    await settle(3);
    elements['send-done-btn'].dispatch('click');
    await confirmFromReview(mod, elements);
    await settle(3);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(2);
    cancelBtn.dispatch('click');
    expect(cancelBtn.textContent).toBe('Cancelling…');
    cancelA.resolve({ success: false, error: 'No send is waiting on a Ledger here' });
    await settle(3);
    expect(cancelBtn.disabled).toBe(true);
    expect(cancelBtn.textContent).toBe('Cancelling…');
  });

  // 10 · How Send closed, for its opener
  test("the opener hears Back, Done and Close as `back`; the coordinator's close (a tab picked, the sidebar closed) as neither Back nor a handoff", async () => {
    const { mod, elements } = await loadSendScreen();
    const onClose = jest.fn();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1', onClose });
    elements['send-back'].dispatch('click');
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: true });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1', onClose });
    mod.closeSend();
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

// Codex's first look at #1599 (round 19): an account change during Confirm,
// a Safe read main answers as failed, balances still loading, and a handoff
// that retires Send's screen with its callback.
describe('round 19: one account per Send, from open to result', () => {
  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    jest.dontMock('./safe-signing.js');
    jest.dontMock('./safe-status.js');
    jest.dontMock('./vault-unlock.js');
    jest.dontMock('./publisher-identity-create.js');
    jest.dontMock('./publisher-identity-selector.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
  });

  const BALANCE = { formatted: '10', raw: '10000000000000000000' };
  const WALLET_A = { index: 0, type: 'ledger', name: 'Ledger A', address: ADDRESS };
  const WALLET_B = { index: 1, type: 'ledger', name: 'Ledger B', address: '0x' + 'b1'.repeat(20) };
  const settle = async (times = 6) => {
    for (let i = 0; i < times; i += 1) await flush();
  };
  const shown = (elements, id) => !elements[id].classList.contains('hidden');
  const continueToReview = async (elements) => {
    elements['send-continue-btn'].dispatch('click');
    await settle();
    expect(shown(elements, 'send-review-view')).toBe(true);
  };
  // A Ledger account A with the real selector beside it, B one click away.
  const onLedgerA = async (options) => {
    const screen = await loadSendScreen(options);
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    const selector = await import('./wallet-selector.js');
    screen.state.walletState.derivedWallets = [WALLET_A, WALLET_B];
    window.wallet.setActiveWallet = jest.fn().mockResolvedValue({ success: true });
    return { ...screen, selector };
  };
  const reviewOnA = async (ctx, onClose) => {
    await ctx.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45', onClose });
    await continueToReview(ctx.elements);
  };
  const approvalsAsked = () => window.wallet.confirmSigning.mock.calls.filter(([kind]) => kind === 'wallet-send').length;

  // 1 · An account change during Confirm
  test('B committed while A’s Confirm parses its amount: no approval is asked for, nothing sent, and only Close is left, its opener not told Back', async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    const parse = deferred();
    window.wallet.parseAmount = jest.fn(() => parse.promise);
    ctx.elements['send-confirm-btn'].dispatch('click');
    await flush();
    await ctx.selector.selectWallet(WALLET_B.index);
    // The device flight keeps its screen through the switch.
    expect(shown(ctx.elements, 'sidebar-send')).toBe(true);
    parse.resolve({ success: true, value: '1000' });
    await settle();
    expect(approvalsAsked()).toBe(0);
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(shown(ctx.elements, 'send-error-view')).toBe(true);
    expect(ctx.elements['send-error-text'].textContent).toContain('account changed');
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Close');
    ctx.elements['send-retry-btn'].dispatch('click');
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
  });

  test("B committed while A's approval is asked: the approval runs its course and its payment's outcome shows, then Try Again closes rather than reopen A's form", async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    const approval = deferred();
    window.wallet.confirmSigning = jest.fn((kind) => (kind === 'wallet-send' ? approval.promise : Promise.resolve({ success: true, token: 't' })));
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle(3);
    expect(approvalsAsked()).toBe(1);
    await ctx.selector.selectWallet(WALLET_B.index);
    approval.resolve({ success: true, token: 'confirm-token', cancellable: true });
    await settle(3);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    ctx.send.resolve({ success: false, error: 'Refused on the device' });
    await settle(3);
    expect(shown(ctx.elements, 'send-error-view')).toBe(true);
    expect(ctx.elements['send-error-text'].textContent).toBe('Refused on the device');
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Close');
    ctx.elements['send-retry-btn'].dispatch('click');
    expect(shown(ctx.elements, 'send-input-view')).toBe(false);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
  });

  test("B committed while A's Ledger waits: the screen stays for the device's answer, a failure is shown, and Try Again doesn't reuse A's form", async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle(3);
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    await ctx.selector.selectWallet(WALLET_B.index);
    expect(shown(ctx.elements, 'send-pending-view')).toBe(true);
    ctx.send.resolve({ success: false, error: 'Rejected on the Ledger' });
    await settle(3);
    expect(ctx.elements['send-error-text'].textContent).toBe('Rejected on the Ledger');
    ctx.elements['send-retry-btn'].dispatch('click');
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
    expect(approvalsAsked()).toBe(1);
  });

  test('a switch that lands just after a payment went out leaves its receipt up; Done tells the opener nothing about coming back', async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle(3);
    ctx.send.resolve({ success: true, hash: '0xfeed', explorerUrl: 'https://ex/0xfeed' });
    await settle(3);
    expect(shown(ctx.elements, 'send-success-view')).toBe(true);
    await ctx.selector.selectWallet(WALLET_B.index);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(true);
    expect(shown(ctx.elements, 'send-success-view')).toBe(true);
    ctx.elements['send-done-btn'].dispatch('click');
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
  });

  test("a switch while A's review is up closes it: a review is a form, not a result", async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    await ctx.selector.selectWallet(WALLET_B.index);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
  });

  // 2 · A reload that read before a commit
  test("a reload whose index read predates the switch to B neither puts A back nor closes B's Send", async () => {
    const ctx = await onLedgerA();
    const list = deferred();
    window.wallet.getDerivedWallets = jest.fn().mockImplementationOnce(() => list.promise).mockResolvedValue({ success: true, wallets: [WALLET_A, WALLET_B] });
    window.wallet.getActiveIndex = jest.fn().mockResolvedValueOnce({ success: true, index: WALLET_A.index }).mockResolvedValue({ success: true, index: WALLET_B.index });
    const reloading = ctx.selector.loadDerivedWallets();
    await ctx.selector.selectWallet(WALLET_B.index);
    await ctx.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    list.resolve({ success: true, wallets: [WALLET_A, WALLET_B] });
    await reloading;
    expect(ctx.state.walletState.activeWalletIndex).toBe(WALLET_B.index);
    expect(ctx.state.walletState.fullAddresses.wallet).toBe(WALLET_B.address);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(true);
  });

  // 3 · Main's own failure answer for a Safe's state
  const onSafe = async () => {
    const safeBoard = jest.fn();
    jest.doMock('./safe-signing.js', () => ({ openSafeSigningBoard: safeBoard }));
    const screen = await loadSendScreen();
    screen.state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    screen.state.walletState.activeWalletIndex = 7;
    const read = deferred();
    window.wallet.safeState = jest.fn(() => read.promise);
    return { ...screen, safeBoard, read };
  };

  test("a Safe opening that main answers { success: false } resolves `failed`: no form, no board, and the Send button says why on the wallet home", async () => {
    const { mod, elements, safeBoard, read } = await onSafe();
    elements['wallet-send-error'].classList.add('hidden');
    elements['wallet-send-btn'].dispatch('click');
    read.resolve({ success: false, error: 'The core could not read this Safe', code: 'SAFE_READ' });
    await settle(3);
    expect(safeBoard).not.toHaveBeenCalled();
    expect(shown(elements, 'sidebar-send')).toBe(false);
    expect(shown(elements, 'wallet-send-error')).toBe(true);
    expect(elements['wallet-send-error-text'].textContent).toContain("Couldn't check whether this Safe");
    // A later open that works clears it.
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    expect(shown(elements, 'wallet-send-error')).toBe(false);
  });

  test('the same failure after another screen took the sidebar is `superseded`, and an ethereum: link says nothing then', async () => {
    const { mod, state, elements, read } = await onSafe();
    elements['wallet-send-error'].classList.add('hidden');
    const opening = mod.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '1' });
    state.takeSidebar();
    read.resolve({ success: false, error: 'busy' });
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(shown(elements, 'wallet-send-error')).toBe(false);
  });

  test('an ethereum: link whose Safe read fails says why on the wallet home', async () => {
    const { mod, elements, read } = await onSafe();
    elements['wallet-send-error'].classList.add('hidden');
    const opening = mod.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '1' });
    read.resolve({ success: false, error: 'busy' });
    await expect(opening).resolves.toMatchObject({ opened: false, failed: true });
    expect(shown(elements, 'wallet-send-error')).toBe(true);
  });

  // 6 · Balances still loading
  test("a form opened while the account's balances load shows no figure and declines nothing, then picks its asset and amount when they arrive", async () => {
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45' });
    expect(elements['send-asset-name'].textContent).toBe('Loading…');
    expect(elements['send-balance-hint'].textContent).toBe('');
    expect(elements['send-amount-error'].textContent).toBe('');
    expect(elements['send-amount'].value).toBe('');
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([native]);
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    balanceListeners.forEach((fn) => fn());
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('0.45');
    expect(elements['send-balance-hint'].textContent).toBe('Available: 10 xDAI');
  });

  test('a form the user changed before the balances arrived keeps what the user did', async () => {
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45' });
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([native]);
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    balanceListeners.forEach((fn) => fn());
    expect(elements['send-amount'].value).toBe('2');
  });

  // Codex's second review of #1599: each field is the user's only once
  // they changed it, and a form opened while loading starts a read.
  const arriveBalances = async (state, balanceListeners) => {
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([native]);
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    balanceListeners.forEach((fn) => fn());
  };

  // Codex on #1648: a window with no balances yet can open Send while main
  // still caches a read from before the last payment: the form's read is a
  // forced one, as with balances in hand, and so is each retry.
  test('a form opened while the balances load reads them now, afresh, the Wallet tab shown or not', async () => {
    const { mod } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    const balances = await import('./balance-display.js');
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    expect(balances.refreshBalances.mock.calls).toEqual([[true]]);
  });

  test("a form waiting on balances whose read fails says so and reads again, a few times, then says to reopen", async () => {
    const { mod, elements, failureListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    const balances = await import('./balance-display.js');
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    expect(balances.refreshBalances).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) {
      failureListeners.forEach((fn) => fn());
      expect(elements['send-balance-hint'].textContent).toBe("Your balances couldn't be read yet. Trying again…");
      jest.advanceTimersByTime(4000);
      expect(balances.refreshBalances).toHaveBeenCalledTimes(2 + i);
      expect(balances.refreshBalances).toHaveBeenLastCalledWith(true);
    }
    failureListeners.forEach((fn) => fn());
    expect(elements['send-balance-hint'].textContent).toBe("Your balances couldn't be read. Close Send and open it again to try once more.");
    jest.advanceTimersByTime(4000);
    expect(balances.refreshBalances).toHaveBeenCalledTimes(4);
  });

  test('a recipient typed before the balances arrived: the recipient stays, and the asset and amount still come', async () => {
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    const typed = '0x' + 'cd'.repeat(20);
    elements['send-recipient'].value = typed;
    elements['send-recipient'].dispatch('input');
    await arriveBalances(state, balanceListeners);
    expect(elements['send-recipient'].value).toBe(typed);
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('0.45');
  });

  test('MAX pressed with no asset yet, before the balances arrived, keeps the asset and amount coming', async () => {
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-max-btn'].dispatch('click');
    await arriveBalances(state, balanceListeners);
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('0.45');
  });

  test('an amount typed before the balances arrived: the amount stays, and the asset still comes', async () => {
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    await arriveBalances(state, balanceListeners);
    expect(elements['send-amount'].value).toBe('2');
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
  });

  // Codex's third review of #1599, 8: an amount typed while the balances
  // load reaches review only on the asset the opener asked for, or on one
  // the user picks: never on the chain's first funded asset, nor on a
  // custom token that shares the asked-for symbol.
  test.each([
    ['only an ERC-20 funded', { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 }],
    ['a custom token also called xDAI', { key: 'gnosis-fake', symbol: 'xDAI', decimals: 18, address: '0x' + 'fa'.repeat(20), chainId: 100 }],
  ])("Setup's xDAI asked for, an amount typed while loading, then %s: Continue refused and says why; the asset picked by hand goes on", async (_label, other) => {
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: '100:native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45', ownKey: true });
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([other]);
    state.walletState.currentBalances = { [other.key]: BALANCE };
    balanceListeners.forEach((fn) => fn());
    expect(elements['send-amount'].value).toBe('2');
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account. Pick the asset to send.");
    elements['send-continue-btn'].dispatch('click');
    await settle();
    expect(shown(elements, 'send-review-view')).toBe(false);
    expect(window.wallet.parseAmount).not.toHaveBeenCalled();
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account. Pick the asset to send.");
    // The user picks that asset by hand: Continue goes on with it.
    elements['send-asset-btn'].dispatch('click');
    // (The fake DOM keeps earlier renders' rows: the last one is this one's.)
    elements['send-asset-list'].children.at(-1).dispatch('click');
    expect(elements['send-amount-error'].classList.contains('hidden')).toBe(true);
    window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
    await continueToReview(elements);
    expect(elements['send-review-amount'].textContent).toBe(`2 ${other.symbol}`);
  });

  // Codex's third review of freedom-core #788 (C2): a row for an asset the
  // wallet no longer has is no pick, and marks nothing as the user's.
  test("a click on a removed asset's row picks nothing: the asked-for asset is still missing", async () => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 };
    const eure = { key: 'gnosis-eure', symbol: 'EURe', decimals: 18, address: '0x' + 'ee'.repeat(20), chainId: 100 };
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    await mod.openSend({ chainId: 100, tokenKey: '100:native', tokenSymbol: 'xDAI', recipient: ADDRESS, amount: '0.45', ownKey: true });
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([xbzz, eure]);
    state.walletState.currentBalances = { [xbzz.key]: BALANCE, [eure.key]: BALANCE };
    balanceListeners.forEach((fn) => fn());
    // xDAI, asked for, isn't there: the form stands in xBZZ, and says so.
    expect(elements['send-asset-name'].textContent).toBe('xBZZ');
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account. Pick the asset to send.");
    elements['send-asset-btn'].dispatch('click');
    const eureRow = elements['send-asset-list'].children.at(-1);
    // The list is read again, and EURe is gone: from the registry and from
    // every list (no fallback to the one drawn before).
    const { key: _key, ...xbzzEntry } = xbzz;
    state.walletState.registeredTokens = { [xbzz.key]: xbzzEntry };
    balances.getTokensWithBalance.mockReturnValue([xbzz]);
    eureRow.dispatch('click');
    elements['send-continue-btn'].dispatch('click');
    await settle();
    // Still refused: the stand-in isn't the user's pick.
    expect(shown(elements, 'send-review-view')).toBe(false);
    expect(window.wallet.parseAmount).not.toHaveBeenCalled();
    expect(elements['send-amount-error'].textContent).toBe("xDAI isn't available on this account. Pick the asset to send.");
  });

  // Codex's fourth review of #1599, §8: a network picked by hand carries
  // no amount over to whichever asset comes first there.
  test.each([
    ["a link's amount", null],
    ['an amount typed', '3'],
  ])('%s, then only the network changed: the amount goes, and Continue asks for one', async (_label, typed) => {
    const eth = { key: '1:native', symbol: 'ETH', decimals: 18, address: null, chainId: 1 };
    const xdai = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements } = await loadSendScreen({
      chains: [{ chainId: 1, name: 'Ethereum' }, { chainId: 100, name: 'Gnosis' }],
      tokens: null,
    });
    const balances = await import('./balance-display.js');
    balances.getTokensWithBalance.mockImplementation((chainId) => (chainId === 1 ? [eth] : chainId === 100 ? [xdai] : [eth, xdai]));
    state.walletState.currentBalances = { '1:native': BALANCE, 'gnosis-native': BALANCE };
    await mod.openLinkSend({ chainId: 1, recipient: ADDRESS, amount: '2' });
    expect(elements['send-asset-name'].textContent).toBe('ETH');
    expect(elements['send-amount'].value).toBe('2');
    if (typed) {
      elements['send-amount'].value = typed;
      elements['send-amount'].dispatch('input');
    }
    elements['send-chain-btn'].dispatch('click');
    elements['send-chain-list'].children.at(-1).dispatch('click');
    expect(elements['send-chain-name'].textContent).toBe('Gnosis');
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('');
    elements['send-continue-btn'].dispatch('click');
    await settle();
    expect(shown(elements, 'send-review-view')).toBe(false);
    expect(window.wallet.parseAmount).not.toHaveBeenCalled();
  });

  test.each([
    ['only an ERC-20 funded', { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 }],
    ['a custom token also called xDAI', { key: 'gnosis-fake', symbol: 'xDAI', decimals: 18, address: '0x' + 'fa'.repeat(20), chainId: 100 }],
  ])("a Safe's same-chain link with no value, an amount typed while loading, then %s: no proposal without a pick", async (_label, other) => {
    jest.doMock('./safe-signing.js', () => ({ openSafeSigningBoard: jest.fn(async () => ({ opened: true })) }));
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ balancesKnown: false, tokens: [] });
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    window.wallet.safeSend = jest.fn().mockResolvedValue({ success: true });
    await mod.openLinkSend({ chainId: 100, recipient: ADDRESS });
    elements['send-amount'].value = '2';
    elements['send-amount'].dispatch('input');
    const balances = await import('./balance-display.js');
    balances.balancesKnown.mockReturnValue(true);
    balances.getTokensWithBalance.mockReturnValue([other]);
    state.walletState.currentBalances = { [other.key]: BALANCE };
    balanceListeners.forEach((fn) => fn());
    elements['send-continue-btn'].dispatch('click');
    await settle();
    expect(shown(elements, 'send-review-view')).toBe(false);
    expect(window.wallet.parseAmount).not.toHaveBeenCalled();
    expect(window.wallet.safeSend).not.toHaveBeenCalled();
  });

  // Codex's fifth review of #1599, §8: a MAX amount belongs to the asset it
  // was worked out for.
  test("a link for the coin, only an ERC-20 funded at first: MAX refuses that stand-in; the coin arriving later brings no amount of it", async () => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 };
    const native = { key: '100:native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ tokens: [xbzz] });
    state.walletState.currentBalances = { [xbzz.key]: { formatted: '2', raw: '20000000000000000' } };
    await mod.openLinkSend({ chainId: 100, recipient: ADDRESS });
    expect(elements['send-asset-name'].textContent).toBe('xBZZ');
    elements['send-max-btn'].dispatch('click');
    await settle();
    expect(elements['send-amount'].value).toBe('');
    // The coin is read now; no asset was picked.
    const balances = await import('./balance-display.js');
    balances.getTokensWithBalance.mockReturnValue([native, xbzz]);
    state.walletState.currentBalances = { [xbzz.key]: { formatted: '2', raw: '20000000000000000' }, [native.key]: BALANCE };
    balanceListeners.forEach((fn) => fn());
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('');
  });

  // Codex's eighth review of #1599, §7: the account shown removed and main's
  // not read back yet: Send opens nothing from it, and says why.
  test("the account shown removed, main's not read back yet: Send doesn't open, and says why", async () => {
    const native = { key: '100:native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements } = await loadSendScreen({ tokens: [native] });
    state.walletState.currentBalances = { [native.key]: BALANCE };
    state.walletState.accountPending = true;
    try {
      const result = await mod.openSend({ chainId: 100, recipient: ADDRESS });
      expect(result).toEqual({ opened: false, reason: expect.stringMatching(/reading your accounts/) });
      expect(shown(elements, 'sidebar-send')).toBe(false);
    } finally {
      state.walletState.accountPending = false;
    }
  });

  // Codex's sixth review of #1599, §8 nit: a refused MAX isn't the user's
  // amount. A link's own amount still comes with the coin it names, and the
  // refusal's notice goes once that coin is there.
  test("a link for the coin with an amount, only an ERC-20 funded at first: a refused MAX leaves the link's amount to come, and its notice goes", async () => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 };
    const native = { key: '100:native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements, balanceListeners } = await loadSendScreen({ tokens: [xbzz] });
    state.walletState.currentBalances = { [xbzz.key]: { formatted: '2', raw: '20000000000000000' } };
    await mod.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '0.5' });
    elements['send-max-btn'].dispatch('click');
    await settle();
    expect(elements['send-amount'].value).toBe('');
    expect(shown(elements, 'send-amount-error')).toBe(true);
    const balances = await import('./balance-display.js');
    balances.getTokensWithBalance.mockReturnValue([native, xbzz]);
    state.walletState.currentBalances = { [xbzz.key]: { formatted: '2', raw: '20000000000000000' }, [native.key]: BALANCE };
    balanceListeners.forEach((fn) => fn());
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('0.5');
    expect(shown(elements, 'send-amount-error')).toBe(false);
  });

  test("a MAX of one asset, then the selection changed without a pick: the amount goes with its asset", async () => {
    const xbzz = { key: 'gnosis-xbzz', symbol: 'xBZZ', decimals: 16, address: '0x' + 'db'.repeat(20), chainId: 100 };
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements } = await loadSendScreen({ tokens: [xbzz, native] });
    state.walletState.currentBalances = { [xbzz.key]: { formatted: '2', raw: '20000000000000000' }, [native.key]: BALANCE };
    await mod.openSend({ chainId: 100, recipient: ADDRESS });
    expect(elements['send-asset-name'].textContent).toBe('xBZZ');
    elements['send-max-btn'].dispatch('click');
    await settle();
    expect(elements['send-amount'].value).toBe('2');
    // Another asset by hand: its own amount is entered again.
    elements['send-asset-btn'].dispatch('click');
    elements['send-asset-list'].children.at(-1).dispatch('click');
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('');
  });

  test("no asset on a new form: no figure from the form or account before", async () => {
    const native = { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const { mod, state, elements } = await loadSendScreen({ tokens: [native] });
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    expect(elements['send-balance-hint'].textContent).toBe('Available: 10 xDAI');
    mod.closeSend();
    const balances = await import('./balance-display.js');
    balances.getTokensWithBalance.mockReturnValue([]);
    state.walletState.currentBalances = {};
    await mod.openSend({ chainId: 100, recipient: ADDRESS });
    expect(elements['send-asset-name'].textContent).toBe('No assets');
    expect(elements['send-balance-hint'].textContent).toBe('');
  });

  // 8 · The handoff retires Send's screen with its callback
  test('another screen taking the sidebar hides a Send still up and tells its opener, together; a newer Send does the same to an older one', async () => {
    const { mod, state, elements } = await loadSendScreen();
    const first = jest.fn();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1', onClose: first });
    const second = jest.fn();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '2', onClose: second });
    expect(first).toHaveBeenCalledWith({ handedOff: true, back: false });
    expect(shown(elements, 'sidebar-send')).toBe(true);
    expect(state.takeSidebar()).toBe(true);
    expect(shown(elements, 'sidebar-send')).toBe(false);
    expect(second).toHaveBeenCalledWith({ handedOff: true, back: false });
  });

  test("the handoff is refused while Send's signature is in flight: Send stays the one screen up", async () => {
    const { mod, state, elements } = await loadSendScreen();
    await confirmFromReview(mod, elements);
    await settle(3);
    expect(state.takeSidebar()).toBe(false);
    expect(shown(elements, 'sidebar-send')).toBe(true);
    expect(shown(elements, 'send-pending-view')).toBe(true);
  });

  test('a review retired in place confirms nothing, whatever its button still shows', async () => {
    const { mod, state, elements } = await loadSendScreen();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(elements);
    state.endSendSession();
    elements['send-confirm-btn'].dispatch('click');
    await settle(3);
    expect(approvalsAsked()).toBe(0);
    expect(window.wallet.parseAmount).toHaveBeenCalledTimes(1);
  });

  test('Publisher Identities answering late leaves a Send started meanwhile the one screen up, and still working', async () => {
    jest.doMock('./vault-unlock.js', () => ({ showVaultUnlock: jest.fn() }));
    jest.doMock('./publisher-identity-create.js', () => ({ showPublisherIdentityCreate: jest.fn() }));
    jest.doMock('./publisher-identity-selector.js', () => ({
      BEE_WALLET_IDENTITY_ID: 'bee',
      getActivePublisherIdentity: jest.fn(),
      identityLabel: jest.fn(),
      renderPublisherIdentitySelector: jest.fn(),
    }));
    const { mod, state, elements } = await loadSendScreen();
    const identities = await import('./publisher-identities.js');
    identities.initPublisherIdentities();
    const origins = deferred();
    window.swarmFeedStore = { getAllOrigins: jest.fn(() => origins.promise) };
    const opening = identities.openPublisherIdentities();
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    const turn = state.currentSidebarTurn();
    origins.resolve([]);
    await opening;
    expect(state.currentSidebarTurn()).toBe(turn);
    expect(shown(elements, 'sidebar-send')).toBe(true);
    await continueToReview(elements);
  });

  // Review and MAX leftovers
  test('a new review starts its unlock empty: no password or error from the review before', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    window.identity = {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }),
      getVaultMeta: jest.fn().mockResolvedValue({ userKnowsPassword: true }),
      unlock: jest.fn().mockResolvedValue({ success: false, error: 'Incorrect password' }),
    };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(false), isEnabled: jest.fn().mockResolvedValue(false) };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(elements);
    elements['send-password-input'].value = 'wrong';
    elements['send-password-submit'].dispatch('click');
    await settle(3);
    expect(shown(elements, 'send-unlock-error')).toBe(true);
    elements['send-password-input'].value = 'half-typed';
    elements['send-edit-btn'].dispatch('click');
    await continueToReview(elements);
    expect(elements['send-password-input'].value).toBe('');
    expect(shown(elements, 'send-unlock-error')).toBe(false);
  });

  test('an unlock by hand within the 100 ms leaves the automatic Touch ID prompt out', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    window.identity = {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }),
      getVaultMeta: jest.fn().mockResolvedValue({ userKnowsPassword: true }),
      unlock: jest.fn().mockResolvedValue({ success: true }),
    };
    window.quickUnlock = {
      canUseTouchId: jest.fn().mockResolvedValue(true),
      isEnabled: jest.fn().mockResolvedValue(true),
      unlock: jest.fn().mockResolvedValue({ success: true }),
    };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(elements);
    elements['send-password-input'].value = 'secret';
    elements['send-password-submit'].dispatch('click');
    await settle(3);
    await jest.advanceTimersByTimeAsync(100);
    expect(window.quickUnlock.unlock).not.toHaveBeenCalled();
  });

  test("a review whose vault state can't be read is locked, whatever the review before left", async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 0, type: 'software' }];
    window.identity = { getStatus: jest.fn().mockResolvedValueOnce({ isUnlocked: true }).mockRejectedValue(new Error('core down')) };
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    await continueToReview(elements);
    expect(shown(elements, 'send-unlock-section')).toBe(false);
    elements['send-edit-btn'].dispatch('click');
    await continueToReview(elements);
    expect(shown(elements, 'send-unlock-section')).toBe(true);
    expect(elements['send-confirm-btn'].disabled).toBe(true);
  });

  test("MAX takes main's failure answer for a gas price as a failure: the fallback figure, not the whole balance", async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': BALANCE };
    window.wallet.getGasPrice = jest.fn().mockResolvedValue({ success: false, error: 'rpc down' });
    await mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '' });
    elements['send-max-btn'].dispatch('click');
    await settle(3);
    expect(elements['send-amount'].value).toBe(String(10 - 0.0001));
  });

  // Codex's second review of #1599
  // A · main already on another account
  test("main already on B while this window's review is A's: main refuses before asking, so no approval for B, nothing sent, and the draft retired with the list read again", async () => {
    const ctx = await onLedgerA();
    const onClose = jest.fn();
    await reviewOnA(ctx, onClose);
    // Main, on B: it asks for its own account unless told which was reviewed.
    const MAIN = WALLET_B.index;
    const askedFor = [];
    window.wallet.confirmSigning = jest.fn(async (kind, _index, _payload, options) => {
      if (kind === 'wallet-send' && options?.expectAccount && options.expectAccount.index !== MAIN) {
        return { success: false, code: 'ACCOUNT_CHANGED', error: 'The active account changed after this payment was reviewed.' };
      }
      if (kind === 'wallet-send') askedFor.push(MAIN);
      return { success: true, token: 'confirm-token' };
    });
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle();
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('wallet-send', null, expect.any(Object), {
      expectAccount: { index: WALLET_A.index, address: WALLET_A.address },
      asset: expect.objectContaining({ decimals: 18 }),
    });
    expect(askedFor).toEqual([]);
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
    expect(shown(ctx.elements, 'send-error-view')).toBe(true);
    expect(ctx.elements['send-error-text'].textContent).toContain('account changed');
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Close');
    // The selector reads the list and main's account again.
    expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'wallet:records-changed' }));
    ctx.elements['send-retry-btn'].dispatch('click');
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith({ handedOff: false, back: false });
  });

  // C · a kept result and its resend
  const HELD_A = {
    intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1a02',
    chainId: 100,
    sender: ADDRESS,
    nonce: 7,
    hash: '0x' + 'cd'.repeat(32),
    state: 'held',
    attention: 'refused',
  };
  const REFUSED = {
    success: false,
    error: 'Insufficient funds for transaction',
    outcome: 'rejected',
    reasonClass: 'insufficient funds',
    intentId: HELD_A.intentId,
    intent: HELD_A,
  };
  // A's payment refused and held, then Send again pressed, and B committed
  // while that resend is on its way.
  const resendAcrossSwitch = async () => {
    const ctx = await onLedgerA();
    for (const [view, heading] of [
      ['send-error-view', 'send-error-title'],
      ['send-success-view', 'send-success-title'],
    ]) {
      ctx.elements[view].appendChild(createElement('h3', { classes: [heading] }));
    }
    await reviewOnA(ctx);
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle(3);
    ctx.send.resolve(REFUSED);
    await settle(3);
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Send again');
    const resend = deferred();
    window.wallet.intentResend = jest.fn(() => resend.promise);
    ctx.elements['send-retry-btn'].dispatch('click');
    await settle(3);
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(1);
    await ctx.selector.selectWallet(WALLET_B.index);
    expect(ctx.state.walletState.activeWalletIndex).toBe(WALLET_B.index);
    return { ...ctx, resend };
  };

  test("a held payment's Send again answered after B was committed: its receipt shows, and Done closes", async () => {
    const ctx = await resendAcrossSwitch();
    ctx.resend.resolve({ success: true, outcome: 'sent', resent: true, explorerUrl: 'https://ex/0xcd' });
    await settle(3);
    expect(shown(ctx.elements, 'send-success-view')).toBe(true);
    expect(ctx.elements['send-success-view'].querySelector('.send-success-title').textContent).toBe('Transaction Sent');
    ctx.elements['send-done-btn'].dispatch('click');
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
  });

  test("a held payment's Send again refused after B was committed: the refusal shows, and Send again is still that payment's", async () => {
    const ctx = await resendAcrossSwitch();
    ctx.resend.resolve(REFUSED);
    await settle(3);
    expect(shown(ctx.elements, 'send-error-view')).toBe(true);
    expect(ctx.elements['send-error-text'].textContent).toBe('The network refused it: insufficient funds');
    expect(ctx.elements['send-retry-btn'].disabled).toBe(false);
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Send again');
    // Never the form reviewed on A.
    window.wallet.intentResend = jest.fn().mockResolvedValue({ success: true, outcome: 'sent', resent: true, explorerUrl: 'https://ex/0xcd' });
    ctx.elements['send-retry-btn'].dispatch('click');
    await settle(3);
    expect(window.wallet.intentResend).toHaveBeenCalledWith(HELD_A.intentId, { confirmation: 'confirm-token' });
    expect(shown(ctx.elements, 'send-input-view')).toBe(false);
  });

  test("a held payment's Send again whose reply never came, after B was committed: the failure shows, the payment still offered", async () => {
    const ctx = await resendAcrossSwitch();
    ctx.resend.reject(new Error('The connection to main was lost'));
    await settle(3);
    expect(shown(ctx.elements, 'send-error-view')).toBe(true);
    expect(ctx.elements['send-error-text'].textContent).toBe('The connection to main was lost');
    expect(ctx.elements['send-retry-btn'].disabled).toBe(false);
    expect(ctx.elements['send-retry-btn'].textContent).toBe('Send again');
  });

  test("a held payment's Send again answered after its screen was closed shows nothing", async () => {
    const ctx = await resendAcrossSwitch();
    ctx.mod.closeSend();
    ctx.resend.resolve({ success: true, outcome: 'sent', resent: true, explorerUrl: 'https://ex/0xcd' });
    await settle(3);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(shown(ctx.elements, 'send-success-view')).toBe(false);
  });

  test("a Safe Confirm replaced by a fresh Send holds nothing of that Send back: an account change then closes the fresh draft", async () => {
    jest.doMock('./safe-signing.js', () => ({ openSafeSigningBoard: jest.fn(async () => ({ opened: true })) }));
    const ctx = await onLedgerA();
    const SAFE = { index: 7, type: 'safe', name: 'Safe A', address: '0x' + 'a7'.repeat(20), deployed: { 100: true } };
    ctx.state.walletState.derivedWallets = [SAFE, WALLET_B];
    ctx.state.walletState.activeWalletIndex = SAFE.index;
    ctx.state.walletState.fullAddresses.wallet = SAFE.address;
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    window.wallet.safeSend = jest.fn().mockResolvedValue({ success: true });
    let approve;
    window.wallet.confirmSigning = jest.fn((kind) => (kind === 'safe-send' ? new Promise((resolve) => (approve = resolve)) : Promise.resolve({ success: true, token: 't' })));
    await ctx.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '0.45' });
    await continueToReview(ctx.elements);
    ctx.elements['send-confirm-btn'].dispatch('click');
    await settle();
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('safe-send', SAFE.index, expect.anything(), { asset: expect.objectContaining({ decimals: 18 }) });
    // A fresh Send, its draft up, while the first Confirm's approval is asked.
    await ctx.mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    expect(shown(ctx.elements, 'send-input-view')).toBe(true);
    await ctx.selector.selectWallet(WALLET_B.index);
    // The Safe's draft is no form for B.
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    approve({ success: true, token: 'safe-token' });
    await settle();
    expect(window.wallet.safeSend).not.toHaveBeenCalled();
  });

  test('a Safe Send still reading when a newer navigation starts (a list opened, a tab picked) opens nothing', async () => {
    const { mod, state, elements } = await loadSendScreen();
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    const read = deferred();
    window.wallet.safeState = jest.fn(() => read.promise);
    elements['send-recipient'].value = 'untouched';
    const opening = mod.openSend({ chainId: 100, tokenKey: 'gnosis-native', recipient: ADDRESS, amount: '1' });
    state.startNavigation();
    read.resolve({ success: true, state: null });
    await expect(opening).resolves.toMatchObject({ opened: false, superseded: true });
    expect(elements['send-recipient'].value).toBe('untouched');
    expect(shown(elements, 'sidebar-send')).toBe(false);
  });

  // #1599: a Safe pays on its own chain only. A link for that chain fills
  // the coin's amount; a link for another one (the default chain, 1,
  // included) leaves the amount out and says why, rather than filling the
  // same figure in the Safe's coin.
  async function safeLinkScreen() {
    const native = { key: '100:native', symbol: 'xDAI', decimals: 18, address: null, chainId: 100 };
    const loaded = await loadSendScreen({ tokens: [native] });
    const { state } = loaded;
    state.walletState.derivedWallets = [{ index: 7, type: 'safe', deployed: { 100: true } }];
    state.walletState.activeWalletIndex = 7;
    state.walletState.registeredChains[1] = { name: 'Ethereum', nativeSymbol: 'ETH' };
    window.wallet.safeState = jest.fn().mockResolvedValue({ success: true, state: null });
    const balances = await import('./balance-display.js');
    balances.getTokensWithBalance.mockImplementation((chainId) => (chainId === 100 ? [native] : []));
    return loaded;
  }

  test.each([
    ['another chain named', { chainId: 1 }, 'Ethereum'],
    ['another chain unknown here', { chainId: 137 }, 'chain 137'],
  ])("an ethereum: link for a Safe on %s: the Safe stays on its chain, and no amount is filled in", async (_label, link, named) => {
    const { mod, elements } = await safeLinkScreen();
    await mod.openLinkSend({ ...link, recipient: ADDRESS, amount: '0.5' });
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('');
    expect(elements['send-amount-error'].textContent).toBe(
      `This link asks for a payment on ${named}. This Safe pays on Gnosis Chain only, so no amount was filled in.`
    );
    expect(elements['send-recipient'].value).toBe(ADDRESS);
  });

  test("an ethereum: link for another chain with no amount, for a Safe: the recipient comes with a warning to check it is meant for Gnosis Chain", async () => {
    const { mod, elements } = await safeLinkScreen();
    await mod.openLinkSend({ chainId: 1, recipient: ADDRESS });
    expect(elements['send-amount'].value).toBe('');
    expect(elements['send-amount-error'].textContent).toBe(
      'This link is for Ethereum. This Safe pays on Gnosis Chain only: check the recipient is meant for Gnosis Chain.'
    );
  });

  test("a held payment's resend answering after another screen took Send's sidebar paints nothing on the hidden screen", async () => {
    const ctx = await resendAcrossSwitch();
    ctx.state.takeSidebar();
    ctx.resend.resolve({ success: true, outcome: 'sent', resent: true, explorerUrl: 'https://ex/0xcd' });
    await settle(3);
    expect(shown(ctx.elements, 'sidebar-send')).toBe(false);
    expect(shown(ctx.elements, 'send-success-view')).toBe(false);
  });

  test("an ethereum: link for a Safe with no chain named is the default chain's (1): no amount is filled in", async () => {
    const { mod, elements } = await safeLinkScreen();
    // The parser's default for a link naming no chain (EIP-681).
    const parsed = (await import('../ethereum-uri.js')).parseEthereumUri(`ethereum:${ADDRESS}?value=5e17`);
    expect(parsed.chainId).toBe(1);
    await mod.openLinkSend({ chainId: parsed.chainId, recipient: parsed.target, amount: '0.5' });
    expect(elements['send-amount'].value).toBe('');
    expect(elements['send-amount-error'].textContent).toMatch(/This Safe pays on Gnosis Chain only/);
  });

  test("an ethereum: link for a Safe on the Safe's own chain fills the amount in its coin", async () => {
    const { mod, elements } = await safeLinkScreen();
    await mod.openLinkSend({ chainId: 100, recipient: ADDRESS, amount: '0.5' });
    expect(elements['send-asset-name'].textContent).toBe('xDAI');
    expect(elements['send-amount'].value).toBe('0.5');
    expect(elements['send-amount-error'].classList.contains('hidden')).toBe(true);
  });
});

// #1608: MAX of a native coin kept back 21000 gas x maxFeePerGas + 10%, while
// the transaction went out with the estimated limit + 20%, so every such send
// failed with "insufficient funds".
describe('send MAX of a native coin', () => {
  const { parseUnits, formatUnits } = require('ethers');
  const BALANCE = 1_000_000_000_000_000_000n; // 1 xDAI
  // The fee and limits measured in the issue.
  const FEE = 50_000_024n;
  const eip1559 = (maxFeePerGas) => ({
    success: true,
    type: 'eip1559',
    maxFeePerGas: String(maxFeePerGas),
    maxPriorityFeePerGas: '50000000',
    effectiveGasPrice: String(maxFeePerGas),
  });

  afterEach(() => {
    jest.dontMock('./balance-display.js');
    jest.dontMock('../tabs.js');
    delete global.document;
    delete global.window;
    delete global.CustomEvent;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  async function openMaxScreen(options = {}) {
    const screen = await loadSendScreen(options);
    const token = options.token || { key: 'gnosis-native', decimals: 18 };
    screen.state.walletState.currentBalances = {
      [token.key]: options.balance || { formatted: formatUnits(BALANCE, 18), raw: BALANCE.toString() },
      ...options.extraBalances,
    };
    // Exact decimal-to-wei, like main's parseAmount, so what is sent is
    // what the amount field and the review say.
    window.wallet.parseAmount = jest.fn(async (amount, decimals) => ({
      success: true,
      value: parseUnits(amount, decimals).toString(),
    }));
    window.wallet.getGasPrice = jest.fn().mockResolvedValue(eip1559(FEE));
    window.wallet.estimateGas = jest.fn().mockResolvedValue({ success: true, gasLimit: '25200' });
    await screen.mod.openSend({ chainId: options.chainId || 100, tokenKey: token.key });
    return screen;
  }

  const clickMax = async (elements) => {
    elements['send-max-btn'].dispatch('click');
    await flush();
  };

  const continueAndConfirm = async (elements, recipient = ADDRESS) => {
    elements['send-recipient'].value = recipient;
    elements['send-continue-btn'].dispatch('click');
    await flush();
    await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
    elements['send-confirm-btn'].dispatch('click');
    await flush();
    expect(window.wallet.sendTransaction).toHaveBeenCalledTimes(1);
    return window.wallet.sendTransaction.mock.calls[0][0];
  };

  const feeOf = (tx) => BigInt(tx.gasLimit) * BigInt(tx.maxFeePerGas || tx.gasPrice);

  test('value + gas limit x maxFeePerGas fits the balance, recipient entered after MAX', async () => {
    const { elements } = await openMaxScreen();
    await clickMax(elements);
    const tx = await continueAndConfirm(elements);

    expect(tx.gasLimit).toBe('25200');
    expect(BigInt(tx.value) + feeOf(tx)).toBe(BALANCE);
    // What the review showed is what was sent.
    expect(elements['send-review-amount'].textContent).toBe(`${formatUnits(tx.value, 18)} xDAI`);
    expect(elements['send-amount'].value).toBe(formatUnits(tx.value, 18));
    expect(window.wallet.estimateGas).toHaveBeenCalledWith(expect.objectContaining({ includeL1Fee: true }));
  });

  test('a fee that rises between MAX and Continue is kept back at its new height', async () => {
    const { elements } = await openMaxScreen();
    await clickMax(elements);
    window.wallet.getGasPrice.mockResolvedValue(eip1559(FEE * 3n));
    const tx = await continueAndConfirm(elements);

    expect(tx.maxFeePerGas).toBe(String(FEE * 3n));
    expect(BigInt(tx.value) + feeOf(tx)).toBe(BALANCE);
  });

  test('a contract recipient that needs more gas for the final value gets the larger limit', async () => {
    const { elements } = await openMaxScreen();
    window.wallet.estimateGas
      .mockResolvedValueOnce({ success: true, gasLimit: '60000', l1Fee: '0' })
      .mockResolvedValueOnce({ success: true, gasLimit: '65000' });
    await clickMax(elements);
    const tx = await continueAndConfirm(elements);

    expect(tx.gasLimit).toBe('65000');
    expect(BigInt(tx.value) + feeOf(tx)).toBe(BALANCE);
  });

  test('the L1 data fee is kept back on an OP-stack chain', async () => {
    const l1Fee = 3_000_000_000n;
    const { elements } = await openMaxScreen({ chains: [{ chainId: 8453, name: 'Base' }], chainId: 8453 });
    window.wallet.estimateGas.mockResolvedValue({ success: true, gasLimit: '25200', l1Fee: String(l1Fee) });
    await clickMax(elements);
    const tx = await continueAndConfirm(elements);

    expect(BigInt(tx.value) + feeOf(tx) + l1Fee).toBe(BALANCE);
  });

  // Codex on #1648: a second MAX still reading its price when Continue is
  // pressed leaves the first MAX's amount on the form, and its intent: the
  // fee and the L1 data fee are kept back as for one MAX.
  test('a second MAX still pending at Continue keeps the first MAX\'s reserve, the L1 data fee included', async () => {
    const l1Fee = 3_000_000_000n;
    const { elements } = await openMaxScreen({ chains: [{ chainId: 8453, name: 'Base' }], chainId: 8453 });
    window.wallet.estimateGas.mockResolvedValue({ success: true, gasLimit: '25200', l1Fee: String(l1Fee) });
    await clickMax(elements);
    window.wallet.getGasPrice.mockImplementationOnce(() => new Promise(() => {}));
    elements['send-max-btn'].dispatch('click');
    const tx = await continueAndConfirm(elements);

    expect(BigInt(tx.value) + feeOf(tx) + l1Fee).toBe(BALANCE);
    expect(window.wallet.estimateGas).toHaveBeenCalledWith(expect.objectContaining({ includeL1Fee: true }));
  });

  test('without a gas price at MAX, Continue still fixes the amount from the real fee', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const { elements } = await openMaxScreen();
    window.wallet.getGasPrice.mockResolvedValueOnce({ success: false, error: 'no price' });
    await clickMax(elements);
    expect(elements['send-amount'].value).toBe('0.9999');

    const tx = await continueAndConfirm(elements);
    expect(BigInt(tx.value) + feeOf(tx)).toBe(BALANCE);
  });

  test('an amount typed after MAX is sent exactly as typed', async () => {
    const { elements } = await openMaxScreen();
    await clickMax(elements);
    elements['send-amount'].value = '0.5';
    elements['send-amount'].dispatch('input');
    const tx = await continueAndConfirm(elements);

    expect(tx.value).toBe(parseUnits('0.5', 18).toString());
    expect(window.wallet.estimateGas).toHaveBeenCalledTimes(1);
    expect(window.wallet.estimateGas).not.toHaveBeenCalledWith(expect.objectContaining({ includeL1Fee: true }));
  });

  test.each([false, true])(
    'MAX to a name: typing while it resolves refuses the stale MAX amount (typed: %s)',
    async (typed) => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const { elements } = await openMaxScreen();
      const resolving = deferred();
      window.electronAPI.resolveEnsAddress = jest.fn(() => resolving.promise);
      await clickMax(elements);
      const maxAmount = elements['send-amount'].value;
      // The fee rises before Continue, so a fixed MAX differs from MAX's.
      window.wallet.getGasPrice.mockResolvedValue(eip1559(FEE * 3n));

      elements['send-recipient'].value = 'vitalik.eth';
      elements['send-continue-btn'].dispatch('click');
      await flush();
      expect(window.electronAPI.resolveEnsAddress).toHaveBeenCalled();
      if (typed) {
        elements['send-amount'].value = '0.5';
        elements['send-amount'].dispatch('input');
      }
      resolving.resolve({ success: true, name: 'vitalik.eth', address: ADDRESS });
      await flush();
      await flush();

      if (typed) {
        // Typing abandons the preparation here, quietly (as without MAX):
        // no review, no error, and the typed amount stays.
        expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
        expect(elements['send-general-error'].classList.contains('hidden')).toBe(true);
        expect(elements['send-amount'].value).toBe('0.5');
        expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
        return;
      }
      expect(elements['send-review-view'].classList.contains('hidden')).toBe(false);
      expect(elements['send-amount'].value).not.toBe(maxAmount);
      elements['send-confirm-btn'].dispatch('click');
      await flush();
      const tx = window.wallet.sendTransaction.mock.calls[0][0];
      expect(BigInt(tx.value) + feeOf(tx)).toBe(BALANCE);
    },
  );

  describe('switching asset after Continue on a native MAX', () => {
    const BZZ = {
      key: 'gnosis-bzz', symbol: 'BZZ', decimals: 16,
      address: '0x3333333333333333333333333333333333333333',
    };
    const openWithBzz = () => openMaxScreen({
      extraTokens: [BZZ],
      extraBalances: { [BZZ.key]: { formatted: '50', raw: '500000000000000000' } },
    });
    // Through the real asset dropdown: index 0 is xDAI, 1 is BZZ.
    const pickAsset = (elements, index) => {
      elements['send-asset-btn'].dispatch('click');
      elements['send-asset-list'].children[index].dispatch('click');
    };
    const pickBzz = (elements) => pickAsset(elements, 1);
    // Here a switch abandons the preparation and takes MAX's amount with it
    // (a maximum of one asset is never another's, #1599): no review, and
    // nothing derived from the other asset.
    const expectRefused = (elements) => {
      expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
      expect(elements['send-amount'].value).toBe('');
      expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
      // No estimate ever carried a native value computed against BZZ.
      for (const [params] of window.wallet.estimateGas.mock.calls) {
        if (params.to === BZZ.address) expect(params.value).toBe('0');
      }
    };

    test('while the recipient name resolves', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const { elements } = await openWithBzz();
      window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
      const resolving = deferred();
      window.electronAPI.resolveEnsAddress = jest.fn(() => resolving.promise);
      await clickMax(elements);

      elements['send-recipient'].value = 'vitalik.eth';
      elements['send-continue-btn'].dispatch('click');
      await flush();
      pickBzz(elements);
      resolving.resolve({ success: true, name: 'vitalik.eth', address: ADDRESS });
      await flush();
      await flush();

      expectRefused(elements);
    });

    test('while the gas is estimated', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const { elements } = await openWithBzz();
      const estimating = deferred();
      await clickMax(elements);
      window.wallet.estimateGas.mockImplementationOnce(() => estimating.promise);

      elements['send-recipient'].value = ADDRESS;
      elements['send-continue-btn'].dispatch('click');
      await flush();
      expect(window.wallet.estimateGas).toHaveBeenCalledTimes(1);
      pickBzz(elements);
      estimating.resolve({ success: true, gasLimit: '25200' });
      await flush();
      await flush();

      expectRefused(elements);
    });

    // main's third case (back to xDAI, MAX's old amount sent as typed)
    // can't arise here: the switch to BZZ already emptied the field, as this
    // branch's own asset tests check.
  });

  test('a balance the fee has outgrown by review never reaches review', async () => {
    const { elements } = await openMaxScreen({ balance: { formatted: '0.000001', raw: '1000000000000' } });
    window.wallet.getGasPrice.mockResolvedValueOnce(eip1559(1n));
    await clickMax(elements);
    expect(BigInt(parseUnits(elements['send-amount'].value, 18))).toBeGreaterThan(0n);

    elements['send-recipient'].value = ADDRESS;
    elements['send-continue-btn'].dispatch('click');
    await flush();
    await flush();
    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-general-error'].textContent).toBe('Not enough xDAI to pay the network fee');
    expect(window.wallet.sendTransaction).not.toHaveBeenCalled();
  });

  test('a Safe sends its whole native balance: the executor pays the fee', async () => {
    const { state, elements } = await openMaxScreen();
    state.walletState.derivedWallets = [{ index: 0, type: 'safe' }];
    await clickMax(elements);

    expect(elements['send-amount'].value).toBe(formatUnits(BALANCE, 18));
    expect(window.wallet.getGasPrice).not.toHaveBeenCalled();
  });

  test('token MAX still sends the whole balance', async () => {
    const usdc = { key: 'gnosis-usdc', symbol: 'USDC', decimals: 6, address: '0x2222222222222222222222222222222222222222' };
    const { elements } = await openMaxScreen({
      token: usdc,
      balance: { formatted: '123.456789', raw: '123456789' },
    });
    window.wallet.buildErc20Data = jest.fn().mockResolvedValue({ success: true, data: '0xa9059cbb' });
    await clickMax(elements);
    await continueAndConfirm(elements);

    expect(window.wallet.buildErc20Data).toHaveBeenLastCalledWith(ADDRESS, '123456789');
  });
});

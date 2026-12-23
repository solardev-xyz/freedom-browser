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
  }));
  jest.doMock('./balance-display.js', () => ({
    refreshBalances: jest.fn(),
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
  'send-retry-btn', 'wallet-send-btn',
];

const flush = () => new Promise((resolve) => setImmediate(resolve));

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
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

// Drives the real send screen against the real wallet-state/signature-flight
// modules, so the shared sidebar lock under test is the same instance every
// other approval surface would see.
async function loadSendScreen({
  chains = [{ chainId: 100, name: 'Gnosis' }],
  reverseLookup = null,
  token: tokenOverride = null,
  extraTokens = [],
} = {}) {
  jest.resetModules();
  // The screen arms focus/balance-refresh timers we don't care about here;
  // faking them keeps no handles alive past the test.
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });

  // The screen and its views start hidden, as they do in index.html, so
  // that showing/hiding them is observable.
  const startsHidden = new Set([
    'sidebar-send', 'send-input-view', 'send-review-view', 'send-pending-view',
    'send-success-view', 'send-error-view',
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
      confirmSigning: jest.fn().mockResolvedValue({ success: true, token: 'confirm-token' }),
      sendTransaction: jest.fn(() => send.promise),
      estimateGas: jest.fn().mockResolvedValue({ success: true, gasLimit: '21000' }),
      getGasPrice: jest.fn().mockResolvedValue({ success: true, type: 'legacy', gasPrice: '1' }),
      formatUnits: jest.fn(() => '0.000021'),
      waitForTransaction: jest.fn().mockResolvedValue({ success: true, status: 'confirmed' }),
    },
    dispatchEvent: jest.fn(),
    CustomEvent: class {},
  };
  global.CustomEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };

  const token = tokenOverride || { key: 'gnosis-native', symbol: 'xDAI', decimals: 18, address: null };
  const refreshBalances = jest.fn();
  jest.doMock('./balance-display.js', () => ({
    refreshBalances,
    getTokensWithBalance: jest.fn(() => [token, ...extraTokens]),
    getChainsWithBalance: jest.fn(() => chains),
    sortTokens: jest.fn((tokens) => tokens),
  }));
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
  state.walletState.derivedWallets = [{ index: 0, type: 'ledger' }];

  const mod = await import('./send.js');
  mod.initSend();

  return { mod, state, flight, elements, send, refreshBalances };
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

    mod.openSend();
    expect(flight.isSignatureInFlight()).toBe(false);

    elements['send-confirm-btn'].dispatch('click');
    await flush();
    expect(window.wallet.sendTransaction).toHaveBeenCalled();
    expect(flight.isSignatureInFlight()).toBe(true);
    // Main signs only against a confirmation minted for exactly these
    // fields (security audit O-7).
    const [txParams, , authorization] = window.wallet.sendTransaction.mock.calls[0];
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('wallet-send', null, txParams);
    expect(authorization).toEqual({ confirmation: 'confirm-token' });

    send.resolve({ success: true, hash: '0xfeedface', explorerUrl: 'https://ex/0xfeedface' });
    await flush();
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  test('a confirmed send reports what it paid, and close tells the opener', async () => {
    const { mod, elements, send } = await loadSendScreen();
    const onClose = jest.fn();

    await mod.openSend({ recipient: ADDRESS, chainId: 100, amount: '0.45', onClose });
    elements['send-confirm-btn'].dispatch('click');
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

    elements['send-done-btn'].dispatch('click');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ handedOff: false });
  });

  // #1585: a Send opened from a storage top-up said "Available: 0.35 xDAI"
  // after earlier payments had left 0.27, because the balances in hand were
  // only refreshed while the Wallet tab was on screen.
  test('opening reads the balances afresh and repaints Available', async () => {
    const { mod, state, elements, refreshBalances } = await loadSendScreen();
    state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.35' } };
    const fresh = deferred();
    refreshBalances.mockImplementation(async () => {
      await fresh.promise;
      state.walletState.currentBalances = { 'gnosis-native': { formatted: '0.27' } };
    });

    await mod.openSend({ recipient: ADDRESS, chainId: 100 });
    expect(refreshBalances).toHaveBeenCalledWith(true);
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
    fresh.resolve();
    await flush();
    expect(elements['send-balance-hint'].textContent).toBe('Available: 0.35 xDAI');
  });

  test('after a send, the balances are read once the transaction is mined', async () => {
    const { mod, elements, send, refreshBalances } = await loadSendScreen();
    const mined = deferred();
    window.wallet.waitForTransaction.mockReturnValue(mined.promise);

    await mod.openSend({ recipient: ADDRESS, chainId: 100, amount: '0.45' });
    refreshBalances.mockClear();
    elements['send-confirm-btn'].dispatch('click');
    await flush();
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
    expect(onClose).toHaveBeenCalledWith({ handedOff: true });

    // A later close (another Send, the coordinator) must not fire it again:
    // the publish setup would reopen over whatever the user went to.
    mod.closeSend();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('nothing may hide the send screen while its signature is in flight', async () => {
    const { mod, state, elements, send } = await loadSendScreen();

    mod.openSend();
    elements['send-confirm-btn'].dispatch('click');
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

    expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
    expect(elements['send-general-error'].textContent).toContain('Network changed');
    expect(reviewRecipientText(elements)).not.toContain('gnosis-only.eth');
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
    expect(elements['send-general-error'].textContent).toContain('Network changed');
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

    mod.openSend();
    elements['send-confirm-btn'].dispatch('click');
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
        expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
        expect(elements['send-general-error'].textContent).toBe(
          'The amount changed. Press Continue again.'
        );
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
    const expectRefused = (elements, maxAmount) => {
      expect(elements['send-review-view'].classList.contains('hidden')).toBe(true);
      expect(elements['send-general-error'].textContent).toBe(
        'The asset changed. Press Continue again.'
      );
      // Never overwritten with an amount derived from the other asset.
      expect(elements['send-amount'].value).toBe(maxAmount);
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
      const maxAmount = elements['send-amount'].value;

      elements['send-recipient'].value = 'vitalik.eth';
      elements['send-continue-btn'].dispatch('click');
      await flush();
      pickBzz(elements);
      resolving.resolve({ success: true, name: 'vitalik.eth', address: ADDRESS });
      await flush();
      await flush();

      expectRefused(elements, maxAmount);
    });

    test('while the gas is estimated', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const { elements } = await openWithBzz();
      const estimating = deferred();
      await clickMax(elements);
      const maxAmount = elements['send-amount'].value;
      window.wallet.estimateGas.mockImplementationOnce(() => estimating.promise);

      elements['send-recipient'].value = ADDRESS;
      elements['send-continue-btn'].dispatch('click');
      await flush();
      expect(window.wallet.estimateGas).toHaveBeenCalledTimes(1);
      pickBzz(elements);
      estimating.resolve({ success: true, gasLimit: '25200' });
      await flush();
      await flush();

      expectRefused(elements, maxAmount);
    });

    test('a MAX taken before the switch is not carried to the new asset', async () => {
      const { elements } = await openWithBzz();
      await clickMax(elements);
      pickBzz(elements);
      // Back to xDAI with MAX's old amount still in the field: it is now an
      // amount like any typed one, sent exactly as shown.
      pickAsset(elements, 0);
      const tx = await continueAndConfirm(elements);

      expect(window.wallet.estimateGas).not.toHaveBeenCalledWith(expect.objectContaining({ includeL1Fee: true }));
      expect(formatUnits(tx.value, 18)).toBe(elements['send-amount'].value);
    });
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

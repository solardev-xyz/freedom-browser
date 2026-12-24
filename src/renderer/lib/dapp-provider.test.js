'use strict';

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('dApp provider Agent wallet handoff', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.doMock('./wallet/safe-signing.js', () => ({
      openSafeMessageBoard: jest.fn(), abandonSafeMessageBoard: jest.fn(),
    }));
    // A request's identity is its own webview's committed page (#764).
    jest.doMock('./tabs.js', () => ({
      getDisplayUrlForWebview: jest.fn(() => 'https://app.example/swap'),
    }));
    global.document = {
      getElementById: jest.fn(() => ({ value: 'https://app.example/swap' })),
    };
    global.window = {
      addEventListener: jest.fn(),
      electronAPI: {
        getSettings: jest.fn(async () => ({ enableIdentityWallet: true })),
        handleAgentWalletRequest: jest.fn(),
      },
      dappPermissions: {
        getPermission: jest.fn(),
      },
    };
  });

  afterEach(() => {
    delete global.document;
    delete global.window;
  });

  test('uses an armed Agent-native result without opening the legacy wallet sidebar', async () => {
    const showDappConnect = jest.fn();
    jest.doMock('./wallet-ui.js', () => ({
      showDappConnect,
      getSelectedChainId: jest.fn(() => 100),
      setSelectedChainId: jest.fn(),
      updateConnectionBanner: jest.fn(),
      showDappTxApproval: jest.fn(),
      showDappSignApproval: jest.fn(),
      showVaultUnlock: jest.fn(),
      updateSwarmConnectionBanner: jest.fn(),
      updateX402ConnectionBanner: jest.fn(),
      updateRadicleConnectionBanner: jest.fn(),
      dismissDappConnect: jest.fn(),
      dismissDappSign: jest.fn(),
      dismissDappTx: jest.fn(),
    }));
    jest.doMock('./wallet/dapp-tx.js', () => ({
      buildDappTxContext: jest.fn(),
      extractSelector: jest.fn(),
    }));
    window.electronAPI.handleAgentWalletRequest.mockResolvedValue({
      handled: true,
      result: ['0x1111111111111111111111111111111111111111'],
    });
    const listeners = new Map();
    const webview = {
      dataset: { tabId: '7' },
      addEventListener: jest.fn((type, listener) => listeners.set(type, listener)),
      send: jest.fn(),
    };
    const { setupWebviewProvider } = await import('./dapp-provider.js');
    await flush();
    setupWebviewProvider(webview);
    listeners.get('did-frame-navigate')({ isMainFrame: true, frameProcessId: 1, frameRoutingId: 2 });

    listeners.get('ipc-message')({
      frameId: [1, 2],
      channel: 'dapp:provider-request',
      args: [{ id: 1, method: 'eth_requestAccounts', params: [] }],
    });
    await flush();
    await flush();

    expect(window.electronAPI.handleAgentWalletRequest).toHaveBeenCalledWith(7, {
      method: 'eth_requestAccounts',
      params: [],
      displayUrl: 'https://app.example/swap',
      permissionKey: 'https://app.example',
      chainId: 100,
    });
    expect(showDappConnect).not.toHaveBeenCalled();
    expect(window.dappPermissions.getPermission).not.toHaveBeenCalled();
    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 1,
      result: ['0x1111111111111111111111111111111111111111'],
      error: null,
    });
  });

  test('preserves the existing human wallet flow when no Agent action is armed', async () => {
    const showDappConnect = jest.fn((_url, _key, resolve) => resolve(['0xhuman']));
    jest.doMock('./wallet-ui.js', () => ({
      showDappConnect,
      getSelectedChainId: jest.fn(() => 100),
      setSelectedChainId: jest.fn(),
      updateConnectionBanner: jest.fn(),
      showDappTxApproval: jest.fn(),
      showDappSignApproval: jest.fn(),
      showVaultUnlock: jest.fn(),
      updateSwarmConnectionBanner: jest.fn(),
      updateX402ConnectionBanner: jest.fn(),
      updateRadicleConnectionBanner: jest.fn(),
      dismissDappConnect: jest.fn(),
      dismissDappSign: jest.fn(),
      dismissDappTx: jest.fn(),
    }));
    jest.doMock('./wallet/dapp-tx.js', () => ({
      buildDappTxContext: jest.fn(),
      extractSelector: jest.fn(),
    }));
    window.electronAPI.handleAgentWalletRequest.mockResolvedValue({ handled: false });
    window.dappPermissions.getPermission.mockResolvedValue(null);
    const listeners = new Map();
    const webview = {
      dataset: { tabId: '7' },
      addEventListener: jest.fn((type, listener) => listeners.set(type, listener)),
      send: jest.fn(),
    };
    const { setupWebviewProvider } = await import('./dapp-provider.js');
    await flush();
    setupWebviewProvider(webview);
    listeners.get('did-frame-navigate')({ isMainFrame: true, frameProcessId: 1, frameRoutingId: 2 });

    listeners.get('ipc-message')({
      frameId: [1, 2],
      channel: 'dapp:provider-request',
      args: [{ id: 2, method: 'eth_requestAccounts', params: [] }],
    });
    await flush();
    await flush();

    expect(showDappConnect).toHaveBeenCalledTimes(1);
    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 2,
      result: ['0xhuman'],
      error: null,
    });
  });
});

/**
 * Tests for the renderer-side dApp provider handler.
 *
 * Focus: binding response delivery to the document that made the request.
 * Main drops Safe signing sessions on navigation, but the renderer must
 * also suppress its own response send — provider request ids restart per
 * document, so a result (or error) that lands after a navigation could
 * satisfy a reused id in the replacement document.
 */

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const SAFE_WALLET_INDEX = 1000;

// [processId, routingId] of the guest's main frame and of a sub-frame.
const MAIN_FRAME = [7, 4];
const SUB_FRAME = [8, 5];

const loadProvider = async (options = {}) => {
  jest.resetModules();

  const state = {
    permission: options.permission ?? null,
  };
  // Grants by site, for tests with more than one webview. When given, it
  // answers every key (an unlisted site has no grant).
  const permissionsByKey = options.permissionsByKey ?? null;

  const walletMocks = {
    getDerivedWallets: jest.fn(async () => ({ success: true, wallets: [] })),
    safeMessageStart: jest.fn(async () => ({
      success: true,
      state: { complete: true, token: 'tok' },
    })),
    safeMessageComplete: jest.fn(async () => ({ success: true, signature: '0xsig' })),
    signMessage: jest.fn(async () => ({ success: true, signature: '0xeoa' })),
    signTypedData: jest.fn(async () => ({ success: true, signature: '0xeoa' })),
    requestChain: jest.fn(async () => ({ success: true, result: '0xfeed' })),
    confirmSigning: jest.fn(async () => ({ success: true, token: 'confirm-token' })),
    getGasPrice: jest.fn(async () => ({ success: true, type: 'legacy', gasPrice: '7' })),
    estimateGas: jest.fn(async () => ({ success: true, gasLimit: '50000' })),
    dappSendTransaction: jest.fn(async () => ({ success: true, hash: '0xtx' })),
  };

  const dappPermissions = {
    getPermission: jest.fn(async (key) =>
      permissionsByKey ? permissionsByKey[key] ?? null : state.permission),
    updateLastUsed: jest.fn(async () => {}),
    isTransactionAutoApproved: jest.fn(async () => options.txAutoApproved ?? false),
  };

  global.window = {
    electronAPI: {
      getSettings: jest.fn(async () => ({ enableIdentityWallet: true })),
    },
    addEventListener: jest.fn(),
    dappPermissions,
    wallet: walletMocks,
    networks: {
      getChains: jest.fn(async () => ({
        success: true,
        chains: { 1: { name: 'Ethereum' }, 100: { name: 'Gnosis' } },
      })),
      isChainAvailable: jest.fn(async () => ({ available: true })),
    },
    identity: { getStatus: jest.fn(async () => ({ isUnlocked: true })) },
  };

  // The address bar shows the *visible* tab. Requests must never be
  // attributed to it (#764) — each webview's own committed display URL
  // (tabs.js' getDisplayUrlForWebview, mocked below) is the identity.
  const addressInput = createElement('input');
  addressInput.value = options.addressBar ?? 'https://app.example';
  global.document = createDocument({ elementsById: { 'address-input': addressInput } });

  const walletUi = {
    showDappConnect: jest.fn(),
    getSelectedChainId: jest.fn(() => 100),
    setSelectedChainId: jest.fn(),
    updateConnectionBanner: jest.fn(),
    showDappTxApproval: jest.fn(),
    showDappSignApproval: jest.fn(),
    showVaultUnlock: jest.fn(),
    updateSwarmConnectionBanner: jest.fn(),
    updateX402ConnectionBanner: jest.fn(),
      updateRadicleConnectionBanner: jest.fn(),
    dismissDappConnect: jest.fn(),
    dismissDappSign: jest.fn(),
    dismissDappTx: jest.fn(),
  };
  jest.doMock('./wallet-ui.js', () => walletUi);
  jest.doMock('./wallet/dapp-tx.js', () => ({
    buildDappTxContext: jest.fn(),
    extractSelector: jest.fn((data) => (data && data.length >= 10 ? data.slice(0, 10) : null)),
  }));
  jest.doMock('./wallet/wallet-utils.js', () => ({
    isSafeAccount: jest.fn((index) => index >= SAFE_WALLET_INDEX),
    GNOSIS_CHAIN_ID: 100,
  }));
  const safeSigning = {
    openSafeMessageBoard: jest.fn(),
    abandonSafeMessageBoard: jest.fn(),
  };
  jest.doMock('./wallet/safe-signing.js', () => safeSigning);
  jest.doMock('./origin-utils.js', () => ({
    ...jest.requireActual('./origin-utils.js'),
    getPermissionKey: jest.fn((url) => url || null),
  }));
  // Navigation's hash/CID/key -> name map (state.knownEnsNames).
  const knownEnsNames = new Map();
  jest.doMock('./state.js', () => ({ state: { knownEnsNames } }));
  const committedDisplayUrls = new Map();
  const tabs = {
    getDisplayUrlForWebview: jest.fn((wv) => committedDisplayUrls.get(wv) ?? ''),
  };
  jest.doMock('./tabs.js', () => tabs);

  const mod = await import('./dapp-provider.js');
  // Let the async settings read land so the feature gate opens.
  await flushMicrotasks();

  // A tab's webview, attached as guest webContents `webContentsId`, with
  // `url` committed (its tab's committedDisplayUrl).
  const addWebview = ({ url, webContentsId }) => {
    const wv = createElement('webview');
    wv.send = jest.fn();
    wv.getURL = jest.fn(() => url);
    wv.getWebContentsId = jest.fn(() => webContentsId);
    committedDisplayUrls.set(wv, url);
    mod.setupWebviewProvider(wv);
    return wv;
  };
  // The guest's main frame commits, as Electron reports it before any
  // message from the new document (see guest-main-frame.js).
  const commitMainFrameOf = (wv, [frameProcessId, frameRoutingId], isMainFrame = true) => {
    wv.dispatch('did-frame-navigate', { isMainFrame, frameProcessId, frameRoutingId });
  };
  const sendRequestFrom = (wv, request, frameId = MAIN_FRAME) => {
    wv.dispatch('ipc-message', {
      channel: 'dapp:provider-request',
      frameId,
      args: [request],
    });
  };

  const webview = addWebview({
    url: options.webviewUrl || 'https://app.example',
    webContentsId: 42,
  });
  const commitMainFrame = (frame, isMainFrame) => commitMainFrameOf(webview, frame, isMainFrame);
  if (options.mainFrameCommitted !== false) commitMainFrame(MAIN_FRAME);

  const sendRequest = (request, frameId = MAIN_FRAME) => sendRequestFrom(webview, request, frameId);

  return {
    mod,
    webview,
    addWebview,
    commitMainFrameOf,
    sendRequestFrom,
    sendRequest,
    commitMainFrame,
    state,
    walletMocks,
    dappPermissions,
    safeSigning,
    walletUi,
    knownEnsNames,
  };
};

const responsesSentTo = (webview) =>
  webview.send.mock.calls.filter(([channel]) => channel === 'dapp:provider-response');

const safePermission = () => ({
  walletIndex: SAFE_WALLET_INDEX,
  chainId: 100,
  autoApprove: { signing: true },
});

describe('dapp-provider document binding', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('delivers a Safe signature to the document that requested it', async () => {
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: safePermission(),
    });

    sendRequest({ id: 1, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();

    expect(walletMocks.safeMessageStart).toHaveBeenCalled();
    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 1,
      result: '0xsig',
      error: null,
    });
  });

  test('a Safe signature that completes after navigation is never delivered', async () => {
    const completion = deferred();
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: safePermission(),
    });
    walletMocks.safeMessageComplete.mockReturnValue(completion.promise);

    sendRequest({ id: 2, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(walletMocks.safeMessageComplete).toHaveBeenCalled();

    // The webview commits a navigation while the signing path is in flight.
    webview.dispatch('did-navigate', { url: 'https://evil.example' });

    completion.resolve({ success: true, signature: '0xsig' });
    await flushMicrotasks();

    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a signing error that arrives after navigation is never delivered', async () => {
    const completion = deferred();
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: safePermission(),
    });
    walletMocks.safeMessageComplete.mockReturnValue(completion.promise);

    sendRequest({ id: 3, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();

    webview.dispatch('did-navigate', { url: 'https://evil.example' });

    completion.resolve({ success: false, error: 'signing failed' });
    await flushMicrotasks();

    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('webview destruction mid-request also suppresses delivery', async () => {
    const completion = deferred();
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: safePermission(),
    });
    walletMocks.safeMessageComplete.mockReturnValue(completion.promise);

    sendRequest({ id: 4, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();

    webview.dispatch('destroyed', {});

    completion.resolve({ success: true, signature: '0xsig' });
    await flushMicrotasks();

    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('the signing board is opened for the requesting webview and withdrawn on navigation', async () => {
    const { webview, sendRequest, walletMocks, safeSigning } = await loadProvider({
      permission: safePermission(),
    });
    walletMocks.safeMessageStart.mockResolvedValue({
      success: true,
      state: { complete: false, token: 'tok' },
    });
    safeSigning.openSafeMessageBoard.mockReturnValue(new Promise(() => {}));

    sendRequest({ id: 5, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(safeSigning.openSafeMessageBoard).toHaveBeenCalledWith(
      SAFE_WALLET_INDEX,
      { complete: false, token: 'tok' },
      webview
    );

    webview.dispatch('did-navigate', { url: 'https://other.example' });

    expect(safeSigning.abandonSafeMessageBoard).toHaveBeenCalledWith(webview);
  });

  test('webview destruction also withdraws the signing board', async () => {
    const { webview, safeSigning } = await loadProvider({ permission: safePermission() });

    webview.dispatch('destroyed', {});

    expect(safeSigning.abandonSafeMessageBoard).toHaveBeenCalledWith(webview);
  });

  // #1622: the page waits on these prompts with no deadline, so the prompt
  // must go with its document rather than stay up and still sign.
  test.each(['did-navigate', 'destroyed'])(
    '%s withdraws the Connect, Sign and Send prompts of that webview only',
    async (eventName) => {
      const { webview, addWebview, walletUi } = await loadProvider();
      const other = addWebview({ url: 'https://other.example', webContentsId: 43 });

      webview.dispatch(eventName, { url: 'https://next.example' });

      for (const dismiss of [
        walletUi.dismissDappConnect,
        walletUi.dismissDappSign,
        walletUi.dismissDappTx,
      ]) {
        expect(dismiss).toHaveBeenCalledWith(webview);
        expect(dismiss).not.toHaveBeenCalledWith(other);
      }
    }
  );

  test.each([
    ['personal_sign', ['0xdead', '0xeoa'], { signing: true }, false],
    ['eth_sendTransaction', [{ to: '0xc0ffee', data: '0x095ea7b3' + '00'.repeat(64) }], {}, true],
  ])(
    'an auto-approved %s signs nothing when the page left during the unlock prompt',
    async (method, params, autoApprove, txAutoApproved) => {
      const unlock = deferred();
      const { webview, sendRequest, walletMocks, walletUi } = await loadProvider({
        permission: { walletIndex: 0, chainId: 100, autoApprove },
        txAutoApproved,
      });
      window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
      walletUi.showVaultUnlock.mockReturnValue(unlock.promise);

      sendRequest({ id: 9, method, params });
      await flushMicrotasks();
      await flushMicrotasks();
      expect(walletUi.showVaultUnlock).toHaveBeenCalled();

      webview.dispatch('did-navigate', { url: 'https://other.example' });
      unlock.resolve();
      await flushMicrotasks();
      await flushMicrotasks();

      expect(walletMocks.signMessage).not.toHaveBeenCalled();
      expect(walletMocks.dappSendTransaction).not.toHaveBeenCalled();
      expect(responsesSentTo(webview)).toHaveLength(0);
    }
  );

  test('a fresh request from the replacement document still gets its response', async () => {
    const { webview, sendRequest } = await loadProvider({
      permission: safePermission(),
    });

    webview.dispatch('did-navigate', { url: 'https://other.example' });

    sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();

    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 1,
      result: '0x64',
      error: null,
    });
  });
});

describe('dapp-provider onchain application binding', () => {
  const APP_URL = 'web3://0x00000095643cffA7d9faE407A84Dfcb6406456C6.eip155-1/';

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('reports the chain encoded in the app origin', async () => {
    const { webview, sendRequest } = await loadProvider({ webviewUrl: APP_URL });

    sendRequest({ id: 10, method: 'eth_chainId', params: [] });
    sendRequest({ id: 11, method: 'net_version', params: [] });
    await flushMicrotasks();

    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 10,
      result: '0x1',
      error: null,
    });
    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 11,
      result: '1',
      error: null,
    });
  });

  test('routes read calls to the app origin chain, not the globally selected chain', async () => {
    const { webview, sendRequest, walletMocks } = await loadProvider({ webviewUrl: APP_URL });

    sendRequest({ id: 12, method: 'eth_call', params: [{ to: '0x1', data: '0x' }, 'latest'] });
    await flushMicrotasks();

    expect(walletMocks.requestChain).toHaveBeenCalledWith(
      1,
      'eth_call',
      [{ to: '0x1', data: '0x' }, 'latest'],
      { origin: APP_URL.toLowerCase() }
    );
    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 12,
      result: '0xfeed',
      error: null,
    });
  });

  test('pins the connect approval UI to the origin chain', async () => {
    const { sendRequest, walletUi } = await loadProvider({ webviewUrl: APP_URL });

    sendRequest({ id: 13, method: 'eth_requestAccounts', params: [] });
    await flushMicrotasks();

    expect(walletUi.setSelectedChainId).toHaveBeenCalledWith(1);
    expect(walletUi.showDappConnect).toHaveBeenCalled();
  });

  test('rejects switching an onchain app away from its origin chain', async () => {
    const { webview, sendRequest } = await loadProvider({ webviewUrl: APP_URL });

    sendRequest({
      id: 14,
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0x64' }],
    });
    await flushMicrotasks();

    expect(webview.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 14,
      result: null,
      error: {
        code: 4200,
        message: 'This onchain application is pinned to chain 1.',
        data: undefined,
      },
    });
  });

  test('does not forward global wallet chain changes into a pinned app', async () => {
    const { mod, webview } = await loadProvider({ webviewUrl: APP_URL });

    mod.emitChainChanged(webview, '0x64');

    expect(webview.send).not.toHaveBeenCalledWith('dapp:provider-event', {
      event: 'chainChanged',
      data: '0x64',
    });
  });
});

// Audit O-6 (#433): with nodeIntegrationInSubFrames a compromised iframe
// renderer still has ipcRenderer.sendToHost. Its provider requests must not
// be handled under the top page's permission key and wallet grants.
describe('dapp-provider only serves the guest main frame', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('a signing request from a sub-frame is dropped before any grant is read', async () => {
    const { webview, sendRequest, walletMocks, dappPermissions } = await loadProvider({
      permission: safePermission(),
    });

    sendRequest({ id: 1, method: 'personal_sign', params: ['0xdead', '0xsafe'] }, SUB_FRAME);
    await flushMicrotasks();

    expect(dappPermissions.getPermission).not.toHaveBeenCalled();
    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a connect request from a sub-frame never opens the connect prompt', async () => {
    const { webview, sendRequest, walletUi } = await loadProvider();

    sendRequest({ id: 2, method: 'eth_requestAccounts', params: [] }, SUB_FRAME);
    await flushMicrotasks();

    expect(walletUi.showDappConnect).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  // Composition with the O-7 main-side signing confirmation (#446): the frame
  // gate sits in front of the whole request path, so a top-frame transaction
  // still reaches the approval UI (whose Confirm mints the token), and a
  // sub-frame one reaches neither the UI nor main's auto-approve check.
  test('a top-frame eth_sendTransaction still reaches the approval UI', async () => {
    const { sendRequest, walletUi, walletMocks } = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    const tx = { to: '0xc0ffee', value: '0x1' };

    sendRequest({ id: 20, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();

    expect(walletUi.showDappTxApproval).toHaveBeenCalledWith(
      expect.anything(), 'https://app.example', tx, 100
    );
    expect(walletMocks.dappSendTransaction).not.toHaveBeenCalled();
  });

  test('a top-frame auto-approved eth_sendTransaction still signs via main', async () => {
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
      txAutoApproved: true,
    });
    const data = '0x095ea7b3' + '00'.repeat(64);

    sendRequest({ id: 21, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data }] });
    await flushMicrotasks();

    expect(walletMocks.dappSendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: '0xc0ffee', data, chainId: 100 }),
      0,
      undefined,
      { autoApprove: 'https://app.example', webContentsId: 42 }
    );
    expect(responsesSentTo(webview)).toEqual([
      ['dapp:provider-response', { id: 21, result: '0xtx', error: null }],
    ]);
  });

  test('a sub-frame eth_sendTransaction reaches neither the approval UI nor main', async () => {
    const { webview, sendRequest, walletUi, walletMocks, dappPermissions } = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
      txAutoApproved: true,
    });
    const data = '0x095ea7b3' + '00'.repeat(64);

    sendRequest({ id: 22, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data }] }, SUB_FRAME);
    sendRequest({ id: 23, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee' }] }, SUB_FRAME);
    await flushMicrotasks();

    expect(dappPermissions.getPermission).not.toHaveBeenCalled();
    expect(walletUi.showDappTxApproval).not.toHaveBeenCalled();
    expect(walletMocks.confirmSigning).not.toHaveBeenCalled();
    expect(walletMocks.dappSendTransaction).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a message without a frameId is dropped', async () => {
    const { webview, walletMocks } = await loadProvider({
      permission: safePermission(),
    });

    webview.dispatch('ipc-message', {
      channel: 'dapp:provider-request',
      args: [{ id: 3, method: 'personal_sign', params: ['0xdead', '0xsafe'] }],
    });
    await flushMicrotasks();

    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('nothing is served before the main frame has committed', async () => {
    const { webview, sendRequest, walletMocks } = await loadProvider({
      permission: safePermission(),
      mainFrameCommitted: false,
    });

    sendRequest({ id: 4, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();

    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a sub-frame commit does not re-point the main frame', async () => {
    const { webview, sendRequest, commitMainFrame, walletMocks } = await loadProvider({
      permission: safePermission(),
    });

    commitMainFrame(SUB_FRAME, false);
    sendRequest({ id: 5, method: 'personal_sign', params: ['0xdead', '0xsafe'] }, SUB_FRAME);
    await flushMicrotasks();
    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();

    sendRequest({ id: 6, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(responsesSentTo(webview)).toEqual([
      ['dapp:provider-response', { id: 6, result: '0xsig', error: null }],
    ]);
  });

  test('follows the main frame across a cross-process commit', async () => {
    const { webview, sendRequest, commitMainFrame, walletMocks } = await loadProvider({
      permission: safePermission(),
    });
    const NEXT_MAIN_FRAME = [9, 4];

    commitMainFrame(NEXT_MAIN_FRAME);
    // The previous main frame's [processId, routingId] no longer counts.
    sendRequest({ id: 7, method: 'personal_sign', params: ['0xdead', '0xsafe'] }, MAIN_FRAME);
    await flushMicrotasks();
    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();

    sendRequest({ id: 8, method: 'personal_sign', params: ['0xdead', '0xsafe'] }, NEXT_MAIN_FRAME);
    await flushMicrotasks();
    expect(responsesSentTo(webview)).toEqual([
      ['dapp:provider-response', { id: 8, result: '0xsig', error: null }],
    ]);
  });
});

// Security audit O-7: main signs only against a confirmation token or its
// own reading of the site's auto-approve policy. The renderer's side of
// that contract: auto-approved requests say so (and carry no token), and a
// user approval mints a token bound to exactly what is signed.
describe('dapp-provider signing authorization', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const eoaPermission = (autoApprove = {}) => ({ walletIndex: 0, chainId: 100, autoApprove });

  test('an auto-approved personal_sign asks main to check the site policy, with no token', async () => {
    const { sendRequest, walletMocks, walletUi } = await loadProvider({
      permission: eoaPermission({ signing: true }),
    });

    sendRequest({ id: 1, method: 'personal_sign', params: ['0xdead', '0xeoa'] });
    await flushMicrotasks();

    expect(walletUi.showDappSignApproval).not.toHaveBeenCalled();
    expect(walletMocks.confirmSigning).not.toHaveBeenCalled();
    expect(walletMocks.signMessage).toHaveBeenCalledWith('0xdead', 0, {
      autoApprove: 'https://app.example',
      webContentsId: 42,
    });
  });

  // The approval dialog's own check never runs on the auto-approve path, so
  // the provider refuses an unsignable message before either path (#1329).
  test.each([
    ['empty hex', '0x', 0],
    ['empty text', '', 0],
    ['odd-length hex', '0xabc', 0],
    ['empty hex on a Safe', '0x', 'safe'],
  ])('an auto-approved personal_sign refuses %s as invalid params', async (_l, message, acct) => {
    const { webview, sendRequest, walletMocks, walletUi } = await loadProvider({
      permission: acct === 'safe' ? safePermission() : eoaPermission({ signing: true }),
    });

    sendRequest({ id: 9, method: 'personal_sign', params: [message, '0xeoa'] });
    await flushMicrotasks();

    expect(walletUi.showDappSignApproval).not.toHaveBeenCalled();
    expect(walletMocks.signMessage).not.toHaveBeenCalled();
    expect(walletMocks.safeMessageStart).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toEqual([
      [
        'dapp:provider-response',
        {
          id: 9,
          result: null,
          error: expect.objectContaining({
            code: -32602,
            message: expect.stringMatching(/Empty messages|Invalid hex message/),
          }),
        },
      ],
    ]);
  });

  // #1585: a message that is not a string used to reach the dialog's
  // `message.startsWith` and come back as -32603. Refused up front on both
  // the auto-approve and the prompt path.
  test.each([
    ['a number', 42, true],
    ['an object', { text: 'hi' }, true],
    ['bytes', new Uint8Array([1, 2]), true],
    ['a number', 42, false],
    ['bytes', new Uint8Array([1, 2]), false],
  ])('personal_sign refuses %s as invalid params (auto-approve %s)', async (_l, message, auto) => {
    const { webview, sendRequest, walletMocks, walletUi } = await loadProvider({
      permission: eoaPermission(auto ? { signing: true } : {}),
    });

    sendRequest({ id: 9, method: 'personal_sign', params: [message, '0xeoa'] });
    await flushMicrotasks();

    expect(walletUi.showDappSignApproval).not.toHaveBeenCalled();
    expect(walletMocks.signMessage).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toEqual([
      [
        'dapp:provider-response',
        {
          id: 9,
          result: null,
          error: expect.objectContaining({
            code: -32602,
            message: 'Message must be text or 0x-prefixed hex',
          }),
        },
      ],
    ]);
  });

  test('an auto-approved Safe signature asks main to check the site policy', async () => {
    const { sendRequest, walletMocks } = await loadProvider({ permission: safePermission() });

    sendRequest({ id: 1, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();

    expect(walletMocks.confirmSigning).not.toHaveBeenCalled();
    expect(walletMocks.safeMessageStart.mock.calls[0][4]).toEqual({
      autoApprove: 'https://app.example',
      webContentsId: 42,
    });
  });

  test('an auto-approved transaction asks main to check the site rules, with no token', async () => {
    const { sendRequest, walletMocks, walletUi } = await loadProvider({
      permission: eoaPermission(),
      txAutoApproved: true,
    });
    const data = '0x095ea7b3' + '00'.repeat(64);

    sendRequest({ id: 1, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data }] });
    await flushMicrotasks();

    expect(walletUi.showDappTxApproval).not.toHaveBeenCalled();
    expect(walletMocks.confirmSigning).not.toHaveBeenCalled();
    expect(walletMocks.dappSendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: '0xc0ffee', data, chainId: 100 }),
      0,
      undefined,
      { autoApprove: 'https://app.example', webContentsId: 42 }
    );
  });

  test('a user-approved signature mints a token for exactly that payload', async () => {
    const { mod, walletMocks } = await loadProvider();
    const typedData = { domain: { chainId: 100 }, message: { a: 1 } };

    await mod.executeSign('eth_signTypedData_v4', ['0xeoa', typedData], 0, 'https://app.example', null);

    expect(walletMocks.confirmSigning).toHaveBeenCalledWith('sign-typed-data', 0, typedData);
    expect(walletMocks.signTypedData).toHaveBeenCalledWith(typedData, 0, {
      confirmation: 'confirm-token',
    });
  });

  test('a user-approved Safe signature mints a safe-message token', async () => {
    const { mod, walletMocks } = await loadProvider();
    const params = ['0xdead', '0xsafe'];

    await mod.executeSign('personal_sign', params, SAFE_WALLET_INDEX, 'https://app.example', null);

    expect(walletMocks.confirmSigning).toHaveBeenCalledWith('safe-message', SAFE_WALLET_INDEX, {
      method: 'personal_sign',
      params,
    });
    expect(walletMocks.safeMessageStart.mock.calls[0][4]).toEqual({ confirmation: 'confirm-token' });
  });

  test('a refused confirmation signs nothing', async () => {
    const { mod, walletMocks } = await loadProvider();
    walletMocks.confirmSigning.mockResolvedValueOnce({ success: false, error: 'Message is required' });

    await expect(
      mod.executeSign('personal_sign', ['0xdead'], 0, 'https://app.example', null)
    ).rejects.toThrow('Message is required');
    expect(walletMocks.signMessage).not.toHaveBeenCalled();
  });
});

// A grant saves the chain it was made on, and only the page's own
// wallet_switchEthereumChain updates it; the wallet's chain selector moves the
// chain the page sees (eth_chainId) without it. A transaction or signature
// follows the page's chain, never the grant's: the chain the document was
// last told (an eth_chainId answer or a chainChanged event), and only a page
// that was told nothing gets the wallet's chain as it stands.
describe('dapp-provider uses the chain the page sees', () => {
  const TX_DATA = '0x095ea7b3' + '00'.repeat(64);

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('eth_sendTransaction is prompted on the page chain, not the grant chain', async () => {
    const { webview, sendRequest, walletUi, dappPermissions } = await loadProvider({
      permission: { walletIndex: 0, chainId: 1, autoApprove: {} },
    });
    const tx = { to: '0xc0ffee', data: TX_DATA };

    sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    sendRequest({ id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();

    expect(responsesSentTo(webview)[0][1]).toEqual({ id: 1, result: '0x64', error: null });
    expect(dappPermissions.isTransactionAutoApproved).toHaveBeenCalledWith(
      'https://app.example', '0xc0ffee', '0x095ea7b3', 100);
    expect(walletUi.showDappTxApproval).toHaveBeenCalledWith(webview, 'https://app.example', tx, 100);
  });

  test('an auto-approved eth_sendTransaction is sent on the page chain', async () => {
    const { sendRequest, walletMocks } = await loadProvider({
      permission: { walletIndex: 0, chainId: 1, autoApprove: {} },
      txAutoApproved: true,
    });

    sendRequest({ id: 1, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data: TX_DATA }] });
    await flushMicrotasks();

    expect(walletMocks.dappSendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: '0xc0ffee', chainId: 100 }),
      0,
      undefined,
      expect.objectContaining({ autoApprove: 'https://app.example' })
    );
  });

  test("a Safe signs only when the page's chain is Gnosis, whatever the grant saved", async () => {
    const onGnosisGrant = await loadProvider({ permission: safePermission() });
    onGnosisGrant.walletUi.getSelectedChainId.mockReturnValue(1);
    onGnosisGrant.sendRequest({ id: 1, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(responsesSentTo(onGnosisGrant.webview)[0][1].error.message).toMatch(/only sign on Gnosis/);
    expect(onGnosisGrant.walletMocks.safeMessageStart).not.toHaveBeenCalled();

    const onEthereumGrant = await loadProvider({ permission: { ...safePermission(), chainId: 1 } });
    onEthereumGrant.sendRequest({ id: 2, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(onEthereumGrant.walletMocks.safeMessageStart).toHaveBeenCalled();
  });

  const chainEventsSentTo = (wv) =>
    wv.send.mock.calls.filter(([channel, msg]) =>
      channel === 'dapp:provider-event' && msg.event === 'chainChanged');

  // The wallet's chain as the real chain switcher moves it: the selection
  // changes and every page is told (syncPagesToSelectedChain).
  const moveWalletChain = (ctx, chainId) => {
    ctx.walletUi.getSelectedChainId.mockReturnValue(chainId);
    ctx.mod.syncPagesToSelectedChain();
  };

  test("a background tab's transaction stays on the chain it was told when another tab switches", async () => {
    const ctx = await loadProvider({
      permissionsByKey: {
        'https://app.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
        'https://other.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
      },
    });
    const tabA = ctx.webview;
    const tabB = ctx.addWebview({ url: 'https://other.example', webContentsId: 77 });
    ctx.commitMainFrameOf(tabB, MAIN_FRAME);
    ctx.mod.setActiveWebview(tabB);
    // Only the selection moves (setSelectedChainId is a bare mock here), so
    // nothing tells tab A: the record alone must keep its transaction put.
    ctx.walletUi.setSelectedChainId.mockImplementation((chainId) =>
      ctx.walletUi.getSelectedChainId.mockReturnValue(chainId));
    const tx = { to: '0xc0ffee', data: TX_DATA };

    ctx.sendRequestFrom(tabA, { id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    ctx.sendRequestFrom(tabB, { id: 1, method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] });
    await flushMicrotasks();
    expect(chainEventsSentTo(tabB)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x1' }],
    ]);
    expect(chainEventsSentTo(tabA)).toEqual([]);

    ctx.sendRequestFrom(tabA, { id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenCalledWith(tabA, 'https://app.example', tx, 100);
  });

  test('a change of the wallet chain tells every page, and its transactions follow', async () => {
    const ctx = await loadProvider({
      permissionsByKey: {
        'https://app.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
        'https://other.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
      },
    });
    const tabA = ctx.webview;
    const tabB = ctx.addWebview({ url: 'https://other.example', webContentsId: 77 });
    ctx.commitMainFrameOf(tabB, MAIN_FRAME);
    ctx.mod.setActiveWebview(tabB);
    const tx = { to: '0xc0ffee', data: TX_DATA };

    ctx.sendRequestFrom(tabA, { id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    moveWalletChain(ctx, 1);

    // The background tab is told too, not just the active one.
    expect(chainEventsSentTo(tabA)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x1' }],
    ]);
    ctx.sendRequestFrom(tabA, { id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenCalledWith(tabA, 'https://app.example', tx, 1);
  });

  test('a webview that throws on send is skipped, keeps its chain, and blocks no other page', async () => {
    const ctx = await loadProvider({
      permissionsByKey: {
        'https://app.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
        'https://detached.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
        'https://other.example': { walletIndex: 0, chainId: 100, autoApprove: {} },
      },
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const detached = ctx.addWebview({ url: 'https://detached.example', webContentsId: 77 });
    ctx.commitMainFrameOf(detached, MAIN_FRAME);
    const other = ctx.addWebview({ url: 'https://other.example', webContentsId: 78 });
    ctx.commitMainFrameOf(other, MAIN_FRAME);
    for (const wv of [ctx.webview, detached, other]) {
      ctx.sendRequestFrom(wv, { id: 1, method: 'eth_chainId', params: [] });
    }
    await flushMicrotasks();
    const send = detached.send;
    detached.send = jest.fn((channel, ...rest) => {
      if (channel === 'dapp:provider-event') throw new Error('The WebView must be attached');
      return send(channel, ...rest);
    });

    expect(() => moveWalletChain(ctx, 1)).not.toThrow();
    for (const wv of [ctx.webview, other]) {
      expect(chainEventsSentTo(wv)).toEqual([
        ['dapp:provider-event', { event: 'chainChanged', data: '0x1' }],
      ]);
    }

    const tx = { to: '0xc0ffee', data: TX_DATA };
    ctx.sendRequestFrom(detached, { id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenCalledWith(detached, 'https://detached.example', tx, 100);
  });

  test("a closed tab's webview, gone from the DOM, is dropped and never sent to", async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    const closed = ctx.addWebview({ url: 'https://other.example', webContentsId: 77 });
    ctx.commitMainFrameOf(closed, MAIN_FRAME);
    closed.isConnected = false;

    moveWalletChain(ctx, 1);
    closed.isConnected = true; // were it still tracked, this one would be told
    moveWalletChain(ctx, 5);

    expect(chainEventsSentTo(closed)).toEqual([]);
    expect(chainEventsSentTo(ctx.webview)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x1' }],
      ['dapp:provider-event', { event: 'chainChanged', data: '0x5' }],
    ]);
  });

  test('the Agent wallet handoff gets the chain the page was told', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    ctx.webview.dataset.tabId = '7';
    window.electronAPI.handleAgentWalletRequest = jest.fn(async () => ({ handled: true, result: '0xagent' }));
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);

    ctx.sendRequest({ id: 2, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data: TX_DATA }] });
    await flushMicrotasks();
    expect(window.electronAPI.handleAgentWalletRequest).toHaveBeenCalledWith(
      7, expect.objectContaining({ method: 'eth_sendTransaction', chainId: 100 }));
  });

  test('"All Chains" tells the page Gnosis; untold, its transaction keeps the chain it saw', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);
    const tx = { to: '0xc0ffee', data: TX_DATA };
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    expect(responsesSentTo(ctx.webview)[0][1]).toEqual({ id: 1, result: '0x1', error: null });

    // "All Chains" selected, not yet announced: still chain 1
    ctx.walletUi.getSelectedChainId.mockReturnValue(null);
    ctx.sendRequest({ id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 1);

    // announced: the page hears Gnosis, and its next transaction is on it
    ctx.mod.syncPagesToSelectedChain();
    expect(chainEventsSentTo(ctx.webview)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x64' }],
    ]);
    ctx.sendRequest({ id: 3, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 100);
  });

  test('an auto-approved transaction is sent on the chain the page was told', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
      txAutoApproved: true,
    });
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);

    ctx.sendRequest({ id: 2, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee', data: TX_DATA }] });
    await flushMicrotasks();

    expect(ctx.dappPermissions.isTransactionAutoApproved).toHaveBeenCalledWith(
      'https://app.example', '0xc0ffee', '0x095ea7b3', 100);
    expect(ctx.walletMocks.dappSendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ chainId: 100 }), 0, undefined, expect.anything());
  });

  test('a navigation forgets what the previous document was told', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    const tx = { to: '0xc0ffee', data: TX_DATA };
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);

    ctx.webview.dispatch('did-navigate', {});
    ctx.sendRequest({ id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();

    expect(ctx.walletUi.showDappTxApproval).toHaveBeenCalledWith(ctx.webview, 'https://app.example', tx, 1);
  });

  test("a Safe signs on the chain the page was told, not the wallet's later selection", async () => {
    const ctx = await loadProvider({ permission: safePermission() });
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);

    ctx.sendRequest({ id: 2, method: 'personal_sign', params: ['0xdead', '0xsafe'] });
    await flushMicrotasks();
    expect(ctx.walletMocks.safeMessageStart).toHaveBeenCalled();
  });

  test("a connect event's chain is what the page's transactions go to", async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    const tx = { to: '0xc0ffee', data: TX_DATA };
    ctx.mod.emitConnect(ctx.webview, '0x1');
    expect(ctx.webview.send).toHaveBeenCalledWith('dapp:provider-event', {
      event: 'connect', data: { chainId: '0x1' },
    });

    ctx.sendRequest({ id: 1, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 1);

    // The page heard 0x1, so a sync to the selection (Gnosis) tells it.
    ctx.mod.syncPagesToSelectedChain();
    expect(chainEventsSentTo(ctx.webview)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x64' }],
    ]);
  });

  test('a connect or chainChanged that fails to send records nothing', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const tx = { to: '0xc0ffee', data: TX_DATA };
    const send = ctx.webview.send;
    ctx.webview.send = jest.fn((channel, ...rest) => {
      if (channel === 'dapp:provider-event') throw new Error('The WebView must be attached');
      return send(channel, ...rest);
    });

    expect(() => ctx.mod.emitConnect(ctx.webview, '0x1')).not.toThrow();
    expect(() => ctx.mod.emitChainChanged(ctx.webview, '0x5')).not.toThrow();
    ctx.sendRequest({ id: 1, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    // Told nothing: the wallet's chain.
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 100);
  });

  test('an eth_chainId answer that fails to send records nothing', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const tx = { to: '0xc0ffee', data: TX_DATA };
    const send = ctx.webview.send;
    ctx.webview.send = jest.fn(() => {
      throw new Error('The WebView must be attached');
    });
    ctx.walletUi.getSelectedChainId.mockReturnValue(1);
    ctx.sendRequest({ id: 1, method: 'eth_chainId', params: [] });
    await flushMicrotasks();
    expect(ctx.webview.send).toHaveBeenCalledWith('dapp:provider-response', expect.objectContaining({ id: 1 }));

    // Reattached; the selection moved on without a sync. The page never
    // heard 0x1, so its transaction is for the wallet's chain.
    ctx.webview.send = send;
    ctx.walletUi.getSelectedChainId.mockReturnValue(100);
    ctx.sendRequest({ id: 2, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 100);
  });

  test('a connect with no chain ("All Chains", no pin) tells the chain eth_chainId answers', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: null, autoApprove: {} },
    });
    ctx.walletUi.getSelectedChainId.mockReturnValue(null);
    expect(() => ctx.mod.emitConnect(ctx.webview, null)).not.toThrow();
    expect(ctx.webview.send).toHaveBeenCalledWith('dapp:provider-event', {
      event: 'connect', data: { chainId: '0x64' },
    });
  });

  test('emitChainChanged records the chain it told the page', async () => {
    const ctx = await loadProvider({
      permission: { walletIndex: 0, chainId: 100, autoApprove: {} },
    });
    const tx = { to: '0xc0ffee', data: TX_DATA };
    ctx.mod.emitChainChanged(ctx.webview, '0x1');
    expect(chainEventsSentTo(ctx.webview)).toEqual([
      ['dapp:provider-event', { event: 'chainChanged', data: '0x1' }],
    ]);
    ctx.sendRequest({ id: 1, method: 'eth_sendTransaction', params: [tx] });
    await flushMicrotasks();
    expect(ctx.walletUi.showDappTxApproval).toHaveBeenLastCalledWith(
      ctx.webview, 'https://app.example', tx, 1);
  });
});

// #764: a request is attributed to the webview that sent it — its own
// committed page — never to the site in the address bar, which shows the
// visible tab. A background tab must not borrow the visible site's
// connection, its auto-approve rules, or its name on the prompt.
describe('dapp-provider attributes requests to the requesting webview', () => {
  const VISIBLE = 'https://trusted-dapp.example';
  const BACKGROUND = 'https://attacker.example';
  const TX_DATA = '0x095ea7b3' + '00'.repeat(64);

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // The visible tab (the default webview, guest 42) is on the trusted dApp,
  // which the user connected with signing and transaction auto-approve; a
  // background tab (guest 77) is on another site. The address bar shows the
  // trusted dApp.
  const twoTabs = async ({ backgroundPermission = null, ...options } = {}) => {
    const ctx = await loadProvider({
      webviewUrl: VISIBLE,
      addressBar: VISIBLE,
      permissionsByKey: {
        [VISIBLE]: { walletIndex: 0, chainId: 100, autoApprove: { signing: true } },
        ...(backgroundPermission ? { [BACKGROUND]: backgroundPermission } : {}),
      },
      ...options,
    });
    ctx.mod.setActiveWebview(ctx.webview);
    const background = ctx.addWebview({ url: BACKGROUND, webContentsId: 77 });
    ctx.commitMainFrameOf(background, MAIN_FRAME);
    ctx.walletMocks.getDerivedWallets.mockResolvedValue({
      success: true,
      wallets: [
        { index: 0, address: '0xvisible' },
        { index: 3, address: '0xbackground' },
      ],
    });
    // The visible site has a transaction rule for every contract.
    ctx.dappPermissions.isTransactionAutoApproved.mockImplementation(async (key) => key === VISIBLE);
    return { ...ctx, background };
  };

  test('eth_accounts from an unconnected background tab returns no account', async () => {
    const { background, sendRequestFrom, dappPermissions } = await twoTabs();

    sendRequestFrom(background, { id: 1, method: 'eth_accounts' });
    await flushMicrotasks();

    expect(dappPermissions.getPermission).toHaveBeenCalledWith(BACKGROUND);
    expect(dappPermissions.getPermission).not.toHaveBeenCalledWith(VISIBLE);
    expect(background.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 1,
      result: [],
      error: null,
    });
  });

  test('eth_accounts from a connected background tab returns only its own account', async () => {
    const { background, sendRequestFrom } = await twoTabs({
      backgroundPermission: { walletIndex: 3, chainId: 100, autoApprove: {} },
    });

    sendRequestFrom(background, { id: 1, method: 'eth_accounts' });
    await flushMicrotasks();

    expect(background.send).toHaveBeenCalledWith('dapp:provider-response', {
      id: 1,
      result: ['0xbackground'],
      error: null,
    });
  });

  test('personal_sign from an unconnected background tab is refused, not auto-signed under the visible site', async () => {
    const { background, sendRequestFrom, walletMocks, walletUi } = await twoTabs();

    sendRequestFrom(background, { id: 1, method: 'personal_sign', params: ['0xdead', '0xvisible'] });
    await flushMicrotasks();

    expect(walletMocks.signMessage).not.toHaveBeenCalled();
    expect(walletUi.showDappSignApproval).not.toHaveBeenCalled();
    expect(background.send).toHaveBeenCalledWith(
      'dapp:provider-response',
      expect.objectContaining({ id: 1, result: null, error: expect.objectContaining({ code: 4100 }) })
    );
  });

  test('a connected background tab without auto-approve gets a prompt naming its own site', async () => {
    const { background, sendRequestFrom, walletMocks, walletUi } = await twoTabs({
      backgroundPermission: { walletIndex: 3, chainId: 100, autoApprove: {} },
    });

    sendRequestFrom(background, { id: 1, method: 'personal_sign', params: ['0xdead', '0xbackground'] });
    await flushMicrotasks();

    expect(walletMocks.signMessage).not.toHaveBeenCalled();
    expect(walletUi.showDappSignApproval).toHaveBeenCalledWith(
      background, BACKGROUND, 'personal_sign', ['0xdead', '0xbackground']);
  });

  test('eth_sendTransaction from a background tab never applies the visible site’s rules', async () => {
    const { background, sendRequestFrom, walletMocks, walletUi, dappPermissions } = await twoTabs({
      backgroundPermission: { walletIndex: 3, chainId: 100, autoApprove: {} },
    });

    sendRequestFrom(background, {
      id: 1,
      method: 'eth_sendTransaction',
      params: [{ to: '0xc0ffee', data: TX_DATA }],
    });
    await flushMicrotasks();

    expect(dappPermissions.isTransactionAutoApproved).toHaveBeenCalledWith(
      BACKGROUND, '0xc0ffee', '0x095ea7b3', 100);
    expect(dappPermissions.isTransactionAutoApproved).not.toHaveBeenCalledWith(
      VISIBLE, expect.anything(), expect.anything(), expect.anything());
    expect(walletMocks.dappSendTransaction).not.toHaveBeenCalled();
    expect(walletUi.showDappTxApproval).toHaveBeenCalledWith(
      background, BACKGROUND, expect.objectContaining({ to: '0xc0ffee' }), 100);
  });

  test('eth_requestAccounts from a background tab prompts with its own site', async () => {
    const { background, sendRequestFrom, walletUi } = await twoTabs();

    sendRequestFrom(background, { id: 1, method: 'eth_requestAccounts' });
    await flushMicrotasks();

    expect(walletUi.showDappConnect).toHaveBeenCalledWith(
      BACKGROUND, BACKGROUND, expect.any(Function), expect.any(Function), background);
  });

  test('the visible tab’s own auto-approved request carries its own guest id to main', async () => {
    const { webview, sendRequestFrom, walletMocks } = await twoTabs();

    sendRequestFrom(webview, { id: 1, method: 'personal_sign', params: ['0xdead', '0xvisible'] });
    await flushMicrotasks();

    expect(walletMocks.signMessage).toHaveBeenCalledWith('0xdead', 0, {
      autoApprove: VISIBLE,
      webContentsId: 42,
    });
  });

  test('a page with no committed identity is attributed to no site, not the address bar', async () => {
    const { addWebview, commitMainFrameOf, sendRequestFrom, walletUi, walletMocks } = await twoTabs();
    const fresh = addWebview({ url: '', webContentsId: 88 });
    commitMainFrameOf(fresh, MAIN_FRAME);

    sendRequestFrom(fresh, { id: 1, method: 'personal_sign', params: ['0xdead', '0xvisible'] });
    await flushMicrotasks();

    expect(walletMocks.signMessage).not.toHaveBeenCalled();
    expect(walletUi.showDappSignApproval).not.toHaveBeenCalled();
    expect(fresh.send).toHaveBeenCalledWith(
      'dapp:provider-response',
      expect.objectContaining({ error: expect.objectContaining({ code: 4100 }) })
    );
  });

  test('a page with no committed identity cannot connect or switch chains', async () => {
    const { addWebview, commitMainFrameOf, sendRequestFrom, walletUi, dappPermissions } = await twoTabs();
    const fresh = addWebview({ url: '', webContentsId: 88 });
    commitMainFrameOf(fresh, MAIN_FRAME);

    sendRequestFrom(fresh, { id: 1, method: 'eth_accounts', params: [] });
    sendRequestFrom(fresh, { id: 2, method: 'eth_requestAccounts', params: [] });
    sendRequestFrom(fresh, { id: 3, method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] });
    sendRequestFrom(fresh, { id: 4, method: 'eth_sendTransaction', params: [{ to: '0xc0ffee' }] });
    await flushMicrotasks();

    const byId = Object.fromEntries(responsesSentTo(fresh).map(([, r]) => [r.id, r]));
    expect(byId[1].result).toEqual([]);
    for (const id of [2, 3, 4]) expect(byId[id].error.code).toBe(4100);
    expect(dappPermissions.getPermission).not.toHaveBeenCalled();
    expect(walletUi.showDappConnect).not.toHaveBeenCalled();
    expect(walletUi.showDappTxApproval).not.toHaveBeenCalled();
    expect(walletUi.setSelectedChainId).not.toHaveBeenCalled();
  });

  // A DNS-named ENS site over IPNS commits as ipns://<key> but is shown as
  // ens://example.com; it keeps the name key its grants were stored under
  // before #764, and main cross-checks the name against the guest's key.
  test('a DNS-named ENS site over IPNS is keyed on its name, not its IPNS key', async () => {
    const B58 = '12D3KooWAsDaZWCkCEUN3myg49NoCMmrYYivmJVwjg7DVJBvWdaX';
    const B36 = 'k51qzi5uqu5dgkkr5wjh0m796f9u3tou74wn2q2u3shgh6yn52ce4hitig3if4';
    const NAMED = 'ens://example.com/';
    const { mod, addWebview, commitMainFrameOf, sendRequestFrom, walletUi, dappPermissions, knownEnsNames } =
      await twoTabs({
        backgroundPermission: null,
        permissionsByKey: {
          [VISIBLE]: { walletIndex: 0, chainId: 100, autoApprove: { signing: true } },
          [NAMED]: { walletIndex: 3, chainId: 100, autoApprove: {} },
        },
      });
    knownEnsNames.set(B58, 'example.com');
    const ipnsTab = addWebview({ url: `ipns://${B36}/`, webContentsId: 91 });
    commitMainFrameOf(ipnsTab, MAIN_FRAME);

    sendRequestFrom(ipnsTab, { id: 1, method: 'personal_sign', params: ['0xdead', '0xbackground'] });
    await flushMicrotasks();

    expect(dappPermissions.getPermission).toHaveBeenCalledWith(NAMED);
    expect(dappPermissions.getPermission).not.toHaveBeenCalledWith(`ipns://${B36}/`);
    expect(walletUi.showDappSignApproval).toHaveBeenCalledWith(
      ipnsTab, NAMED, 'personal_sign', ['0xdead', '0xbackground']);

    // The banner keys the same way; the Swarm/x402 banners read the page URL.
    mod.setActiveWebview(ipnsTab);
    expect(mod.getActiveDisplayUrl()).toBe(NAMED);
    expect(mod.getActivePageUrl()).toBe(`ipns://${B36}/`);
  });

  test('getActiveDisplayUrl reads the visible tab’s committed page, not the address bar', async () => {
    const { mod, background } = await twoTabs({ addressBar: 'half-typed draft' });

    expect(mod.getActiveDisplayUrl()).toBe(VISIBLE);
    mod.setActiveWebview(background);
    expect(mod.getActiveDisplayUrl()).toBe(BACKGROUND);
  });

  // A tab switch fires no navigation-completed, so setActiveWebview is the
  // only thing that repaints the banners for the newly visible tab — the
  // Radicle one included (R-6: its × and its "auto" badge must follow the
  // visible site, not the tab the sidebar was opened on).
  test('a tab switch repaints every connection banner, the Radicle one included', async () => {
    const { mod, background, walletUi } = await twoTabs();
    const banners = [
      walletUi.updateConnectionBanner,
      walletUi.updateSwarmConnectionBanner,
      walletUi.updateX402ConnectionBanner,
      walletUi.updateRadicleConnectionBanner,
    ];
    await new Promise((resolve) => setTimeout(resolve, 80));
    banners.forEach((fn) => fn.mockClear());

    mod.setActiveWebview(background);
    await new Promise((resolve) => setTimeout(resolve, 80));
    for (const fn of banners) expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('Agent provider merge boundaries', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test.each([true, false])('drops delayed Agent handled=%s results before reply or fallback after navigation', async (handled) => {
    const { webview, sendRequest, walletUi, dappPermissions } = await loadProvider();
    webview.dataset.tabId = '7';
    const pending = deferred();
    window.electronAPI.handleAgentWalletRequest = jest.fn(() => pending.promise);
    sendRequest({ id: 1, method: 'eth_requestAccounts', params: [] });
    await flushMicrotasks();
    webview.dispatch('did-navigate', { url: 'https://replacement.example' });
    pending.resolve({ handled, result: ['0xaccount'] });
    await flushMicrotasks();
    expect(responsesSentTo(webview)).toHaveLength(0);
    expect(walletUi.showDappConnect).not.toHaveBeenCalled();
    expect(dappPermissions.getPermission).not.toHaveBeenCalled();
  });

  test('pins the Agent wallet request to the onchain app chain', async () => {
    const { webview, sendRequest } = await loadProvider({
      webviewUrl: 'web3://0x00000095643cffa7d9fae407a84dfcb6406456c6.eip155-1/',
    });
    webview.dataset.tabId = '7';
    window.electronAPI.handleAgentWalletRequest = jest.fn(async () => ({ handled: true, result: [] }));
    sendRequest({ id: 1, method: 'eth_requestAccounts', params: [] });
    await flushMicrotasks();
    expect(window.electronAPI.handleAgentWalletRequest).toHaveBeenCalledWith(7, expect.objectContaining({ chainId: 1 }));
  });
});

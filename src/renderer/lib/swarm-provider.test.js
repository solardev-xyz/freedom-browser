const mockShowPermissionManifest = jest.fn();
const mockRouteToPublishSetup = jest.fn();

jest.mock('./dapp-provider.js', () => ({
  getPermissionKey: jest.fn(() => 'app.eth'),
}));

const mockIsTabAgentOwned = jest.fn(() => false);
const mockGetTabs = jest.fn(() => []);
// The provider subscribes once, when first loaded; keep what it registered.
let registeredDisconnectListener = null;
jest.mock('./tabs.js', () => ({
  getDisplayUrlForWebview: jest.fn(() => 'bzz://app.eth/'),
  getNavigationKeyForWebview: jest.fn(() => 'tab-1:1'),
  getTabs: (...args) => mockGetTabs(...args),
  isTabAgentOwned: (...args) => mockIsTabAgentOwned(...args),
}));

jest.mock('./wallet-ui.js', () => ({
  showSwarmConnect: jest.fn(),
  updateSwarmConnectionBanner: jest.fn(),
  showSwarmPublishApproval: jest.fn(),
  showSwarmFeedApproval: jest.fn(),
  showSwarmMessagingApproval: jest.fn(),
  showSwarmStorageApproval: jest.fn(),
  showSwarmActApproval: jest.fn(),
  showVaultUnlock: jest.fn(),
  showPermissionManifest: (...args) => mockShowPermissionManifest(...args),
  routeToPublishSetup: (...args) => mockRouteToPublishSetup(...args),
}));

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// [processId, routingId] of the guest's main frame and of a sub-frame.
const MAIN_FRAME = [7, 4];
const SUB_FRAME = [8, 5];

function createWebview() {
  const listeners = {};
  const dispatch = (name, event) => {
    for (const listener of listeners[name] || []) listener(event);
  };
  return {
    listeners,
    dispatch,
    addEventListener: jest.fn((name, listener) => {
      (listeners[name] ||= []).push(listener);
    }),
    getWebContentsId: jest.fn(() => 41),
    send: jest.fn(),
  };
}

// Set up the provider on a fresh webview whose main frame has committed, as
// Electron reports it before any message from the new document.
function setUp(setupSwarmProvider) {
  const webview = createWebview();
  setupSwarmProvider(webview);
  commitFrame(webview, MAIN_FRAME);
  return webview;
}

function commitFrame(webview, [frameProcessId, frameRoutingId], isMainFrame = true) {
  webview.dispatch('did-frame-navigate', { isMainFrame, frameProcessId, frameRoutingId });
}

function sendRequest(webview, request, frameId = MAIN_FRAME) {
  webview.dispatch('ipc-message', { channel: 'swarm:provider-request', frameId, args: [request] });
}

const responsesSentTo = (webview) =>
  webview.send.mock.calls.filter(([channel]) => channel === 'swarm:provider-response');

beforeAll(async () => {
  global.window = {
    electronAPI: { getSettings: jest.fn().mockResolvedValue({ enableIdentityWallet: true }) },
    addEventListener: jest.fn(),
    swarmManifest: {
      check: jest.fn(),
      decide: jest.fn(),
    },
    swarmPermissions: {
      getPermission: jest.fn().mockResolvedValue({ origin: 'app.eth', autoApprove: {} }),
      updateLastUsed: jest.fn().mockResolvedValue(true),
      onOriginDisconnected: jest.fn((listener) => {
        registeredDisconnectListener = listener;
      }),
    },
    swarmProvider: { execute: jest.fn(), checkParams: jest.fn().mockResolvedValue(null) },
  };
  await flush();
});

afterAll(() => {
  delete global.window;
});

describe('renderer Swarm manifest freshness gate', () => {
  let setupSwarmProvider;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('awaits one manifest sheet and decision before requestAccess consumes grants', async () => {
    window.swarmManifest.check.mockResolvedValue({
      kind: 'consent',
      token: 'opaque-token',
      model: { origin: 'app.eth', changed: [{ key: 'publish' }], removed: [] },
    });
    mockShowPermissionManifest.mockResolvedValue('allow');
    window.swarmManifest.decide.mockResolvedValue({ allowed: true, mode: 'allow' });
    window.swarmProvider.execute.mockResolvedValue({ result: { connected: true } });
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
    await flush();
    await flush();

    expect(window.swarmManifest.check).toHaveBeenCalledWith({
      origin: 'app.eth',
      committedUrl: 'bzz://app.eth/',
      navigationKey: 'tab-1:1',
      eager: true,
    });
    expect(window.swarmManifest.decide).toHaveBeenCalledWith('opaque-token', 'allow');
    expect(window.swarmProvider.execute).toHaveBeenCalledWith('swarm_requestAccess', {}, 'app.eth');
    expect(webview.send).toHaveBeenCalledWith('swarm:provider-response', {
      id: 1,
      result: { connected: true },
      error: null,
    });
  });

  test.each(['swarm_readChunk', 'swarm_readData'])('public read %s bypasses manifest discovery', async (method) => {
    window.swarmProvider.execute.mockResolvedValue({ result: { data: 'public' } });
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 2, method, params: { reference: 'abc' } });
    await flush();

    expect(window.swarmManifest.check).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(method, { reference: 'abc' }, expect.any(String));
    expect(webview.send).toHaveBeenCalledWith('swarm:provider-response', {
      id: 2,
      result: { data: 'public' },
      error: null,
    });
  });
});

// Audit O-6 (#433): a compromised iframe renderer can still call
// ipcRenderer.sendToHost; its requests must not use the top page's grants.
describe('renderer Swarm bridge only serves the guest main frame', () => {
  let setupSwarmProvider;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmProvider.execute.mockResolvedValue({ result: { reference: 'ref' } });
  });

  test('a publish request from a sub-frame is dropped before any grant is read', async () => {
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 10, method: 'swarm_publishData', params: { data: 'x' } }, SUB_FRAME);
    await flush();
    await flush();

    expect(window.swarmPermissions.getPermission).not.toHaveBeenCalled();
    expect(window.swarmManifest.check).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a message without a frameId is dropped', async () => {
    const webview = setUp(setupSwarmProvider);

    webview.dispatch('ipc-message', {
      channel: 'swarm:provider-request',
      args: [{ id: 11, method: 'swarm_readChunk', params: { reference: 'abc' } }],
    });
    await flush();

    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('nothing is served before the main frame has committed', async () => {
    const webview = createWebview();
    setupSwarmProvider(webview);

    sendRequest(webview, { id: 12, method: 'swarm_readChunk', params: { reference: 'abc' } });
    await flush();

    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('follows the main frame across a commit; sub-frame commits are ignored', async () => {
    const webview = setUp(setupSwarmProvider);
    const NEXT_MAIN_FRAME = [9, 4];

    commitFrame(webview, SUB_FRAME, false);
    commitFrame(webview, NEXT_MAIN_FRAME);
    sendRequest(webview, { id: 13, method: 'swarm_readChunk', params: {} }, SUB_FRAME);
    sendRequest(webview, { id: 14, method: 'swarm_readChunk', params: {} }, MAIN_FRAME);
    sendRequest(webview, { id: 15, method: 'swarm_readChunk', params: {} }, NEXT_MAIN_FRAME);
    await flush();

    expect(window.swarmProvider.execute).toHaveBeenCalledTimes(1);
    expect(responsesSentTo(webview)).toEqual([
      ['swarm:provider-response', { id: 15, result: { reference: 'ref' }, error: null }],
    ]);
  });
});

describe('renderer Swarm bridge binds responses to the requesting document', () => {
  let setupSwarmProvider;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
  });

  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };

  test.each([
    ['did-navigate', { url: 'https://evil.example' }],
    ['destroyed', {}],
  ])('a result that settles after %s is never delivered', async (eventName, detail) => {
    const pending = deferred();
    window.swarmProvider.execute.mockReturnValue(pending.promise);
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 20, method: 'swarm_readChunk', params: { reference: 'abc' } });
    await flush();
    expect(window.swarmProvider.execute).toHaveBeenCalled();

    webview.dispatch(eventName, detail);
    pending.resolve({ result: { data: 'stale' } });
    await flush();

    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('an error that settles after navigation is never delivered', async () => {
    const pending = deferred();
    window.swarmProvider.execute.mockReturnValue(pending.promise);
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 21, method: 'swarm_readChunk', params: { reference: 'abc' } });
    await flush();

    webview.dispatch('did-navigate', { url: 'https://evil.example' });
    pending.resolve({ error: { code: -32603, message: 'boom' } });
    await flush();

    expect(responsesSentTo(webview)).toHaveLength(0);
  });

  test('a request from the replacement document still gets its response', async () => {
    window.swarmProvider.execute.mockResolvedValue({ result: { data: 'fresh' } });
    const webview = setUp(setupSwarmProvider);

    webview.dispatch('did-navigate', { url: 'bzz://app.eth/next' });
    sendRequest(webview, { id: 22, method: 'swarm_readChunk', params: { reference: 'abc' } });
    await flush();

    expect(responsesSentTo(webview)).toEqual([
      ['swarm:provider-response', { id: 22, result: { data: 'fresh' }, error: null }],
    ]);
  });
});

describe('routing setup failures into the publish setup', () => {
  let setupSwarmProvider;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({
      origin: 'app.eth',
      autoApprove: { publish: true },
    });
  });

  const nodeUnavailable = (reason) => ({
    error: { code: 4900, message: `Node not available: ${reason}`, data: { reason } },
  });

  test('a publish refused for missing storage opens the setup, naming the site', async () => {
    window.swarmProvider.execute.mockResolvedValue(nodeUnavailable('no-usable-stamps'));
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, {
      id: 1,
      method: 'swarm_publishData',
      params: { data: 'hi', contentType: 'text/plain' },
    });
    await flush();
    await flush();

    expect(mockRouteToPublishSetup).toHaveBeenCalledWith('app.eth', 'no-usable-stamps');
    // The page still gets its error: routing is for the user, not the app.
    const [, response] = responsesSentTo(webview).at(-1);
    expect(response.error).toMatchObject({ code: 4900, data: { reason: 'no-usable-stamps' } });
  });

  test('a capability probe or a read never pulls the sidebar open', async () => {
    window.swarmProvider.execute.mockResolvedValue(nodeUnavailable('node-stopped'));
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, { id: 1, method: 'swarm_getCapabilities', params: {} });
    sendRequest(webview, { id: 2, method: 'swarm_readChunk', params: { reference: 'ab' } });
    await flush();
    await flush();

    expect(responsesSentTo(webview)).toHaveLength(2);
    expect(mockRouteToPublishSetup).not.toHaveBeenCalled();
  });

  test('other failures of a write do not route either', async () => {
    window.swarmProvider.execute.mockResolvedValue({
      error: { code: -32602, message: 'Invalid parameters', data: { reason: 'payload_too_large' } },
    });
    const webview = setUp(setupSwarmProvider);

    sendRequest(webview, {
      id: 1,
      method: 'swarm_publishData',
      params: { data: 'hi', contentType: 'text/plain' },
    });
    await flush();
    await flush();

    expect(mockRouteToPublishSetup).not.toHaveBeenCalled();
  });
});

describe('Agent custody and site auto-approve', () => {
  let setupSwarmProvider;
  let showSwarmPublishApproval;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    ({ showSwarmPublishApproval } = require('./wallet-ui.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({
      origin: 'app.eth',
      autoApprove: { publish: true },
    });
    window.swarmProvider.execute.mockResolvedValue({ result: { reference: 'abc' } });
    showSwarmPublishApproval.mockImplementation((_key, _params, resolve) => resolve());
  });

  const publish = async (agentOwned) => {
    mockIsTabAgentOwned.mockImplementation((tabId) => agentOwned && tabId === 3);
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 1, method: 'swarm_publishData', params: { data: 'hi' } });
    await flush();
    await flush();
    return webview;
  };

  test('an Agent-held tab is prompted and main is told the user approved', async () => {
    await publish(true);
    expect(showSwarmPublishApproval).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_publishData', { data: 'hi' }, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test("a user tab keeps the site's rule and main is told it answered", async () => {
    await publish(false);
    expect(showSwarmPublishApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_publishData', { data: 'hi' }, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );
  });

  test('a page-signed SOC takes the publish prompt and rule, not the feed grant (#647)', async () => {
    const params = { owner: 'ab'.repeat(20), identifier: 'cd'.repeat(32), signature: 'ef'.repeat(65), data: 'hi' };
    window.swarmFeedStore = { hasFeedGrant: jest.fn().mockResolvedValue(false) };
    const send = async (agentOwned) => {
      mockIsTabAgentOwned.mockImplementation((tabId) => agentOwned && tabId === 3);
      const webview = setUp(setupSwarmProvider);
      webview.dataset = { tabId: '3' };
      sendRequest(webview, { id: 1, method: 'swarm_publishSingleOwnerChunk', params });
      await flush();
      await flush();
    };

    await send(false);
    expect(showSwarmPublishApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenLastCalledWith(
      'swarm_publishSingleOwnerChunk', params, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );

    await send(true);
    expect(showSwarmPublishApproval).toHaveBeenCalledWith(
      'app.eth', params, expect.any(Function), expect.any(Function), 'swarm_publishSingleOwnerChunk'
    );
    expect(window.swarmProvider.execute).toHaveBeenLastCalledWith(
      'swarm_publishSingleOwnerChunk', params, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
    expect(window.swarmFeedStore.hasFeedGrant).not.toHaveBeenCalled();
    delete window.swarmFeedStore;
  });
});

describe('feed writes with a locked vault', () => {
  let setupSwarmProvider;
  let showSwarmFeedApproval;
  let showVaultUnlock;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    ({ showSwarmFeedApproval, showVaultUnlock } = require('./wallet-ui.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'app.eth', autoApprove: {} });
    window.swarmPermissions.getAutoApprove = jest.fn().mockResolvedValue(false);
    window.swarmFeedStore = { hasFeedGrant: jest.fn().mockResolvedValue(true) };
    window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }) };
    window.swarmProvider.execute.mockResolvedValue({ result: { ok: true } });
    showSwarmFeedApproval.mockImplementation((_key, _params, resolve) => resolve());
    showVaultUnlock.mockResolvedValue();
  });

  afterAll(() => {
    delete window.swarmFeedStore;
    delete window.identity;
  });

  const writeEntry = async ({ agentOwned = false } = {}) => {
    mockIsTabAgentOwned.mockImplementation((tabId) => agentOwned && tabId === 3);
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 1, method: 'swarm_writeFeedEntry', params: { name: 'blog' } });
    for (let i = 0; i < 4; i += 1) await flush();
    return webview;
  };

  test('without an auto-approve rule, the unlock does not replace the feed approval', async () => {
    await writeEntry();
    expect(showSwarmFeedApproval).toHaveBeenCalledTimes(1);
    expect(showVaultUnlock).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_writeFeedEntry', { name: 'blog' }, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('an Agent-held tab is prompted per operation even with the site rule on', async () => {
    window.swarmPermissions.getAutoApprove.mockResolvedValue(true);
    await writeEntry({ agentOwned: true });
    expect(showSwarmFeedApproval).toHaveBeenCalledTimes(1);
    expect(showVaultUnlock).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_writeFeedEntry', { name: 'blog' }, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('a user tab with the site rule only unlocks, and main is told the rule answered', async () => {
    window.swarmPermissions.getAutoApprove.mockResolvedValue(true);
    await writeEntry();
    expect(showSwarmFeedApproval).not.toHaveBeenCalled();
    expect(showVaultUnlock).toHaveBeenCalledWith('app.eth');
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_writeFeedEntry', { name: 'blog' }, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );
  });
});

describe('swarm_deriveSharedSecrets is checked by main before its prompt', () => {
  let setupSwarmProvider;
  let showSwarmFeedApproval;
  let showVaultUnlock;
  const KEY = `02${'ab'.repeat(32)}`;

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    ({ showSwarmFeedApproval, showVaultUnlock } = require('./wallet-ui.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'app.eth', autoApprove: {} });
    window.swarmPermissions.getAutoApprove = jest.fn().mockResolvedValue(false);
    window.swarmPermissions.describeSharedSecretsRequest = jest.fn();
    window.swarmFeedStore = { hasFeedGrant: jest.fn().mockResolvedValue(true) };
    window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) };
    window.swarmProvider.execute.mockResolvedValue({ result: { sharedSecrets: ['x'] } });
    showSwarmFeedApproval.mockImplementation((_key, _params, resolve) => resolve());
    showVaultUnlock.mockResolvedValue();
  });

  afterAll(() => {
    delete window.swarmFeedStore;
    delete window.identity;
    delete window.swarmPermissions.describeSharedSecretsRequest;
    delete window.swarmPermissions.getAutoApprove;
  });

  const derive = async (params) => {
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 7, method: 'swarm_deriveSharedSecrets', params });
    for (let i = 0; i < 6; i += 1) await flush();
    return webview;
  };

  test.each([
    [{ hasFeedAccess: true, autoApprove: false }],
    [{ hasFeedAccess: true, autoApprove: true }],
    [{ hasFeedAccess: false, autoApprove: false }],
  ])('a request main refuses gets its -32602 and no prompt or unlock (%o)', async ({ hasFeedAccess, autoApprove }) => {
    window.swarmFeedStore.hasFeedGrant.mockResolvedValue(hasFeedAccess);
    window.swarmPermissions.getAutoApprove.mockResolvedValue(autoApprove);
    window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
    window.swarmPermissions.describeSharedSecretsRequest.mockResolvedValue({
      valid: false,
      reason: 'payload_too_large',
      message: 'publicKeys may hold at most 256 keys',
      data: { limit: 256, actual: 1000 },
    });
    const params = { publicKeys: new Array(1000).fill(KEY) };

    const webview = await derive(params);

    expect(window.swarmPermissions.describeSharedSecretsRequest).toHaveBeenCalledWith(params);
    expect(showSwarmFeedApproval).not.toHaveBeenCalled();
    expect(showVaultUnlock).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview).at(-1)[1]).toEqual({
      id: 7,
      result: null,
      error: {
        code: -32602,
        message: 'publicKeys may hold at most 256 keys',
        data: { reason: 'payload_too_large', limit: 256, actual: 1000 },
      },
    });
  });

  test('a valid request is prompted with main\'s canonical keys and executed as sent', async () => {
    window.swarmPermissions.describeSharedSecretsRequest.mockResolvedValue({
      valid: true,
      publicKeys: [`0x${KEY}`],
    });
    const params = { publicKeys: [KEY.toUpperCase()] };

    const webview = await derive(params);

    expect(showSwarmFeedApproval).toHaveBeenCalledTimes(1);
    expect(showSwarmFeedApproval.mock.calls[0][1]).toEqual({ publicKeys: [`0x${KEY}`] });
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_deriveSharedSecrets', params, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
    expect(responsesSentTo(webview).at(-1)[1]).toEqual({ id: 7, result: { sharedSecrets: ['x'] }, error: null });
  });

  test('other signing methods are not sent through the shared-secrets check', async () => {
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 8, method: 'swarm_getEncryptionKey', params: {} });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(window.swarmPermissions.describeSharedSecretsRequest).not.toHaveBeenCalled();
    expect(showSwarmFeedApproval).toHaveBeenCalledTimes(1);
  });
});

describe('swarm_openAct (#648)', () => {
  let setupSwarmProvider;
  let showSwarmActApproval;
  const PUBLISHER = `02${'ab'.repeat(32)}`;
  const OTHER = `03${'cd'.repeat(32)}`;
  const params = (publisher) => ({ reference: 'AA'.repeat(32), publisher, historyAddress: 'bb'.repeat(32) });
  // Main's description of a request: its canonical form, and whether a rule
  // exists for the publisher (one for PUBLISHER only, until `granted` grows).
  let granted;
  const describeRequest = jest.fn(async (_origin, p) => {
    const key = String(p?.publisher).toLowerCase().replace(/^0x/, '');
    if (key !== PUBLISHER && key !== OTHER) {
      return { valid: false, reason: 'invalid_publisher', message: 'publisher must be a key' };
    }
    return {
      valid: true,
      request: { reference: 'aa'.repeat(32), publisher: key, address: '0xA', historyAddress: 'bb'.repeat(32) },
      publicKey: key,
      address: '0xA',
      granted: granted.has(key),
    };
  });

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    ({ showSwarmActApproval } = require('./wallet-ui.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    granted = new Set([PUBLISHER]);
    mockIsTabAgentOwned.mockReset().mockReturnValue(false);
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'app.eth', autoApprove: {} });
    window.swarmPermissions.describeActRequest = describeRequest;
    window.swarmProvider.execute.mockResolvedValue({ result: { data: '', encoding: 'base64' } });
    showSwarmActApproval.mockImplementation((_key, _params, _publisher, resolve) => resolve());
  });

  const settle = async () => {
    for (let i = 0; i < 8; i++) await flush();
  };

  const open = async (publisher, { agentOwned = false, id = 1, webview } = {}) => {
    mockIsTabAgentOwned.mockImplementation((tabId) => agentOwned && tabId === 3);
    const target = webview || setUp(setupSwarmProvider);
    target.dataset = { tabId: '3' };
    sendRequest(target, { id, method: 'swarm_openAct', params: params(publisher) });
    await settle();
    return target;
  };

  test("the publisher's rule answers without a prompt and main is told so", async () => {
    await open(PUBLISHER.toUpperCase());
    expect(describeRequest).toHaveBeenCalledWith('app.eth', params(PUBLISHER.toUpperCase()));
    expect(showSwarmActApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_openAct', params(PUBLISHER.toUpperCase()), 'app.eth', { webContentsId: 41, approval: 'auto' }
    );
  });

  test("another publisher is asked about, showing main's canonical request, not the page's text", async () => {
    await open(OTHER);
    expect(showSwarmActApproval).toHaveBeenCalledWith(
      'app.eth',
      expect.objectContaining({ reference: 'aa'.repeat(32), publisher: OTHER }),
      expect.objectContaining({ publicKey: OTHER, granted: false }),
      expect.any(Function), expect.any(Function)
    );
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_openAct', params(OTHER), 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('an Agent-held tab is prompted despite the rule', async () => {
    await open(PUBLISHER, { agentOwned: true });
    expect(showSwarmActApproval).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_openAct', params(PUBLISHER), 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('a rejected prompt is 4001 and nothing reaches main', async () => {
    showSwarmActApproval.mockImplementation((_key, _params, _publisher, _resolve, reject) =>
      reject({ code: 4001, message: 'User rejected the request' }));
    const webview = await open(OTHER);
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview).at(-1)[1]).toMatchObject({ id: 1, error: { code: 4001 } });
  });

  test("a request main would refuse gets main's -32602 and no prompt, from any tab", async () => {
    for (const agentOwned of [false, true]) {
      const webview = await open('nope', { agentOwned });
      expect(responsesSentTo(webview).at(-1)[1]).toMatchObject({
        error: { code: -32602, data: { reason: 'invalid_publisher' } },
      });
    }
    expect(showSwarmActApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
  });

  test('a site that is not connected gets 4100 and no prompt', async () => {
    window.swarmPermissions.getPermission.mockResolvedValue(null);
    const webview = await open(OTHER);
    expect(showSwarmActApproval).not.toHaveBeenCalled();
    expect(responsesSentTo(webview).at(-1)[1]).toMatchObject({ error: { code: 4100 } });
  });

  test('concurrent calls are asked about in turn, so "always allow" on the first answers the rest', async () => {
    // The first prompt stays open until the test answers it.
    const pending = [];
    showSwarmActApproval.mockImplementation((_key, _params, _publisher, resolve) => pending.push(resolve));
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    for (const id of [1, 2, 3]) {
      sendRequest(webview, { id, method: 'swarm_openAct', params: params(OTHER) });
    }
    await settle();
    expect(showSwarmActApproval).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();

    // The user ticks "always allow" and opens: the rule now exists.
    granted.add(OTHER);
    pending[0]();
    await settle();
    expect(showSwarmActApproval).toHaveBeenCalledTimes(1);
    const approvals = window.swarmProvider.execute.mock.calls.map(([, , , meta]) => meta.approval);
    expect(approvals).toEqual(['user', 'auto', 'auto']);
  });
});

describe('connect and disconnect events (#1158)', () => {
  let mod;
  let onOriginDisconnected;
  const tabs = require('./tabs.js');
  const { getPermissionKey } = require('./dapp-provider.js');
  const eventsSentTo = (webview) =>
    webview.send.mock.calls.filter(([channel]) => channel === 'swarm:provider-event').map(([, payload]) => payload);

  beforeAll(async () => {
    mod = require('./swarm-provider.js');
    await flush();
    onOriginDisconnected = registeredDisconnectListener;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    window.swarmManifest.check.mockResolvedValue({
      kind: 'consent',
      token: 'opaque-token',
      model: { origin: 'app.eth', changed: [{ key: 'publish' }], removed: [] },
    });
    mockShowPermissionManifest.mockResolvedValue('allow');
    window.swarmManifest.decide.mockResolvedValue({ allowed: true, mode: 'allow' });
    window.swarmProvider.execute.mockResolvedValue({ result: { connected: true, origin: 'app.eth' } });
    window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'app.eth', autoApprove: {} });
  });

  afterEach(() => {
    tabs.getNavigationKeyForWebview.mockImplementation(() => 'tab-1:1');
    tabs.getDisplayUrlForWebview.mockImplementation(() => 'bzz://app.eth/');
    getPermissionKey.mockImplementation(() => 'app.eth');
  });

  async function requestAccessThroughSheet() {
    const webview = setUp(mod.setupSwarmProvider);
    sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
    for (let i = 0; i < 4; i += 1) await flush();
    return webview;
  }

  test('a manifest sheet that connects the site sends connect once', async () => {
    window.swarmPermissions.getPermission.mockResolvedValueOnce(null);
    const webview = await requestAccessThroughSheet();
    expect(eventsSentTo(webview)).toEqual([{ event: 'connect', data: { origin: 'app.eth' } }]);
    expect(responsesSentTo(webview)).toHaveLength(1);
  });

  test("'ask each time' connects the site too", async () => {
    mockShowPermissionManifest.mockResolvedValue('individual');
    window.swarmManifest.decide.mockResolvedValue({ allowed: true, mode: 'individual' });
    window.swarmPermissions.getPermission.mockResolvedValueOnce(null);
    const webview = await requestAccessThroughSheet();
    expect(eventsSentTo(webview)).toEqual([{ event: 'connect', data: { origin: 'app.eth' } }]);
  });

  test('no connect when the site was already connected', async () => {
    const webview = await requestAccessThroughSheet();
    expect(eventsSentTo(webview)).toEqual([]);
  });

  test('no connect when the sheet is declined', async () => {
    mockShowPermissionManifest.mockResolvedValue('deny');
    window.swarmManifest.decide.mockResolvedValue({ allowed: false });
    window.swarmPermissions.getPermission.mockResolvedValueOnce(null).mockResolvedValue(null);
    const webview = await requestAccessThroughSheet();
    expect(eventsSentTo(webview)).toEqual([]);
  });

  test('no connect to a document the tab navigated to while the sheet was open', async () => {
    window.swarmPermissions.getPermission.mockResolvedValueOnce(null);
    mockShowPermissionManifest.mockImplementation(async () => {
      tabs.getNavigationKeyForWebview.mockImplementation(() => 'tab-1:2');
      return 'allow';
    });
    const webview = await requestAccessThroughSheet();
    expect(eventsSentTo(webview)).toEqual([]);
  });

  test('no connect when the tab navigates while the final connection check is pending', async () => {
    let finishCheck;
    window.swarmPermissions.getPermission
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise((resolve) => { finishCheck = resolve; }));
    const webview = setUp(mod.setupSwarmProvider);
    sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
    for (let i = 0; i < 4; i += 1) await flush();

    tabs.getNavigationKeyForWebview.mockImplementation(() => 'tab-1:2');
    finishCheck({ origin: 'app.eth', autoApprove: {} });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(eventsSentTo(webview)).toEqual([]);
  });

  test("an operation's check and requestAccess sharing one sheet announce connect once", async () => {
    let connected = false;
    window.swarmPermissions.getPermission.mockImplementation(async () => (
      connected ? { origin: 'app.eth', autoApprove: { publish: true } } : null
    ));
    let answerSheet;
    const sheet = new Promise((resolve) => { answerSheet = resolve; });
    mockShowPermissionManifest.mockImplementation(() => sheet);
    window.swarmManifest.decide.mockImplementation(async () => {
      connected = true;
      return { allowed: true, mode: 'allow' };
    });
    const webview = setUp(mod.setupSwarmProvider);

    sendRequest(webview, { id: 1, method: 'swarm_publishData', params: { data: 'x', contentType: 'text/plain' } });
    await flush();
    sendRequest(webview, { id: 2, method: 'swarm_requestAccess', params: {} });
    for (let i = 0; i < 4; i += 1) await flush();
    expect(window.swarmManifest.check).toHaveBeenCalledTimes(2);

    answerSheet('allow');
    for (let i = 0; i < 6; i += 1) await flush();
    expect(eventsSentTo(webview)).toEqual([{ event: 'connect', data: { origin: 'app.eth' } }]);
  });

  test('a site disconnected and connected again in the same page hears connect again', async () => {
    let connected = false;
    window.swarmPermissions.getPermission.mockImplementation(async () => (
      connected ? { origin: 'app.eth', autoApprove: { publish: true } } : null
    ));
    window.swarmManifest.decide.mockImplementation(async () => {
      connected = true;
      return { allowed: true, mode: 'allow' };
    });
    const webview = setUp(mod.setupSwarmProvider);

    // An operation's check connects the site through the sheet.
    sendRequest(webview, { id: 1, method: 'swarm_publishData', params: { data: 'x', contentType: 'text/plain' } });
    for (let i = 0; i < 6; i += 1) await flush();

    // The user disconnects it; main tells the window.
    connected = false;
    mockGetTabs.mockReturnValue([{ webview }]);
    onOriginDisconnected('app.eth');

    // requestAccess in the same document opens the sheet again and reconnects.
    sendRequest(webview, { id: 2, method: 'swarm_requestAccess', params: {} });
    for (let i = 0; i < 6; i += 1) await flush();
    expect(eventsSentTo(webview)).toEqual([
      { event: 'connect', data: { origin: 'app.eth' } },
      { event: 'disconnect', data: { origin: 'app.eth' } },
      { event: 'connect', data: { origin: 'app.eth' } },
    ]);
  });

  describe('the plain connect prompt', () => {
    const { showSwarmConnect } = require('./wallet-ui.js');
    let approvals;

    beforeEach(() => {
      window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
      window.swarmPermissions.getPermission.mockResolvedValue(null);
      approvals = [];
      showSwarmConnect.mockImplementation((displayUrl, key, resolve) => {
        approvals.push(() => resolve({ connected: true, origin: key }));
      });
    });

    afterEach(() => {
      showSwarmConnect.mockReset();
    });

    test('approving it announces connect once', async () => {
      const webview = setUp(mod.setupSwarmProvider);
      sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
      for (let i = 0; i < 4; i += 1) await flush();
      approvals[0]();
      for (let i = 0; i < 4; i += 1) await flush();
      expect(eventsSentTo(webview)).toEqual([{ event: 'connect', data: { origin: 'app.eth' } }]);
    });

    test('not to a document the tab navigated to before the approval landed', async () => {
      const webview = setUp(mod.setupSwarmProvider);
      sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
      for (let i = 0; i < 4; i += 1) await flush();
      tabs.getNavigationKeyForWebview.mockImplementation(() => 'tab-1:2');
      approvals[0]();
      for (let i = 0; i < 4; i += 1) await flush();
      expect(eventsSentTo(webview)).toEqual([]);
    });

    test('two queued prompts that are both approved announce connect once', async () => {
      const webview = setUp(mod.setupSwarmProvider);
      sendRequest(webview, { id: 1, method: 'swarm_requestAccess', params: {} });
      sendRequest(webview, { id: 2, method: 'swarm_requestAccess', params: {} });
      for (let i = 0; i < 4; i += 1) await flush();
      expect(approvals).toHaveLength(2);
      approvals[0]();
      approvals[1]();
      for (let i = 0; i < 4; i += 1) await flush();
      expect(eventsSentTo(webview)).toEqual([{ event: 'connect', data: { origin: 'app.eth' } }]);
      expect(responsesSentTo(webview)).toHaveLength(2);
    });
  });

  test('a revoked connection reaches every tab of the site in this window, and only those', () => {
    expect(onOriginDisconnected).toEqual(expect.any(Function));
    const front = createWebview();
    const background = createWebview();
    const otherSite = createWebview();
    const urls = new Map([[front, 'bzz://app.eth/'], [background, 'bzz://app.eth/blog'], [otherSite, 'bzz://other.eth/']]);
    tabs.getDisplayUrlForWebview.mockImplementation((webview) => urls.get(webview));
    getPermissionKey.mockImplementation((url) => (url?.includes('other.eth') ? 'other.eth' : 'app.eth'));
    mockGetTabs.mockReturnValue([{ webview: front }, { webview: background }, { webview: otherSite }, { webview: null }]);

    onOriginDisconnected('app.eth');

    const disconnect = [{ event: 'disconnect', data: { origin: 'app.eth' } }];
    expect(eventsSentTo(front)).toEqual(disconnect);
    expect(eventsSentTo(background)).toEqual(disconnect);
    expect(eventsSentTo(otherSite)).toEqual([]);
    expect(require('./wallet-ui.js').updateSwarmConnectionBanner).toHaveBeenCalledWith('app.eth');
  });
});

describe('PSS history on a node without the mailbox (#1157)', () => {
  let setupSwarmProvider;
  const { showSwarmMessagingApproval } = require('./wallet-ui.js');
  const subscribeWithHistory = { kind: 'pss', topic: 'dm:alice', history: true };

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('is refused before any sheet, prompt or subscribe call', async () => {
    window.swarmProvider.execute.mockResolvedValue({ result: { extensions: { pssHistory: false } } });
    const webview = setUp(setupSwarmProvider);
    sendRequest(webview, { id: 1, method: 'swarm_subscribe', params: subscribeWithHistory });
    for (let i = 0; i < 4; i += 1) await flush();

    expect(window.swarmProvider.execute).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.execute).toHaveBeenCalledWith('swarm_getCapabilities', {}, 'app.eth');
    expect(window.swarmManifest.check).not.toHaveBeenCalled();
    expect(showSwarmMessagingApproval).not.toHaveBeenCalled();
    expect(responsesSentTo(webview)).toEqual([[
      'swarm:provider-response',
      {
        id: 1,
        result: null,
        error: expect.objectContaining({ code: -32602, data: { reason: 'unsupported_option', option: 'history' } }),
      },
    ]]);
  });

  test('stops if the page navigates while the capabilities are read', async () => {
    let answer;
    window.swarmProvider.execute.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const webview = setUp(setupSwarmProvider);
    sendRequest(webview, { id: 1, method: 'swarm_subscribe', params: subscribeWithHistory });
    await flush();
    webview.dispatch('did-navigate', {});
    answer({ result: { extensions: { pssHistory: true } } });
    for (let i = 0; i < 4; i += 1) await flush();

    expect(window.swarmManifest.check).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledTimes(1);
    expect(responsesSentTo(webview)).toEqual([]);
  });

  test('a non-boolean history is refused before any sheet, prompt or main call', async () => {
    for (const params of [
      { kind: 'pss', topic: 'dm:alice', history: 'yes' },
      { kind: 'pss', topic: 'dm:alice', history: 1 },
      { kind: 'gsoc', topic: 'room', history: null },
    ]) {
      jest.clearAllMocks();
      const webview = setUp(setupSwarmProvider);
      sendRequest(webview, { id: 1, method: 'swarm_subscribe', params });
      for (let i = 0; i < 4; i += 1) await flush();

      expect(window.swarmProvider.execute).not.toHaveBeenCalled();
      expect(window.swarmManifest.check).not.toHaveBeenCalled();
      expect(showSwarmMessagingApproval).not.toHaveBeenCalled();
      expect(responsesSentTo(webview)).toEqual([[
        'swarm:provider-response',
        {
          id: 1,
          result: null,
          error: expect.objectContaining({ code: -32602, data: { reason: 'invalid_params' } }),
        },
      ]]);
    }
  });

  test('goes ahead when the node has the mailbox, or its capabilities cannot be read', async () => {
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    for (const capabilities of [{ result: { extensions: { pssHistory: true } } }, { error: { code: -32603 } }]) {
      jest.clearAllMocks();
      window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
      window.swarmProvider.execute.mockResolvedValueOnce(capabilities);
      const webview = setUp(setupSwarmProvider);
      sendRequest(webview, { id: 1, method: 'swarm_subscribe', params: subscribeWithHistory });
      for (let i = 0; i < 4; i += 1) await flush();
      expect(window.swarmManifest.check).toHaveBeenCalled();
    }
  });
});

describe('storage extension (#1405)', () => {
  let setupSwarmProvider;
  let showSwarmStorageApproval;
  const BATCH = 'ab'.repeat(32);
  // Main's own reading of the batch: what the prompt shows.
  const described = {
    ok: true,
    value: { batchId: BATCH, depth: 22, capacityBytes: 7_700_000_000, expiresAt: '2026-12-31T00:00:00.000Z', relayHost: 'relay.example' },
  };

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    ({ showSwarmStorageApproval } = require('./wallet-ui.js'));
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTabAgentOwned.mockReset().mockReturnValue(false);
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getPermission.mockResolvedValue({ origin: 'app.eth', autoApprove: {} });
    window.swarmPermissions.hasStorageGrant = jest.fn().mockResolvedValue(true);
    window.swarmPermissions.grantStorage = jest.fn().mockResolvedValue(true);
    window.swarmPermissions.getAutoApprove = jest.fn().mockResolvedValue(false);
    window.swarmPermissions.describeStorageBatch = jest.fn().mockResolvedValue(described);
    window.swarmProvider.execute.mockResolvedValue({ result: { added: true } });
    showSwarmStorageApproval.mockImplementation((_key, _details, resolve) => resolve());
  });

  const settle = async () => {
    for (let i = 0; i < 8; i++) await flush();
  };

  const call = async (method, params) => {
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 1, method, params });
    await settle();
    return webview;
  };

  test('the first storage call asks for the grant, then runs', async () => {
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    await call('swarm_getStorageOwner', {});
    expect(showSwarmStorageApproval).toHaveBeenCalledWith(
      'app.eth', null, expect.any(Function), expect.any(Function),
      { method: 'swarm_getStorageOwner', grantMode: true }
    );
    expect(window.swarmPermissions.grantStorage).toHaveBeenCalledWith('app.eth');
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_getStorageOwner', {}, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('a first-call add or sign-in asks for the grant, then shows its own prompt', async () => {
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    const params = { batchId: BATCH, relay: 'wss://relay.example/chunks/stream' };
    await call('swarm_addBatch', params);
    expect(showSwarmStorageApproval.mock.calls.map((c) => [c[1], c[4]])).toEqual([
      [null, { method: 'swarm_addBatch', grantMode: true }],
      [described.value, { method: 'swarm_addBatch', grantMode: false }],
    ]);
    expect(window.swarmProvider.execute).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    await call('swarm_signIn', { nonce: 'abcdefgh' });
    expect(showSwarmStorageApproval.mock.calls.map((c) => c[4])).toEqual([
      { method: 'swarm_signIn', grantMode: true },
      { method: 'swarm_signIn', grantMode: false },
    ]);

    // Declining the sign-in prompt after granting runs nothing.
    jest.clearAllMocks();
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    showSwarmStorageApproval.mockImplementation((_key, _details, resolve, reject, { grantMode }) =>
      grantMode ? resolve() : reject({ code: 4001, message: 'User rejected the request' }));
    const webview = await call('swarm_signIn', { nonce: 'abcdefgh' });
    expect(window.swarmPermissions.grantStorage).toHaveBeenCalledWith('app.eth');
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(webview).at(-1)[1].error).toMatchObject({ code: 4001 });
  });

  test('with the grant, reading the owner or status asks nothing', async () => {
    await call('swarm_getStorageStatus', {});
    expect(showSwarmStorageApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_getStorageStatus', {}, 'app.eth', expect.any(Object)
    );
  });

  test("swarm_addBatch is described by main and the prompt shows main's description", async () => {
    const params = { batchId: BATCH, relay: 'wss://relay.example/chunks/stream' };
    await call('swarm_addBatch', params);
    expect(window.swarmPermissions.describeStorageBatch).toHaveBeenCalledWith('app.eth', params);
    expect(showSwarmStorageApproval).toHaveBeenCalledWith(
      'app.eth', described.value, expect.any(Function), expect.any(Function),
      { method: 'swarm_addBatch', grantMode: false }
    );
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_addBatch', params, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('a batch main refuses gets its error and no prompt', async () => {
    window.swarmPermissions.describeStorageBatch.mockResolvedValue({
      ok: false, code: -32602, reason: 'not_batch_owner', message: 'The batch is owned by another address',
    });
    const webview = await call('swarm_addBatch', { batchId: BATCH });
    expect(showSwarmStorageApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    const [, { error }] = responsesSentTo(webview).at(-1);
    expect(error).toMatchObject({ code: -32602, data: { reason: 'not_batch_owner' } });
  });

  // R1-F2: whether a batch is the node's names the node wallet, so an origin
  // without the grant is asked for it before main describes anything; a
  // declined grant describes nothing.
  test('without the grant, a refused batch still asks for the grant before main describes it', async () => {
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    const order = [];
    showSwarmStorageApproval.mockImplementation((_key, _details, _resolve, reject, { grantMode }) => {
      order.push(grantMode ? 'grant-prompt' : 'call-prompt');
      reject({ code: 4001, message: 'User rejected the request' });
    });
    window.swarmPermissions.describeStorageBatch.mockImplementation(async () => {
      order.push('describe');
      return { ok: false, code: -32602, reason: 'not_batch_owner', message: 'no' };
    });
    const webview = await call('swarm_addBatch', { batchId: BATCH });
    expect(order).toEqual(['grant-prompt']);
    expect(window.swarmPermissions.describeStorageBatch).not.toHaveBeenCalled();
    expect(responsesSentTo(webview).at(-1)[1].error).toMatchObject({ code: 4001 });

    // Granted: only then is the batch described (and refused, with no
    // per-call prompt).
    order.length = 0;
    showSwarmStorageApproval.mockImplementation((_key, _details, resolve, _reject, { grantMode }) => {
      order.push(grantMode ? 'grant-prompt' : 'call-prompt');
      resolve();
    });
    const second = await call('swarm_addBatch', { batchId: BATCH });
    expect(order).toEqual(['grant-prompt', 'describe']);
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(responsesSentTo(second).at(-1)[1].error).toMatchObject({
      code: -32602,
      data: { reason: 'not_batch_owner' },
    });
  });

  test('storage auto-approve answers sign-in, except in an Agent-held tab', async () => {
    window.swarmPermissions.getAutoApprove.mockResolvedValue(true);
    await call('swarm_signIn', { nonce: 'abcdefgh' });
    expect(window.swarmPermissions.getAutoApprove).toHaveBeenCalledWith('app.eth', 'storage');
    expect(showSwarmStorageApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_signIn', { nonce: 'abcdefgh' }, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );

    jest.clearAllMocks();
    mockIsTabAgentOwned.mockImplementation((tabId) => tabId === 3);
    await call('swarm_signIn', { nonce: 'abcdefgh' });
    expect(showSwarmStorageApproval).toHaveBeenCalled();
  });

  // R2-M1: the auto-approve answers only a re-add of this origin's batch.
  test('storage auto-approve still asks before a first add, not before a re-add', async () => {
    window.swarmPermissions.getAutoApprove.mockResolvedValue(true);
    const params = { batchId: BATCH, relay: 'wss://relay.example/chunks/stream' };
    await call('swarm_addBatch', params);
    expect(showSwarmStorageApproval).toHaveBeenCalledWith(
      'app.eth', described.value, expect.any(Function), expect.any(Function),
      { method: 'swarm_addBatch', grantMode: false }
    );
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_addBatch', params, 'app.eth', { webContentsId: 41, approval: 'user' }
    );

    jest.clearAllMocks();
    window.swarmPermissions.describeStorageBatch.mockResolvedValue({
      ok: true, value: { ...described.value, addedBefore: true },
    });
    await call('swarm_addBatch', params);
    expect(showSwarmStorageApproval).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_addBatch', params, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );
  });

  test('a rejected prompt is 4001 and nothing runs', async () => {
    showSwarmStorageApproval.mockImplementation((_key, _details, _resolve, reject) =>
      reject({ code: 4001, message: 'User rejected the request' }));
    const webview = await call('swarm_signIn', { nonce: 'abcdefgh' });
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    const [, { error }] = responsesSentTo(webview).at(-1);
    expect(error).toMatchObject({ code: 4001 });
  });
});

// #1609: a request main refuses for its params is refused before any sheet
// or prompt, with main's own error.
describe("main's param checks run before any prompt", () => {
  let setupSwarmProvider;
  let wallet;
  const INVALID = {
    code: -32602,
    message: 'nonce must be at least 8 alphanumeric characters',
    data: { reason: 'invalid_params' },
  };
  // Every method that prompts and takes params, with the grants each needs
  // granted and its auto-approve rule on, and the vault locked: the paths
  // that would otherwise show the least before main is asked.
  const PROMPTING = [
    'swarm_publishData',
    'swarm_publishFiles',
    'swarm_getUploadStatus',
    'swarm_publishChunk',
    'swarm_publishSingleOwnerChunk',
    'swarm_createFeed',
    'swarm_updateFeed',
    'swarm_writeFeedEntry',
    'swarm_writeSingleOwnerChunk',
    'swarm_deriveSharedSecrets',
    'swarm_sendPss',
    'swarm_sendGsoc',
    'swarm_subscribe',
    'swarm_openAct',
    'swarm_addBatch',
    'swarm_signIn',
  ];
  const SHOWS = [
    'showSwarmConnect',
    'showSwarmPublishApproval',
    'showSwarmFeedApproval',
    'showSwarmMessagingApproval',
    'showSwarmStorageApproval',
    'showSwarmActApproval',
    'showVaultUnlock',
  ];

  beforeAll(async () => {
    ({ setupSwarmProvider } = require('./swarm-provider.js'));
    wallet = require('./wallet-ui.js');
    await flush();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTabAgentOwned.mockReset().mockReturnValue(false);
    window.swarmManifest.check.mockResolvedValue({
      kind: 'consent',
      token: 'opaque-token',
      model: { origin: 'app.eth', changed: [{ key: 'publish' }], removed: [] },
    });
    window.swarmPermissions.getPermission.mockResolvedValue({
      origin: 'app.eth',
      autoApprove: { publish: true },
    });
    window.swarmPermissions.getAutoApprove = jest.fn().mockResolvedValue(true);
    window.swarmPermissions.hasMessagingGrant = jest.fn().mockResolvedValue(true);
    window.swarmPermissions.hasStorageGrant = jest.fn().mockResolvedValue(true);
    window.swarmPermissions.describeStorageBatch = jest.fn();
    window.swarmPermissions.describeActRequest = jest.fn();
    window.swarmPermissions.describeSharedSecretsRequest = jest.fn();
    window.swarmFeedStore = { hasFeedGrant: jest.fn().mockResolvedValue(true) };
    window.identity = { getStatus: jest.fn().mockResolvedValue({ isUnlocked: false }) };
    window.swarmProvider.execute.mockResolvedValue({ result: { ok: true } });
    window.swarmProvider.checkParams.mockResolvedValue(null);
  });

  afterAll(() => {
    delete window.swarmFeedStore;
    delete window.identity;
    window.swarmProvider.checkParams.mockResolvedValue(null);
  });

  const call = async (method, params) => {
    const webview = setUp(setupSwarmProvider);
    webview.dataset = { tabId: '3' };
    sendRequest(webview, { id: 1, method, params });
    for (let i = 0; i < 8; i += 1) await flush();
    return webview;
  };

  test.each(PROMPTING)("%s: main's -32602 and nothing else", async (method) => {
    window.swarmProvider.checkParams.mockResolvedValue(INVALID);
    const params = { bad: true };
    const webview = await call(method, params);

    expect(window.swarmProvider.checkParams).toHaveBeenCalledWith(method, params, 'app.eth');
    expect(responsesSentTo(webview)).toEqual([
      ['swarm:provider-response', { id: 1, result: null, error: INVALID }],
    ]);
    for (const show of SHOWS) expect(wallet[show]).not.toHaveBeenCalled();
    expect(mockShowPermissionManifest).not.toHaveBeenCalled();
    expect(window.swarmManifest.check).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
    expect(window.swarmPermissions.describeStorageBatch).not.toHaveBeenCalled();
    expect(window.swarmPermissions.describeActRequest).not.toHaveBeenCalled();
    expect(window.swarmPermissions.describeSharedSecretsRequest).not.toHaveBeenCalled();
  });

  test('an unconnected site goes on as before: its params are not checked, it gets 4100', async () => {
    window.swarmProvider.checkParams.mockResolvedValue(INVALID);
    window.swarmPermissions.getPermission.mockResolvedValue(null);
    window.swarmManifest.check.mockResolvedValue({ kind: 'legacy' });
    const webview = await call('swarm_signIn', {});

    const [, { error }] = responsesSentTo(webview).at(-1);
    expect(error).toEqual({
      code: 4100,
      message: 'Origin not authorized. Call swarm_requestAccess first.',
      data: undefined,
    });
    expect(window.swarmProvider.checkParams).not.toHaveBeenCalled();
    expect(window.swarmManifest.check).toHaveBeenCalled();
    for (const show of SHOWS) expect(wallet[show]).not.toHaveBeenCalled();
  });

  test('a site the manifest sheet connects is checked right after it, before any prompt', async () => {
    window.swarmProvider.checkParams.mockResolvedValue(INVALID);
    // Not connected until the sheet is allowed.
    let connected = false;
    window.swarmPermissions.getPermission.mockImplementation(async () =>
      connected ? { origin: 'app.eth', autoApprove: {} } : null
    );
    mockShowPermissionManifest.mockImplementation(async () => {
      connected = true;
      return 'allow';
    });
    window.swarmManifest.decide.mockResolvedValue({ allowed: true, mode: 'allow' });
    window.swarmPermissions.hasStorageGrant.mockResolvedValue(false);
    const webview = await call('swarm_signIn', {});

    expect(mockShowPermissionManifest).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.checkParams).toHaveBeenCalledTimes(1);
    const [, { error }] = responsesSentTo(webview).at(-1);
    expect(error).toEqual(INVALID);
    for (const show of SHOWS) expect(wallet[show]).not.toHaveBeenCalled();
    expect(window.swarmProvider.execute).not.toHaveBeenCalled();
  });

  test('a valid request goes on to its sheet and prompt as before', async () => {
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmPermissions.getAutoApprove.mockResolvedValue(false);
    wallet.showSwarmStorageApproval.mockImplementation((_key, _details, resolve) => resolve());
    const params = { nonce: 'abcdefgh' };
    await call('swarm_signIn', params);

    expect(window.swarmProvider.checkParams).toHaveBeenCalledWith('swarm_signIn', params, 'app.eth');
    expect(window.swarmManifest.check).toHaveBeenCalled();
    expect(wallet.showSwarmStorageApproval).toHaveBeenCalledTimes(1);
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_signIn', params, 'app.eth', { webContentsId: 41, approval: 'user' }
    );
  });

  test('if main cannot be asked, execute decides as before', async () => {
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    window.swarmProvider.checkParams.mockRejectedValue(new Error('no handler'));
    const params = { data: 'x', contentType: 'text/plain' };
    await call('swarm_publishData', params);
    expect(window.swarmProvider.execute).toHaveBeenCalledWith(
      'swarm_publishData', params, 'app.eth', { webContentsId: 41, approval: 'auto' }
    );
  });

  test('public reads and requestAccess are not checked', async () => {
    window.swarmManifest.check.mockResolvedValue({ kind: 'fresh' });
    for (const method of ['swarm_readChunk', 'swarm_getCapabilities', 'swarm_requestAccess']) {
      await call(method, {});
    }
    expect(window.swarmProvider.checkParams).not.toHaveBeenCalled();
  });
});

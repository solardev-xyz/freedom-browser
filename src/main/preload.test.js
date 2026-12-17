const fs = require('fs');
const path = require('path');
const IPC = require('../shared/ipc-channels');
const {
  createContextBridgeMock,
  createIpcRendererMock,
  loadMainModule,
} = require('../../test/helpers/main-process-test-utils');

const originalBeeApi = process.env.BEE_API;
const originalAntApi = process.env.ANT_API;

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function loadPreloadModule(options = {}) {
  const internalPages = options.internalPages || {
    home: 'file:///app/pages/home.html',
    history: 'file:///app/pages/history.html',
  };
  const ipcRenderer =
    options.ipcRenderer ||
    createIpcRendererMock({
      syncResponses: {
        [IPC.GET_INTERNAL_PAGES]: internalPages,
      },
      invokeResponses: {
        [IPC.ANT_GET_STATUS]: { status: 'running', error: null },
        [IPC.IPFS_GET_STATUS]: { status: 'stopped', error: null },
        [IPC.MYOTIS_GET_STATUS]: { state: 'off', running: false, available: true },
        [IPC.RADICLE_GET_STATUS]: { status: 'error', error: 'offline' },
        ...(options.invokeResponses || {}),
      },
    });
  const contextBridge = options.contextBridge || createContextBridgeMock();

  if (Object.prototype.hasOwnProperty.call(options, 'beeApiEnv')) {
    if (options.beeApiEnv == null) {
      delete process.env.BEE_API;
    } else {
      process.env.BEE_API = options.beeApiEnv;
    }
  }
  if (Object.prototype.hasOwnProperty.call(options, 'antApiEnv')) {
    if (options.antApiEnv == null) {
      delete process.env.ANT_API;
    } else {
      process.env.ANT_API = options.antApiEnv;
    }
  }

  loadMainModule(require.resolve('./preload'), {
    ipcRenderer,
    contextBridge,
    electronOverrides: { webUtils: options.webUtils },
  });

  return {
    contextBridge,
    exposures: contextBridge.exposedValues,
    internalPages,
    ipcRenderer,
  };
}

describe('preload', () => {
  test('resolves dropped native files without accepting forged or generated paths', async () => {
    const nativeFile = { name: 'notes.txt' };
    const getPathForFile = jest.fn(file => file === nativeFile ? '/native/notes.txt' : '');
    const { exposures, ipcRenderer } = loadPreloadModule({ webUtils: { getPathForFile } });
    await exposures.electronAPI.dropAgentFiles([nativeFile]);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.AGENT_ATTACHMENTS_DROP_FILES, { filePaths: ['/native/notes.txt'] });
    ipcRenderer.invoke.mockClear();
    expect(await exposures.electronAPI.dropAgentFiles([{ path: '/forged/secret.txt' }])).toMatchObject({ ok: false });
    expect(await exposures.electronAPI.dropAgentFiles([])).toMatchObject({ ok: false });
    expect(await exposures.electronAPI.dropAgentFiles(Array(11).fill(nativeFile))).toMatchObject({ ok: false });
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
  });
  afterEach(() => {
    if (originalBeeApi === undefined) {
      delete process.env.BEE_API;
    } else {
      process.env.BEE_API = originalBeeApi;
    }
    if (originalAntApi === undefined) {
      delete process.env.ANT_API;
    } else {
      process.env.ANT_API = originalAntApi;
    }

    jest.restoreAllMocks();
  });

  // freedom-core design 0011, PRQ-4: the chrome hears main's prompts and
  // answers a handle; it names no site.
  test('the page prompt bridge listens to main and answers a handle only', async () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    const heard = [];
    const stop = exposures.pagePrompts.onPrompt((message) => heard.push(message));
    const [channel, handler] = ipcRenderer.on.mock.calls.find(([name]) => name === 'page:prompt');
    expect(channel).toBe('page:prompt');
    handler({}, { handle: 'h', guest: 3 });
    expect(heard).toEqual([{ handle: 'h', guest: 3 }]);
    stop();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('page:prompt', handler);
    for (const [name, expected] of [
      ['onPending', 'page:prompt-pending'],
      ['onHidden', 'page:prompt-hidden'],
      ['onClosed', 'page:prompt-closed'],
      // A decided prompt waits on a Ledger Reject still reaches (LDG-3).
      ['onWaiting', 'page:prompt-waiting'],
    ]) {
      exposures.pagePrompts[name](() => {});
      expect(ipcRenderer.on.mock.calls.map(([name]) => name)).toContain(expected);
    }
    await exposures.pagePrompts.decide('h', true, { walletIndex: 1 });
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('page:decide', { handle: 'h', approve: true, choices: { walletIndex: 1 } });
    // Reject while that Ledger waits: a handle, nothing else.
    await exposures.pagePrompts.cancel('h');
    expect(ipcRenderer.invoke).toHaveBeenCalledWith('page:cancel', { handle: 'h' });
    exposures.pagePrompts.foreground(7);
    expect(ipcRenderer.send).toHaveBeenCalledWith('page:foreground', { guest: 7 });
    // Where the content area starts, for the approvals panel (APS-1).
    exposures.pagePrompts.anchor(85);
    expect(ipcRenderer.send).toHaveBeenCalledWith('page:approvals-anchor', { top: 85 });
  });

  test('reads saved helper report pages through the narrow history bridge', async () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    await exposures.electronAPI.readAgentHelperReport('conversation', 'report_' + 'a'.repeat(64), 16000);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.AGENT_HELPER_REPORTS, {
      conversationId: 'conversation', reportId: 'report_' + 'a'.repeat(64), offset: 16000,
    });
  });

  test('exposes the preload bridges and routes direct wrappers to ipcRenderer', async () => {
    const { contextBridge, exposures, internalPages, ipcRenderer } = loadPreloadModule({
      antApiEnv: null,
      beeApiEnv: 'http://127.0.0.1:1700',
    });

    expect(contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(32);
    expect(Object.keys(exposures)).toEqual([
      'nodeConfig',
      'internalPages',
      'electronAPI',
      'ant',
      'myotis',
      'ipfs',
      'radicle',
      'tor',
      'githubBridge',
      'serviceRegistry',
      'identity',
      'quickUnlock',
      'wallet',
      'ledger',
      'remoteSigner',
      'swarmMessages',
      'swarmNode',
      'publishSetup',
      'browsingCredit',
      'networks',
      'payments',
      'tokens',
      'passkeys',
      'sitePermissions',
      'screenShare',
      'externalProtocol',
      'pagePrompts',
      'dappPermissions',
      'swarmPermissions',
      'swarmManifest',
      'radiclePermissions',
      'swarmFeedStore',
    ]);
    expect(ipcRenderer.sendSync).toHaveBeenCalledWith(IPC.GET_INTERNAL_PAGES);
    // The relay override is main's alone since PHN-3: the chrome runs no
    // phone session (freedom-core design 0012, "The phone panel").
    expect(exposures.nodeConfig).toEqual({
      antApi: 'http://127.0.0.1:1700',
    });
    expect(exposures.internalPages).toBe(internalPages);
    // Read synchronously by renderer/platform-init.js before first paint.
    expect(exposures.electronAPI.platform).toBe(process.platform);

    const invokeCases = [
      // The chrome's connect call, for its own window's phone panel (PHN-3).
      [exposures.remoteSigner, 'connect', [], 'remote-signer:connect', []],
      // Question 4's line for the Nodes panel (design 0015, Messaging).
      [exposures.swarmMessages, 'getRoute', [], IPC.SWARM_MESSAGES_ROUTE_GET, []],
      [
        exposures.electronAPI,
        'setBzzBase',
        [11, 'http://127.0.0.1:1633/bzz/hash/'],
        IPC.BZZ_SET_BASE,
        [{ webContentsId: 11, baseUrl: 'http://127.0.0.1:1633/bzz/hash/' }],
      ],
      [exposures.electronAPI, 'clearBzzBase', [11], IPC.BZZ_CLEAR_BASE, [{ webContentsId: 11 }]],
      [exposures.electronAPI, 'startSwarmProbe', ['a'.repeat(64), '/index.html'], IPC.BZZ_START_PROBE, [{ hash: 'a'.repeat(64), path: '/index.html' }]],
      [exposures.electronAPI, 'awaitSwarmProbe', ['probe-1'], IPC.BZZ_AWAIT_PROBE, [{ id: 'probe-1' }]],
      [exposures.electronAPI, 'cancelSwarmProbe', ['probe-1'], IPC.BZZ_CANCEL_PROBE, [{ id: 'probe-1' }]],
      [exposures.electronAPI, 'getPlatform', [], IPC.WINDOW_GET_PLATFORM, []],
      [exposures.electronAPI, 'getSwipeNavigation', [7], IPC.WINDOW_GET_SWIPE_NAVIGATION, [7]],
      [
        exposures.electronAPI,
        'awaitSwipeScrollEnd',
        [7],
        IPC.WINDOW_AWAIT_SWIPE_SCROLL_END,
        [7],
      ],
      [exposures.electronAPI, 'getActiveProfile', [], IPC.PROFILE_GET_ACTIVE, []],
      [exposures.electronAPI, 'listProfiles', [], IPC.PROFILE_LIST, []],
      [
        exposures.electronAPI,
        'createProfile',
        [{ displayName: 'Work' }],
        IPC.PROFILE_CREATE,
        [{ displayName: 'Work' }],
      ],
      [exposures.electronAPI, 'openProfile', ['work'], IPC.PROFILE_OPEN, [{ id: 'work' }]],
      [exposures.electronAPI, 'getSettings', [], IPC.SETTINGS_GET, []],
      [exposures.electronAPI, 'getUpdateState', [], 'update:get-state', []],
      [exposures.electronAPI, 'saveSettings', [{ theme: 'dark' }], IPC.SETTINGS_SAVE, [{ theme: 'dark' }]],
      [exposures.electronAPI, 'getBookmarks', [], IPC.BOOKMARKS_GET, []],
      [exposures.electronAPI, 'addBookmark', [{ label: 'Example', target: 'https://example.com' }], IPC.BOOKMARKS_ADD, [{ label: 'Example', target: 'https://example.com' }]],
      [exposures.electronAPI, 'updateBookmark', ['https://old.example', { label: 'New', target: 'https://new.example' }], IPC.BOOKMARKS_UPDATE, [{ originalTarget: 'https://old.example', bookmark: { label: 'New', target: 'https://new.example' } }]],
      [exposures.electronAPI, 'removeBookmark', ['https://example.com'], IPC.BOOKMARKS_REMOVE, ['https://example.com']],
      [exposures.electronAPI, 'reorderBookmarks', [['https://b.example', 'https://a.example']], IPC.BOOKMARKS_REORDER, [['https://b.example', 'https://a.example']]],
      [exposures.electronAPI, 'resolveEns', ['myname.box'], IPC.ENS_RESOLVE, [{ name: 'myname.box' }]],
      [exposures.electronAPI, 'resolveEnsAddress', ['vitalik.eth'], IPC.ENS_RESOLVE_ADDRESS, [{ name: 'vitalik.eth', chainId: 1 }]],
      [exposures.electronAPI, 'resolveEnsReverse', ['0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'], IPC.ENS_RESOLVE_REVERSE, [{ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', chainId: 1 }]],
      [exposures.electronAPI, 'getGatewayOffer', ['https://vitalik.eth.limo/'], IPC.GATEWAY_OFFER, [{ url: 'https://vitalik.eth.limo/' }]],
      [exposures.electronAPI, 'getDwebContentTrust', [7, 'bzz://ab/'], IPC.DWEB_GET_CONTENT_TRUST, [{ webContentsId: 7, url: 'bzz://ab/' }]],
      [exposures.electronAPI, 'getHistory', [{ limit: 10 }], IPC.HISTORY_GET, [{ limit: 10 }]],
      [
        exposures.electronAPI,
        'addHistory',
        [{ url: 'https://example.com' }],
        IPC.HISTORY_ADD,
        [{ url: 'https://example.com' }],
      ],
      [exposures.electronAPI, 'removeHistory', [7], IPC.HISTORY_REMOVE, [7]],
      [exposures.electronAPI, 'clearHistory', [], IPC.HISTORY_CLEAR, []],
      [exposures.electronAPI, 'getWebviewPreloadPath', [], IPC.GET_WEBVIEW_PRELOAD_PATH, []],
      [
        exposures.electronAPI,
        'startAgent',
        [7, 'Summarize', 'allow_website_interactions'],
        IPC.AGENT_START,
        [
          {
            rendererTabId: 7,
            prompt: 'Summarize',
            approvalMode: 'allow_website_interactions',
          },
        ],
      ],
      [
        exposures.electronAPI,
        'startAgent',
        [null, 'Research independently'],
        IPC.AGENT_START,
        [
          {
            rendererTabId: null,
            prompt: 'Research independently',
            approvalMode: 'every_interaction',
          },
        ],
      ],
      [
        exposures.electronAPI,
        'startAgent',
        [7, 'Review this', 'every_interaction', ['selection_123']],
        IPC.AGENT_START,
        [
          {
            rendererTabId: 7,
            prompt: 'Review this',
            approvalMode: 'every_interaction',
            attachmentIds: ['selection_123'],
          },
        ],
      ],
      [
        exposures.electronAPI,
        'steerAgent',
        ['run_test', 'Focus on sources'],
        IPC.AGENT_STEER,
        [{ runId: 'run_test', prompt: 'Focus on sources' }],
      ],
      [exposures.electronAPI, 'pauseAgent', ['run_test'], IPC.AGENT_PAUSE, [{ runId: 'run_test' }]],
      [
        exposures.electronAPI,
        'resumeAgent',
        ['run_test'],
        IPC.AGENT_RESUME,
        [{ runId: 'run_test' }],
      ],
      [
        exposures.electronAPI,
        'resumeAgent',
        ['run_test', 'I logged in'],
        IPC.AGENT_RESUME,
        [{ runId: 'run_test', prompt: 'I logged in' }],
      ],
      [exposures.electronAPI, 'stopAgentHelper', ['run_1', 'delegate_1'], IPC.AGENT_STOP, [{ runId: 'run_1', taskId: 'delegate_1' }]],
      [exposures.electronAPI, 'stopAgent', ['run_1'], IPC.AGENT_STOP, [{ runId: 'run_1' }]],
      [
        exposures.electronAPI,
        'decideAgentApproval',
        ['run_1', 'approval_1', true, { walletIndex: 2 }],
        IPC.AGENT_APPROVAL_DECIDE,
        [{ runId: 'run_1', approvalId: 'approval_1', approved: true, walletIndex: 2 }],
      ],
      [
        exposures.electronAPI,
        'decideAgentApproval',
        ['run_1', 'approval_2', true, { diagnosticScope: 'conversation' }],
        IPC.AGENT_APPROVAL_DECIDE,
        [
          {
            runId: 'run_1',
            approvalId: 'approval_2',
            approved: true,
            diagnosticScope: 'conversation',
          },
        ],
      ],
      [
        exposures.electronAPI,
        'decideAgentApproval',
        ['run_1', 'approval_3', true, { workspacePermissionScope: 'conversation' }],
        IPC.AGENT_APPROVAL_DECIDE,
        [
          {
            runId: 'run_1',
            approvalId: 'approval_3',
            approved: true,
            workspacePermissionScope: 'conversation',
          },
        ],
      ],
      [exposures.electronAPI, 'getAgentState', [], IPC.AGENT_GET_STATE, []],
      [exposures.electronAPI, 'pickAgentFiles', [], IPC.AGENT_ATTACHMENTS_PICK_FILES, []],
      [exposures.electronAPI, 'pickAgentFolder', [], IPC.AGENT_ATTACHMENTS_PICK_FOLDER, []],
      [
        exposures.electronAPI,
        'removeAgentAttachment',
        ['selection_123'],
        IPC.AGENT_ATTACHMENTS_REMOVE,
        [{ selectionId: 'selection_123' }],
      ],
      [
        exposures.electronAPI,
        'revokeAgentAttachment',
        ['conversation_123', 'folder_123'],
        IPC.AGENT_ATTACHMENTS_REVOKE,
        [{ conversationId: 'conversation_123', resourceId: 'folder_123' }],
      ],
      [
        exposures.electronAPI,
        'getAgentAttachmentPreview',
        ['conversation_123', 'attachment_123'],
        IPC.AGENT_ATTACHMENTS_PREVIEW,
        [{ conversationId: 'conversation_123', resourceId: 'attachment_123' }],
      ],
      [
        exposures.electronAPI,
        'setAgentApprovalMode',
        ['conversation_123', 'allow_website_interactions'],
        IPC.AGENT_APPROVAL_MODE_SET,
        [{ conversationId: 'conversation_123', approvalMode: 'allow_website_interactions' }],
      ],
      [exposures.electronAPI, 'setAgentPrivacySettings', ['conversation_123', { requireZeroRetention: false }], IPC.AGENT_PRIVACY_SETTINGS_SET, [{ conversationId: 'conversation_123', settings: { requireZeroRetention: false } }]],
      [exposures.electronAPI, 'claimAgentTab', [7], IPC.AGENT_TAB_CLAIM, [{ rendererTabId: 7 }]],
      [exposures.electronAPI, 'agentWorkspaceHistory', ['conversation_one', 'exclude', { path: 'customer.csv', reason: 'Private input' }], IPC.AGENT_WORKSPACE_HISTORY,
        [{ conversationId: 'conversation_one', action: 'exclude', path: 'customer.csv', reason: 'Private input' }]],
      [exposures.electronAPI, 'agentWorkspaceHistory', ['conversation_one', 'save', { label: 'Working' }], IPC.AGENT_WORKSPACE_HISTORY,
        [{ conversationId: 'conversation_one', action: 'save', label: 'Working', versionId: undefined, path: undefined, token: undefined }]],
      [exposures.electronAPI, 'inspectAgentWorkspace', ['conversation_one', 'tree'], IPC.AGENT_WORKSPACE_INSPECT,
        [{ conversationId: 'conversation_one', kind: 'tree', path: '.', showGenerated: false }]],
      [exposures.electronAPI, 'agentProjectAccess', ['reconnect', 'conversation_one'], IPC.AGENT_PROJECT_ACCESS,
        [{ action: 'reconnect', conversationId: 'conversation_one' }]],
      [
        exposures.electronAPI,
        'stopAgentProcess',
        ['workspace_process_aaaaaaaaaaaaaaaaaaaaaaaa'],
        IPC.AGENT_PROCESS_STOP,
        [{ processId: 'workspace_process_aaaaaaaaaaaaaaaaaaaaaaaa' }],
      ],
      [
        exposures.electronAPI,
        'openAgentProcessPreview',
        ['workspace_process_aaaaaaaaaaaaaaaaaaaaaaaa'],
        IPC.AGENT_PROCESS_PREVIEW_OPEN,
        [{ processId: 'workspace_process_aaaaaaaaaaaaaaaaaaaaaaaa' }],
      ],
      [exposures.electronAPI, 'getAgentProviderStatus', [], IPC.AGENT_PROVIDER_GET_STATUS, []],
      [exposures.electronAPI, 'getAgentProviderCatalog', [], IPC.AGENT_PROVIDER_GET_CATALOG, []],
      [exposures.electronAPI, 'configureCompatibleAgentProvider', [{ providerId: 'openai-compatible', name: 'Fixture' }], IPC.AGENT_PROVIDER_CONFIGURE_HOSTED, [{ providerId: 'openai-compatible', name: 'Fixture', kind: 'compatible' }]],
      [exposures.electronAPI, 'refreshAgentProviderModels', ['venice', 'test-key'], IPC.AGENT_PROVIDER_REFRESH_MODELS, [{ providerId: 'venice', apiKey: 'test-key' }]],
      [exposures.electronAPI, 'setAgentProviderPreferences', ['openrouter', { privacyPolicy: 'zdr' }], IPC.AGENT_PROVIDER_SET_PREFERENCES, [{ providerId: 'openrouter', privacyPolicy: 'zdr' }]],
      [exposures.electronAPI, 'testAgentProviderConnection', ['meta', 'muse-spark-1.3'], IPC.AGENT_PROVIDER_TEST_CONNECTION, [{ providerId: 'meta', modelId: 'muse-spark-1.3' }]],
      [
        exposures.electronAPI,
        'configureHostedAgentProvider',
        ['openai', 'gpt-test', 'sk-test'],
        IPC.AGENT_PROVIDER_CONFIGURE_HOSTED,
        [{ providerId: 'openai', modelId: 'gpt-test', apiKey: 'sk-test' }],
      ],
      [
        exposures.electronAPI,
        'configureOllamaAgentProvider',
        ['qwen:7b', 'http://127.0.0.1:11434/v1'],
        IPC.AGENT_PROVIDER_CONFIGURE_OLLAMA,
        [{ modelId: 'qwen:7b', baseUrl: 'http://127.0.0.1:11434/v1' }],
      ],
      [
        exposures.electronAPI,
        'loginSubscriptionAgentProvider',
        ['openai-codex', 'codex-model'],
        IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION,
        [{ providerId: 'openai-codex', modelId: 'codex-model' }],
      ],
      [exposures.electronAPI, 'cancelAgentProviderLogin', [], IPC.AGENT_PROVIDER_CANCEL_LOGIN, []],
      [exposures.electronAPI, 'submitAgentProviderLogin', ['request', 'callback'], IPC.AGENT_PROVIDER_SUBMIT_LOGIN, [{ requestId: 'request', callbackUrl: 'callback' }]],
      [
        exposures.electronAPI,
        'selectAgentModel',
        ['openai', 'gpt-test'],
        IPC.AGENT_PROVIDER_SELECT_MODEL,
        [{ providerId: 'openai', modelId: 'gpt-test' }],
      ],
      [
        exposures.electronAPI,
        'removeAgentProvider',
        ['openai'],
        IPC.AGENT_PROVIDER_REMOVE,
        [{ providerId: 'openai' }],
      ],
      [exposures.electronAPI, 'clearAgentProvider', [], IPC.AGENT_PROVIDER_CLEAR, []],
      [
        exposures.electronAPI,
        'saveImage',
        ['https://example.com/image.png'],
        IPC.CONTEXT_MENU_SAVE_IMAGE,
        ['https://example.com/image.png'],
      ],
      [exposures.electronAPI, 'copyText', ['hello'], 'clipboard:copy-text', ['hello']],
      [exposures.electronAPI, 'readClipboardText', [], 'clipboard:read-text', []],
      [exposures.electronAPI, 'copyImageFromUrl', ['https://example.com/image.png'], 'clipboard:copy-image', ['https://example.com/image.png']],
      [exposures.electronAPI, 'getFavicon', ['https://example.com'], IPC.FAVICON_GET, ['https://example.com']],
      [exposures.electronAPI, 'getCachedFavicon', ['https://example.com'], IPC.FAVICON_GET_CACHED, ['https://example.com']],
      // The trailing argument is the icon URL the webview reported through
      // `page-favicon-updated`; omitted by a caller, it goes over as null and
      // main falls back to /favicon.ico (#75).
      [exposures.electronAPI, 'fetchFavicon', ['https://example.com'], IPC.FAVICON_FETCH, ['https://example.com', null]],
      [exposures.electronAPI, 'fetchFavicon', ['https://example.com', 'https://example.com/i.png'], IPC.FAVICON_FETCH, ['https://example.com', 'https://example.com/i.png']],
      [exposures.electronAPI, 'fetchFaviconWithKey', ['https://example.com/icon.png', 'icon-key'], IPC.FAVICON_FETCH_WITH_KEY, ['https://example.com/icon.png', 'icon-key', null]],
      [exposures.electronAPI, 'fetchFaviconWithKey', ['https://example.com/page', 'icon-key', 'https://example.com/i.png'], IPC.FAVICON_FETCH_WITH_KEY, ['https://example.com/page', 'icon-key', 'https://example.com/i.png']],
      [exposures.ant, 'start', [], IPC.ANT_START, []],
      [exposures.ant, 'stop', [], IPC.ANT_STOP, []],
      [exposures.ant, 'getStatus', [], IPC.ANT_GET_STATUS, []],
      [exposures.ant, 'checkBinary', [], IPC.ANT_CHECK_BINARY, []],
      [exposures.myotis, 'retryCheckpoint', [100], IPC.MYOTIS_RETRY_CHECKPOINT, [100]],
      [exposures.myotis, 'repairSyncData', [100], IPC.MYOTIS_REPAIR_SYNC_DATA, [100]],
      [exposures.myotis, 'recoveryHelp', [100], IPC.MYOTIS_RECOVERY_HELP, [100]],
      [exposures.myotis, 'start', [], IPC.MYOTIS_START, []],
      [exposures.myotis, 'stop', [], IPC.MYOTIS_STOP, []],
      [exposures.myotis, 'getStatus', [], IPC.MYOTIS_GET_STATUS, []],
      [exposures.ipfs, 'start', [], IPC.IPFS_START, []],
      [exposures.ipfs, 'stop', [], IPC.IPFS_STOP, []],
      [exposures.ipfs, 'getStatus', [], IPC.IPFS_GET_STATUS, []],
      [exposures.ipfs, 'checkBinary', [], IPC.IPFS_CHECK_BINARY, []],
      [exposures.radicle, 'start', [], IPC.RADICLE_START, []],
      [exposures.radicle, 'stop', [], IPC.RADICLE_STOP, []],
      [exposures.radicle, 'getStatus', [], IPC.RADICLE_GET_STATUS, []],
      [exposures.radicle, 'checkBinary', [], IPC.RADICLE_CHECK_BINARY, []],
      [exposures.radicle, 'getConnections', [], IPC.RADICLE_GET_CONNECTIONS, []],
      [exposures.radicle, 'getRepair', [], IPC.RADICLE_GET_REPAIR, []],
      [
        exposures.radicle,
        'removeQuarantined',
        ['rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5', '0123456789abcdef0123456789abcdef'],
        IPC.RADICLE_REMOVE_QUARANTINED,
        ['rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5', '0123456789abcdef0123456789abcdef'],
      ],
      [exposures.tor, 'start', [], IPC.TOR_START, []],
      [exposures.tor, 'stop', [], IPC.TOR_STOP, []],
      [exposures.tor, 'getStatus', [], IPC.TOR_GET_STATUS, []],
      [exposures.tor, 'checkBinary', [], IPC.TOR_CHECK_BINARY, []],
      [exposures.tor, 'getVersion', [], IPC.TOR_GET_VERSION, []],
      [
        exposures.githubBridge,
        'import',
        ['https://github.com/openai/project'],
        IPC.GITHUB_BRIDGE_IMPORT,
        ['https://github.com/openai/project'],
      ],
      [exposures.githubBridge, 'checkGit', [], IPC.GITHUB_BRIDGE_CHECK_GIT, []],
      [exposures.githubBridge, 'checkPrerequisites', [], IPC.GITHUB_BRIDGE_CHECK_PREREQUISITES, []],
      [
        exposures.githubBridge,
        'validateUrl',
        ['https://github.com/openai/project'],
        IPC.GITHUB_BRIDGE_VALIDATE_URL,
        ['https://github.com/openai/project'],
      ],
      [
        exposures.githubBridge,
        'checkExisting',
        ['https://github.com/openai/project'],
        IPC.GITHUB_BRIDGE_CHECK_EXISTING,
        ['https://github.com/openai/project'],
      ],
      [exposures.serviceRegistry, 'getRegistry', [], IPC.SERVICE_REGISTRY_GET, []],
      [
        exposures.swarmPermissions,
        'revokeMessaging',
        ['origin.eth'],
        IPC.SWARM_REVOKE_MESSAGING,
        ['origin.eth'],
      ],
      [exposures.swarmPermissions, 'revokeStorage', ['origin.eth'], IPC.SWARM_REVOKE_STORAGE, ['origin.eth']],
      [exposures.swarmPermissions, 'hasStorageGrant', ['origin.eth'], IPC.SWARM_HAS_STORAGE_GRANT, ['origin.eth']],
      [exposures.swarmManifest, 'get', ['origin.eth'], IPC.SWARM_MANIFEST_GET, ['origin.eth']],
      [exposures.swarmManifest, 'useIndividual', ['origin.eth', 'feeds'], IPC.SWARM_MANIFEST_USE_INDIVIDUAL, [{ origin: 'origin.eth', capability: 'feeds' }]],
      [exposures.swarmManifest, 'disconnect', ['origin.eth'], IPC.SWARM_MANIFEST_DISCONNECT, ['origin.eth']],
      [exposures.passkeys, 'respondToChooser', [{ id: 3, credentialId: 'cred' }], IPC.PASSKEYS_CHOOSER_RESPONSE, [{ id: 3, credentialId: 'cred' }]],
      [exposures.sitePermissions, 'respondToPrompt', [{ id: 1, decision: 'allow', remember: true }], IPC.PERMISSIONS_PROMPT_RESPONSE, [{ id: 1, decision: 'allow', remember: true }]],
      [exposures.sitePermissions, 'getForOrigin', ['https://example.com'], IPC.PERMISSIONS_GET_FOR_ORIGIN, ['https://example.com']],
      // #366: the chrome popover's Remove is window-scoped — main reads the
      // marker here and resolves the window itself from the IPC sender.
      [exposures.sitePermissions, 'revoke', ['https://example.com', 'camera'], IPC.PERMISSIONS_REVOKE, ['https://example.com', 'camera', { scope: 'window' }]],
      [exposures.sitePermissions, 'revokeOrigin', ['https://example.com'], IPC.PERMISSIONS_REVOKE_ORIGIN, ['https://example.com', { scope: 'window' }]],
      [exposures.screenShare, 'listSources', [5, 'window'], IPC.SCREEN_SHARE_LIST_SOURCES, [{ id: 5, kind: 'window' }]],
      [exposures.screenShare, 'respond', [5, 'screen:1:0', true], IPC.SCREEN_SHARE_RESPOND, [{ id: 5, sourceId: 'screen:1:0', audio: true }]],
      [exposures.screenShare, 'openSystemSettings', [5], IPC.SCREEN_SHARE_OPEN_SYSTEM_SETTINGS, [{ id: 5 }]],
      [exposures.externalProtocol, 'openFromAddressBar', ['magnet:?xt=a'], IPC.EXTERNAL_PROTOCOL_OPEN_FROM_ADDRESS_BAR, ['magnet:?xt=a']],
      [exposures.payments, 'getRecent', [{ limit: 10 }], IPC.PAYMENTS_GET_RECENT, [{ limit: 10 }]],
      [exposures.payments, 'getById', [7], IPC.PAYMENTS_GET_BY_ID, [7]],
      [
        exposures.payments,
        'getCount',
        [{ kind: 'x402' }],
        IPC.PAYMENTS_GET_COUNT,
        [{ kind: 'x402' }],
      ],
      [
        exposures.electronAPI,
        'openAgentPublication',
        [`bzz://${'a'.repeat(64)}`],
        IPC.AGENT_PUBLICATION_OPEN,
        [{ bzzUrl: `bzz://${'a'.repeat(64)}` }],
      ],
      [exposures.publishSetup, 'getState', [], IPC.SWARM_SETUP_GET_STATE, []],
      [exposures.publishSetup, 'watch', ['node-card', true], IPC.SWARM_SETUP_WATCH, ['node-card', true]],
      [exposures.publishSetup, 'getPlans', [], IPC.SWARM_SETUP_GET_PLANS, []],
      [exposures.publishSetup, 'getExtendOptions', ['ab'.repeat(32), 20], IPC.SWARM_SETUP_GET_EXTEND_OPTIONS, ['ab'.repeat(32), 20]],
      [exposures.publishSetup, 'quote', [{ kind: 'buy', depth: 23, days: 45 }], IPC.SWARM_SETUP_QUOTE, [{ kind: 'buy', depth: 23, days: 45 }]],
      [exposures.publishSetup, 'arm', [{ kind: 'buy', planId: 'starter' }], IPC.SWARM_SETUP_ARM, [{ kind: 'buy', planId: 'starter' }]],
      [exposures.publishSetup, 'cancel', [7], IPC.SWARM_SETUP_CANCEL, [7]],
      [exposures.publishSetup, 'dismiss', [7], IPC.SWARM_SETUP_CANCEL, [7, { dismiss: true }]],
      [exposures.publishSetup, 'trackFundingTx', ['0x' + '1'.repeat(64)], IPC.SWARM_SETUP_TRACK_FUNDING_TX, ['0x' + '1'.repeat(64)]],
      [exposures.publishSetup, 'restartNode', [], IPC.SWARM_SETUP_RESTART_NODE, []],
      [exposures.browsingCredit, 'getState', [], IPC.SWARM_CREDIT_GET_STATE, []],
      [exposures.browsingCredit, 'setSwapEnable', [false], IPC.SWARM_CREDIT_SET_SWAP_ENABLE, [false]],
      // A Ledger account by its scheme and index (design 0016, `ledger.add`).
      [exposures.ledger, 'addAccount', ['My Stax', 'live', 3], 'wallet:add-ledger-wallet', ['My Stax', 'live', 3]],
      [exposures.ledger, 'getAccounts', [{ scheme: 'live', start: 0, count: 5 }], 'ledger:get-accounts', [{ scheme: 'live', start: 0, count: 5 }]],
      // The send screen's Cancel while a Ledger waits (LDG-3): no arguments.
      [exposures.wallet, 'cancelSend', [], 'wallet:cancel-send', []],
      [exposures.remoteSigner, 'addAccount', ['My Phone', '0xabc'], 'wallet:add-remote-wallet', ['My Phone', '0xabc']],
      [exposures.remoteSigner, 'checkAccount', [1000001], 'wallet:check-remote-wallet', [1000001]],
      // Quick Setup (0013 PRF-2b): the mnemonic only; main makes the password.
      [exposures.quickUnlock, 'quickSetup', ['m'], 'quick-unlock:quick-setup', ['m']],
    ];

    for (const [target, method, args, channel, expectedArgs] of invokeCases) {
      ipcRenderer.invoke.mockClear();
      await target[method](...args);
      expect(ipcRenderer.invoke).toHaveBeenCalledWith(channel, ...expectedArgs);
    }
    expect(exposures.payments.clear).toBeUndefined();

    const sendCases = [
      // The hash-only notice's report and Cancel (design 0016, Q23; LDG-3's PR 11).
      [exposures.ledger, 'hashOnlyNoticeShown', ['ab'.repeat(16)], 'ledger:hash-only-notice-shown', [{ id: 'ab'.repeat(16) }]],
      [exposures.ledger, 'cancelHashOnlyNotice', ['ab'.repeat(16)], 'ledger:hash-only-notice-cancel', [{ id: 'ab'.repeat(16) }]],
      [exposures.electronAPI, 'setWindowTitle', ['Title'], IPC.WINDOW_SET_TITLE, ['Title']],
      [exposures.electronAPI, 'closeWindow', [], IPC.WINDOW_CLOSE, []],
      [exposures.electronAPI, 'minimizeWindow', [], IPC.WINDOW_MINIMIZE, []],
      [exposures.electronAPI, 'maximizeWindow', [], IPC.WINDOW_MAXIMIZE, []],
      [exposures.electronAPI, 'toggleFullscreen', [], IPC.WINDOW_TOGGLE_FULLSCREEN, []],
      [exposures.electronAPI, 'toggleToolbarsHidden', [], IPC.WINDOW_TOGGLE_TOOLBARS_HIDDEN, []],
      [exposures.electronAPI, 'revealEdgeBar', [], IPC.WINDOW_REVEAL_EDGE_BAR, []],
      [exposures.electronAPI, 'foldEdgeBar', [], IPC.WINDOW_REVEAL_EDGE_BAR, [false]],
      [exposures.electronAPI, 'newWindow', [], IPC.WINDOW_NEW, []],
      [
        exposures.electronAPI,
        'openUrlInNewWindow',
        ['https://example.com'],
        IPC.WINDOW_NEW_WITH_URL,
        ['https://example.com'],
      ],
      [exposures.electronAPI, 'showAbout', [], IPC.APP_SHOW_ABOUT, []],
      [
        exposures.electronAPI,
        'bindAutomationTab',
        [7, 41],
        IPC.AUTOMATION_BIND_TAB,
        [{ rendererTabId: 7, guestWebContentsId: 41 }],
      ],
      [
        exposures.electronAPI,
        'updateTabMenuState',
        [{ canGoBack: true }],
        'menu:update-tab-state',
        [{ canGoBack: true }],
      ],
      [
        exposures.electronAPI,
        'setBookmarkBarToggleEnabled',
        [true],
        'menu:set-bookmark-bar-toggle-enabled',
        [true],
      ],
      [
        exposures.electronAPI,
        'setBookmarkBarChecked',
        [false],
        'menu:set-bookmark-bar-checked',
        [false],
      ],
      [
        exposures.electronAPI,
        'resolveExternalNodeCandidates',
        [{ requestId: 'req-1', choices: { bee: 'managed' } }],
        IPC.PROFILE_EXTERNAL_CANDIDATES_DECISION,
        [{ requestId: 'req-1', choices: { bee: 'managed' } }],
      ],
      [exposures.electronAPI, 'restartAndInstallUpdate', [], 'update:restart-and-install', []],
      [exposures.electronAPI, 'checkForUpdates', [], 'update:check', []],
      [exposures.remoteSigner, 'cancelConnect', [], 'remote-signer:connect-cancel', []],
    ];

    for (const [target, method, args, channel, expectedArgs] of sendCases) {
      ipcRenderer.send.mockClear();
      target[method](...args);
      expect(ipcRenderer.send).toHaveBeenCalledWith(channel, ...expectedArgs);
    }
  });

  test('registers electronAPI, github bridge, and service registry listeners with cleanup', () => {
    const { exposures, ipcRenderer } = loadPreloadModule();

    const listenerCases = [
      [exposures.electronAPI, 'onNewTab', 'tab:new', [], []],
      [exposures.electronAPI, 'onCloseTab', 'tab:close', [], []],
      // The 4th IPC arg is the link disposition (#303); a sender that omits it
      // reaches the callback as an empty object, i.e. a foreground tab.
      [
        exposures.electronAPI,
        'onNewTabWithUrl',
        'tab:new-with-url',
        ['https://example.com', 'named-target'],
        ['https://example.com', 'named-target', {}],
      ],
      [
        exposures.electronAPI,
        'onNewTabWithUrl',
        'tab:new-with-url',
        ['https://example.com', null, { background: true, newWindow: false }],
        ['https://example.com', null, { background: true, newWindow: false }],
      ],
      [exposures.electronAPI, 'onProfileUpdated', IPC.PROFILE_UPDATED, [{ id: 'work', displayName: 'Work' }], [{ id: 'work', displayName: 'Work' }]],
      [exposures.electronAPI, 'onExternalNodeCandidates', IPC.PROFILE_EXTERNAL_CANDIDATES, [{ requestId: 'req-1' }], [{ requestId: 'req-1' }]],
      [exposures.electronAPI, 'onNavigateToUrl', 'navigate-to-url', ['bzz://hash', 42], ['bzz://hash', 42]],
      [
        exposures.electronAPI,
        'onLoadUrl',
        'tab:load-url',
        ['https://load.example'],
        ['https://load.example'],
      ],
      [exposures.electronAPI, 'onToggleDevTools', 'devtools:toggle', [], []],
      [exposures.electronAPI, 'onCloseDevTools', 'devtools:close', [], []],
      [exposures.electronAPI, 'onCloseAllDevTools', 'devtools:close-all', [], []],
      [exposures.electronAPI, 'onFocusAddressBar', 'focus:address-bar', [], []],
      [exposures.electronAPI, 'onCloseMenus', 'menus:close', [], []],
      [exposures.electronAPI, 'onReload', 'page:reload', [], []],
      [exposures.electronAPI, 'onHardReload', 'page:hard-reload', [], []],
      [exposures.electronAPI, 'onNextTab', 'tab:next', [], []],
      [exposures.electronAPI, 'onPrevTab', 'tab:prev', [], []],
      [exposures.electronAPI, 'onSelectTab', 'tab:select', [3], [3]],
      [exposures.electronAPI, 'onSelectTab', 'tab:select', ['last'], ['last']],
      [exposures.electronAPI, 'onMoveTabLeft', 'tab:move-left', [], []],
      [exposures.electronAPI, 'onMoveTabRight', 'tab:move-right', [], []],
      [exposures.electronAPI, 'onReopenClosedTab', 'tab:reopen-closed', [], [undefined]],
      [exposures.electronAPI, 'onReopenClosedTab', 'tab:reopen-closed', [7], [7]],
      [exposures.electronAPI, 'onHistoryBack', 'history:back', [], []],
      [exposures.electronAPI, 'onHistoryForward', 'history:forward', [], []],
      [exposures.electronAPI, 'onOpenFindBar', IPC.FIND_IN_PAGE_OPEN, [], []],
      [exposures.electronAPI, 'onToggleBookmarkBar', IPC.BOOKMARKS_TOGGLE_BAR, [], []],
      [
        exposures.electronAPI,
        'onAgentEvent',
        IPC.AGENT_EVENT,
        [{ type: 'assistant_text_delta', text: 'Hi' }],
        [{ type: 'assistant_text_delta', text: 'Hi' }],
      ],
      [
        exposures.electronAPI,
        'onAgentProviderAuthEvent',
        IPC.AGENT_PROVIDER_AUTH_EVENT,
        [{ type: 'device_code', userCode: 'ABCD-1234' }],
        [{ type: 'device_code', userCode: 'ABCD-1234' }],
      ],
      [
        exposures.electronAPI,
        'onUpdateNotification',
        'show-update-notification',
        [{ version: '1.2.3' }],
        [{ version: '1.2.3' }],
      ],
      [
        exposures.sitePermissions,
        'onPromptRequest',
        IPC.PERMISSIONS_PROMPT_REQUEST,
        [{ id: 1, origin: 'https://example.com', keys: ['camera'], guestId: 7 }],
        [{ id: 1, origin: 'https://example.com', keys: ['camera'], guestId: 7 }],
      ],
      [
        exposures.passkeys,
        'onChooserRequest',
        IPC.PASSKEYS_CHOOSER_REQUEST,
        [{ id: 3, relyingPartyId: 'a.test', accounts: [{ credentialId: 'c' }], guestId: 7 }],
        [{ id: 3, relyingPartyId: 'a.test', accounts: [{ credentialId: 'c' }], guestId: 7 }],
      ],
      [exposures.passkeys, 'onChooserCancel', IPC.PASSKEYS_CHOOSER_CANCEL, [{ id: 3 }], [{ id: 3 }]],
      [
        exposures.sitePermissions,
        'onPromptCancel',
        IPC.PERMISSIONS_PROMPT_CANCEL,
        [{ id: 1 }],
        [{ id: 1 }],
      ],
      [
        exposures.sitePermissions,
        'onOsDenied',
        IPC.PERMISSIONS_OS_DENIED,
        [{ origin: 'https://example.com', permissions: ['camera'] }],
        [{ origin: 'https://example.com', permissions: ['camera'] }],
      ],
      [exposures.electronAPI, 'onUpdateState', 'update:state', [{ status: 'downloading', percent: 42 }], [{ status: 'downloading', percent: 42 }]],
      [exposures.sitePermissions, 'onChanged', IPC.PERMISSIONS_CHANGED, [{}], [{}]],
      [exposures.screenShare, 'onPickerOpen', IPC.SCREEN_SHARE_PICKER_OPEN, [{ id: 5, guestId: 7, origin: 'https://meet.example.com' }], [{ id: 5, guestId: 7, origin: 'https://meet.example.com' }]],
      [exposures.screenShare, 'onPickerClose', IPC.SCREEN_SHARE_PICKER_CLOSE, [{ id: 5 }], [{ id: 5 }]],
      [exposures.screenShare, 'onTabShared', IPC.SCREEN_SHARE_TAB_SHARED, [{ guestId: 7 }], [{ guestId: 7 }]],
      [exposures.screenShare, 'onTabUnshared', IPC.SCREEN_SHARE_TAB_UNSHARED, [{ guestId: 7 }], [{ guestId: 7 }]],
      [exposures.screenShare, 'onBlocked', IPC.SCREEN_SHARE_BLOCKED, [{ origin: 'https://meet.example.com', guestId: 7 }], [{ origin: 'https://meet.example.com', guestId: 7 }]],
      [exposures.githubBridge, 'onProgress', IPC.GITHUB_BRIDGE_PROGRESS, [{ step: 'cloning' }], [{ step: 'cloning' }]],
      [exposures.serviceRegistry, 'onUpdate', IPC.SERVICE_REGISTRY_UPDATE, [{ ant: { mode: 'bundled' } }], [{ ant: { mode: 'bundled' } }]],
      [exposures.publishSetup, 'onState', IPC.SWARM_SETUP_STATE, [{ readiness: { ok: true } }], [{ readiness: { ok: true } }]],
      // The settings and publish-page deep links say which screen to open.
      [exposures.electronAPI, 'onOpenPublishSetup', IPC.SIDEBAR_OPEN_PUBLISH_SETUP, ['storage'], ['storage']],
      // A page's Swarm write main answered needs publishing set up (PRQ-7c).
      [
        exposures.electronAPI,
        'onPublishSetupNeeded',
        IPC.SWARM_PUBLISH_SETUP_NEEDED,
        [{ origin: 'app.eth', reason: 'no-usable-stamps' }],
        [{ origin: 'app.eth', reason: 'no-usable-stamps' }],
      ],
      // Question 4 (design 0015, Messaging): the Nodes panel's line as it
      // changes, and a site's notice, once per site per session.
      [
        exposures.swarmMessages,
        'onRoute',
        IPC.SWARM_MESSAGES_ROUTE,
        [{ panel: 'Live messages are off', settings: 'Live messages are off.' }],
        [{ panel: 'Live messages are off', settings: 'Live messages are off.' }],
      ],
      [
        exposures.swarmMessages,
        'onNotice',
        IPC.SWARM_MESSAGES_NOTICE,
        [{ site: 'app.eth', text: 'Live messages from app.eth are off' }],
        [{ site: 'app.eth', text: 'Live messages from app.eth are off' }],
      ],
    ];

    for (const [target, method, channel, emittedArgs, expectedArgs] of listenerCases) {
      const callback = jest.fn();
      const cleanup = target[method](callback);
      const handler = ipcRenderer.listeners.get(channel)[0];

      ipcRenderer.emit(channel, ...emittedArgs);
      expect(callback).toHaveBeenCalledWith(...expectedArgs);

      cleanup();
      expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, handler);
    }
  });

  test('acknowledges only validated controlled-navigation requests', async () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    const callback = jest.fn(() => true);
    const cleanup = exposures.electronAPI.onAutomationNavigate(callback);
    const handler = ipcRenderer.listeners.get(IPC.AUTOMATION_NAVIGATE)[0];

    ipcRenderer.emit(IPC.AUTOMATION_NAVIGATE, {
      requestId: 'nav_test',
      rendererTabId: 7,
      url: 'https://example.test/',
    });
    await flushMicrotasks();

    expect(callback).toHaveBeenCalledWith({
      rendererTabId: 7,
      url: 'https://example.test/',
    });
    expect(ipcRenderer.send).toHaveBeenCalledWith(IPC.AUTOMATION_NAVIGATE_RESULT, {
      requestId: 'nav_test',
      ok: true,
    });

    callback.mockClear();
    ipcRenderer.emit(IPC.AUTOMATION_NAVIGATE, {
      requestId: '',
      rendererTabId: { value: 7 },
      url: 'https://ignored.test/',
    });
    expect(callback).not.toHaveBeenCalled();

    callback.mockImplementationOnce(() => {
      throw new Error('renderer navigation failed');
    });
    ipcRenderer.emit(IPC.AUTOMATION_NAVIGATE, {
      requestId: 'nav_failed',
      rendererTabId: 7,
      url: 'https://failed.example.test/',
    });
    await flushMicrotasks();
    expect(ipcRenderer.send).toHaveBeenCalledWith(IPC.AUTOMATION_NAVIGATE_RESULT, {
      requestId: 'nav_failed',
      ok: false,
    });

    cleanup();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(IPC.AUTOMATION_NAVIGATE, handler);
  });

  test('routes validated controlled stop requests to the chrome renderer', () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    const callback = jest.fn();
    const cleanup = exposures.electronAPI.onAutomationStopLoading(callback);
    const handler = ipcRenderer.listeners.get(IPC.AUTOMATION_STOP_LOADING)[0];

    ipcRenderer.emit(IPC.AUTOMATION_STOP_LOADING, { rendererTabId: 7 });
    ipcRenderer.emit(IPC.AUTOMATION_STOP_LOADING, { rendererTabId: '7' });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith({ rendererTabId: 7 });
    cleanup();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(IPC.AUTOMATION_STOP_LOADING, handler);
  });

  test('acknowledges validated controlled tab lifecycle requests', async () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    const create = jest.fn(() => 12);
    const close = jest.fn(() => true);
    const focus = jest.fn(() => true);
    const cleanups = [
      exposures.electronAPI.onAutomationCreateTab(create),
      exposures.electronAPI.onAutomationCloseTab(close),
      exposures.electronAPI.onAutomationFocusTab(focus),
    ];

    ipcRenderer.emit(IPC.AUTOMATION_CREATE_TAB, {
      requestId: 'create_test',
      url: 'https://example.test/research',
    });
    ipcRenderer.emit(IPC.AUTOMATION_CLOSE_TAB, {
      requestId: 'close_test',
      rendererTabId: 12,
    });
    ipcRenderer.emit(IPC.AUTOMATION_FOCUS_TAB, {
      requestId: 'focus_test',
      rendererTabId: 7,
    });
    await flushMicrotasks();

    expect(create).toHaveBeenCalledWith({ url: 'https://example.test/research' });
    expect(close).toHaveBeenCalledWith({ rendererTabId: 12 });
    expect(focus).toHaveBeenCalledWith({ rendererTabId: 7 });
    expect(ipcRenderer.send).toHaveBeenCalledWith(IPC.AUTOMATION_CREATE_TAB_RESULT, {
      requestId: 'create_test',
      ok: true,
      rendererTabId: 12,
    });
    expect(ipcRenderer.send).toHaveBeenCalledWith(IPC.AUTOMATION_CLOSE_TAB_RESULT, {
      requestId: 'close_test',
      ok: true,
    });
    expect(ipcRenderer.send).toHaveBeenCalledWith(IPC.AUTOMATION_FOCUS_TAB_RESULT, {
      requestId: 'focus_test',
      ok: true,
    });

    for (const cleanup of cleanups) cleanup();
  });

  test('status update wrappers subscribe, fetch current state immediately, and clean up', async () => {
    const beeStatus = { status: 'running', error: null };
    const ipfsStatus = { status: 'stopped', error: null };
    const myotisStatus = { state: 'off', running: false, available: true };
    const radicleStatus = { status: 'error', error: 'offline' };
    const torStatus = { status: 'stopped', error: null };
    const { exposures, ipcRenderer } = loadPreloadModule({
      invokeResponses: {
        [IPC.ANT_GET_STATUS]: beeStatus,
        [IPC.IPFS_GET_STATUS]: ipfsStatus,
        [IPC.MYOTIS_GET_STATUS]: myotisStatus,
        [IPC.RADICLE_GET_STATUS]: radicleStatus,
        [IPC.TOR_GET_STATUS]: torStatus,
      },
    });

    const statusCases = [
      [
        exposures.ant,
        IPC.ANT_STATUS_UPDATE,
        IPC.ANT_GET_STATUS,
        beeStatus,
        { status: 'starting', error: null },
      ],
      [
        exposures.ipfs,
        IPC.IPFS_STATUS_UPDATE,
        IPC.IPFS_GET_STATUS,
        ipfsStatus,
        { status: 'running', error: null },
      ],
      [
        exposures.myotis,
        IPC.MYOTIS_STATUS_UPDATE,
        IPC.MYOTIS_GET_STATUS,
        myotisStatus,
        { state: 'ready', running: true },
      ],
      [
        exposures.radicle,
        IPC.RADICLE_STATUS_UPDATE,
        IPC.RADICLE_GET_STATUS,
        radicleStatus,
        { status: 'running', error: null },
      ],
      [
        exposures.tor,
        IPC.TOR_STATUS_UPDATE,
        IPC.TOR_GET_STATUS,
        torStatus,
        { status: 'running', error: null },
      ],
    ];

    for (const [
      target,
      updateChannel,
      getStatusChannel,
      initialStatus,
      pushedStatus,
    ] of statusCases) {
      const callback = jest.fn();
      ipcRenderer.invoke.mockClear();
      ipcRenderer.removeListener.mockClear();

      const cleanup = target.onStatusUpdate(callback);
      const handler = ipcRenderer.listeners.get(updateChannel)[0];

      expect(ipcRenderer.invoke).toHaveBeenCalledWith(getStatusChannel);
      await flushMicrotasks();
      expect(callback).toHaveBeenCalledWith(initialStatus);

      ipcRenderer.emit(updateChannel, pushedStatus);
      expect(callback).toHaveBeenLastCalledWith(pushedStatus);

      cleanup();
      expect(ipcRenderer.removeListener).toHaveBeenCalledWith(updateChannel, handler);
    }
  });

  test("Radicle's repair state: subscribed, fetched at once, and cleaned up (plan B13)", async () => {
    const repair = { repairing: true, count: 0, entries: [] };
    const { exposures, ipcRenderer } = loadPreloadModule({
      invokeResponses: { [IPC.RADICLE_GET_REPAIR]: repair },
    });
    const callback = jest.fn();
    const cleanup = exposures.radicle.onRepairUpdate(callback);
    const handler = ipcRenderer.listeners.get(IPC.RADICLE_REPAIR_UPDATE)[0];
    expect(ipcRenderer.invoke).toHaveBeenCalledWith(IPC.RADICLE_GET_REPAIR);
    await flushMicrotasks();
    expect(callback).toHaveBeenCalledWith(repair);
    const pushed = { repairing: false, count: 1, entries: [{ rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5' }] };
    ipcRenderer.emit(IPC.RADICLE_REPAIR_UPDATE, pushed);
    expect(callback).toHaveBeenLastCalledWith(pushed);
    cleanup();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(IPC.RADICLE_REPAIR_UPDATE, handler);
  });

  test('does not expose default gateway URLs when overrides are absent', () => {
    const { exposures } = loadPreloadModule({
      antApiEnv: null,
      beeApiEnv: null,
    });

    expect(exposures.nodeConfig).toEqual({
      antApi: null,
    });
  });

  test('no bridge reaches the channel that answered with a chain\'s RPC pool (#1040)', async () => {
    // A keyed provider's resolved RPC URL carries the user's API key, and the
    // chrome renderer is not trusted with it. Call every exposed function and
    // record each channel it reaches.
    jest.useFakeTimers();
    try {
      const { exposures, ipcRenderer } = loadPreloadModule();
      const seen = new Set();
      const callAll = (value) => {
        if (!value || typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        for (const member of Object.values(value)) {
          if (typeof member !== 'function') {
            callAll(member);
            continue;
          }
          try {
            const result = member(1, {}, jest.fn());
            if (typeof result?.catch === 'function') result.catch(() => {});
            if (typeof result === 'function') result();
          } catch {
            // A bridge that refuses these arguments reached no channel.
          }
        }
      };
      callAll(exposures);
      await flushMicrotasks();

      const reached = new Set(
        [ipcRenderer.invoke, ipcRenderer.send, ipcRenderer.sendSync].flatMap((fn) =>
          fn.mock.calls.map(([channel]) => channel)
        )
      );
      // The walk does call the bridges: the networks reads are among them.
      expect(reached).toContain('networks:get-chains');
      expect(exposures).not.toHaveProperty('rpcManager');
      expect(reached).not.toContain('rpc:get-effective-urls');
      expect([...reached].filter((channel) => String(channel).startsWith('rpc:'))).toEqual([]);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  // freedom-core design 0011: every window.ethereum, window.swarm and
  // window.radicle request is main's. The chrome writes no grant, and has
  // none of the calls its old request route made (PRQ-9).
  test('exposes no grant write and none of the old request route', () => {
    const { exposures } = loadPreloadModule();
    const gone = {
      electronAPI: ['handleAgentWalletRequest'],
      wallet: [
        'dappSendTransaction',
        'signMessage',
        'signTypedData',
        'typedDataView',
        'messageView',
        'requestChain',
        'safeMessageStart',
        'safeMessageComplete',
      ],
      dappPermissions: ['grantPermission', 'updateLastUsed', 'isTransactionAutoApproved'],
      swarmPermissions: ['grantPermission', 'grantMessaging', 'updateLastUsed', 'getAutoApprove'],
      radiclePermissions: ['grantPermission', 'grantSigning', 'updateLastUsed', 'hasSigningGrant', 'getAutoApprove'],
      swarmFeedStore: ['setFeedIdentity', 'hasFeedGrant', 'previewAppScopedIdentity'],
    };
    for (const [bridge, names] of Object.entries(gone)) {
      expect(exposures[bridge]).toBeDefined();
      for (const name of names) expect(exposures[bridge]).not.toHaveProperty(name);
    }
  });

  test('contains an eager Myotis status failure inside the preload bridge', async () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    const callback = jest.fn();
    ipcRenderer.invoke.mockRejectedValueOnce(new Error('window closed'));

    const cleanup = exposures.myotis.onStatusUpdate(callback);
    await flushMicrotasks();

    expect(callback).not.toHaveBeenCalled();
    cleanup();
  });

  // freedom-core design 0011, APS-2: the chrome makes room for the
  // approvals panel only when main put the document's switch on its
  // command line.
  describe('the approvals document\'s switch', () => {
    const { APPROVALS_RENDERER_ARG } = require('./approvals/approvals-document');
    const originalArgv = process.argv;
    afterEach(() => {
      process.argv = originalArgv;
    });

    test('keys on the same renderer argument approvals-document.js names', () => {
      const source = fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8');
      expect(source).toContain(`process.argv.includes('${APPROVALS_RENDERER_ARG}')`);
    });

    test('on with the argument, off without it', () => {
      process.argv = [...originalArgv, APPROVALS_RENDERER_ARG];
      expect(loadPreloadModule().exposures.pagePrompts.approvalsDocument).toBe(true);
      process.argv = originalArgv.filter((arg) => arg !== APPROVALS_RENDERER_ARG);
      expect(loadPreloadModule().exposures.pagePrompts.approvalsDocument).toBe(false);
    });
  });

  // freedom-core design 0016, LDG-3's PR 14: the core drives every Ledger,
  // so the chrome has no switch to read; its Ledger bridge says nothing of
  // a backend, and main's command line names none.
  test('the Ledger bridge names no backend switch', () => {
    const source = fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8');
    expect(source).not.toMatch(/freedom-ledger-core|coreBackend/);
    const { ledger } = loadPreloadModule().exposures;
    expect(Object.keys(ledger).sort()).toEqual(['addAccount', 'cancelHashOnlyNotice', 'getAccounts', 'hashOnlyNoticeShown', 'onHashOnlyNotice']);
  });

  // freedom-core design 0016, SAFE-3: the core runs every Safe, so the
  // chrome has no switch to read, and main's command line names none.
  test('the wallet bridge names no Safe backend switch', () => {
    const source = fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8');
    expect(source).not.toMatch(/freedom-safe-core|safeCoreBackend/);
    expect(loadPreloadModule().exposures.wallet).not.toHaveProperty('safeCoreBackend');
  });

  describe('E2E harness bridge (freedomTest)', () => {
    const { TEST_HARNESS_RENDERER_ARG } = require('./test-mode');
    const originalArgv = process.argv;
    const originalTestMode = process.env.FREEDOM_TEST_MODE;
    const withArg = () => {
      process.argv = [...originalArgv, TEST_HARNESS_RENDERER_ARG];
    };
    afterEach(() => {
      process.argv = originalArgv;
      if (originalTestMode === undefined) delete process.env.FREEDOM_TEST_MODE;
      else process.env.FREEDOM_TEST_MODE = originalTestMode;
    });

    test('keys on the same renderer argument test-mode.js hands the chrome window', () => {
      // preload.js cannot require test-mode.js (sandboxed), so it spells the
      // argument out; this pins the two copies together.
      const source = fs.readFileSync(path.join(__dirname, 'preload.js'), 'utf8');
      expect(source).toContain(`process.argv.includes('${TEST_HARNESS_RENDERER_ARG}')`);
    });

    test('is absent without the renderer argument, whatever FREEDOM_TEST_MODE says', () => {
      // The env var is the main process's input, not the renderer's: a packaged
      // build ignores it on its own (test-mode.js), so the bridge must too.
      for (const value of [undefined, '', '0', 'true', '1']) {
        if (value === undefined) delete process.env.FREEDOM_TEST_MODE;
        else process.env.FREEDOM_TEST_MODE = value;
        const { exposures } = loadPreloadModule();
        expect(exposures).not.toHaveProperty('freedomTest');
      }
    });

    test('in test mode, forwards only its named operations to test:* channels', async () => {
      withArg();
      const { exposures, ipcRenderer } = loadPreloadModule({
        invokeResponses: { 'test:app-facts': { packaged: true } },
      });
      expect(Object.keys(exposures.freedomTest)).toEqual(['invoke']);

      await expect(exposures.freedomTest.invoke('app-facts')).resolves.toEqual({ packaged: true });
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('test:app-facts', undefined);

      const fixture = { url: 'bzz://x/', body: '<p>' };
      await exposures.freedomTest.invoke('set-content-fixture', fixture);
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('test:set-content-fixture', fixture);

      // Not a generic channel: anything else is refused before it reaches IPC,
      // including real test:* handlers the bridge does not list and non-test
      // channels spelled to look like one.
      ipcRenderer.invoke.mockClear();
      for (const op of ['reset-fixtures', 'set-ens-fixture', '../wallet:send-transaction', '']) {
        await expect(exposures.freedomTest.invoke(op)).rejects.toThrow(/Unknown test harness/);
      }
      expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    });
  });

  // Freedom-core design 0012, "The phone panel (PHN-3)": the chrome runs no
  // phone session. Its preload keeps the connect call, its cancel, and the
  // account add and check, and nothing that receives a job, answers one or
  // marks one sent.
  test("the chrome's remoteSigner is the connect call, its cancel and the account calls, and no job channel", () => {
    const { exposures, ipcRenderer } = loadPreloadModule();
    expect(Object.keys(exposures.remoteSigner).sort()).toEqual(['addAccount', 'cancelConnect', 'checkAccount', 'connect']);
    const channels = [
      ...ipcRenderer.on.mock.calls.map(([channel]) => channel),
      ...ipcRenderer.send.mock.calls.map(([channel]) => channel),
      ...ipcRenderer.invoke.mock.calls.map(([channel]) => channel),
    ];
    for (const channel of ['remote-signer:request', 'remote-signer:abort', 'remote-signer:response', 'remote-signer:request-sent']) {
      expect(channels).not.toContain(channel);
    }
    expect(channels.some((channel) => channel.startsWith('phone:'))).toBe(false);
    const source = require('fs').readFileSync(require.resolve('./preload'), 'utf8');
    for (const channel of ['remote-signer:request', 'remote-signer:abort', 'remote-signer:response', "'phone:"]) {
      expect(source).not.toContain(channel);
    }
  });
});

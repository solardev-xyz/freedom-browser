'use strict';

jest.mock('../settings-store', () => ({ loadSettings: jest.fn(() => ({ enableAi: false })), onSettingsChanged: jest.fn(() => jest.fn()) }));
jest.mock('./freedom-agent-service');
jest.mock('./ipc');
jest.mock('./provider-resolver');
jest.mock('./provider-store');
jest.mock('./session-history-store');
jest.mock('./node-operation-store');
jest.mock('./conversation-attachment-store');
jest.mock('./agent-wallet-controller');
jest.mock('../node-status-controller');
jest.mock('../node-request-controller');
jest.mock('../node-lifecycle-controller');
jest.mock('../node-diagnostics-controller');
jest.mock('./swarm-publication-controller');
jest.mock('./swarm-publication-store');
jest.mock('./swarm-postage-readiness');
jest.mock('./pdf-processor');
jest.mock('./managed-workspace-store');
jest.mock('./managed-workspace-controller');
jest.mock('./managed-workspace-source-reader');
jest.mock('./workspace-preview-controller');
jest.mock('./dictation-ipc', () => ({ registerDictationIpc: jest.fn(() => jest.fn()) }));
jest.mock('../domains/service');
jest.mock('../domains/operation-store');

const { FreedomAgentService } = require('./freedom-agent-service');
const { registerFreedomAgentIpc, registerUnavailableAgentIpc } = require('./ipc');
const { AgentProviderResolver } = require('./provider-resolver');
const { AgentProviderStore } = require('./provider-store');
const { AgentSessionHistoryStore } = require('./session-history-store');
const { AgentNodeOperationStore } = require('./node-operation-store');
const { ConversationAttachmentStore } = require('./conversation-attachment-store');
const { AgentWalletController } = require('./agent-wallet-controller');
const { NodeStatusController } = require('../node-status-controller');
const { NodeRequestController } = require('../node-request-controller');
const { NodeLifecycleController } = require('../node-lifecycle-controller');
const { NodeDiagnosticsController } = require('../node-diagnostics-controller');
const { SwarmPublicationController } = require('./swarm-publication-controller');
const { PdfProcessor } = require('./pdf-processor');
const { AgentManagedWorkspaceStore } = require('./managed-workspace-store');
const { ManagedWorkspaceController } = require('./managed-workspace-controller');
const { ManagedWorkspaceSourceReader } = require('./managed-workspace-source-reader');
const { WorkspacePreviewController } = require('./workspace-preview-controller');
const { createFreedomAgentRuntime } = require('./runtime');

describe('Freedom agent runtime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test.each(['history', 'node', 'workspace'])('%s storage failure closes stores and disables only Agent', async (failedStore) => {
    const stores = Object.fromEntries(['history', 'node', 'workspace'].map(name => [name, {
      markStaleRunningAsInterrupted: jest.fn(),
      markStaleInFlightAsUncertain: jest.fn(),
      close: jest.fn(),
    }]));
    const method = failedStore === 'node' ? 'markStaleInFlightAsUncertain' : 'markStaleRunningAsInterrupted';
    stores[failedStore][method].mockImplementation(() => {
      throw Object.assign(new Error('private database details'), { code: 'SQLITE_NOTADB' });
    });
    AgentSessionHistoryStore.mockImplementation(() => stores.history);
    AgentNodeOperationStore.mockImplementation(() => stores.node);
    AgentManagedWorkspaceStore.mockImplementation(() => stores.workspace);
    const unregister = jest.fn();
    registerUnavailableAgentIpc.mockReturnValue(unregister);
    const options = { profile: { userDataDir: '/test-profile' }, ipcMain: {}, isTrustedSender: jest.fn() };
    const runtime = createFreedomAgentRuntime(options);
    expect(runtime.unavailable).toBe(true);
    for (const store of Object.values(stores)) expect(store.close).toHaveBeenCalledTimes(1);
    expect(PdfProcessor).not.toHaveBeenCalled();
    expect(ManagedWorkspaceController).not.toHaveBeenCalled();
    expect(FreedomAgentService).not.toHaveBeenCalled();
    expect(registerFreedomAgentIpc).not.toHaveBeenCalled();
    expect(registerUnavailableAgentIpc).toHaveBeenCalledWith(expect.objectContaining({ ...options, isProviderSettingsSender: expect.any(Function) }));
    await runtime.dispose();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  // freedom-core design 0012, APB-5: the identity core's prompt for a
  // page's request in a tab the agent may hold goes to the agent service,
  // by the guest main attested; the agent's own route for the request
  // itself is gone.
  test("the core's prompt for a page request main attested reaches the agent service for the tab bound to its guest, only while Agent is on", async () => {
    const { loadSettings } = require('../settings-store');
    const service = { handleWalletPrompt: jest.fn(async () => ({ handled: true, decision: { approve: true, walletIndex: 0 } })), dispose: jest.fn() };
    FreedomAgentService.mockImplementation(() => service);
    registerFreedomAgentIpc.mockReturnValue(jest.fn());
    AgentManagedWorkspaceStore.mockImplementation(() => ({
      markStaleRunningAsInterrupted: jest.fn(),
      retryPendingRemovals: jest.fn(async () => 0),
      close: jest.fn(),
    }));
    const automationTabIdForGuest = jest.fn((guestId) => (guestId === 11 ? 'tab_1' : null));
    const runtime = createFreedomAgentRuntime({
      profile: { id: 'work', userDataDir: '/profiles/work' },
      dataDir: '/profiles/work/agent',
      ipcMain: {},
      controller: {
        setWalletController: jest.fn(),
        setWalletTransferController: jest.fn(),
        setNodeController: jest.fn(),
        setNodeRequestController: jest.fn(),
        setNodeLifecycleController: jest.fn(),
        setDiagnosticsController: jest.fn(),
        setPublicationController: jest.fn(),
        setStorageController: jest.fn(),
      },
      subscribeTabLifecycle: jest.fn(() => jest.fn()),
      isTrustedSender: jest.fn(),
      automationTabIdForGuest,
    });
    expect(runtime.handlePageWalletRequest).toBeUndefined();
    const request = { kind: 'eth.connect', method: 'eth_requestAccounts', params: [], chainId: 100, view: { chain: { id: 100 } } };
    const pageRequest = { attested: { key: 'https://app.example', transportKey: 'https://app.example' }, signal: new AbortController().signal };
    loadSettings.mockReturnValue({ enableAi: false });
    expect(await runtime.handlePageWalletPrompt(11, request, pageRequest)).toEqual({ handled: false });
    loadSettings.mockReturnValue({ enableAi: true });
    expect(await runtime.handlePageWalletPrompt(12, request, pageRequest)).toEqual({ handled: false });
    expect(await runtime.handlePageWalletPrompt(11, null, pageRequest)).toEqual({ handled: false });
    // Only a request main attested.
    expect(await runtime.handlePageWalletPrompt(11, request)).toEqual({ handled: false });
    expect(service.handleWalletPrompt).not.toHaveBeenCalled();
    expect(await runtime.handlePageWalletPrompt(11, request, pageRequest)).toEqual({ handled: true, decision: { approve: true, walletIndex: 0 } });
    expect(service.handleWalletPrompt).toHaveBeenCalledWith('tab_1', request, pageRequest);
    loadSettings.mockReturnValue({ enableAi: false });
  });

  test('composes one profile-bound runtime and disposes IPC before the service', async () => {
    const calls = [];
    const providerStore = {};
    const providerResolver = { resolveModel: jest.fn(async () => ({ model: {} })) };
    const historyStore = {
      markStaleRunningAsInterrupted: jest.fn(),
      close: jest.fn(() => calls.push('history')),
    };
    const nodeOperationStore = {
      markStaleInFlightAsUncertain: jest.fn(),
      close: jest.fn(() => calls.push('node-operations')),
    };
    const attachmentStore = {
      resolvePublicationSource: jest.fn(),
      dispose: jest.fn(() => calls.push('attachments')),
    };
    const pdfProcessor = { dispose: jest.fn(() => calls.push('pdf')) };
    const service = { dispose: jest.fn(async () => calls.push('service')) };
    const walletController = {};
    const nodeController = {};
    const nodeRequestController = { dispose: jest.fn(async () => calls.push('node-requests')) };
    const nodeLifecycleController = {};
    const diagnosticsController = {};
    const publicationController = { dispose: jest.fn(() => calls.push('publications')) };
    const workspaceStore = {
      markStaleRunningAsInterrupted: jest.fn(),
      retryPendingRemovals: jest.fn(async () => 0),
      close: jest.fn(() => calls.push('workspaces')),
    };
    let finishWorkspaceShutdown;
    const workspaceShutdown = new Promise((resolve) => { finishWorkspaceShutdown = resolve; });
    const workspaceController = { dispose: jest.fn(async () => {
      calls.push('workspace-controller');
      await workspaceShutdown;
    }) };
    const workspaceSourceReader = {};
    const workspacePreviewController = {
      dispose: jest.fn(() => calls.push('workspace-preview-controller')),
    };
    const unregisterIpc = jest.fn(async () => calls.push('ipc'));
    AgentProviderStore.mockImplementation(() => providerStore);
    AgentProviderResolver.mockImplementation(() => providerResolver);
    AgentSessionHistoryStore.mockImplementation(() => historyStore);
    AgentNodeOperationStore.mockImplementation(() => nodeOperationStore);
    ConversationAttachmentStore.mockImplementation(() => attachmentStore);
    PdfProcessor.mockImplementation(() => pdfProcessor);
    AgentWalletController.mockImplementation(() => walletController);
    NodeStatusController.mockImplementation(() => nodeController);
    NodeRequestController.mockImplementation(() => nodeRequestController);
    NodeLifecycleController.mockImplementation(() => nodeLifecycleController);
    NodeDiagnosticsController.mockImplementation(() => diagnosticsController);
    SwarmPublicationController.mockImplementation(() => publicationController);
    AgentManagedWorkspaceStore.mockImplementation(() => workspaceStore);
    ManagedWorkspaceController.mockImplementation(() => workspaceController);
    ManagedWorkspaceSourceReader.mockImplementation(() => workspaceSourceReader);
    WorkspacePreviewController.mockImplementation(() => workspacePreviewController);
    FreedomAgentService.mockImplementation(() => service);
    registerFreedomAgentIpc.mockReturnValue(unregisterIpc);
    const options = {
      BrowserWindow: jest.fn(),
      ipcMain: {},
      safeStorage: {},
      dialog: {},
      profile: { id: 'work', userDataDir: '/profiles/work' },
      dataDir: '/profiles/work/agent',
      controller: {
        setWalletController: jest.fn(),
        setWalletTransferController: jest.fn(),
        setNodeController: jest.fn(),
        setNodeRequestController: jest.fn(),
        setNodeLifecycleController: jest.fn(),
        setDiagnosticsController: jest.fn(),
        setPublicationController: jest.fn(),
        setStorageController: jest.fn(),
      },
      automationTabIdForRenderer: jest.fn(),
      desktopBindingForAutomationTab: jest.fn(),
      createAutomationPageForHost: jest.fn(),
      subscribeTabLifecycle: jest.fn(() => jest.fn()),
      isTrustedSender: jest.fn(),
      openExternal: jest.fn(),
      getOwnerWindow: jest.fn(),
      walletControllerOptions: { requestTimeoutMs: 250 },
      nodeControllerOptions: { fixture: true },
      nodeRequestControllerOptions: { timeoutMs: 250 },
      nodeLifecycleControllerOptions: { verifyTimeoutMs: 250 },
      nodeDiagnosticsControllerOptions: { logBuffer: {} },
      workspaceRuntimeOptions: { packaged: true, freedomVersion: '0.8.1-dev' },
    };

    const runtime = createFreedomAgentRuntime(options);

    expect(AgentProviderStore).toHaveBeenCalledWith({
      safeStorage: options.safeStorage,
      dataDir: options.dataDir,
      userDataDir: options.profile.userDataDir,
      profileId: options.profile.id,
    });
    expect(AgentProviderResolver).toHaveBeenCalledWith(expect.objectContaining({
      store: providerStore,
      dataDir: options.dataDir,
      assertEnabled: expect.any(Function),
      featureSignal: expect.any(Function),
      fetch: expect.any(Function),
    }));
    expect(AgentSessionHistoryStore).toHaveBeenCalledWith({
      userDataDir: options.profile.userDataDir,
    });
    expect(historyStore.markStaleRunningAsInterrupted).toHaveBeenCalledTimes(1);
    expect(PdfProcessor).toHaveBeenCalledWith({
      BrowserWindow: options.BrowserWindow,
      ipcMain: options.ipcMain,
    });
    expect(ConversationAttachmentStore).toHaveBeenCalledWith({
      userDataDir: options.profile.userDataDir,
      dialog: options.dialog,
      pdfProcessor,
    });
    expect(AgentNodeOperationStore).toHaveBeenCalledWith({
      userDataDir: options.profile.userDataDir,
    });
    expect(nodeOperationStore.markStaleInFlightAsUncertain).toHaveBeenCalledTimes(1);
    expect(AgentManagedWorkspaceStore).toHaveBeenCalledWith({
      userDataDir: options.profile.userDataDir,
    });
    expect(workspaceStore.markStaleRunningAsInterrupted).toHaveBeenCalledTimes(1);
    expect(workspaceStore.retryPendingRemovals).toHaveBeenCalledTimes(1);
    expect(ManagedWorkspaceController).toHaveBeenCalledWith({
      store: workspaceStore,
      runtimeOptions: options.workspaceRuntimeOptions,
      networkPermissionsEnabled: true,
    });
    expect(ManagedWorkspaceSourceReader).toHaveBeenCalledWith({ workspaceController });
    expect(WorkspacePreviewController).toHaveBeenCalledWith({ workspaceController });
    expect(AgentWalletController).toHaveBeenCalledWith(options.walletControllerOptions);
    expect(NodeStatusController).toHaveBeenCalledWith(options.nodeControllerOptions);
    expect(NodeRequestController).toHaveBeenCalledWith({
      ...options.nodeRequestControllerOptions,
      operationStore: nodeOperationStore,
    });
    expect(NodeLifecycleController).toHaveBeenCalledWith({
      nodeStatusController: nodeController,
      ...options.nodeLifecycleControllerOptions,
    });
    expect(NodeDiagnosticsController).toHaveBeenCalledWith({
      nodeStatusController: nodeController,
      ...options.nodeDiagnosticsControllerOptions,
    });
    expect(options.controller.setWalletTransferController).toHaveBeenCalledWith(walletController);
    expect(options.controller.setNodeController).toHaveBeenCalledWith(nodeController);
    expect(options.controller.setNodeRequestController).toHaveBeenCalledWith(nodeRequestController);
    expect(options.controller.setNodeLifecycleController).toHaveBeenCalledWith(
      nodeLifecycleController
    );
    expect(options.controller.setDiagnosticsController).toHaveBeenCalledWith(diagnosticsController);
    expect(SwarmPublicationController).toHaveBeenCalledWith({
      store: expect.any(Object),
      postageReadiness: expect.any(Object),
      attachmentStore,
      workspaceSourceReader,
    });
    expect(options.controller.setPublicationController).toHaveBeenCalledWith(publicationController);
    expect(FreedomAgentService).toHaveBeenCalledWith({
      domainService: expect.any(Object),
      mcpConnections: expect.any(Object),
      controller: options.controller,
      subscribeTabLifecycle: options.subscribeTabLifecycle,
      historyStore,
      nodeOperationStore,
      publicationController,
      cancelAgentDownloads: undefined,
      walletController,
      attachmentStore,
      workspaceController,
      workspacePreviewController,
    });
    expect(registerFreedomAgentIpc).toHaveBeenCalledWith({
      mcpConnections: expect.any(Object),
      ipcMain: options.ipcMain,
      service,
      providerResolver,
      resolveModel: expect.any(Function),
      previewPageTools: expect.any(Function),
      automationTabIdForRenderer: options.automationTabIdForRenderer,
      desktopBindingForAutomationTab: options.desktopBindingForAutomationTab,
      createAutomationPageForHost: options.createAutomationPageForHost,
      isTrustedSender: options.isTrustedSender,
      isEnabled: expect.any(Function),
      isProviderSettingsSender: expect.any(Function),
      isAgentLauncherSender: expect.any(Function),
      onEnabledChanged: expect.any(Function),
      onProviderChanged: expect.any(Function),
      openExternal: options.openExternal,
      attachmentStore,
      getOwnerWindow: options.getOwnerWindow,
      dialog: options.dialog,
    });

    const enabledChanged = jest.fn();
    const { onSettingsChanged } = require('../settings-store');
    registerFreedomAgentIpc.mock.calls[0][0].onEnabledChanged(enabledChanged);
    workspaceController.cancelAllConversations = jest.fn(() => { throw new Error('broken store'); });
    const onChange = onSettingsChanged.mock.calls[0][0];
    expect(() => onChange({ enableAi: false }, { enableAi: true })).not.toThrow();
    expect(enabledChanged).toHaveBeenCalledWith(false);
    expect(enabledChanged.mock.invocationCallOrder[0]).toBeLessThan(workspaceController.cancelAllConversations.mock.invocationCallOrder[0]);

    const resolveModel = registerFreedomAgentIpc.mock.calls[0][0].resolveModel;
    await expect(resolveModel()).resolves.toEqual({ model: {} });
    const shutdown = runtime.dispose();
    await new Promise((resolve) => setImmediate(resolve));
    expect(workspaceController.dispose).toHaveBeenCalledTimes(1);
    expect(historyStore.close).not.toHaveBeenCalled();
    expect(workspaceStore.close).not.toHaveBeenCalled();
    finishWorkspaceShutdown();
    await shutdown;

    expect(options.controller.setWalletController).not.toHaveBeenCalled();

    expect(unregisterIpc).toHaveBeenCalledTimes(1);
    expect(service.dispose).toHaveBeenCalledTimes(1);
    expect(nodeRequestController.dispose).toHaveBeenCalledTimes(1);
    expect(publicationController.dispose).toHaveBeenCalledTimes(1);
    expect(workspacePreviewController.dispose).toHaveBeenCalledTimes(1);
    expect(workspaceController.dispose).toHaveBeenCalledTimes(1);
    expect(attachmentStore.dispose).toHaveBeenCalledTimes(1);
    expect(pdfProcessor.dispose).toHaveBeenCalledTimes(1);
    expect(historyStore.close).toHaveBeenCalledTimes(1);
    expect(nodeOperationStore.close).toHaveBeenCalledTimes(1);
    expect(workspaceStore.close).toHaveBeenCalledTimes(1);
    expect(options.controller.setWalletTransferController).toHaveBeenLastCalledWith(null);
    expect(options.controller.setNodeController).toHaveBeenLastCalledWith(null);
    expect(options.controller.setNodeRequestController).toHaveBeenLastCalledWith(null);
    expect(options.controller.setNodeLifecycleController).toHaveBeenLastCalledWith(null);
    expect(options.controller.setDiagnosticsController).toHaveBeenLastCalledWith(null);
    expect(options.controller.setPublicationController).toHaveBeenLastCalledWith(null);
    expect(calls).toEqual([
      'ipc',
      'service',
      'node-requests',
      'publications',
      'workspace-preview-controller',
      'workspace-controller',
      'attachments',
      'pdf',
      'history',
      'node-operations',
      'workspaces',
    ]);
  });
});

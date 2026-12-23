'use strict';

const { EventEmitter } = require('events');
const IPC = require('../../shared/ipc-channels');
const { AGENT_ERROR_CODES, FreedomAgentError } = require('./freedom-agent-service');
const {
  AGENT_IPC_ERROR_CODES,
  safeProviderError,
  OPENAI_DEVICE_VERIFICATION_URL,
  normalizeSubscriptionAuthEvent,
  registerFreedomAgentIpc,
  registerUnavailableAgentIpc,
} = require('./ipc');

test('Claude configuration conflicts explain the incompatibility without exposing CLI output', () => {
  expect(safeProviderError({ code: 'AGENT_CLAUDE_CONFIGURATION', message: 'private CLI diagnostic' })).toEqual({
    ok: false, error: { code: 'AGENT_CLAUDE_CONFIGURATION',
      message: 'Claude Code’s configuration blocks Freedom’s tool bridge, exposes additional tools or uses API authentication. Check your organization’s Claude policies or use the separate Anthropic API connection.' },
  });
});

function createIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle: jest.fn((channel, handler) => handlers.set(channel, handler)),
    removeHandler: jest.fn((channel) => handlers.delete(channel)),
  };
}

test('unavailable Agent explains storage failure to Settings without granting conversation access', () => {
  const ipcMain = createIpcMain();
  const sender = createSender();
  const dispose = registerUnavailableAgentIpc({ ipcMain, isTrustedSender: () => false, isProviderSettingsSender: event => event.sender === sender });
  expect(ipcMain.handlers.get(IPC.AGENT_PROVIDER_GET_CATALOG)({ sender })).toMatchObject({ error: { code: 'AGENT_STORAGE_UNAVAILABLE' } });
  expect(ipcMain.handlers.get(IPC.AGENT_START)({ sender })).toMatchObject({ error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
  dispose();
});

test('unavailable Agent rejects every request safely while preserving chrome ownership', async () => {
  const ipcMain = createIpcMain();
  const sender = createSender();
  const dispose = registerUnavailableAgentIpc({ ipcMain, isTrustedSender: candidate => candidate === sender });
  const requestChannels = Object.entries(IPC).filter(([name]) => name.startsWith('AGENT_') && !name.endsWith('_EVENT'));
  expect(ipcMain.handlers.size).toBe(requestChannels.length);
  expect(ipcMain.handlers.has(IPC.AGENT_EVENT)).toBe(false);
  expect(ipcMain.handlers.has(IPC.AGENT_PROVIDER_AUTH_EVENT)).toBe(false);
  for (const [channel, handler] of ipcMain.handlers) {
    if (channel === IPC.AGENT_WALLET_REQUEST) expect(await handler({ sender })).toEqual({ handled: false });
    else expect(await handler({ sender })).toMatchObject({
      ok: false, error: { code: 'AGENT_STORAGE_UNAVAILABLE', message: expect.stringContaining('Restart Freedom') },
    });
    expect(await handler({ sender: createSender() })).toMatchObject({
      ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
  }
  dispose();
  expect(ipcMain.handlers.size).toBe(0);
});

function createSender() {
  const sender = new EventEmitter();
  sender.send = jest.fn();
  sender.isDestroyed = jest.fn(() => false);
  sender.id = 41;
  return sender;
}

function createService(options = {}) {
  let listener;
  return {
    start:
      options.start ||
      jest.fn(async () => ({ runId: 'run_test', conversationId: 'conversation_test' })),
    steer:
      options.steer ||
      jest.fn(async (_runId, prompt) => ({
        guidanceId: 'guidance_test',
        text: prompt,
        status: 'queued',
        createdAt: 1_000,
      })),
    pause: options.pause || jest.fn(async () => true),
    resume: options.resume || jest.fn(async () => true),
    stopHelper: jest.fn(async () => true),
    stop: options.stop || jest.fn(async () => true),
    clearConversation: options.clearConversation || jest.fn(async () => true),
    listConversations: options.listConversations || jest.fn(() => []),
    listAgentTabs: options.listAgentTabs || jest.fn(() => []),
    workspaceHistory: options.workspaceHistory || jest.fn(async () => ({ versions: [] })),
    inspectWorkspace: options.inspectWorkspace || jest.fn(async () => ({ entries: [] })),
    stopWorkspaceProcess:
      options.stopWorkspaceProcess || jest.fn(async () => ({ state: 'cancelled' })),
    openWorkspaceProcessPreview:
      options.openWorkspaceProcessPreview || jest.fn(async () => ({ port: 4_173 })),
    claimTab: options.claimTab || jest.fn(async () => false),
    openConversation: options.openConversation || jest.fn(async () => null),
    renameConversation: options.renameConversation || jest.fn(() => null),
    updatePrivacySettings: options.updatePrivacySettings || jest.fn(),
    updateApprovalMode:
      options.updateApprovalMode ||
      jest.fn(async (conversationId, approvalMode) => ({ conversationId, approvalMode })),
    revokeAttachment: options.revokeAttachment || jest.fn(async () => null),
    deleteConversation: options.deleteConversation || jest.fn(async () => false),
    decideApproval: options.decideApproval || jest.fn(async () => true),
    handleWalletRequest: options.handleWalletRequest || jest.fn(async () => ({ handled: false })),
    getState: jest.fn(() => ({
      status: 'running',
      conversationId: 'conversation_test',
      runId: 'run_test',
      tabId: 'tab_bound',
      transcript: [],
      runtimeAvailable: options.runtimeAvailable ?? true,
    })),
    getWorkspaceState:
      options.getWorkspaceState ||
      jest.fn(() => ({ tabIds: ['tab_bound'], activeTabId: 'tab_bound' })),
    subscribe: jest.fn((nextListener) => {
      listener = nextListener;
      return jest.fn();
    }),
    emit: (event) => listener({ conversationId: 'conversation_test', ...event }),
  };
}

function register(overrides = {}) {
  const ipcMain = createIpcMain();
  const service = overrides.service || createService();
  const sender = overrides.sender || createSender();
  const otherSender = createSender();
  const automationTabIdForRenderer = jest.fn((candidate, rendererTabId) =>
    candidate === sender && rendererTabId === 7 ? 'tab_bound' : null
  );
  const createAutomationPageForHost = jest.fn(async () => 'tab_fresh');
  const desktopBindingForAutomationTab = jest.fn((automationTabId) => {
    if (automationTabId === 'tab_bound') {
      return { hostWebContents: sender, rendererTabId: 7 };
    }
    if (automationTabId === 'tab_fresh') {
      return { hostWebContents: sender, rendererTabId: 8 };
    }
    return null;
  });
  const resolveModel = jest.fn(async () => ({
    model: { id: 'model_test' },
    modelRuntime: { kind: 'runtime' },
    thinkingLevel: 'low',
  }));
  const providerResolver = {
    getStatus: jest.fn(() => ({ configured: false, secureStorageAvailable: true })),
    getCatalog: jest.fn(async () => [{ providerId: 'openai', models: [] }]),
    refreshModels: jest.fn(async () => [{ providerId: 'venice', models: [] }]),
    setPreferences: jest.fn(() => ({ configured: true })),
    testConnection: jest.fn(async () => ({ elapsedMs: 100 })),
    configureHosted: jest.fn(async () => ({ configured: true, providerId: 'openai' })),
    configureOllama: jest.fn(() => ({ configured: true, providerId: 'ollama' })),
    loginSubscription: jest.fn(async () => ({
      configured: true,
      providerId: 'openai-codex',
      modelId: 'codex-model',
    })),
    selectModel: jest.fn(async () => ({
      configured: true,
      providerId: 'openai',
      modelId: 'gpt-test',
    })),
    removeProvider: jest.fn(() => ({ configured: false, connections: [] })),
    clear: jest.fn(() => ({ configured: false })),
  };
  const openExternal = jest.fn(async () => {});
  const isTrustedSender = jest.fn((candidate) => candidate === sender);
  const attachmentStore = {
    stageFiles: jest.fn(async () => []),
    pickFiles: jest.fn(async () => []),
    pickFolder: jest.fn(async () => []),
    removeStaged: jest.fn(() => true),
    clearStaged: jest.fn(),
    renderPreview: jest.fn(async () => ({
      sourceKind: 'image',
      width: 64,
      height: 48,
      data: Buffer.from('preview'),
    })),
  };
  const dispose = registerFreedomAgentIpc({
    ipcMain,
    service,
    automationTabIdForRenderer,
    desktopBindingForAutomationTab,
    createAutomationPageForHost,
    resolveModel,
    providerResolver,
    isTrustedSender,
    openExternal,
    attachmentStore,
    getOwnerWindow: jest.fn(() => null),
    ...overrides,
  });
  return {
    ipcMain,
    service,
    sender,
    otherSender,
    automationTabIdForRenderer,
    desktopBindingForAutomationTab,
    createAutomationPageForHost,
    resolveModel,
    providerResolver,
    isTrustedSender,
    openExternal,
    attachmentStore,
    dispose,
  };
}

describe('Freedom agent IPC', () => {
  test('MCP configuration is chrome-only and accepts only explicit connection actions', async () => {
    const mcpConnections = { list: jest.fn(() => []), add: jest.fn(async () => []), remove: jest.fn(async () => []) };
    const ctx = register({ mcpConnections });
    const handler = ctx.ipcMain.handlers.get(IPC.AGENT_MCP_CONNECTIONS);
    expect((await handler({ sender: ctx.otherSender }, { action: 'add', url: 'https://example.com/mcp' })).ok).toBe(false);
    expect(mcpConnections.add).not.toHaveBeenCalled();
    expect(await handler({ sender: ctx.sender }, { action: 'list' })).toEqual({ ok: true, connections: [] });
    expect((await handler({ sender: ctx.sender }, { action: '__proto__' })).ok).toBe(false);
    await handler({ sender: ctx.sender }, { action: 'add', name: 'Notes', url: 'https://example.com/mcp', command: 'malicious', headers: { Authorization: 'private' } });
    expect(mcpConnections.add).toHaveBeenCalledWith({ name: 'Notes', url: 'https://example.com/mcp' });
    await ctx.dispose();
    expect(ctx.ipcMain.handlers.has(IPC.AGENT_MCP_CONNECTIONS)).toBe(false);
  });

  test('project access trusts the native picker, not a caller-provided path', async () => {
    const dialog = { showOpenDialog: jest.fn(async () => ({ canceled: false, filePaths: ['/native/project'] })) };
    const service = createService();
    service.openProject = jest.fn(async () => ({ conversationId: 'conversation_test', status: 'ready' }));
    const ctx = register({ dialog, service });
    const handler = ctx.ipcMain.handlers.get(IPC.AGENT_PROJECT_ACCESS);
    expect((await handler({ sender: ctx.otherSender }, { action: 'open' })).ok).toBe(false);
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect((await handler({ sender: ctx.sender }, { action: 'open', path: '/forged/path' })).ok).toBe(true);
    expect(service.openProject).toHaveBeenCalledWith('/native/project');
    expect((await handler({ sender: ctx.sender }, { action: 'write', conversationId: 'another' })).ok).toBe(false);
    await ctx.dispose();
    expect(ctx.ipcMain.handlers.has(IPC.AGENT_PROJECT_ACCESS)).toBe(false);
  });

  test('cancelled or destroyed-window project selection grants no access', async () => {
    const service = createService(); service.openProject = jest.fn();
    let finish;
    const dialog = { showOpenDialog: jest.fn(() => new Promise((resolve) => { finish = resolve; })) };
    const ctx = register({ dialog, service });
    const handler = ctx.ipcMain.handlers.get(IPC.AGENT_PROJECT_ACCESS);
    const pending = handler({ sender: ctx.sender }, { action: 'open' });
    expect((await handler({ sender: ctx.sender }, { action: 'open' })).ok).toBe(false);
    ctx.sender.isDestroyed.mockReturnValue(true);
    finish({ canceled: false, filePaths: ['/native/project'] });
    expect((await pending).ok).toBe(false);
    expect(service.openProject).not.toHaveBeenCalled();
    await ctx.dispose();
  });
  test.each([
    [IPC.AGENT_PROVIDER_REFRESH_MODELS, 'refreshModels', { providerId: 'venice', apiKey: 'test-key' }],
    [IPC.AGENT_PROVIDER_SET_PREFERENCES, 'setPreferences', { providerId: 'openrouter', privacyPolicy: 'zdr' }],
    [IPC.AGENT_PROVIDER_TEST_CONNECTION, 'testConnection', { providerId: 'meta', modelId: 'muse-spark-1.3' }],
  ])('provider management %s accepts only trusted senders and removes its handler on dispose', async (channel, method, payload) => {
    const ctx = register();
    const handler = ctx.ipcMain.handlers.get(channel);
    expect((await handler({ sender: ctx.otherSender }, payload)).ok).toBe(false);
    expect(ctx.providerResolver[method]).not.toHaveBeenCalled();
    expect((await handler({ sender: ctx.sender }, payload)).ok).toBe(true);
    expect(ctx.providerResolver[method]).toHaveBeenCalledWith(payload);
    ctx.providerResolver[method].mockImplementation(() => { throw Object.assign(new Error('secret raw provider response'), { code: 'AGENT_CATALOG_AUTH_FAILED' }); });
    const error = await handler({ sender: ctx.sender }, payload);
    expect(error).toMatchObject({ ok: false, error: { code: 'AGENT_CATALOG_AUTH_FAILED' } });
    expect(JSON.stringify(error)).not.toContain('secret');
    await ctx.dispose();
    expect(ctx.ipcMain.handlers.has(channel)).toBe(false);
  });
  test('opens only canonical Swarm publication receipts in a browser tab', async () => {
    const ctx = register();
    const openPublication = ctx.ipcMain.handlers.get(IPC.AGENT_PUBLICATION_OPEN);
    const bzzUrl = `bzz://${'a'.repeat(64)}`;

    await expect(openPublication({ sender: ctx.sender }, { bzzUrl })).resolves.toEqual({
      ok: true,
      opened: true,
    });
    expect(ctx.sender.send).toHaveBeenCalledWith('tab:new-with-url', bzzUrl);
    // A private draft link's encrypted reference is 128 hex.
    const draftUrl = `bzz://${'e'.repeat(128)}`;
    await expect(openPublication({ sender: ctx.sender }, { bzzUrl: draftUrl })).resolves.toEqual({ ok: true, opened: true });
    expect(ctx.sender.send).toHaveBeenCalledWith('tab:new-with-url', draftUrl);
    for (const bad of ['file:///Users/private', `bzz://${'e'.repeat(96)}`, `bzz://${'e'.repeat(130)}`]) {
      await expect(
        openPublication({ sender: ctx.sender }, { bzzUrl: bad })
      ).resolves.toMatchObject({ ok: false, error: { code: AGENT_ERROR_CODES.INVALID_ARGUMENT } });
    }
    await expect(openPublication({ sender: ctx.otherSender }, { bzzUrl })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
  });

  test('resolves a renderer tab through its exact chrome sender and keeps models in main', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await expect(
      start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Summarize this page' })
    ).resolves.toEqual({
      ok: true,
      runId: 'run_test',
      conversationId: 'conversation_test',
    });

    expect(ctx.automationTabIdForRenderer).toHaveBeenCalledWith(ctx.sender, 7);
    expect(ctx.resolveModel).toHaveBeenCalledWith();
    expect(ctx.service.start).toHaveBeenCalledWith({
      prompt: 'Summarize this page',
      tabId: 'tab_bound',
      approvalMode: 'every_interaction',
      createWorkspacePage: expect.any(Function),
      model: { id: 'model_test' },
      modelRuntime: { kind: 'runtime' },
      thinkingLevel: 'low',
    });
    const { createWorkspacePage } = ctx.service.start.mock.calls[0][0];
    await expect(createWorkspacePage('https://fresh.example/')).resolves.toBe('tab_fresh');
    expect(ctx.createAutomationPageForHost).toHaveBeenCalledWith(
      ctx.sender,
      'https://fresh.example/'
    );
  });

  test('binds opaque attachment selections to the trusted sender that picked them', async () => {
    const selectionId = `selection_${'a'.repeat(20)}`;
    const ctx = register();
    ctx.attachmentStore.pickFiles.mockResolvedValue([
      { selectionId, kind: 'file', name: 'notes.txt', category: 'text', bytes: 12 },
    ]);

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_PICK_FILES)({ sender: ctx.sender })
    ).resolves.toEqual({
      ok: true,
      selections: [{ selectionId, kind: 'file', name: 'notes.txt', category: 'text', bytes: 12 }],
    });
    expect(ctx.attachmentStore.pickFiles).toHaveBeenCalledWith({
      ownerId: '41',
      ownerWindow: null,
    });

    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      {
        rendererTabId: 7,
        prompt: 'Review my notes',
        attachmentIds: [selectionId],
      }
    );
    expect(ctx.service.start).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentIds: [selectionId],
        attachmentOwnerId: '41',
      })
    );
  });

  test('binds dropped attachments to trusted chrome and refuses another sender', async () => {
    const ctx = register();
    const drop = ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_DROP_FILES);
    const payload = { filePaths: ['/native/notes.txt'] };
    await expect(drop({ sender: {} }, payload)).resolves.toMatchObject({ ok: false });
    expect(ctx.attachmentStore.stageFiles).not.toHaveBeenCalled();
    await expect(drop({ sender: ctx.sender }, payload)).resolves.toEqual({ ok: true, selections: [] });
    expect(ctx.attachmentStore.stageFiles).toHaveBeenCalledWith({ ownerId: '41', ownerWindow: null, ...payload });
  });

  test('revokes only an owned conversation folder through trusted chrome', async () => {
    const conversationId = `conversation_${'a'.repeat(16)}`;
    const folderId = `folder_${'c'.repeat(20)}`;
    const revokeAttachment = jest.fn(async () => ({
      resource: { resourceId: folderId, kind: 'folder', available: false },
      resources: [],
    }));
    const start = jest.fn(async () => ({ runId: 'run_test', conversationId }));
    const ctx = register({ service: createService({ start, revokeAttachment }) });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Review the folder' }
    );

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_REVOKE)(
        { sender: ctx.sender },
        { conversationId, resourceId: folderId }
      )
    ).resolves.toEqual({ ok: true, revoked: true, resources: [] });
    expect(revokeAttachment).toHaveBeenCalledWith(conversationId, folderId);

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_REVOKE)(
        { sender: ctx.otherSender },
        { conversationId, resourceId: folderId }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(revokeAttachment).toHaveBeenCalledTimes(1);
  });

  test('returns a bounded preview only to the browser window owning that conversation', async () => {
    const conversationId = `conversation_${'a'.repeat(16)}`;
    const resourceId = `attachment_${'b'.repeat(20)}`;
    const start = jest.fn(async () => ({ runId: 'run_test', conversationId }));
    const ctx = register({ service: createService({ start }) });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Review the image' }
    );
    const preview = ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_PREVIEW);

    await expect(preview({ sender: ctx.sender }, { conversationId, resourceId })).resolves.toEqual({
      ok: true,
      preview: {
        sourceKind: 'image',
        width: 64,
        height: 48,
        dataUrl: `data:image/png;base64,${Buffer.from('preview').toString('base64')}`,
      },
    });
    await expect(
      preview({ sender: ctx.otherSender }, { conversationId, resourceId })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await expect(
      preview(
        { sender: ctx.sender },
        { conversationId, resourceId: `attachment_${'z'.repeat(20)}` }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(ctx.attachmentStore.renderPreview).toHaveBeenCalledTimes(1);
  });

  test('privacy settings are scoped to trusted conversation owners and initial drafts', async () => {
    const conversationId = `conversation_${'c'.repeat(16)}`;
    const updatePrivacySettings = jest.fn(() => ({ conversationId, privacy: { settings: { requireZeroRetention: false } } }));
    const start = jest.fn(async () => ({ runId: 'run_test', conversationId }));
    const service = createService({ start, updatePrivacySettings });
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, {
      rendererTabId: 7, prompt: 'Review', privacySettings: { requireZeroRetention: false },
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ privacySettings: { requireZeroRetention: false } }));
    const change = ctx.ipcMain.handlers.get(IPC.AGENT_PRIVACY_SETTINGS_SET);
    const payload = { conversationId, settings: { requireZeroRetention: false } };
    await expect(change({ sender: ctx.otherSender }, payload)).resolves.toMatchObject({ ok: false });
    await expect(change({ sender: ctx.sender }, { ...payload, conversationId: 'conversation_other' })).resolves.toMatchObject({ ok: false });
    expect(updatePrivacySettings).not.toHaveBeenCalled();
    await expect(change({ sender: ctx.sender }, payload)).resolves.toMatchObject({ ok: true });
    expect(updatePrivacySettings).toHaveBeenCalledWith(conversationId, payload.settings);
  });

  test('changes approval mode only between turns in the owning conversation', async () => {
    const conversationId = `conversation_${'b'.repeat(16)}`;
    const updateApprovalMode = jest.fn(async (_conversationId, approvalMode) => ({
      conversationId,
      approvalMode,
    }));
    const start = jest.fn(async () => ({ runId: 'run_test', conversationId }));
    const service = createService({ start, updateApprovalMode });
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Review the page' }
    );
    const setMode = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_MODE_SET);

    await expect(
      setMode({ sender: ctx.sender }, { conversationId, approvalMode: 'sensitive_actions' })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_ERROR_CODES.BUSY } });

    service.emit({ type: 'run_finished', runId: 'run_test', conversationId });
    await expect(
      setMode({ sender: ctx.sender }, { conversationId, approvalMode: 'sensitive_actions' })
    ).resolves.toEqual({
      ok: true,
      conversationId,
      approvalMode: 'sensitive_actions',
    });
    expect(updateApprovalMode).toHaveBeenCalledWith(conversationId, 'sensitive_actions');

    await expect(
      setMode({ sender: ctx.otherSender }, { conversationId, approvalMode: 'every_interaction' })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
  });

  test('does not expose attachment pickers or staged selections to untrusted renderers', async () => {
    const ctx = register();
    const selectionId = `selection_${'b'.repeat(20)}`;

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_PICK_FOLDER)({
        sender: ctx.otherSender,
      })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_REMOVE)(
        { sender: ctx.otherSender },
        { selectionId }
      )
    ).toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(ctx.attachmentStore.pickFolder).not.toHaveBeenCalled();
    expect(ctx.attachmentStore.removeStaged).not.toHaveBeenCalled();
  });

  test('forgets pending attachment paths when their chrome renderer closes', async () => {
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_ATTACHMENTS_PICK_FILES)({ sender: ctx.sender });

    ctx.sender.emit('destroyed');

    expect(ctx.attachmentStore.clearStaged).toHaveBeenCalledWith('41');
  });

  test('starts an empty workspace without binding or exposing an existing user tab', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await expect(
      start({ sender: ctx.sender }, { rendererTabId: null, prompt: 'Research five sources' })
    ).resolves.toEqual({
      ok: true,
      runId: 'run_test',
      conversationId: 'conversation_test',
    });

    expect(ctx.automationTabIdForRenderer).not.toHaveBeenCalled();
    expect(ctx.service.start).toHaveBeenCalledWith({
      prompt: 'Research five sources',
      tabId: null,
      approvalMode: 'every_interaction',
      createWorkspacePage: expect.any(Function),
      model: { id: 'model_test' },
      modelRuntime: { kind: 'runtime' },
      thinkingLevel: 'low',
    });
  });

  test('forwards an explicitly selected website interaction approval mode', async () => {
    const ctx = register();

    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      {
        rendererTabId: 7,
        prompt: 'Complete this task',
        approvalMode: 'allow_website_interactions',
      }
    );

    expect(ctx.service.start).toHaveBeenCalledWith(
      expect.objectContaining({ approvalMode: 'allow_website_interactions' })
    );
  });

  test('forwards the subscription connection identity separately from the native model provider', async () => {
    const ctx = register({ resolveModel: async () => ({
      model: { id: 'gpt-6.1-sol', provider: 'openai' }, modelRuntime: {}, connectionProviderId: 'openai-chatgpt',
    }) });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: null, prompt: 'Hello' });
    expect(ctx.service.start).toHaveBeenCalledWith(expect.objectContaining({
      model: { id: 'gpt-6.1-sol', provider: 'openai' }, connectionProviderId: 'openai-chatgpt',
    }));
  });

  test('continues an idle conversation without resolving a new tab or model', async () => {
    const service = createService();
    service.start
      .mockResolvedValueOnce({ runId: 'run_first', conversationId: 'conversation_test' })
      .mockResolvedValueOnce({ runId: 'run_followup', conversationId: 'conversation_test' });
    const ctx = register({ service });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Find the settings' });
    service.emit({
      type: 'run_finished',
      runId: 'run_first',
      sequence: 1,
      status: 'completed',
    });
    await expect(
      start({ sender: ctx.sender }, { rendererTabId: 999, prompt: 'Now turn it on' })
    ).resolves.toEqual({
      ok: true,
      runId: 'run_followup',
      conversationId: 'conversation_test',
    });

    expect(ctx.automationTabIdForRenderer).toHaveBeenCalledTimes(1);
    expect(ctx.resolveModel).toHaveBeenCalledTimes(1);
    expect(service.start).toHaveBeenNthCalledWith(2, {
      prompt: 'Now turn it on',
      approvalMode: 'every_interaction',
    });
  });

  test('clears only an idle conversation owned by the requesting chrome', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const clear = ctx.ipcMain.handlers.get(IPC.AGENT_CLEAR_CONVERSATION);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    await expect(clear({ sender: ctx.sender })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_ERROR_CODES.BUSY },
    });
    ctx.service.emit({
      type: 'run_finished',
      runId: 'run_test',
      sequence: 1,
      status: 'completed',
    });
    await expect(clear({ sender: ctx.otherSender })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(clear({ sender: ctx.sender })).resolves.toEqual({ ok: true, cleared: true });
    expect(ctx.service.clearConversation).toHaveBeenCalledTimes(1);
  });

  test('lists and opens saved sessions without granting browser authority', async () => {
    const sessions = [
      {
        conversationId: 'conversation_saved',
        title: 'Saved task',
        status: 'ready',
        turnCount: 2,
      },
    ];
    const service = createService({
      listConversations: jest.fn(() => sessions),
      getWorkspaceState: jest.fn(() => ({ tabIds: [], activeTabId: null })),
      openConversation: jest.fn(async () => ({
        status: 'ready',
        conversationId: 'conversation_saved',
        title: 'Saved task',
        runtimeAvailable: false,
        transcript: [],
      })),
    });
    service.getState.mockReturnValue({
      status: 'ready',
      conversationId: 'conversation_saved',
      title: 'Saved task',
      runtimeAvailable: false,
      transcript: [],
    });
    const ctx = register({ service });

    expect(ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_LIST)({ sender: ctx.sender })).toEqual({
      ok: true,
      sessions,
    });
    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_OPEN)(
        { sender: ctx.sender },
        { conversationId: 'conversation_saved' }
      )
    ).resolves.toMatchObject({
      ok: true,
      state: {
        conversationId: 'conversation_saved',
        runtimeAvailable: false,
        taskTabs: [],
      },
    });
    expect(service.openConversation).toHaveBeenCalledWith('conversation_saved');
    expect(ctx.automationTabIdForRenderer).not.toHaveBeenCalled();
    expect(ctx.resolveModel).not.toHaveBeenCalled();
    expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_LIST)({ sender: ctx.otherSender })
    ).toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
  });

  test.each([false, true])('a conversation without model identity can start only before it has exchanged messages (history %s)', async hasHistory => {
    const state = { status: 'ready', conversationId: 'conversation_saved', runtimeAvailable: false,
      providerId: '', modelId: '', transcript: hasHistory ? [{ userText: 'Earlier chat' }] : [] };
    const service = createService({ openConversation: jest.fn(async () => state) });
    service.getState.mockReturnValue(state);
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_OPEN)({ sender: ctx.sender }, { conversationId: state.conversationId });
    const response = await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: null, prompt: 'First project task' });
    if (hasHistory) {
      expect(response.ok).toBe(false);
      expect(ctx.resolveModel).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
    } else {
      expect(response.ok).toBe(true);
      expect(ctx.resolveModel).toHaveBeenCalledWith();
      expect(service.start).toHaveBeenCalled();
    }
  });

  test('creates fresh browser authority when continuing a dormant saved session', async () => {
    const service = createService({
      runtimeAvailable: false,
      openConversation: jest.fn(async () => ({
        status: 'ready',
        conversationId: 'conversation_saved',
        runtimeAvailable: false,
        transcript: [],
      })),
    });
    service.start.mockResolvedValue({
      runId: 'run_followup',
      conversationId: 'conversation_saved',
    });
    service.getState.mockReturnValue({
      status: 'ready',
      conversationId: 'conversation_saved',
      runtimeAvailable: false,
      providerId: 'openai',
      modelId: 'saved-model',
      transcript: [],
    });
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_OPEN)(
      { sender: ctx.sender },
      { conversationId: 'conversation_saved' }
    );

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_START)(
        { sender: ctx.sender },
        { rendererTabId: 7, prompt: 'Continue it', approvalMode: 'every_interaction' }
      )
    ).resolves.toEqual({
      ok: true,
      runId: 'run_followup',
      conversationId: 'conversation_saved',
    });
    expect(ctx.automationTabIdForRenderer).toHaveBeenCalledWith(ctx.sender, 7);
    expect(ctx.resolveModel).toHaveBeenCalledWith({ providerId: 'openai', modelId: 'saved-model' });
    expect(service.start).toHaveBeenCalledWith({
      prompt: 'Continue it',
      approvalMode: 'every_interaction',
      tabId: 'tab_bound',
      createWorkspacePage: expect.any(Function),
      model: { id: 'model_test' },
      modelRuntime: { kind: 'runtime' },
      thinkingLevel: 'low',
    });
  });

  test('renames and permanently deletes saved sessions through trusted chrome only', async () => {
    const service = createService({
      renameConversation: jest.fn(() => ({
        conversationId: 'conversation_saved',
        title: 'Renamed task',
      })),
      deleteConversation: jest.fn(async () => true),
    });
    const ctx = register({ service });
    const rename = ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_RENAME);
    const remove = ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_DELETE);

    expect(
      rename(
        { sender: ctx.sender },
        { conversationId: 'conversation_saved', title: 'Renamed task' }
      )
    ).toMatchObject({ ok: true, session: { title: 'Renamed task' } });
    await expect(
      remove({ sender: ctx.sender }, { conversationId: 'conversation_saved' })
    ).resolves.toEqual({ ok: true, deleted: true });
    await expect(
      remove({ sender: ctx.otherSender }, { conversationId: 'conversation_saved' })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(service.deleteConversation).toHaveBeenCalledTimes(1);
  });

  test('projects profile-level Agent custody and claims only an exactly bound trusted tab', async () => {
    const service = createService({
      listAgentTabs: jest
        .fn()
        .mockReturnValueOnce([
          {
            tabId: 'tab_bound',
            provenance: 'agent',
            custody: 'agent',
            conversationId: 'conversation_saved',
          },
        ])
        .mockReturnValue([]),
      claimTab: jest.fn(async () => true),
    });
    const ctx = register({ service });

    expect(ctx.ipcMain.handlers.get(IPC.AGENT_GET_STATE)({ sender: ctx.sender })).toEqual({
      ok: true,
      state: {
        status: 'idle',
        rendererTabId: null,
        taskTabs: [],
        agentTabs: [
          {
            rendererTabId: 7,
            provenance: 'agent',
            custody: 'agent',
            conversationId: 'conversation_saved',
          },
        ],
      },
    });
    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_TAB_CLAIM)({ sender: ctx.sender }, { rendererTabId: 7 })
    ).resolves.toMatchObject({ ok: true, claimed: true, state: { agentTabs: [] } });
    expect(service.claimTab).toHaveBeenCalledWith('tab_bound');
    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_TAB_CLAIM)(
        { sender: ctx.otherSender },
        { rendererTabId: 7 }
      )
    ).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
  });

  test('rejects untrusted chrome before resolving its tab', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await expect(
      start({ sender: ctx.otherSender }, { rendererTabId: 7, prompt: 'Task' })
    ).resolves.toEqual({
      ok: false,
      error: {
        code: AGENT_IPC_ERROR_CODES.NOT_OWNER,
        message: 'The sender is not trusted browser chrome',
      },
    });
    expect(ctx.automationTabIdForRenderer).not.toHaveBeenCalled();
    expect(ctx.resolveModel).not.toHaveBeenCalled();
    expect(ctx.service.start).not.toHaveBeenCalled();
  });

  test('rejects a trusted chrome sender when its tab is not bound', async () => {
    const ctx = register({ automationTabIdForRenderer: jest.fn(() => null) });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await expect(
      start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' })
    ).resolves.toEqual({
      ok: false,
      error: {
        code: AGENT_IPC_ERROR_CODES.TAB_NOT_BOUND,
        message: 'The selected browser tab is not ready for the agent',
      },
    });
    expect(ctx.resolveModel).not.toHaveBeenCalled();
    expect(ctx.service.start).not.toHaveBeenCalled();
  });

  test('buffers immediate service events and sends them only to the owning chrome', async () => {
    const service = createService();
    service.start.mockImplementation(async () => {
      service.emit({ type: 'run_started', runId: 'run_test', sequence: 1 });
      service.emit({ type: 'assistant_text_delta', runId: 'run_test', sequence: 2, text: 'Hi' });
      return { runId: 'run_test', conversationId: 'conversation_test' };
    });
    const ctx = register({ service });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    service.emit({ type: 'run_finished', runId: 'run_test', sequence: 3, status: 'completed' });

    expect(ctx.sender.send.mock.calls).toEqual([
      [
        IPC.AGENT_EVENT,
        {
          type: 'run_started',
          conversationId: 'conversation_test',
          runId: 'run_test',
          sequence: 1,
        },
      ],
      [
        IPC.AGENT_EVENT,
        {
          type: 'assistant_text_delta',
          conversationId: 'conversation_test',
          runId: 'run_test',
          sequence: 2,
          text: 'Hi',
        },
      ],
      [
        IPC.AGENT_EVENT,
        {
          type: 'run_finished',
          conversationId: 'conversation_test',
          runId: 'run_test',
          sequence: 3,
          status: 'completed',
        },
      ],
    ]);
    expect(ctx.otherSender.send).not.toHaveBeenCalled();
  });

  test('forwards a custody repaint hint to the owning chrome whatever conversation it names', async () => {
    const service = createService();
    service.start.mockResolvedValue({ runId: 'run_test', conversationId: 'conversation_test' });
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
    service.emit({ type: 'agent_tabs_changed', conversationId: undefined, sequence: 4 });
    service.emit({ type: 'workspace_changed', conversationId: 'conversation_other', sequence: 5 });
    expect(ctx.sender.send.mock.calls).toEqual([[IPC.AGENT_EVENT, { type: 'agent_tabs_changed', sequence: 4 }]]);
    expect(ctx.otherSender.send).not.toHaveBeenCalled();
  });

  test('allows only the owning sender and exact run ID to stop', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const stop = ctx.ipcMain.handlers.get(IPC.AGENT_STOP);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    await expect(stop({ sender: ctx.otherSender }, { runId: 'run_test' })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(stop({ sender: ctx.sender }, { runId: 'run_stale' })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(stop({ sender: ctx.sender }, { runId: 'run_test' })).resolves.toEqual({
      ok: true,
      stopped: true,
    });
    expect(ctx.service.stop).toHaveBeenCalledTimes(1);
  });

  test('saved report reads require trusted chrome owning the exact conversation', async () => {
    const ctx = register();
    ctx.service.helperReports = jest.fn(() => ({ text: 'Report page', nextOffset: null }));
    const start = await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
    const read = ctx.ipcMain.handlers.get(IPC.AGENT_HELPER_REPORTS);
    const payload = { conversationId: start.conversationId, reportId: 'report_' + 'a'.repeat(64), offset: 0 };
    expect((await read({ sender: ctx.otherSender }, payload)).ok).toBe(false);
    expect((await read({ sender: ctx.sender }, { ...payload, conversationId: 'another' })).ok).toBe(false);
    expect((await read({ sender: ctx.sender }, { ...payload, reportId: '../file' })).ok).toBe(false);
    expect((await read({ sender: ctx.sender }, { ...payload, offset: -1 })).ok).toBe(false);
    expect(ctx.service.helperReports).not.toHaveBeenCalled();
    expect(await read({ sender: ctx.sender }, payload)).toMatchObject({ ok: true, result: { text: 'Report page' } });
    expect(ctx.service.helperReports).toHaveBeenCalledWith(start.conversationId, { action: 'read', reportId: payload.reportId, offset: 0, limit: 16000 });
  });

  test('helper Stop requires the owning window, run and a valid task ID, never falling back to whole-run Stop', async () => {
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
    const stop = ctx.ipcMain.handlers.get(IPC.AGENT_STOP);
    const taskId = 'delegate_' + 'a'.repeat(24);
    for (const payload of [{ runId: 'run_stale', taskId }, { runId: 'run_test', taskId: null }, { runId: 'run_test', taskId: '' }]) {
      expect((await stop({ sender: ctx.sender }, payload)).ok).toBe(false);
    }
    expect((await stop({ sender: ctx.otherSender }, { runId: 'run_test', taskId })).ok).toBe(false);
    expect(ctx.service.stopHelper).not.toHaveBeenCalled();
    expect(await stop({ sender: ctx.sender }, { runId: 'run_test', taskId })).toEqual({ ok: true, stopped: true });
    expect(ctx.service.stopHelper).toHaveBeenCalledWith('run_test', taskId);
    expect(ctx.service.stop).not.toHaveBeenCalled();
  });

  test('routes pause and resume only for the owning sender and exact run', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const pause = ctx.ipcMain.handlers.get(IPC.AGENT_PAUSE);
    const resume = ctx.ipcMain.handlers.get(IPC.AGENT_RESUME);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    await expect(pause({ sender: ctx.otherSender }, { runId: 'run_test' })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(resume({ sender: ctx.sender }, { runId: 'run_stale' })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(pause({ sender: ctx.sender }, { runId: 'run_test' })).resolves.toEqual({
      ok: true,
      paused: true,
    });
    await expect(resume({ sender: ctx.sender }, { runId: 'run_test' })).resolves.toEqual({
      ok: true,
      resumed: true,
    });
    expect(ctx.service.pause).toHaveBeenCalledWith('run_test');
    expect(ctx.service.resume).toHaveBeenCalledWith('run_test', undefined);
  });

  test('routes steering only from the owning chrome and keeps it separate from approvals', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const steer = ctx.ipcMain.handlers.get(IPC.AGENT_STEER);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    await expect(
      steer({ sender: ctx.otherSender }, { runId: 'run_test', prompt: 'Change direction' })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(
      steer({ sender: ctx.sender }, { runId: 'run_test', prompt: 'Change direction' })
    ).resolves.toMatchObject({
      ok: true,
      guidance: { text: 'Change direction', status: 'queued' },
    });
    expect(ctx.service.steer).toHaveBeenCalledWith('run_test', 'Change direction');
    expect(ctx.service.decideApproval).not.toHaveBeenCalled();
  });

  test('returns a safe service error when resume refuses the changed page scope', async () => {
    const service = createService({
      resume: jest.fn(async () => {
        throw new FreedomAgentError(
          AGENT_ERROR_CODES.RESUME_SCOPE_CHANGED,
          "The controlled tab left the task's starting site. Start a new task to continue there."
        );
      }),
    });
    const ctx = register({ service });
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Task' }
    );

    await expect(
      ctx.ipcMain.handlers.get(IPC.AGENT_RESUME)({ sender: ctx.sender }, { runId: 'run_test' })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_ERROR_CODES.RESUME_SCOPE_CHANGED },
    });
  });

  test('routes approval decisions only from the owning chrome and exact run', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const decide = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_DECIDE);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    await expect(
      decide(
        { sender: ctx.otherSender },
        { runId: 'run_test', approvalId: 'approval_test', approved: true }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await expect(
      decide(
        { sender: ctx.sender },
        { runId: 'run_other', approvalId: 'approval_test', approved: true }
      )
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await expect(
      decide(
        { sender: ctx.sender },
        { runId: 'run_test', approvalId: 'approval_test', approved: true }
      )
    ).resolves.toEqual({ ok: true, decided: true });
    expect(ctx.service.decideApproval).toHaveBeenCalledWith('run_test', 'approval_test', true);
  });

  test('routes only trusted, exactly bound wallet requests to the active Agent service', async () => {
    const ctx = register();
    const handleWallet = ctx.ipcMain.handlers.get(IPC.AGENT_WALLET_REQUEST);
    const request = { method: 'eth_requestAccounts', chainId: 100 };

    await expect(
      handleWallet({ sender: ctx.otherSender }, { rendererTabId: 7, request })
    ).resolves.toEqual({ handled: false });
    expect(ctx.service.handleWalletRequest).not.toHaveBeenCalled();

    await expect(
      handleWallet({ sender: ctx.sender }, { rendererTabId: 99, request })
    ).resolves.toEqual({ handled: false });
    expect(ctx.service.handleWalletRequest).not.toHaveBeenCalled();

    await expect(
      handleWallet({ sender: ctx.sender }, { rendererTabId: 7, request })
    ).resolves.toEqual({ handled: false });
    expect(ctx.service.handleWalletRequest).toHaveBeenCalledWith('tab_bound', request);
  });

  test('passes an approved Agent wallet account choice as bounded decision data', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const decide = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_DECIDE);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Connect wallet' });

    await expect(
      decide(
        { sender: ctx.sender },
        {
          runId: 'run_test',
          approvalId: 'approval_wallet',
          approved: true,
          walletIndex: 2,
        }
      )
    ).resolves.toEqual({ ok: true, decided: true });
    expect(ctx.service.decideApproval).toHaveBeenCalledWith('run_test', 'approval_wallet', {
      approved: true,
      walletIndex: 2,
    });
  });

  test('passes only the supported conversation diagnostic grant', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const decide = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_DECIDE);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Diagnose IPFS' });

    await expect(
      decide(
        { sender: ctx.sender },
        {
          runId: 'run_test',
          approvalId: 'approval_diagnostics',
          approved: true,
          diagnosticScope: 'conversation',
        }
      )
    ).resolves.toEqual({ ok: true, decided: true });
    expect(ctx.service.decideApproval).toHaveBeenCalledWith('run_test', 'approval_diagnostics', {
      approved: true,
      diagnosticScope: 'conversation',
    });
  });

  test('passes publication card choices as bounded string lists', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const decide = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_DECIDE);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Publish' });
    await decide({ sender: ctx.sender }, { runId: 'run_test', approvalId: 'approval_publish', approved: true,
      publicationExclusions: ['keys.js'], publicationAcknowledged: ['finding_1'], publicationFix: { paths: ['x'] } });
    expect(ctx.service.decideApproval).toHaveBeenLastCalledWith('run_test', 'approval_publish', {
      approved: true, publicationExclusions: ['keys.js'], publicationAcknowledged: ['finding_1'],
    });
    await decide({ sender: ctx.sender }, { runId: 'run_test', approvalId: 'approval_publish', approved: false,
      publicationFix: { paths: ['app.js'] }, publicationAcknowledged: ['finding_1'] });
    expect(ctx.service.decideApproval).toHaveBeenLastCalledWith('run_test', 'approval_publish', {
      approved: false, publicationFix: { paths: ['app.js'] },
    });
    await decide({ sender: ctx.sender }, { runId: 'run_test', approvalId: 'approval_publish', approved: true,
      publicationExclusions: [{ path: 'x' }] });
    expect(ctx.service.decideApproval).toHaveBeenLastCalledWith('run_test', 'approval_publish', true);
    const wide = Array.from({ length: 200 }, (_, index) => `k${index}.js`);
    await decide({ sender: ctx.sender }, { runId: 'run_test', approvalId: 'approval_publish', approved: true,
      publicationExclusions: wide });
    expect(ctx.service.decideApproval).toHaveBeenLastCalledWith('run_test', 'approval_publish', {
      approved: true, publicationExclusions: wide,
    });
    await decide({ sender: ctx.sender }, { runId: 'run_test', approvalId: 'approval_publish', approved: true,
      publicationExclusions: [...wide, 'one-too-many.js'] });
    expect(ctx.service.decideApproval).toHaveBeenLastCalledWith('run_test', 'approval_publish', true);
  });

  test('passes only the supported conversation workspace-permission grant', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const decide = ctx.ipcMain.handlers.get(IPC.AGENT_APPROVAL_DECIDE);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Run Node' });

    await expect(
      decide(
        { sender: ctx.sender },
        {
          runId: 'run_test',
          approvalId: 'approval_workspace_permission',
          approved: true,
          workspacePermissionScope: 'conversation',
        }
      )
    ).resolves.toEqual({ ok: true, decided: true });
    expect(ctx.service.decideApproval).toHaveBeenCalledWith(
      'run_test',
      'approval_workspace_permission',
      { approved: true, workspacePermissionScope: 'conversation' }
    );
  });

  test('reports the controlled renderer tab only to the owning chrome', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const getState = ctx.ipcMain.handlers.get(IPC.AGENT_GET_STATE);

    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    expect(getState({ sender: ctx.sender })).toEqual({
      ok: true,
      state: {
        status: 'running',
        conversationId: 'conversation_test',
        runId: 'run_test',
        tabId: 'tab_bound',
        transcript: [],
        runtimeAvailable: true,
        rendererTabId: 7,
        taskTabs: [{ rendererTabId: 7, agentActive: true }],
        agentTabs: [],
      },
    });
    expect(getState({ sender: ctx.otherSender })).toEqual({
      ok: true,
      state: { status: 'idle', taskTabs: [], agentTabs: [] },
    });
  });

  test('projects only task tabs bound to the owning chrome', async () => {
    const service = createService({
      getWorkspaceState: jest.fn(() => ({
        tabIds: ['tab_bound', 'tab_foreign', 'tab_missing'],
        activeTabId: 'tab_foreign',
      })),
    });
    const ctx = register({ service });
    ctx.desktopBindingForAutomationTab.mockImplementation((automationTabId) => {
      if (automationTabId === 'tab_bound') {
        return { hostWebContents: ctx.sender, rendererTabId: 7 };
      }
      if (automationTabId === 'tab_foreign') {
        return { hostWebContents: ctx.otherSender, rendererTabId: 44 };
      }
      return null;
    });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const getState = ctx.ipcMain.handlers.get(IPC.AGENT_GET_STATE);

    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    expect(getState({ sender: ctx.sender }).state.taskTabs).toEqual([
      { rendererTabId: 7, agentActive: false },
    ]);
  });

  test('binds version operations to owned chrome and validates restore tokens and identifiers', async () => {
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
    const call = ctx.ipcMain.handlers.get(IPC.AGENT_WORKSPACE_HISTORY);
    const input = { conversationId: 'conversation_test', action: 'list' };
    for (const [sender, payload] of [[ctx.otherSender, input], [ctx.sender, { ...input, conversationId: 'foreign' }],
      [ctx.sender, { ...input, action: 'restore', token: 'bad' }], [ctx.sender, { ...input, action: 'prepare_restore', versionId: '../other' }],
      [ctx.sender, { ...input, action: 'save', label: 'a'.repeat(81) }],
      [ctx.sender, { ...input, action: 'comparison', versionId: 'a'.repeat(40), baseId: '--all' }],
      [ctx.sender, { ...input, offset: -1 }], [ctx.sender, { ...input, cursor: '../HEAD' }],
      [ctx.sender, { ...input, action: 'repair_commit', token: 'bad' }],
      [ctx.sender, { ...input, action: 'prepare_recovery', paths: ['one'] }],
      [ctx.sender, { ...input, action: 'exclude', path: 'customer.csv', reason: 'x'.repeat(161) }]]) {
      await expect(call({ sender }, payload)).resolves.toMatchObject({ ok: false });
    }
    expect(ctx.service.workspaceHistory).not.toHaveBeenCalled();
    await expect(call({ sender: ctx.sender }, input)).resolves.toMatchObject({ ok: true, result: { versions: [] } });
    await call({ sender: ctx.sender }, { ...input, action: 'exclude', path: 'customer.csv', reason: 'Private input' });
    expect(ctx.service.workspaceHistory).toHaveBeenLastCalledWith('conversation_test', expect.objectContaining({ action: 'exclude', path: 'customer.csv', reason: 'Private input' }));
  });

  test('binds workspace inspection to the owning chrome and conversation with bounded input', async () => {
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
    const inspect = ctx.ipcMain.handlers.get(IPC.AGENT_WORKSPACE_INSPECT);
    const input = { conversationId: 'conversation_test', kind: 'tree', path: '.' };
    await expect(inspect({ sender: ctx.otherSender }, input)).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await expect(inspect({ sender: ctx.sender }, { ...input, conversationId: 'other' })).resolves.toMatchObject({ ok: false });
    await expect(inspect({ sender: ctx.sender }, { ...input, path: 'x'.repeat(1025) })).resolves.toMatchObject({ ok: false });
    await expect(inspect({ sender: ctx.sender }, { ...input, kind: 'write' })).resolves.toMatchObject({ ok: false });
    for (const extra of [{ offset: -1 }, { offset: 1048577 }, { scope: 'reset' }, { revision: 'HEAD' }, { query: 'x'.repeat(201) }]) await expect(inspect({ sender: ctx.sender }, { ...input, ...extra })).resolves.toMatchObject({ ok: false });
    expect(ctx.service.inspectWorkspace).not.toHaveBeenCalled();
    await expect(inspect({ sender: ctx.sender }, input)).resolves.toMatchObject({ ok: true, conversationId: 'conversation_test', result: { entries: [] } });
    expect(ctx.service.inspectWorkspace).toHaveBeenCalledWith('conversation_test', { kind: 'tree', path: '.', showGenerated: false });
  });

  test('binds process stop and preview controls to the owning chrome', async () => {
    const processId = 'workspace_process_aaaaaaaaaaaaaaaaaaaaaaaa';
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Task' }
    );
    const stop = ctx.ipcMain.handlers.get(IPC.AGENT_PROCESS_STOP);
    const preview = ctx.ipcMain.handlers.get(IPC.AGENT_PROCESS_PREVIEW_OPEN);

    await expect(stop({ sender: ctx.otherSender }, { processId })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(stop({ sender: ctx.sender }, { processId: 'bad' })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(stop({ sender: ctx.sender }, { processId })).resolves.toMatchObject({
      ok: true,
      result: { state: 'cancelled' },
      state: { conversationId: 'conversation_test' },
    });
    await expect(preview({ sender: ctx.sender }, { processId })).resolves.toMatchObject({
      ok: true,
      result: { port: 4_173 },
    });
    expect(ctx.service.stopWorkspaceProcess).toHaveBeenCalledWith(processId);
    expect(ctx.service.openWorkspaceProcessPreview).toHaveBeenCalledWith(processId);
  });

  test('configures providers only for trusted chrome and never returns a key', async () => {
    const ctx = register();
    const configure = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_CONFIGURE_HOSTED);
    const input = { providerId: 'openai', modelId: 'model', apiKey: 'sk-secret' };

    await expect(configure({ sender: ctx.otherSender }, input)).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    const response = await configure({ sender: ctx.sender }, input);

    expect(ctx.providerResolver.configureHosted).toHaveBeenCalledWith(input);
    expect(response).toEqual({
      ok: true,
      status: { configured: true, providerId: 'openai' },
    });
    expect(JSON.stringify(response)).not.toContain('sk-secret');
  });

  test('awaits Ollama discovery and returns actionable safe errors', async () => {
    const ctx = register();
    const configure = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_CONFIGURE_OLLAMA);
    ctx.providerResolver.configureOllama.mockResolvedValueOnce({ configured: true, providerId: 'ollama', modelId: 'qwen3:8b' });
    await expect(configure({ sender: ctx.sender }, {})).resolves.toEqual({
      ok: true, status: { configured: true, providerId: 'ollama', modelId: 'qwen3:8b' },
    });
    ctx.providerResolver.configureOllama.mockRejectedValueOnce(Object.assign(new Error('raw server details'), { code: 'AGENT_OLLAMA_NO_MODELS' }));
    await expect(configure({ sender: ctx.sender }, {})).resolves.toMatchObject({
      ok: false, error: { code: 'AGENT_OLLAMA_NO_MODELS', message: 'Ollama is running, but no models are installed. Download a model in Ollama, then connect again.' },
    });
  });

  test('selects and removes configured models only through trusted chrome', async () => {
    const ctx = register();
    const select = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_SELECT_MODEL);
    const remove = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_REMOVE);

    await expect(
      select({ sender: ctx.otherSender }, { providerId: 'openai', modelId: 'gpt-test' })
    ).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await expect(
      select({ sender: ctx.sender }, { providerId: 'openai', modelId: 'gpt-test' })
    ).resolves.toMatchObject({ ok: true, status: { modelId: 'gpt-test' } });
    await expect(remove({ sender: ctx.sender }, { providerId: 'openai' })).resolves.toMatchObject({
      ok: true,
      status: { configured: false },
    });

    expect(ctx.providerResolver.selectModel).toHaveBeenCalledWith({
      providerId: 'openai',
      modelId: 'gpt-test',
    });
    expect(ctx.providerResolver.removeProvider).toHaveBeenCalledWith({ providerId: 'openai' });
  });

  test('fails provider trust checks closed without exposing classifier errors', async () => {
    const ctx = register({
      isTrustedSender: jest.fn(() => {
        throw new Error('private-window-internal');
      }),
    });
    const getStatus = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_GET_STATUS);

    await expect(getStatus({ sender: ctx.sender })).resolves.toEqual({
      ok: false,
      error: {
        code: AGENT_IPC_ERROR_CODES.NOT_OWNER,
        message: 'The sender is not trusted browser chrome',
      },
    });
    expect(ctx.providerResolver.getStatus).not.toHaveBeenCalled();
  });

  test('runs subscription login with a fixed device-code flow and normalized events', async () => {
    const ctx = register();
    ctx.providerResolver.loginSubscription.mockImplementation(async (_input, interaction) => {
      await expect(
        interaction.prompt({
          type: 'select',
          options: [
            { id: 'browser', label: 'Browser' },
            { id: 'device_code', label: 'Device code' },
          ],
        })
      ).resolves.toBe('device_code');
      interaction.notify({
        type: 'device_code',
        userCode: 'ABCD-1234',
        verificationUri: OPENAI_DEVICE_VERIFICATION_URL,
        expiresInSeconds: 900,
      });
      interaction.notify({ type: 'progress', message: 'secret provider message' });
      return { configured: true, providerId: 'openai-codex', modelId: 'codex-model' };
    });
    const login = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION);

    await expect(
      login({ sender: ctx.sender }, { providerId: 'openai-codex', modelId: 'codex-model' })
    ).resolves.toEqual({
      ok: true,
      status: { configured: true, providerId: 'openai-codex', modelId: 'codex-model' },
    });

    expect(ctx.sender.send).toHaveBeenCalledWith(IPC.AGENT_PROVIDER_AUTH_EVENT, {
      type: 'device_code',
      providerId: 'openai-codex',
      userCode: 'ABCD-1234',
      verificationUri: OPENAI_DEVICE_VERIFICATION_URL,
    });
    expect(ctx.openExternal).toHaveBeenCalledWith(OPENAI_DEVICE_VERIFICATION_URL);
    expect(JSON.stringify(ctx.sender.send.mock.calls)).not.toContain('secret provider message');
  });

  test('cancels only the owning subscription login', async () => {
    const ctx = register();
    ctx.providerResolver.loginSubscription.mockImplementation(
      (_input, interaction) =>
        new Promise((_resolve, reject) => {
          interaction.signal.addEventListener('abort', () => reject(interaction.signal.reason), {
            once: true,
          });
        })
    );
    const login = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION);
    const cancel = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_CANCEL_LOGIN);
    const pending = login(
      { sender: ctx.sender },
      { providerId: 'openai-codex', modelId: 'codex-model' }
    );
    await Promise.resolve();

    await expect(cancel({ sender: ctx.otherSender })).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
    });
    await expect(cancel({ sender: ctx.sender })).resolves.toEqual({ ok: true, cancelled: true });
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'AGENT_PROVIDER_AUTH_CANCELLED' },
    });
  });

  test('Settings receives app-owned ChatGPT diagnostics but not arbitrary provider exception text', async () => {
    const { loginFailure } = require('./chatgpt-login-errors');
    const ctx = register();
    ctx.providerResolver.loginSubscription.mockRejectedValueOnce(loginFailure('token_http', { httpStatus: 403, providerError: 'invalid_client' }));
    const login = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION);
    const response = await login({ sender: ctx.sender }, { providerId: 'openai-chatgpt' });
    expect(response).toMatchObject({ ok: false, error: { code: 'AGENT_CHATGPT_LOGIN_FAILED' } });
    expect(response.error.message).toContain('OpenAI rejected');
    expect(response.error.message).not.toContain('Platform:');
    expect(response.error.supportDetails).toContain('CHATGPT_TOKEN_HTTP');
    expect(response.error.supportDetails).toContain('OpenAI HTTP status: 403');
    ctx.providerResolver.loginSubscription.mockRejectedValueOnce(loginFailure('cancelled', { providerError: 'access_denied' }));
    const cancelled = await login({ sender: ctx.sender }, { providerId: 'openai-chatgpt' });
    expect(cancelled.error.message).not.toContain('CHATGPT_CANCELLED');
    expect(cancelled.error).not.toHaveProperty('supportDetails');
    ctx.providerResolver.loginSubscription.mockRejectedValueOnce(Object.assign(new Error('private-forged-canary'), {
      code: 'AGENT_CHATGPT_LOGIN_FAILED', diagnostic: { message: 'private-forged-diagnostic-canary' },
    }));
    const untrusted = await login({ sender: ctx.sender }, { providerId: 'openai-chatgpt' });
    expect(untrusted.error.code).toBe(AGENT_IPC_ERROR_CODES.INTERNAL_ERROR);
    expect(JSON.stringify(untrusted)).not.toContain('private-');
  });

  test('a ChatGPT login timeout remains a timeout when Pi returns the abort reason', async () => {
    jest.useFakeTimers();
    const ctx = register();
    try {
      ctx.providerResolver.loginSubscription.mockImplementation((_input, interaction) => new Promise((_resolve, reject) => {
        interaction.signal.addEventListener('abort', () => reject(interaction.signal.reason), { once: true });
      }));
      const pending = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION)(
        { sender: ctx.sender }, { providerId: 'openai-chatgpt' }
      );
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      const response = await pending;
      expect(response).toMatchObject({ ok: false, error: { code: 'AGENT_PROVIDER_AUTH_TIMEOUT' } });
      expect(response.error.supportDetails).toContain('CHATGPT_TIMEOUT');
      expect(response.error.message).not.toContain('cancelled');
    } finally { await ctx.dispose(); jest.useRealTimers(); }
  });

  test('accepts Meta device codes only on its HTTPS authentication origin', () => {
    const event = { type: 'device_code', userCode: 'ABCD-1234', verificationUri: 'https://auth.meta.com/device?user_code=ABCD-1234' };
    expect(normalizeSubscriptionAuthEvent(event, 'meta-subscription')).toEqual({ ...event, providerId: 'meta-subscription' });
    for (const verificationUri of ['https://auth.meta.com.evil.test/device', 'http://auth.meta.com/device', 'https://user@auth.meta.com/device', 'https://auth.meta.com/device#secret']) {
      expect(normalizeSubscriptionAuthEvent({ ...event, verificationUri }, 'meta-subscription')).toBeNull();
    }
  });

  test('rejects spoofed subscription auth events', () => {
    expect(normalizeSubscriptionAuthEvent({ type: 'auth_url', url: 'https://auth.openai.com.evil.test/api/accounts/authorize' }, 'openai-chatgpt')).toBeNull();
    expect(normalizeSubscriptionAuthEvent({ type: 'auth_url', url: 'https://auth.openai.com/other' }, 'openai-chatgpt')).toBeNull();
    expect(
      normalizeSubscriptionAuthEvent({
        type: 'device_code',
        userCode: 'ABCD-1234',
        verificationUri: 'https://evil.example/device',
      })
    ).toBeNull();
    expect(
      normalizeSubscriptionAuthEvent({
        type: 'device_code',
        userCode: '<script>',
        verificationUri: OPENAI_DEVICE_VERIFICATION_URL,
      })
    ).toBeNull();
  });

  test('ChatGPT callback fallback is owner-bound and never exposes the authorization URL', async () => {
    const ctx = register();
    let prompted;
    const ready = new Promise(resolve => { prompted = resolve; });
    ctx.providerResolver.loginSubscription.mockImplementation(async (_input, interaction) => {
      interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/api/accounts/authorize?state=private-state' });
      const result = interaction.prompt({ type: 'manual_code', signal: interaction.signal });
      prompted();
      expect(await result).toBe('http://127.0.0.1:1455/auth/callback?code=test&state=test&client_id=test');
      return { configured: true };
    });
    const login = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION);
    const submit = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_SUBMIT_LOGIN);
    const pending = login({ sender: ctx.sender }, { providerId: 'openai-chatgpt', modelId: 'model' });
    await ready;
    const authEvents = ctx.sender.send.mock.calls.filter(([channel]) => channel === IPC.AGENT_PROVIDER_AUTH_EVENT).map(([, event]) => event);
    expect(JSON.stringify(authEvents)).not.toContain('private-state');
    const requestId = authEvents.find(event => event.type === 'manual_code').requestId;
    const callbackUrl = 'http://127.0.0.1:1455/auth/callback?code=test&state=test&client_id=test';
    await expect(submit({ sender: ctx.sender }, { requestId: 'old-request', callbackUrl })).resolves.toMatchObject({ ok: false });
    await expect(submit({ sender: ctx.sender }, { requestId, callbackUrl: 'https://evil.test/' })).resolves.toMatchObject({ ok: false });
    await expect(submit({ sender: { id: 999 } }, { requestId, callbackUrl })).resolves.toMatchObject({ ok: false });
    await expect(submit({ sender: ctx.sender }, { requestId, callbackUrl })).resolves.toEqual({ ok: true, submitted: true });
    await expect(pending).resolves.toMatchObject({ ok: true });
    await expect(submit({ sender: ctx.sender }, { requestId, callbackUrl })).resolves.toMatchObject({ ok: false });
  });

  test('cancelling ChatGPT rejects its pending manual callback prompt', async () => {
    const ctx = register();
    let prompted;
    const ready = new Promise(resolve => { prompted = resolve; });
    ctx.providerResolver.loginSubscription.mockImplementation(async (_input, interaction) => {
      const result = interaction.prompt({ type: 'manual_code', signal: interaction.signal });
      prompted();
      await result;
    });
    const pending = ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION)(
      { sender: ctx.sender }, { providerId: 'openai-chatgpt', modelId: 'model' });
    await ready;
    await ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_CANCEL_LOGIN)({ sender: ctx.sender });
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'AGENT_PROVIDER_AUTH_CANCELLED' } });
  });

  test('stops the run and clears its conversation when its chrome renderer is destroyed', async () => {
    const ctx = register();
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    await start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });

    ctx.sender.emit('destroyed');
    await new Promise((resolve) => setImmediate(resolve));

    expect(ctx.service.stop).toHaveBeenCalledWith('run_test');
    expect(ctx.service.clearConversation).toHaveBeenCalledTimes(1);
  });

  test('stops a run that finishes starting after its chrome renderer is destroyed', async () => {
    let resolveStart;
    const service = createService({
      start: jest.fn(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          })
      ),
    });
    const ctx = register({ service });
    const pending = ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Task' }
    );
    await Promise.resolve();

    ctx.sender.emit('destroyed');
    resolveStart({ runId: 'run_late', conversationId: 'conversation_test' });
    await pending;
    await new Promise((resolve) => setImmediate(resolve));

    expect(service.stop).toHaveBeenCalledWith('run_late');
    expect(service.clearConversation).toHaveBeenCalledTimes(1);
  });

  test.each(['AGENT_CLAUDE_RECONNECT_REQUIRED', 'AGENT_CLAUDE_CONFIGURATION', 'AGENT_CLAUDE_BRIDGE_TIMEOUT', 'AGENT_CLAUDE_SUBSCRIPTION_REQUIRED', 'AGENT_CLAUDE_VERSION'])(
    'explains Claude connection failures when starting a chat (%s)', async code => {
      const ctx = register({ resolveModel: jest.fn(async () => { throw Object.assign(new Error('private CLI diagnostic'), { code }); }) });
      const response = await ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' });
      expect(response).toEqual(safeProviderError({ code }));
      expect(response.error.code).toBe(code);
      expect(JSON.stringify(response)).not.toContain('private CLI diagnostic');
    }
  );

  test('redacts model resolver and unexpected service failures', async () => {
    const modelFailure = register({
      resolveModel: jest.fn(async () => {
        throw new Error('sk-secret-key');
      }),
    });
    await expect(
      modelFailure.ipcMain.handlers.get(IPC.AGENT_START)(
        { sender: modelFailure.sender },
        { rendererTabId: 7, prompt: 'Task' }
      )
    ).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.MODEL_UNAVAILABLE },
    });

    const serviceFailure = createService({
      start: jest.fn(async () => {
        throw new Error('sk-other-secret');
      }),
    });
    const serviceContext = register({ service: serviceFailure });
    const response = await serviceContext.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: serviceContext.sender },
      { rendererTabId: 7, prompt: 'Task' }
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: AGENT_IPC_ERROR_CODES.INTERNAL_ERROR },
    });
    expect(JSON.stringify(response)).not.toContain('secret');
  });

  test('preserves safe model capability guidance before a run starts, without exposing resolver details', async () => {
    const ctx = register({ resolveModel: jest.fn(async () => {
      throw Object.assign(new Error('private diagnostic fixture'), { code: 'AGENT_OLLAMA_TOOLS_UNSUPPORTED' });
    }) });
    const response = await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' }
    );
    expect(response).toMatchObject({ ok: false, error: { code: 'AGENT_OLLAMA_TOOLS_UNSUPPORTED' } });
    expect(response.error.message).toContain('Choose a compatible model');
    expect(JSON.stringify(response)).not.toContain('private diagnostic');
  });

  test('preserves safe service errors and validates input', async () => {
    const service = createService({
      start: jest.fn(async () => {
        throw new FreedomAgentError(AGENT_ERROR_CODES.BUSY, 'Agent is busy');
      }),
    });
    const ctx = register({ service });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);

    await expect(start({ sender: ctx.sender }, null)).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_ERROR_CODES.INVALID_ARGUMENT },
    });
    await expect(
      start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task', approvalMode: 'unsafe' })
    ).resolves.toMatchObject({
      ok: false,
      error: { code: AGENT_ERROR_CODES.INVALID_ARGUMENT },
    });
    await expect(
      start({ sender: ctx.sender }, { rendererTabId: 7, prompt: 'Task' })
    ).resolves.toEqual({
      ok: false,
      error: { code: AGENT_ERROR_CODES.BUSY, message: 'Agent is busy' },
    });
  });

  test('removes handlers and stops an owned run on disposal', async () => {
    const ctx = register();
    await ctx.ipcMain.handlers.get(IPC.AGENT_START)(
      { sender: ctx.sender },
      { rendererTabId: 7, prompt: 'Task' }
    );

    await ctx.dispose();

    expect(ctx.ipcMain.handlers.size).toBe(0);
    expect(ctx.service.stop).toHaveBeenCalledWith('run_test');
    expect(ctx.service.clearConversation).toHaveBeenCalledTimes(1);
  });
});

test('page-action previews require trusted chrome and a tab bound to that window, without a model', async () => {
  const previewPageTools = jest.fn(async () => ({ url: 'https://example.test/', tools: [{ name: 'search', description: 'Search' }] }));
  const { ipcMain, sender, otherSender, service, resolveModel, dispose } = register({ previewPageTools });
  const handle = ipcMain.handlers.get(IPC.AGENT_PAGE_ACTIONS);
  expect((await handle({ sender: otherSender }, { rendererTabId: 7 })).ok).toBe(false);
  expect((await handle({ sender }, { rendererTabId: 8 })).ok).toBe(false);
  expect((await handle({ sender }, { rendererTabId: '7' })).ok).toBe(false);
  expect(previewPageTools).not.toHaveBeenCalled();
  expect((await handle({ sender }, { rendererTabId: 7 })).tools).toHaveLength(1);
  expect(previewPageTools).toHaveBeenCalledWith('tab_bound');
  expect(resolveModel).not.toHaveBeenCalled();
  expect(service.start).not.toHaveBeenCalled();
  await dispose();
  expect(ipcMain.handlers.has(IPC.AGENT_PAGE_ACTIONS)).toBe(false);
});

test('page-action previews are single-flight and discard a removed binding', async () => {
  let finish;
  const previewPageTools = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
  const { ipcMain, sender, automationTabIdForRenderer } = register({ previewPageTools });
  const handle = ipcMain.handlers.get(IPC.AGENT_PAGE_ACTIONS);
  const pending = handle({ sender }, { rendererTabId: 7 });
  expect((await handle({ sender }, { rendererTabId: 7 })).ok).toBe(false);
  automationTabIdForRenderer.mockReturnValue(null);
  finish({ tools: [] });
  expect((await pending).ok).toBe(false);
  expect(previewPageTools).toHaveBeenCalledTimes(1);
});

describe('launch-time Agent reads and the keyring (#1579)', () => {
  // The start page asks for the setup state as the first window opens, and
  // Settings and the sidebar read the provider status and catalog. On Linux
  // a synchronous safeStorage call is the keyring's first use: with no
  // default keyring it holds the main process for as long as the keyring's
  // password prompt is open, while Ant's keystore asks the same keyring
  // asynchronously. Driven through the real resolver and store, on a
  // profile that already holds encrypted credentials (an upgrade).
  test('the setup state, provider status and catalog never call safeStorage', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { AgentProviderStore } = require('./provider-store');
    const { AgentProviderResolver } = require('./provider-resolver');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-agent-keyring-'));
    try {
      const seed = new AgentProviderStore({ dataDir: directory, userDataDir: directory, profileId: 'keyring-fixture', safeStorage: {
        isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
      } });
      seed.saveHosted({ providerId: 'openai', modelId: 'gpt-test', apiKey: 'fixture-key' });
      await seed.createCredentialStore().modify('openai-codex', async () => ({
        type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 60000,
      }));
      const keyring = Object.fromEntries(['isEncryptionAvailable', 'encryptString', 'decryptString', 'getSelectedStorageBackend']
        .map(name => [name, jest.fn(() => { throw new Error(`safeStorage.${name} at launch`); })]));
      const store = new AgentProviderStore({ dataDir: directory, userDataDir: directory, profileId: 'keyring-fixture', safeStorage: keyring });
      const runtime = { getModels: jest.fn(() => []), getModel: jest.fn(), registerProvider: jest.fn(), hasConfiguredAuth: jest.fn(() => false) };
      const providerResolver = new AgentProviderResolver({
        store, dataDir: directory, loadSdk: async () => ({ ModelRuntime: { create: async () => runtime } }),
        discoverClaudeModels: async () => require('./claude-cli').CLAUDE_MODELS,
        fetch: async () => new Response('{}', { status: 404 }),
      });
      const home = createSender();
      const ctx = register({ providerResolver, isAgentLauncherSender: event => event.sender === home });
      const call = (channel, sender = ctx.sender) => ctx.ipcMain.handlers.get(channel)({ sender });
      expect(await call(IPC.AGENT_SETUP_STATE, home)).toEqual({ ok: true, configured: true, kept: true });
      expect(await call(IPC.AGENT_PROVIDER_GET_STATUS)).toMatchObject({ ok: true, status: { configured: true, providerId: 'openai' } });
      expect(await call(IPC.AGENT_PROVIDER_GET_CATALOG)).toMatchObject({ ok: true });
      for (const method of Object.values(keyring)) expect(method).not.toHaveBeenCalled();
      await ctx.dispose();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
});

describe('profile AI opt-in', () => {
  test('home may open Agent but cannot access providers or start work, and off still blocks opening', async () => {
    const home = createSender();
    const send = jest.fn();
    let enabled = true;
    const ctx = register({ isAgentLauncherSender: event => event.sender === home,
      isEnabled: () => enabled, getOwnerWindow: () => ({ webContents: { send } }) });
    expect(await ctx.ipcMain.handlers.get(IPC.AGENT_OPEN)({ sender: home })).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith('agent:show');
    // Settings' first connect asks for a start page (#864); only a literal
    // true is relayed.
    expect(await ctx.ipcMain.handlers.get(IPC.AGENT_OPEN)({ sender: home }, { freshPage: true })).toEqual({ ok: true });
    expect(send).toHaveBeenLastCalledWith('agent:show', { freshPage: true });
    expect(await ctx.ipcMain.handlers.get(IPC.AGENT_OPEN)({ sender: home }, { freshPage: 'yes' })).toEqual({ ok: true });
    expect(send).toHaveBeenLastCalledWith('agent:show');
    send.mockClear();
    for (const channel of [IPC.AGENT_START, IPC.AGENT_PROVIDER_GET_CATALOG]) {
      expect(await ctx.ipcMain.handlers.get(channel)({ sender: home }, {})).toMatchObject({
        ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER },
      });
    }
    enabled = false;
    expect(await ctx.ipcMain.handlers.get(IPC.AGENT_OPEN)({ sender: home })).toMatchObject({
      ok: false, error: { code: 'AGENT_DISABLED' },
    });
    expect(send).not.toHaveBeenCalled();
    expect(ctx.service.start).not.toHaveBeenCalled();
    await ctx.dispose();
  });
  test('home reads only whether a model is connected, also while AI is off', async () => {
    const home = createSender();
    const stranger = createSender();
    let enabled = false;
    const ctx = register({ isAgentLauncherSender: event => event.sender === home, isEnabled: () => enabled });
    ctx.providerResolver.getStatus.mockReturnValue({
      configured: true, providerId: 'ollama', modelId: 'llama3.2', baseUrl: 'http://127.0.0.1:11434/v1',
    });
    const read = sender => ctx.ipcMain.handlers.get(IPC.AGENT_SETUP_STATE)({ sender });
    expect(await read(home)).toEqual({ ok: true, configured: true, kept: false });
    enabled = true;
    ctx.providerResolver.getStatus.mockReturnValue({ configured: false });
    expect(await read(home)).toEqual({ ok: true, configured: false, kept: false });
    expect(await read(stranger)).toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await ctx.dispose();
    expect(ctx.ipcMain.handlers.has(IPC.AGENT_SETUP_STATE)).toBe(false);
  });
  test('setup state says whether anything is kept while AI is off, without naming it (#854)', async () => {
    const settingsPage = createSender();
    let sessions = [];
    let services = [];
    const mcpConnections = { list: jest.fn(() => services) };
    const ctx = register({
      isEnabled: () => false,
      isProviderSettingsSender: event => event.sender === settingsPage,
      listConversations: jest.fn(() => sessions),
      mcpConnections,
    });
    ctx.service.listConversations = jest.fn(() => sessions);
    const read = () => ctx.ipcMain.handlers.get(IPC.AGENT_SETUP_STATE)({ sender: settingsPage });
    ctx.providerResolver.getStatus.mockReturnValue({ configured: false, connections: [] });
    expect(await read()).toEqual({ ok: true, configured: false, kept: false });
    // A saved chat (a project is a saved chat too).
    sessions = [{ conversationId: 'c1', title: 'Notes' }];
    expect(await read()).toEqual({ ok: true, configured: false, kept: true });
    sessions = [];
    // A model connection, even one that is not the selected model.
    ctx.providerResolver.getStatus.mockReturnValue({ configured: false, connections: [{ providerId: 'ollama' }] });
    expect(await read()).toEqual({ ok: true, configured: false, kept: true });
    ctx.providerResolver.getStatus.mockReturnValue({ configured: false, connections: [] });
    // A connected service.
    services = [{ id: 'a', name: 'Notes', url: 'https://example.com/mcp' }];
    expect(await read()).toEqual({ ok: true, configured: false, kept: true });
    // A store that cannot be read counts as nothing kept, not as an error.
    mcpConnections.list.mockImplementation(() => { throw new Error('keyring'); });
    expect(await read()).toEqual({ ok: true, configured: false, kept: false });
    await ctx.dispose();
  });
  test('off blocks model/auth/discovery/work without erasing stored connection status', async () => {
    const ctx = register({ isEnabled: () => false });
    for (const channel of [IPC.AGENT_START, IPC.AGENT_STEER, IPC.AGENT_RESUME,
      IPC.AGENT_PROVIDER_GET_CATALOG, IPC.AGENT_PROVIDER_LOGIN_SUBSCRIPTION,
      IPC.AGENT_PROVIDER_CONFIGURE_HOSTED, IPC.AGENT_PROVIDER_CONFIGURE_OLLAMA,
      IPC.AGENT_PROVIDER_TEST_CONNECTION, IPC.AGENT_PROVIDER_REFRESH_MODELS,
      IPC.AGENT_PAGE_ACTIONS, IPC.AGENT_ATTACHMENTS_PICK_FILES, IPC.AGENT_APPROVAL_DECIDE]) {
      expect(await ctx.ipcMain.handlers.get(channel)({ sender: ctx.sender }, {})).toMatchObject({
        ok: false, error: { code: 'AGENT_DISABLED' },
      });
    }
    await expect(ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_GET_STATUS)({ sender: ctx.sender })).resolves.toMatchObject({ ok: true });
    expect(ctx.providerResolver.getCatalog).not.toHaveBeenCalled();
    expect(ctx.providerResolver.loginSubscription).not.toHaveBeenCalled();
    expect(ctx.resolveModel).not.toHaveBeenCalled();
    expect(ctx.service.start).not.toHaveBeenCalled();
    await ctx.dispose();
  });

  test('Settings gets provider authority without receiving conversation or MCP authority', async () => {
    const settings = createSender();
    const ctx = register({ isProviderSettingsSender: event => event.sender === settings });
    await expect(ctx.ipcMain.handlers.get(IPC.AGENT_PROVIDER_GET_CATALOG)({ sender: settings })).resolves.toMatchObject({ ok: true });
    await expect(ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: settings }, { prompt: 'Do work' })).resolves.toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    expect(await ctx.ipcMain.handlers.get(IPC.AGENT_MCP_CONNECTIONS)({ sender: settings }, { action: 'list' })).toMatchObject({ ok: false, error: { code: AGENT_IPC_ERROR_CODES.NOT_OWNER } });
    await ctx.dispose();
  });

  test('a stale restored-chat start releases its starting state without discarding the chat', async () => {
    let notify;
    let enabled = true;
    let finish;
    const state = { status: 'ready', conversationId: 'conversation_saved', runtimeAvailable: false,
      providerId: 'openai', modelId: 'saved-model', transcript: [] };
    const service = createService({ openConversation: jest.fn(async () => state) });
    service.getState.mockReturnValue(state);
    const model = { model: { id: 'saved-model' }, modelRuntime: {} };
    const resolveModel = jest.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(model);
    const ctx = register({ service, resolveModel, isEnabled: () => enabled,
      onEnabledChanged: listener => { notify = listener; return jest.fn(); } });
    await ctx.ipcMain.handlers.get(IPC.AGENT_HISTORY_OPEN)({ sender: ctx.sender }, { conversationId: state.conversationId });
    const start = ctx.ipcMain.handlers.get(IPC.AGENT_START);
    const pending = start({ sender: ctx.sender }, { rendererTabId: null, prompt: 'Continue chat' });
    enabled = false; notify(false);
    enabled = true; notify(true);
    finish(model);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'AGENT_DISABLED' } });
    expect(service.clearConversation).not.toHaveBeenCalled();
    expect(await start({ sender: ctx.sender }, { rendererTabId: null, prompt: 'Try again' })).toMatchObject({ ok: true });
    await ctx.dispose();
  });

  test('disable then re-enable cannot restart a start request still resolving its model', async () => {
    let notify;
    let enabled = true;
    let resolveModel;
    const ctx = register({
      isEnabled: () => enabled,
      onEnabledChanged: listener => { notify = listener; return jest.fn(); },
      resolveModel: () => new Promise(resolve => { resolveModel = resolve; }),
    });
    const pending = ctx.ipcMain.handlers.get(IPC.AGENT_START)({ sender: ctx.sender }, { rendererTabId: null, prompt: 'Wait for model', approvalMode: 'sensitive_actions' });
    enabled = false;
    notify(false);
    expect(ctx.service.stop).toHaveBeenCalledWith(undefined, { preserveServers: true });
    enabled = true;
    notify(true);
    resolveModel({ model: { id: 'fixture' }, modelRuntime: {} });
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: 'AGENT_DISABLED' } });
    expect(ctx.service.start).not.toHaveBeenCalled();
    await ctx.dispose();
  });
});

test('AI-off never forwards a held tab to the human wallet flow or an active Agent task', async () => {
  const ctx = register({ isEnabled: () => false, isAgentHeldTab: tabId => tabId === 'tab_bound' });
  const handle = ctx.ipcMain.handlers.get(IPC.AGENT_WALLET_REQUEST);
  expect(handle({ sender: ctx.sender }, { rendererTabId: 7, request: { method: 'personal_sign' } }))
    .toMatchObject({ handled: true, error: { code: 4001, message: expect.stringContaining('Take control') } });
  expect(handle({ sender: ctx.sender }, { rendererTabId: 7, request: { method: 'personal_sign' } }).error.message).not.toMatch(/continue/i);
  expect(handle({ sender: ctx.otherSender }, { rendererTabId: 7, request: { method: 'personal_sign' } })).toEqual({ handled: false });
  expect(handle({ sender: ctx.sender }, { rendererTabId: 99, request: { method: 'personal_sign' } })).toEqual({ handled: false });
  expect(ctx.service.handleWalletRequest).not.toHaveBeenCalled();
});

test('unavailable Agent storage preserves custody for held tabs without affecting ordinary user tabs', async () => {
  const sender = createSender();
  const ipcMain = createIpcMain();
  const dispose = registerUnavailableAgentIpc({ ipcMain, isTrustedSender: value => value === sender,
    automationTabIdForRenderer: (value, id) => value === sender && id === 7 ? 'held' : 'human',
    isAgentHeldTab: tabId => tabId === 'held' });
  const handle = ipcMain.handlers.get(IPC.AGENT_WALLET_REQUEST);
  expect(handle({ sender }, { rendererTabId: 7, request: { method: 'eth_requestAccounts' } })).toMatchObject({ handled: true, error: { code: 4001 } });
  expect(handle({ sender }, { rendererTabId: 8, request: { method: 'eth_requestAccounts' } })).toEqual({ handled: false });
  dispose();
});

test('the main custody binding refuses a stale service fallback after a runtime replacement', async () => {
  const ctx = register({ isAgentHeldTab: tabId => tabId === 'tab_bound' });
  const response = await ctx.ipcMain.handlers.get(IPC.AGENT_WALLET_REQUEST)({ sender: ctx.sender },
    { rendererTabId: 7, request: { method: 'eth_requestAccounts' } });
  expect(response).toMatchObject({ handled: true, error: { code: 4001 } });
  expect(ctx.service.handleWalletRequest).toHaveBeenCalledWith('tab_bound', expect.any(Object));
});

const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Note: Preload scripts run in a sandboxed context where relative requires
// can fail. Using hardcoded strings here for reliability.
// Keep these in sync with src/shared/ipc-channels.js

// Internal pages list — canonical source is src/shared/internal-pages.json,
// served by the main process via sync IPC so preloads don't need require().
const internalPages = ipcRenderer.sendSync('internal:get-pages');

// Environment variable override for the Swarm HTTP API (advanced/dev only).
// BEE_API remains a legacy alias because the endpoint is Bee-compatible.
const defaultAntApi = process.env.ANT_API || process.env.BEE_API || null;

contextBridge.exposeInMainWorld('nodeConfig', {
  antApi: defaultAntApi,
});

contextBridge.exposeInMainWorld('internalPages', internalPages);

contextBridge.exposeInMainWorld('electronAPI', {
  // Hold a DNS name for a tab's next commit on `ipns://<key>`, which main
  // checks against its own resolution (freedom-core design 0011, "Names
  // over IPNS"). A send, so it reaches main before the load that follows it.
  bindPageName: (guest, name, key) => ipcRenderer.send('page:bind-name', { guest, name, key }),
  setBzzBase: (webContentsId, baseUrl) =>
    ipcRenderer.invoke('bzz:set-base', { webContentsId, baseUrl }),
  clearBzzBase: (webContentsId) => ipcRenderer.invoke('bzz:clear-base', { webContentsId }),
  startSwarmProbe: (hash, path) => ipcRenderer.invoke('bzz:start-probe', { hash, path }),
  awaitSwarmProbe: (id) => ipcRenderer.invoke('bzz:await-probe', { id }),
  cancelSwarmProbe: (id) => ipcRenderer.invoke('bzz:cancel-probe', { id }),
  setWindowTitle: (title) => ipcRenderer.send('window:set-title', title),
  closeWindow: () => ipcRenderer.send('window:close'),
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  maximizeWindow: () => ipcRenderer.send('window:maximize'),
  toggleFullscreen: () => ipcRenderer.send('window:toggle-fullscreen'),
  onFullscreenChanged: (callback) => {
    const handler = (_event, isFullScreen) => callback(isFullScreen === true);
    ipcRenderer.on('window:fullscreen-changed', handler);
    return () => ipcRenderer.removeListener('window:fullscreen-changed', handler);
  },
  toggleToolbarsHidden: () => ipcRenderer.send('window:toggle-toolbars-hidden'),
  onToolbarsHiddenChanged: (callback) => {
    const handler = (_event, isToolbarsHidden, nativeDrag) =>
      callback(isToolbarsHidden === true, nativeDrag === true);
    ipcRenderer.on('window:toolbars-hidden-changed', handler);
    return () => ipcRenderer.removeListener('window:toolbars-hidden-changed', handler);
  },
  revealEdgeBar: () => ipcRenderer.send('window:reveal-edge-bar'),
  foldEdgeBar: () => ipcRenderer.send('window:reveal-edge-bar', false),
  dragEdgeBar: (phase) => ipcRenderer.send('window:edge-bar-drag', phase),
  onEdgeBarChanged: (callback) => {
    const handler = (_event, revealed) => callback(revealed === true);
    ipcRenderer.on('window:edge-bar-changed', handler);
    return () => ipcRenderer.removeListener('window:edge-bar-changed', handler);
  },
  newWindow: () => ipcRenderer.send('window:new'),
  newPrivateWindow: () => ipcRenderer.send('window:new-private'),
  newTorWindow: () => ipcRenderer.send('window:new-tor'),
  openUrlInNewWindow: (url) => ipcRenderer.send('window:new-with-url', url),
  showAbout: () => ipcRenderer.send('app:show-about'),
  getPlatform: () => ipcRenderer.invoke('window:get-platform'),
  // { twoFinger } — whether a two-finger swipe past a page's edge navigates
  // (#980), in the tab with that webContents id (#1531).
  getSwipeNavigation: (webContentsId) =>
    ipcRenderer.invoke('window:get-swipe-navigation', webContentsId),
  awaitSwipeScrollEnd: (webContentsId) =>
    ipcRenderer.invoke('window:await-swipe-scroll-end', webContentsId),
  // Synchronous copy of process.platform for renderer/platform-init.js, which
  // must tag <html> before first paint (getPlatform() resolves too late for
  // layout that differs per OS, e.g. the macOS traffic-light spacer).
  platform: process.platform,
  getWindowButtonLayout: () => ipcRenderer.invoke('window:get-button-layout'),
  getActiveProfile: () => ipcRenderer.invoke('profile:get-active'),
  listProfiles: () => ipcRenderer.invoke('profile:list'),
  createProfile: (input) => ipcRenderer.invoke('profile:create', input),
  openProfile: (id) => ipcRenderer.invoke('profile:open', { id }),
  resolveExternalNodeCandidates: (payload) =>
    ipcRenderer.send('profile:external-candidates-decision', payload),
  onExternalNodeCandidates: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('profile:external-candidates', handler);
    return () => ipcRenderer.removeListener('profile:external-candidates', handler);
  },
  onProfileUpdated: (callback) => {
    const handler = (_event, profile) => callback(profile);
    ipcRenderer.on('profile:updated', handler);
    return () => ipcRenderer.removeListener('profile:updated', handler);
  },
  onShowCreateProfileModal: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('profile:show-create-modal', handler);
    return () => ipcRenderer.removeListener('profile:show-create-modal', handler);
  },
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  getBookmarks: () => ipcRenderer.invoke('bookmarks:get'),
  addBookmark: (bookmark) => ipcRenderer.invoke('bookmarks:add', bookmark),
  updateBookmark: (originalTarget, bookmark) =>
    ipcRenderer.invoke('bookmarks:update', { originalTarget, bookmark }),
  removeBookmark: (target) => ipcRenderer.invoke('bookmarks:remove', target),
  // New bar order after a drag, as the full list of targets (#307).
  reorderBookmarks: (targets) => ipcRenderer.invoke('bookmarks:reorder', targets),
  resolveEns: (name) => ipcRenderer.invoke('ens:resolve', { name }),
  resolveEnsAddress: (name, chainId = 1) => ipcRenderer.invoke('ens:resolve-address', { name, chainId }),
  resolveEnsReverse: (address, chainId = 1) => ipcRenderer.invoke('ens:resolve-reverse', { address, chainId }),
  invalidateEnsContent: (name) => ipcRenderer.invoke('ens:invalidate-content', { name }),
  getGatewayOffer: (url) => ipcRenderer.invoke('gateway:offer', { url }),
  getOnchainAppProvenance: (webContentsId, url) =>
    ipcRenderer.invoke('onchain-app:get-provenance', { webContentsId, url }),
  getDwebContentTrust: (webContentsId, url) =>
    ipcRenderer.invoke('dweb:get-content-trust', { webContentsId, url }),
  resolveTezosDomain: (name) => ipcRenderer.invoke('tezos-domains:resolve', { name }),
  invalidateTezosDomain: (name) => ipcRenderer.invoke('tezos-domains:invalidate', { name }),
  // History
  getHistory: (options) => ipcRenderer.invoke('history:get', options),
  // Address-bar suggestion candidates for what the user typed (#503).
  autocompleteHistory: (query) => ipcRenderer.invoke('history:autocomplete', { query }),
  addHistory: (entry) => ipcRenderer.invoke('history:add', entry),
  removeHistory: (id) => ipcRenderer.invoke('history:remove', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  // Downloads (shelf in the chrome renderer)
  getDownloads: (options) => ipcRenderer.invoke('downloads:get', options),
  pauseDownload: (id) => ipcRenderer.invoke('downloads:pause', id),
  resumeDownload: (id) => ipcRenderer.invoke('downloads:resume', id),
  cancelDownload: (id) => ipcRenderer.invoke('downloads:cancel', id),
  openDownloadedFile: (id) => ipcRenderer.invoke('downloads:open-file', id),
  showDownloadInFolder: (id) => ipcRenderer.invoke('downloads:show-in-folder', id),
  openAgentArtifact: (artifactId) => ipcRenderer.invoke('downloads:open-artifact', artifactId),
  showAgentArtifactInFolder: (artifactId) =>
    ipcRenderer.invoke('downloads:show-artifact-in-folder', artifactId),
  // Main sends this to the download's owning window only; drives the shelf.
  onDownloadUpdated: (callback) => {
    const handler = (_event, download) => callback(download);
    ipcRenderer.on('downloads:updated', handler);
    return () => ipcRenderer.removeListener('downloads:updated', handler);
  },
  // x402 payments. All tab-scoped calls take webContentsId explicitly —
  // the sidebar is the host webContents, not the paying webview.
  x402GetDetails: (args) => ipcRenderer.invoke('x402:get-details', args),
  // `args.confirmation` is an 'x402-payment' token from confirmSigning for
  // exactly this payment; main signs nothing without it.
  x402Approve: (args) => ipcRenderer.invoke('x402:approve', args),
  // Subresource approval-card reject (sign-on-click flow). For
  // mainFrame paywall cancel, use x402Cancel (which also navigates the
  // webview).
  x402Reject: (args) => ipcRenderer.invoke('x402:reject', args),
  // Dedicated resume channel for the locked-vault auto-pay flow. Manual
  // approve clicks must use x402Approve and not this — the resume token
  // is consent-source-specific.
  x402ResumeUnlock: (args) => ipcRenderer.invoke('x402:resume-unlock', args),
  // User-initiated balance refresh from the insufficient-funds card.
  x402RefreshBalances: (args) => ipcRenderer.invoke('x402:refresh-balances', args),
  x402Cancel: (args) => ipcRenderer.invoke('x402:cancel', args),
  x402GetReceipts: (options) => ipcRenderer.invoke('x402:get-receipts', options),
  x402GetAllPermissions: () => ipcRenderer.invoke('x402:get-all-permissions'),
  x402RevokePermission: (args) => ipcRenderer.invoke('x402:revoke-permission', args),
  x402RevokeAllForOrigin: (args) => ipcRenderer.invoke('x402:revoke-all-for-origin', args),
  x402UpdatePermission: (args) => ipcRenderer.invoke('x402:update-permission', args),
  // Sign-In with Ethereum over HTTP auth (#1152): the sidebar's sign-in card.
  siweGetChallenge: (args) => ipcRenderer.invoke('siwe:get-challenge', args),
  siwePrepare: (args) => ipcRenderer.invoke('siwe:prepare', args),
  siweComplete: (args) => ipcRenderer.invoke('siwe:complete', args),
  siweCancel: (args) => ipcRenderer.invoke('siwe:cancel', args),
  onSiweChallenge: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('siwe:challenge', handler);
    return () => ipcRenderer.removeListener('siwe:challenge', handler);
  },
  onSiweChallengeClosed: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('siwe:challenge-closed', handler);
    return () => ipcRenderer.removeListener('siwe:challenge-closed', handler);
  },
  // Main fires this when an unsupervised 402 needs approval (no active
  // cap covers the charge). Returns a disposer.
  onX402ApprovalNeeded: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('x402:approval-needed', handler);
    return () => ipcRenderer.removeListener('x402:approval-needed', handler);
  },
  // Main fires this AFTER a subresource sign-after-approve completes
  // (success or failure). x402:approve for the subresource path returns
  // `{ pending: true }` synchronously; the renderer keeps the card in
  // "Signing..." state and listens here for the final outcome.
  onX402ApprovalResult: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('x402:approval-result', handler);
    return () => ipcRenderer.removeListener('x402:approval-result', handler);
  },
  // Main fires this when auto-pay would have fired but the vault is
  // locked. The cap is already authorised; we just need the user to
  // unlock so sign-flow can resume.
  onX402UnlockNeeded: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('x402:unlock-needed', handler);
    return () => ipcRenderer.removeListener('x402:unlock-needed', handler);
  },
  // Main fires this after the inject handler actually decremented a
  // per-origin cap. Silent auto-pay (video segments, lazy paragraphs)
  // never round-trips through the renderer otherwise, so the auto-pay
  // banner's spend counter would stay stale until the next navigation.
  onX402CapConsumed: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('x402:cap-consumed', handler);
    return () => ipcRenderer.removeListener('x402:cap-consumed', handler);
  },
  // Background fresh-balance refresh result for the approval card's
  // chooser rows. Main kicks the refresh on x402:get-details and
  // broadcasts here when it lands. Pinned-selection semantics live on
  // the renderer side: balances + fundability indicators update in
  // place, but the user's current selection is never changed
  // implicitly.
  onX402BalancesUpdated: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('x402:balances-updated', handler);
    return () => ipcRenderer.removeListener('x402:balances-updated', handler);
  },
  // Internal
  getWebviewPreloadPath: () => ipcRenderer.invoke('internal:get-webview-preload-path'),
  bindAutomationTab: (rendererTabId, guestWebContentsId) =>
    ipcRenderer.send('automation:bind-tab', { rendererTabId, guestWebContentsId }),
  startAgent: (rendererTabId, prompt, approvalMode = 'every_interaction', attachmentIds = [], privacySettings) =>
    ipcRenderer.invoke('agent:start', {
      rendererTabId,
      prompt,
      approvalMode,
      ...(attachmentIds.length && { attachmentIds }),
      ...(privacySettings && { privacySettings }),
    }),
  steerAgent: (runId, prompt) => ipcRenderer.invoke('agent:steer', { runId, prompt }),
  pauseAgent: (runId) => ipcRenderer.invoke('agent:pause', { runId }),
  resumeAgent: (runId, prompt) => ipcRenderer.invoke('agent:resume', { runId, prompt }),
  stopAgent: (runId) => ipcRenderer.invoke('agent:stop', { runId }),
  stopAgentHelper: (runId, taskId) => ipcRenderer.invoke('agent:stop', { runId, taskId }),
  decideAgentApproval: (runId, approvalId, approved, options = {}) =>
    ipcRenderer.invoke('agent:approval:decide', {
      runId,
      approvalId,
      approved,
      ...(Number.isSafeInteger(options.walletIndex) && options.walletIndex >= 0
        ? { walletIndex: options.walletIndex }
        : {}),
      ...(options.diagnosticScope === 'conversation' ? { diagnosticScope: 'conversation' } : {}),
      ...(options.workspacePermissionScope === 'conversation'
        ? { workspacePermissionScope: 'conversation' }
        : {}),
      ...(Array.isArray(options.publicationExclusions) ? { publicationExclusions: options.publicationExclusions } : {}),
      ...(Array.isArray(options.publicationAcknowledged) ? { publicationAcknowledged: options.publicationAcknowledged } : {}),
      ...(Array.isArray(options.publicationFix?.paths) ? { publicationFix: { paths: options.publicationFix.paths } } : {}),
    }),
  getAgentState: () => ipcRenderer.invoke('agent:get-state'),
  getAgentDictationState: () => ipcRenderer.invoke('agent:dictation:state'),
  chooseAgentDictation: choice => ipcRenderer.invoke('agent:dictation:choose', choice),
  installAgentDictation: () => ipcRenderer.invoke('agent:dictation:install'),
  beginAgentDictation: () => ipcRenderer.invoke('agent:dictation:begin'),
  appendAgentDictation: (id, sequence, audio) => ipcRenderer.invoke('agent:dictation:append', { id, sequence, audio }),
  finishAgentDictation: id => ipcRenderer.invoke('agent:dictation:finish', { id }),
  cancelAgentDictation: () => ipcRenderer.invoke('agent:dictation:cancel'),
  onAgentDictationEvent: callback => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('agent:dictation:event', handler);
    return () => ipcRenderer.removeListener('agent:dictation:event', handler);
  },
  getAgentPageActions: (rendererTabId) => ipcRenderer.invoke('agent:page-actions', { rendererTabId }),
  clearAgentConversation: () => ipcRenderer.invoke('agent:clear-conversation'),
  readAgentHelperReport: (conversationId, reportId, offset = 0) =>
    ipcRenderer.invoke('agent:helper-reports', { conversationId, reportId, offset }),
  listAgentSessions: () => ipcRenderer.invoke('agent:history:list'),
  openAgentSession: (conversationId) =>
    ipcRenderer.invoke('agent:history:open', { conversationId }),
  renameAgentSession: (conversationId, title) =>
    ipcRenderer.invoke('agent:history:rename', { conversationId, title }),
  deleteAgentSession: (conversationId) =>
    ipcRenderer.invoke('agent:history:delete', { conversationId }),
  pickAgentFiles: () => ipcRenderer.invoke('agent:attachments:pick-files'),
  dropAgentFiles: async (files) => {
    // Resolve native File objects in preload; never trust renderer-supplied paths.
    try {
      if (!Array.isArray(files) || !files.length || files.length > 10) {
        throw new Error('Drop between 1 and 10 files');
      }
      const filePaths = files.map(file => webUtils.getPathForFile(file));
      if (filePaths.some(filePath => !filePath)) throw new Error('Drop files from your computer, or use Add files to choose them');
      return await ipcRenderer.invoke('agent:attachments:drop-files', { filePaths });
    } catch (error) {
      return { ok: false, error: { message: error?.message || 'Could not attach these files. Try Add files instead.' } };
    }
  },
  pickAgentFolder: () => ipcRenderer.invoke('agent:attachments:pick-folder'),
  agentProjectAccess: (action, conversationId = null) => ipcRenderer.invoke('agent:project:access', { action, conversationId }),
  removeAgentAttachment: (selectionId) =>
    ipcRenderer.invoke('agent:attachments:remove', { selectionId }),
  revokeAgentAttachment: (conversationId, resourceId) =>
    ipcRenderer.invoke('agent:attachments:revoke', { conversationId, resourceId }),
  getAgentAttachmentPreview: (conversationId, resourceId) =>
    ipcRenderer.invoke('agent:attachments:preview', { conversationId, resourceId }),
  setAgentPrivacySettings: (conversationId, settings) =>
    ipcRenderer.invoke('agent:privacy-settings:set', { conversationId, settings }),
  setAgentApprovalMode: (conversationId, approvalMode) =>
    ipcRenderer.invoke('agent:approval-mode:set', { conversationId, approvalMode }),
  claimAgentTab: (rendererTabId) => ipcRenderer.invoke('agent:tab:claim', { rendererTabId }),
  agentWorkspaceHistory: (conversationId, action, options = {}) =>
    ipcRenderer.invoke('agent:workspace:history', { conversationId, action,
      versionId: options.versionId, label: options.label, path: options.path, token: options.token, reason: options.reason,
      baseId: options.baseId, cursor: options.cursor, offset: options.offset, paths: options.paths }),
  inspectAgentWorkspace: (conversationId, kind, path = '.', showGenerated = false, options = {}) =>
    ipcRenderer.invoke('agent:workspace:inspect', { conversationId, kind, path, showGenerated, offset: options.offset, scope: options.scope, revision: options.revision, query: options.query }),
  stopAgentProcess: (processId) => ipcRenderer.invoke('agent:process:stop', { processId }),
  openAgentProcessPreview: (processId) =>
    ipcRenderer.invoke('agent:process:preview-open', { processId }),
  openAgentPublication: (bzzUrl) => ipcRenderer.invoke('agent:publication:open', { bzzUrl }),
  agentMcpConnections: (action, input = {}) => ipcRenderer.invoke('agent:mcp:connections', { action, ...input }),
  getAgentProviderStatus: () => ipcRenderer.invoke('agent:provider:get-status'),
  getAgentProviderCatalog: () => ipcRenderer.invoke('agent:provider:get-catalog'),
  refreshAgentProviderModels: (providerId, apiKey) =>
    ipcRenderer.invoke('agent:provider:refresh-models', { providerId, apiKey }),
  setAgentProviderPreferences: (providerId, preferences) =>
    ipcRenderer.invoke('agent:provider:set-preferences', { providerId, ...preferences }),
  testAgentProviderConnection: (providerId, modelId) =>
    ipcRenderer.invoke('agent:provider:test-connection', { providerId, modelId }),
  configureHostedAgentProvider: (providerId, modelId, apiKey, privacyPolicy) =>
    ipcRenderer.invoke('agent:provider:configure-hosted', { providerId, modelId, apiKey,
      ...(privacyPolicy !== undefined && { privacyPolicy }) }),
  configureCompatibleAgentProvider: (connection) =>
    ipcRenderer.invoke('agent:provider:configure-hosted', { ...connection, kind: 'compatible' }),
  configureOllamaAgentProvider: (modelId, baseUrl) =>
    ipcRenderer.invoke('agent:provider:configure-ollama', { modelId, baseUrl }),
  loginSubscriptionAgentProvider: (providerId, modelId) =>
    ipcRenderer.invoke('agent:provider:login-subscription', { providerId, modelId }),
  cancelAgentProviderLogin: () => ipcRenderer.invoke('agent:provider:cancel-login'),
  submitAgentProviderLogin: (requestId, callbackUrl) => ipcRenderer.invoke('agent:provider:submit-login', { requestId, callbackUrl }),
  selectAgentModel: (providerId, modelId) =>
    ipcRenderer.invoke('agent:provider:select-model', { providerId, modelId }),
  removeAgentProvider: (providerId) => ipcRenderer.invoke('agent:provider:remove', { providerId }),
  clearAgentProvider: () => ipcRenderer.invoke('agent:provider:clear'),
  onAgentProviderChanged: callback => {
    const handler = () => callback();
    ipcRenderer.on('agent:provider:changed', handler);
    return () => ipcRenderer.removeListener('agent:provider:changed', handler);
  },
  onShowAgent: callback => {
    const handler = (_event, options) => callback({ freshPage: options?.freshPage === true });
    ipcRenderer.on('agent:show', handler);
    return () => ipcRenderer.removeListener('agent:show', handler);
  },
  onAiSettingsChanged: callback => {
    const handler = (_event, settings) => callback(settings);
    ipcRenderer.on('settings:updated', handler);
    return () => ipcRenderer.removeListener('settings:updated', handler);
  },
  onAgentProviderAuthEvent: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('agent:provider:auth-event', handler);
    return () => ipcRenderer.removeListener('agent:provider:auth-event', handler);
  },
  onAgentEvent: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },
  onAutomationNavigate: (callback) => {
    const handler = (_event, payload) => {
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const rendererTabId = payload?.rendererTabId;
      const url = payload?.url;
      if (
        !requestId ||
        !Number.isSafeInteger(rendererTabId) ||
        rendererTabId < 1 ||
        typeof url !== 'string' ||
        !url
      ) {
        return;
      }
      Promise.resolve()
        .then(() => callback({ rendererTabId, url }))
        .then((accepted) => {
          ipcRenderer.send('automation:navigate-result', {
            requestId,
            ok: accepted === true,
          });
        })
        .catch(() => {
          ipcRenderer.send('automation:navigate-result', { requestId, ok: false });
        });
    };
    ipcRenderer.on('automation:navigate', handler);
    return () => ipcRenderer.removeListener('automation:navigate', handler);
  },
  onAutomationStopLoading: (callback) => {
    const handler = (_event, payload) => {
      const rendererTabId = payload?.rendererTabId;
      if (!Number.isSafeInteger(rendererTabId) || rendererTabId < 1) return;
      callback({ rendererTabId });
    };
    ipcRenderer.on('automation:stop-loading', handler);
    return () => ipcRenderer.removeListener('automation:stop-loading', handler);
  },
  onAutomationCreateTab: (callback) => {
    const handler = (_event, payload) => {
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const url = payload?.url;
      if (!requestId || typeof url !== 'string' || !url) return;
      Promise.resolve()
        .then(() => callback({ url }))
        .then((rendererTabId) => {
          const ok = Number.isSafeInteger(rendererTabId) && rendererTabId > 0;
          ipcRenderer.send('automation:create-tab-result', {
            requestId,
            ok,
            ...(ok && { rendererTabId }),
          });
        })
        .catch(() => {
          ipcRenderer.send('automation:create-tab-result', { requestId, ok: false });
        });
    };
    ipcRenderer.on('automation:create-tab', handler);
    return () => ipcRenderer.removeListener('automation:create-tab', handler);
  },
  onAutomationCloseTab: (callback) => {
    const handler = (_event, payload) => {
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const rendererTabId = payload?.rendererTabId;
      if (!requestId || !Number.isSafeInteger(rendererTabId) || rendererTabId < 1) return;
      Promise.resolve()
        .then(() => callback({ rendererTabId }))
        .then((closed) => {
          ipcRenderer.send('automation:close-tab-result', {
            requestId,
            ok: closed === true,
          });
        })
        .catch(() => {
          ipcRenderer.send('automation:close-tab-result', { requestId, ok: false });
        });
    };
    ipcRenderer.on('automation:close-tab', handler);
    return () => ipcRenderer.removeListener('automation:close-tab', handler);
  },
  onAutomationFocusTab: (callback) => {
    const handler = (_event, payload) => {
      const requestId = typeof payload?.requestId === 'string' ? payload.requestId : '';
      const rendererTabId = payload?.rendererTabId;
      if (!requestId || !Number.isSafeInteger(rendererTabId) || rendererTabId < 1) return;
      Promise.resolve()
        .then(() => callback({ rendererTabId }))
        .then((focused) => {
          ipcRenderer.send('automation:focus-tab-result', {
            requestId,
            ok: focused === true,
          });
        })
        .catch(() => {
          ipcRenderer.send('automation:focus-tab-result', { requestId, ok: false });
        });
    };
    ipcRenderer.on('automation:focus-tab', handler);
    return () => ipcRenderer.removeListener('automation:focus-tab', handler);
  },
  // Context menu
  saveImage: (imageUrl) => ipcRenderer.invoke('context-menu:save-image', imageUrl),
  // Clipboard
  copyText: (text) => ipcRenderer.invoke('clipboard:copy-text', text),
  readClipboardText: () => ipcRenderer.invoke('clipboard:read-text'),
  copyImageFromUrl: (imageUrl) => ipcRenderer.invoke('clipboard:copy-image', imageUrl),
  // Favicons
  getFavicon: (url) => ipcRenderer.invoke('favicon:get', url),
  getCachedFavicon: (url) => ipcRenderer.invoke('favicon:get-cached', url),
  // `iconUrl` is the URL the page's own webview reported through
  // `page-favicon-updated` — main fetches that icon and nothing else (#75).
  fetchFavicon: (url, iconUrl = null) => ipcRenderer.invoke('favicon:fetch', url, iconUrl),
  fetchFaviconWithKey: (fetchUrl, cacheKey, iconUrl = null) =>
    ipcRenderer.invoke('favicon:fetch-with-key', fetchUrl, cacheKey, iconUrl),
  // Tab menu handlers
  onNewTab: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:new', handler);
    return () => ipcRenderer.removeListener('tab:new', handler);
  },
  onCloseTab: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:close', handler);
    return () => ipcRenderer.removeListener('tab:close', handler);
  },
  onNewTabWithUrl: (callback) => {
    // `options` carries the link disposition Chromium reported
    // (`{ background, newWindow }`); senders that don't set one send nothing
    // and get the default foreground tab. See #303.
    const handler = (_event, url, targetName, options) => callback(url, targetName, options || {});
    ipcRenderer.on('tab:new-with-url', handler);
    return () => ipcRenderer.removeListener('tab:new-with-url', handler);
  },
  // Main's popup blocker refused a tab's popup (#442):
  // {guestId, url, targetName, reuseOnly, origin}. `guestId` is the tab's
  // webview webContents id; the address-bar icon shows while it is active.
  onPopupBlocked: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('popups:blocked', handler);
    return () => ipcRenderer.removeListener('popups:blocked', handler);
  },
  onOpenPublishSetup: (callback) => {
    const handler = (_event, target) => callback(target);
    ipcRenderer.on('sidebar:open-publish-setup', handler);
    return () => ipcRenderer.removeListener('sidebar:open-publish-setup', handler);
  },
  // A page's Swarm write, through main, failed because publishing isn't set
  // up: { origin, reason } (freedom-core design 0011, PRQ-7c).
  onPublishSetupNeeded: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('swarm:publish-setup-needed', handler);
    return () => ipcRenderer.removeListener('swarm:publish-setup-needed', handler);
  },
  onNavigateToUrl: (callback) => {
    const handler = (_event, url, guestId) => callback(url, guestId);
    ipcRenderer.on('navigate-to-url', handler);
    return () => ipcRenderer.removeListener('navigate-to-url', handler);
  },
  onLoadUrl: (callback) => {
    const handler = (_event, url) => callback(url);
    ipcRenderer.on('tab:load-url', handler);
    return () => ipcRenderer.removeListener('tab:load-url', handler);
  },
  onToggleDevTools: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('devtools:toggle', handler);
    return () => ipcRenderer.removeListener('devtools:toggle', handler);
  },
  onCloseDevTools: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('devtools:close', handler);
    return () => ipcRenderer.removeListener('devtools:close', handler);
  },
  onCloseAllDevTools: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('devtools:close-all', handler);
    return () => ipcRenderer.removeListener('devtools:close-all', handler);
  },
  onFocusAddressBar: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('focus:address-bar', handler);
    return () => ipcRenderer.removeListener('focus:address-bar', handler);
  },
  onToggleAgent: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('agent:toggle', handler);
    return () => ipcRenderer.removeListener('agent:toggle', handler);
  },
  onCloseMenus: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('menus:close', handler);
    return () => ipcRenderer.removeListener('menus:close', handler);
  },
  onReload: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('page:reload', handler);
    return () => ipcRenderer.removeListener('page:reload', handler);
  },
  onHardReload: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('page:hard-reload', handler);
    return () => ipcRenderer.removeListener('page:hard-reload', handler);
  },
  onZoomIn: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('page:zoom-in', handler);
    return () => ipcRenderer.removeListener('page:zoom-in', handler);
  },
  onZoomOut: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('page:zoom-out', handler);
    return () => ipcRenderer.removeListener('page:zoom-out', handler);
  },
  onZoomReset: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('page:zoom-reset', handler);
    return () => ipcRenderer.removeListener('page:zoom-reset', handler);
  },
  onNextTab: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:next', handler);
    return () => ipcRenderer.removeListener('tab:next', handler);
  },
  onPrevTab: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:prev', handler);
    return () => ipcRenderer.removeListener('tab:prev', handler);
  },
  onSelectTab: (callback) => {
    const handler = (_event, position) => callback(position);
    ipcRenderer.on('tab:select', handler);
    return () => ipcRenderer.removeListener('tab:select', handler);
  },
  onMoveTabLeft: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:move-left', handler);
    return () => ipcRenderer.removeListener('tab:move-left', handler);
  },
  onMoveTabRight: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('tab:move-right', handler);
    return () => ipcRenderer.removeListener('tab:move-right', handler);
  },
  // The app menu's History > Recently Closed rows name the entry to reopen
  // (#584); Reopen Closed Tab sends none and takes the most recent.
  onReopenClosedTab: (callback) => {
    const handler = (_event, entryId) => callback(entryId);
    ipcRenderer.on('tab:reopen-closed', handler);
    return () => ipcRenderer.removeListener('tab:reopen-closed', handler);
  },
  onHistoryBack: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('history:back', handler);
    return () => ipcRenderer.removeListener('history:back', handler);
  },
  onHistoryForward: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('history:forward', handler);
    return () => ipcRenderer.removeListener('history:forward', handler);
  },
  onOpenFindBar: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('find:open', handler);
    return () => ipcRenderer.removeListener('find:open', handler);
  },
  updateTabMenuState: (state) => ipcRenderer.send('menu:update-tab-state', state),
  setBookmarkBarToggleEnabled: (enabled) =>
    ipcRenderer.send('menu:set-bookmark-bar-toggle-enabled', enabled),
  setBookmarkBarChecked: (checked) => ipcRenderer.send('menu:set-bookmark-bar-checked', checked),
  onToggleBookmarkBar: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('bookmarks:toggle-bar', handler);
    return () => ipcRenderer.removeListener('bookmarks:toggle-bar', handler);
  },
  // Update notifications
  onUpdateNotification: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('show-update-notification', handler);
    return () => ipcRenderer.removeListener('show-update-notification', handler);
  },
  restartAndInstallUpdate: () => ipcRenderer.send('update:restart-and-install'),
  checkForUpdates: () => ipcRenderer.send('update:check'),
  // Update state (#87): `getUpdateState` for the first paint, `onUpdateState`
  // for every change after it (update-state.js documents the snapshot).
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  onUpdateState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('update:state', handler);
    return () => ipcRenderer.removeListener('update:state', handler);
  },
});

// Re-dispatch main-process broadcasts as window CustomEvents so existing
// renderer listeners can subscribe via plain DOM `addEventListener` —
// no need to thread an unsubscribe through preload.
function reDispatchAsWindowEvent(channel) {
  ipcRenderer.on(channel, (_event, detail) => {
    try {
      window.dispatchEvent(new CustomEvent(channel, { detail }));
    } catch {
      // Window may be closing
    }
  });
}
reDispatchAsWindowEvent('settings:updated');
reDispatchAsWindowEvent('payments:tx-recorded');
reDispatchAsWindowEvent('wallet:records-changed');

contextBridge.exposeInMainWorld('ant', {
  start: () => ipcRenderer.invoke('ant:start'),
  stop: () => ipcRenderer.invoke('ant:stop'),
  getStatus: () => ipcRenderer.invoke('ant:getStatus'),
  checkBinary: () => ipcRenderer.invoke('ant:checkBinary'),
  // Read-only node API (GET, allowlisted endpoints) — the node no longer
  // accepts the chrome's `file:` origin over CORS.
  apiGet: (endpoint) => ipcRenderer.invoke('ant:api-get', endpoint),
  onStatusUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('ant:statusUpdate', handler);
    ipcRenderer.invoke('ant:getStatus').then(callback);
    return () => ipcRenderer.removeListener('ant:statusUpdate', handler);
  },
});

contextBridge.exposeInMainWorld('myotis', {
  retryCheckpoint: (chainId = 1) => ipcRenderer.invoke('myotis:retryCheckpoint', chainId),
  repairSyncData: (chainId = 1) => ipcRenderer.invoke('myotis:repairSyncData', chainId),
  recoveryHelp: (chainId = 1) => ipcRenderer.invoke('myotis:recoveryHelp', chainId),
  start: (chainId) =>
    chainId == null
      ? ipcRenderer.invoke('myotis:start')
      : ipcRenderer.invoke('myotis:start', chainId),
  stop: (chainId) =>
    chainId == null
      ? ipcRenderer.invoke('myotis:stop')
      : ipcRenderer.invoke('myotis:stop', chainId),
  getStatus: (chainId) =>
    chainId == null
      ? ipcRenderer.invoke('myotis:getStatus')
      : ipcRenderer.invoke('myotis:getStatus', chainId),
  onStatusUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('myotis:statusUpdate', handler);
    // The eager snapshot is best-effort; live status events continue to work
    // if startup races handler registration or the window is already closing.
    ipcRenderer
      .invoke('myotis:getStatus')
      .then(callback)
      .catch(() => {});
    return () => ipcRenderer.removeListener('myotis:statusUpdate', handler);
  },
});

contextBridge.exposeInMainWorld('ipfs', {
  start: () => ipcRenderer.invoke('ipfs:start'),
  stop: () => ipcRenderer.invoke('ipfs:stop'),
  // `{ nodeStats: true }` also reads an external node's peers/bandwidth (#417).
  getStatus: (options) =>
    options?.nodeStats === true
      ? ipcRenderer.invoke('ipfs:getStatus', { nodeStats: true })
      : ipcRenderer.invoke('ipfs:getStatus'),
  checkBinary: () => ipcRenderer.invoke('ipfs:checkBinary'),
  onStatusUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('ipfs:statusUpdate', handler);
    ipcRenderer.invoke('ipfs:getStatus').then(callback);
    return () => ipcRenderer.removeListener('ipfs:statusUpdate', handler);
  },
});

contextBridge.exposeInMainWorld('radicle', {
  getAlias: () => ipcRenderer.invoke('radicle:get-alias'),
  setAlias: (alias) => ipcRenderer.invoke('radicle:set-alias', alias),
  start: () => ipcRenderer.invoke('radicle:start'),
  stop: () => ipcRenderer.invoke('radicle:stop'),
  getStatus: () => ipcRenderer.invoke('radicle:getStatus'),
  checkBinary: () => ipcRenderer.invoke('radicle:checkBinary'),
  getConnections: () => ipcRenderer.invoke('radicle:getConnections'),
  onStatusUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('radicle:statusUpdate', handler);
    ipcRenderer.invoke('radicle:getStatus').then(callback);
    return () => ipcRenderer.removeListener('radicle:statusUpdate', handler);
  },
  // Radicle's repair under the service: "still repairing", and Remove for a
  // quarantined repository main showed, with the qid it showed.
  getRepair: () => ipcRenderer.invoke('radicle:getRepair'),
  removeQuarantined: (rid, qid) => ipcRenderer.invoke('radicle:removeQuarantined', rid, qid),
  onRepairUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('radicle:repairUpdate', handler);
    ipcRenderer.invoke('radicle:getRepair').then(callback);
    return () => ipcRenderer.removeListener('radicle:repairUpdate', handler);
  },
});

contextBridge.exposeInMainWorld('tor', {
  start: () => ipcRenderer.invoke('tor:start'),
  stop: () => ipcRenderer.invoke('tor:stop'),
  getStatus: () => ipcRenderer.invoke('tor:getStatus'),
  checkBinary: () => ipcRenderer.invoke('tor:checkBinary'),
  getVersion: () => ipcRenderer.invoke('tor:getVersion'),
  // An .onion address the user typed or opened: turns Tor on and starts it
  // (#1248).
  startForOnion: () => ipcRenderer.invoke('tor:start-for-onion'),
  onStatusUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('tor:statusUpdate', handler);
    ipcRenderer.invoke('tor:getStatus').then(callback);
    return () => ipcRenderer.removeListener('tor:statusUpdate', handler);
  },
});

contextBridge.exposeInMainWorld('githubBridge', {
  import: (url) => ipcRenderer.invoke('github-bridge:import', url),
  checkGit: () => ipcRenderer.invoke('github-bridge:check-git'),
  checkPrerequisites: () => ipcRenderer.invoke('github-bridge:check-prerequisites'),
  validateUrl: (url) => ipcRenderer.invoke('github-bridge:validate-url', url),
  checkExisting: (url) => ipcRenderer.invoke('github-bridge:check-existing', url),
  onProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('github-bridge:progress', handler);
    return () => ipcRenderer.removeListener('github-bridge:progress', handler);
  },
});

contextBridge.exposeInMainWorld('serviceRegistry', {
  getRegistry: () => ipcRenderer.invoke('service-registry:get'),
  onUpdate: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('service-registry:update', handler);
    return () => ipcRenderer.removeListener('service-registry:update', handler);
  },
});

contextBridge.exposeInMainWorld('identity', {
  getStatus: () => ipcRenderer.invoke('identity:get-status'),
  getVaultMeta: () => ipcRenderer.invoke('identity:get-vault-meta'),
  generateMnemonic: (strength = 256) => ipcRenderer.invoke('identity:generate-mnemonic', strength),
  createVault: (password, strength = 256, userKnowsPassword = true) =>
    ipcRenderer.invoke('identity:create-vault', password, strength, userKnowsPassword),
  importMnemonic: (password, mnemonic, userKnowsPassword = true, options) =>
    ipcRenderer.invoke('identity:import-mnemonic', password, mnemonic, userKnowsPassword, options),
  previewImport: (mnemonic, options) =>
    ipcRenderer.invoke('identity:preview-import', mnemonic, options),
  unlock: (password) => ipcRenderer.invoke('identity:unlock', password),
  lock: () => ipcRenderer.invoke('identity:lock'),
  injectAll: (radicleAlias = 'FreedomBrowser', force = false) =>
    ipcRenderer.invoke('identity:inject-all', radicleAlias, force),
  exportMnemonic: (password) => ipcRenderer.invoke('identity:export-mnemonic', password),
  exportPrivateKey: (accountIndex, password) =>
    ipcRenderer.invoke('identity:export-private-key', accountIndex, password),
  changePassword: (currentPassword, newPassword) =>
    ipcRenderer.invoke('identity:change-password', currentPassword, newPassword),
  deleteVault: (password) => ipcRenderer.invoke('identity:delete-vault', password),
  validateMnemonic: (mnemonic) => ipcRenderer.invoke('identity:validate-mnemonic', mnemonic),
});

contextBridge.exposeInMainWorld('quickUnlock', {
  canUseTouchId: () => ipcRenderer.invoke('quick-unlock:can-use-touch-id'),
  isEnabled: () => ipcRenderer.invoke('quick-unlock:is-enabled'),
  enable: (password) => ipcRenderer.invoke('quick-unlock:enable', password),
  // Quick Setup: Touch ID, then main makes the vault for `mnemonic` under a
  // random password it keeps to itself; resolves {success, error?}.
  quickSetup: (mnemonic) => ipcRenderer.invoke('quick-unlock:quick-setup', mnemonic),
  // Touch ID → main unlocks the vault itself; resolves {success, error?}
  // only. The stored password never reaches the renderer (audit O-8).
  unlock: () => ipcRenderer.invoke('quick-unlock:unlock'),
  exportMnemonic: () => ipcRenderer.invoke('quick-unlock:export-mnemonic'),
  exportPrivateKey: (accountIndex) =>
    ipcRenderer.invoke('quick-unlock:export-private-key', accountIndex),
  disable: () => ipcRenderer.invoke('quick-unlock:disable'),
});

contextBridge.exposeInMainWorld('wallet', {
  // Balance operations
  getBalances: (address) => ipcRenderer.invoke('wallet:get-balances', address),
  getBalancesCached: (address) => ipcRenderer.invoke('wallet:get-balances-cached', address),
  clearBalanceCache: (address) => ipcRenderer.invoke('wallet:clear-balance-cache', address),

  // Chain info
  getChain: (chainId) => ipcRenderer.invoke('wallet:get-chain', chainId),
  getChains: () => ipcRenderer.invoke('wallet:get-chains'),
  // The chain switcher's selection (a chain id, or null for "All Chains"),
  // which main answers pages' Ethereum reads with (freedom-core design
  // 0011), and the number of main's latest page selection the switcher had
  // shown, so main can refuse a pick made before it (PRQ-6).
  selectChain: (chainId, seen) => ipcRenderer.send('wallet:select-chain', chainId, seen),
  // `{ chainId, sequence }`: a page's wallet_switchEthereumChain, which main
  // ran, selected a chain for this window (PRQ-4), or main shows its
  // selection again after refusing a stale pick (PRQ-6).
  onPageSelectedChain: (callback) => {
    const handler = (_event, selection) => callback(selection);
    ipcRenderer.on('wallet:page-selected-chain', handler);
    return () => ipcRenderer.removeListener('wallet:page-selected-chain', handler);
  },
  testProvider: (chainId) => ipcRenderer.invoke('wallet:test-provider', chainId),

  // Multi-wallet operations
  getDerivedWallets: () => ipcRenderer.invoke('wallet:get-derived-wallets'),
  getActiveIndex: () => ipcRenderer.invoke('wallet:get-active-index'),
  setActiveWallet: (index) => ipcRenderer.invoke('wallet:set-active-wallet', index),
  createDerivedWallet: (name) => ipcRenderer.invoke('wallet:create-derived-wallet', name),
  previewWalletAtPath: (path) => ipcRenderer.invoke('wallet:preview-wallet-at-path', path),
  addWalletAtPath: (name, path) => ipcRenderer.invoke('wallet:add-wallet-at-path', name, path),
  renameWallet: (index, newName) => ipcRenderer.invoke('wallet:rename-wallet', index, newName),
  deleteWallet: (index) => ipcRenderer.invoke('wallet:delete-wallet', index),
  getActiveAddress: () => ipcRenderer.invoke('wallet:get-active-address'),

  // Account list file (#1037)
  exportAccountList: () => ipcRenderer.invoke('wallet:export-account-list'),
  openAccountList: () => ipcRenderer.invoke('wallet:open-account-list'),
  previewAccountListImport: (token) =>
    ipcRenderer.invoke('wallet:preview-account-list-import', token),
  importAccountList: (token) => ipcRenderer.invoke('wallet:import-account-list', token),

  // QR code generation
  generateQR: (text, options) => ipcRenderer.invoke('wallet:generate-qr', text, options),

  // Transaction operations
  estimateGas: (params) => ipcRenderer.invoke('wallet:estimate-gas', params),
  getGasPrice: (chainId) => ipcRenderer.invoke('wallet:get-gas-price', chainId),
  buildErc20Data: (to, amount) => ipcRenderer.invoke('wallet:build-erc20-data', to, amount),
  parseAmount: (amount, decimals) => ipcRenderer.invoke('wallet:parse-amount', amount, decimals),
  // Signing confirmation (security audit O-7): an approval screen asks main
  // for a single-use token bound to exactly the request the user confirmed,
  // and hands it to the signing call as `{ confirmation: token }`.
  // kind: 'wallet-send' | 'safe-send' | 'intent-resend' | 'intent-replace'
  //       | 'intent-close' | 'x402-payment' (x402Approve). A page's kinds
  //       are main's to confirm (freedom-core design 0011): main refuses
  //       them here, and 'x402-cap-update' (X402-2) and 'executor-send'
  //       (the core mints a Safe executor's token itself, design 0016).
  // A transaction's confirmation is also its fee check's approval (design
  // 0005, A): `options.feeAcknowledged` once the user confirmed a fee above
  // the threshold again; without it, main may answer FEE_CHECK_ASK_AGAIN.
  confirmSigning: (kind, accountIndex, payload, options) =>
    ipcRenderer.invoke('wallet:confirm-signing', kind, accountIndex, payload, options),
  // The fee check of a transaction about to be shown for confirmation.
  feeCheck: (tx) => ipcRenderer.invoke('wallet:fee-check', tx),
  sendTransaction: (params, context, authorization) =>
    ipcRenderer.invoke('wallet:send-transaction', params, context, authorization),
  // The send screen's Cancel while a Ledger waits: main's own cancel of
  // that window's send in flight. The send's own answer says how it ended.
  cancelSend: () => ipcRenderer.invoke('wallet:cancel-send'),
  // Held payments (the wallet's intent records). A resend sends the same
  // signed bytes again; `authorization` is an 'intent-resend' confirmation
  // of that intent (see confirmSigning).
  intentsList: () => ipcRenderer.invoke('wallet:intents-list'),
  intentResend: (intentId, authorization) =>
    ipcRenderer.invoke('wallet:intent-resend', intentId, authorization),
  // Replace a held payment at its nonce with higher fees: `authorization`
  // is an 'intent-replace' confirmation of the payment and those fees.
  intentReplacementFees: (intentId) =>
    ipcRenderer.invoke('wallet:intent-replacement-fees', intentId),
  intentReplace: (intentId, fees, authorization) =>
    ipcRenderer.invoke('wallet:intent-replace', intentId, fees, authorization),
  // Close by hand a held payment shown as Couldn't confirm: `authorization`
  // is an 'intent-close' confirmation of the payment and its hashes.
  intentClose: (intentId, authorization) =>
    ipcRenderer.invoke('wallet:intent-close', intentId, authorization),
  onIntentsChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('wallet:intents-changed', handler);
    return () => ipcRenderer.removeListener('wallet:intents-changed', handler);
  },
  getTransactionStatus: (txHash, chainId) =>
    ipcRenderer.invoke('wallet:get-transaction-status', txHash, chainId),
  waitForTransaction: (txHash, chainId, confirmations) =>
    ipcRenderer.invoke('wallet:wait-for-transaction', txHash, chainId, confirmations),

  // RPC proxy (renderer CSP blocks direct fetch to external endpoints)
  proxyRpc: (rpcUrl, method, params) =>
    ipcRenderer.invoke('wallet:proxy-rpc', { rpcUrl, method, params }),

  // Safe multisig accounts
  createSafe: (name, ownerIndexes, threshold) =>
    ipcRenderer.invoke('wallet:create-safe', name, ownerIndexes, threshold),
  getSafeStatus: (index) => ipcRenderer.invoke('wallet:get-safe-status', index),
  // `options.feeAskId`: the card confirmed the core's fee main asked under
  // that ID (freedom-core design 0016; approvals document off); no token;
  // and `options.speedUp`: a held activation re-signed at its nonce at the
  // core's quote (held-payments.js), instead of sent again as it was.
  activateSafe: (index, options) => ipcRenderer.invoke('wallet:activate-safe', index, options),
  // Safe sends (the signing board): every call returns {success, state}
  // where state is the board's render model (null when nothing pending).
  safeSend: (safeIndex, tx, display, chainId, authorization) =>
    ipcRenderer.invoke('wallet:safe-send', safeIndex, tx, display, chainId, authorization),
  // `authorization`: none (a token is refused: the SafeTx's proposal
  // authorized its owners). `safeTxHash` (and `options.safeTxHash`): the
  // SafeTx the board shows, which each step names (required, SAFE-3).
  safeSign: (safeIndex, ownerIndex, authorization, safeTxHash) =>
    ipcRenderer.invoke('wallet:safe-sign', safeIndex, ownerIndex, authorization ?? null, safeTxHash ?? null),
  safeExecute: (safeIndex, options) =>
    ipcRenderer.invoke('wallet:safe-execute', safeIndex, options),
  safeState: (safeIndex) => ipcRenderer.invoke('wallet:safe-state', safeIndex),
  safeCancelPending: (index, safeTxHash) =>
    ipcRenderer.invoke('wallet:safe-cancel-pending', index, safeTxHash ?? null),
  safePendingList: () => ipcRenderer.invoke('wallet:safe-pending-list'),
  // With the approvals document on (0011 APS-3b): main runs the Safe's board
  // in the window's panel; resolves with how it ended.
  safeBoard: (safeIndex) => ipcRenderer.invoke('wallet:safe-board', safeIndex),
  // SafeMessage sessions (dApp message signing via EIP-1271). Main opens
  // one for a page's request and completes it (freedom-core design 0011);
  // the board collects its owners' signatures with the session's token.
  safeMessageSign: (safeIndex, ownerIndex, token) =>
    ipcRenderer.invoke('wallet:safe-message-sign', safeIndex, ownerIndex, token),
  safeMessageState: (safeIndex, token) =>
    ipcRenderer.invoke('wallet:safe-message-state', safeIndex, token),
  safeMessageCancel: (safeIndex, token) =>
    ipcRenderer.invoke('wallet:safe-message-cancel', safeIndex, token),
});

contextBridge.exposeInMainWorld('ledger', {
  getAccounts: (options) => ipcRenderer.invoke('ledger:get-accounts', options),
  // An account found by getAccounts, by its derivation scheme and index:
  // the core reads its address from the device, for the user to confirm
  // there, never the chrome's (freedom-core design 0016, `ledger.add`).
  addAccount: (name, scheme, index) =>
    ipcRenderer.invoke('wallet:add-ledger-wallet', name, scheme, index),
  // The hash-only warning over a tab (freedom-core design 0016, Q23;
  // LDG-3's PR 11): main sends it with the
  // two hashes the device will show, the chrome reports it on screen, and
  // its Cancel (the LDG-3 plan's point 19) cancels the request.
  onHashOnlyNotice: (callback) => {
    const handler = (_event, message) => callback(message);
    ipcRenderer.on('ledger:hash-only-notice', handler);
    return () => ipcRenderer.removeListener('ledger:hash-only-notice', handler);
  },
  hashOnlyNoticeShown: (id) => ipcRenderer.send('ledger:hash-only-notice-shown', { id }),
  cancelHashOnlyNotice: (id) => ipcRenderer.send('ledger:hash-only-notice-cancel', { id }),
});

// Phone accounts (freedom-core design 0012, "The phone panel (PHN-3)"):
// every phone session runs in the window's phone panel, a view main owns,
// never in the chrome. The chrome connects a phone, adds and checks an
// account; it never sees a job's request, its answer or a session's code.
contextBridge.exposeInMainWorld('remoteSigner', {
  // The phone's accounts, through a connect job in this window's phone
  // panel: resolves { accounts } or { error: { code, message } }. A second
  // call ends the first.
  connect: () => ipcRenderer.invoke('remote-signer:connect'),
  // Ends this window's connect job, if one is open.
  cancelConnect: () => ipcRenderer.send('remote-signer:connect-cancel'),
  // Persist a phone account: one the phone answered to this window's latest
  // connect job, which main kept (no second code).
  addAccount: (name, address) => ipcRenderer.invoke('wallet:add-remote-wallet', name, address),
  // Check an existing phone account on the phone (#1078).
  checkAccount: (index) => ipcRenderer.invoke('wallet:check-remote-wallet', index),
});

// Question 4 (freedom-core design 0015, Messaging): live messages to the
// Swarm node in use are off while the session reaches it through a proxy or
// Tor. Main words all of it (src/main/swarm/subscription-route-notices.js):
// the Nodes panel's line while it applies ({ panel, settings }, each a
// string or null; read, and pushed when it changes), and a notice when a
// site's live messages are refused or ended, once per site per session
// ({ site, text }).
contextBridge.exposeInMainWorld('swarmMessages', {
  getRoute: () => ipcRenderer.invoke('swarm:messages-route-get'),
  onRoute: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('swarm:messages-route', handler);
    return () => ipcRenderer.removeListener('swarm:messages-route', handler);
  },
  onNotice: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('swarm:messages-notice', handler);
    return () => ipcRenderer.removeListener('swarm:messages-notice', handler);
  },
});

contextBridge.exposeInMainWorld('swarmNode', {
  getStamps: () => ipcRenderer.invoke('swarm:get-stamps'),
  // The node's pinned uploads and the batches that pay for them, and moving
  // them onto another batch (restamp-service.js, #1406).
  getPinnedUploads: () => ipcRenderer.invoke('swarm:get-pinned-uploads'),
  // `seenMove`: the last move the screen knew of when it read its uploads.
  moveUploads: (references, batchId, seenMove) =>
    ipcRenderer.invoke('swarm:move-uploads', { references, batchId, seenMove }),
  getMoveStatus: () => ipcRenderer.invoke('swarm:get-move-status'),
  publishData: (data) => ipcRenderer.invoke('swarm:publish-data', data),
  getUploadStatus: (tagUid) => ipcRenderer.invoke('swarm:get-upload-status', tagUid),
});

// Swarm publish setup: the main process owns readiness and the armed storage
// purchase (src/main/swarm/publish-setup-service.js); the chrome renders it.
contextBridge.exposeInMainWorld('publishSetup', {
  getState: () => ipcRenderer.invoke('swarm:setup-get-state'),
  // `surface` names what is on screen; the service polls chain-backed data
  // only while at least one surface watches.
  watch: (surface, on) => ipcRenderer.invoke('swarm:setup-watch', surface, on),
  getPlans: () => ipcRenderer.invoke('swarm:setup-get-plans'),
  getExtendOptions: (batchId, depth) =>
    ipcRenderer.invoke('swarm:setup-get-extend-options', batchId, depth),
  // Price a custom buy or extend request without arming it (#1257).
  quote: (request) => ipcRenderer.invoke('swarm:setup-quote', request),
  arm: (request) => ipcRenderer.invoke('swarm:setup-arm', request),
  cancel: (opId) => ipcRenderer.invoke('swarm:setup-cancel', opId),
  // Leave a finished result this window showed; another window's screen may
  // still have it up, so main drops it only once none does.
  dismiss: (opId) => ipcRenderer.invoke('swarm:setup-cancel', opId, { dismiss: true }),
  trackFundingTx: (hash) => ipcRenderer.invoke('swarm:setup-track-funding-tx', hash),
  restartNode: () => ipcRenderer.invoke('swarm:setup-restart-node'),
  onState: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('swarm:setup-state', handler);
    return () => ipcRenderer.removeListener('swarm:setup-state', handler);
  },
});

// The node's chequebook as browsing credit and its swap-enable switch
// (src/main/swarm/browsing-credit-service.js, #488). Chrome only.
contextBridge.exposeInMainWorld('browsingCredit', {
  getState: () => ipcRenderer.invoke('swarm:credit-get-state'),
  setSwapEnable: (enabled) => ipcRenderer.invoke('swarm:credit-set-swap-enable', enabled),
});

contextBridge.exposeInMainWorld('networks', {
  getChains: () => ipcRenderer.invoke('networks:get-chains'),
  getChain: (chainId) => ipcRenderer.invoke('networks:get-chain', chainId),
  getAvailableChains: () => ipcRenderer.invoke('networks:get-available-chains'),
  isChainAvailable: (chainId) => ipcRenderer.invoke('networks:is-chain-available', chainId),
  addChain: (chain, rpcUrls) => ipcRenderer.invoke('networks:add-chain', chain, rpcUrls),
  removeChain: (chainId) => ipcRenderer.invoke('networks:remove-chain', chainId),
});

// Unified payment history. The renderer (Wallet sidebar mini-section,
// future freedom://payments page) reads from this — never writes.
// Producers (x402 intercept, wallet/dapp sends) record in main directly.
contextBridge.exposeInMainWorld('payments', {
  getRecent: (filters) => ipcRenderer.invoke('payments:get-recent', filters),
  getById: (id) => ipcRenderer.invoke('payments:get-by-id', id),
  getCount: (filters) => ipcRenderer.invoke('payments:get-count', filters),
});

contextBridge.exposeInMainWorld('tokens', {
  getTokens: (chainId) => ipcRenderer.invoke('tokens:get-tokens', chainId),
  getToken: (key) => ipcRenderer.invoke('tokens:get-token', key),
  addToken: (token) => ipcRenderer.invoke('tokens:add-token', token),
  removeToken: (key) => ipcRenderer.invoke('tokens:remove-token', key),
});

// No bridge returns a chain's resolved RPC pool: a keyed provider's URL
// carries the user's API key, and the chrome renderer is not trusted with
// it (#1040). A page's chain reads are main's (freedom-core design 0011);
// the settings page reads only whether a key is set.

// Passkey chooser (#5): main asks this window to choose among a site's
// passkeys; src/renderer/lib/passkey-chooser-ui.js shows it.
contextBridge.exposeInMainWorld('passkeys', {
  // ({id, relyingPartyId, accounts: [{credentialId, name, displayName}],
  // guestId}); shown only while the requesting tab is active.
  onChooserRequest: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('passkeys:chooser-request', handler);
    return () => ipcRenderer.removeListener('passkeys:chooser-request', handler);
  },
  // Main withdrew a chooser ({id}): the tab navigated or closed.
  onChooserCancel: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('passkeys:chooser-cancel', handler);
    return () => ipcRenderer.removeListener('passkeys:chooser-cancel', handler);
  },
  // Answer: {id, credentialId} with one of the offered ids, or null to cancel.
  respondToChooser: (response) => ipcRenderer.invoke('passkeys:chooser-response', response),
});

// Site permissions (web permission prompts). The chrome renderer shows
// the anchored prompt + the address-bar indicator; both live here.
contextBridge.exposeInMainWorld('sitePermissions', {
  // Main asks this window to show a prompt
  // ({id, origin, permission, keys, guestId}). `guestId` is the requesting
  // webview's webContents id; the prompt only shows while that tab is active.
  onPromptRequest: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('permissions:prompt-request', handler);
    return () => ipcRenderer.removeListener('permissions:prompt-request', handler);
  },
  // Main withdraws a prompt ({id}): the requesting document navigated away
  // or its webContents was destroyed (already denied once on the main side).
  onPromptCancel: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('permissions:prompt-cancel', handler);
    return () => ipcRenderer.removeListener('permissions:prompt-cancel', handler);
  },
  // Answer a prompt: {id, decision: 'allow'|'deny'|'dismiss', remember}.
  respondToPrompt: (response) => ipcRenderer.invoke('permissions:prompt-response', response),
  // macOS blocked camera/mic for Freedom itself after a site-level allow.
  onOsDenied: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('permissions:os-denied', handler);
    return () => ipcRenderer.removeListener('permissions:os-denied', handler);
  },
  onChanged: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('permissions:changed', handler);
    return () => ipcRenderer.removeListener('permissions:changed', handler);
  },
  getForOrigin: (origin) => ipcRenderer.invoke('permissions:get-for-origin', origin),
  // The address-bar popover lists what applies in THIS window, so its Remove
  // is window-scoped: it lifts the asking window's own run-scoped decision
  // (a private window's partition tier, a normal window's session tier) plus
  // the shared stored one — never the other scope's (#366). Settings >
  // Privacy and security > Site Permissions goes through webview-preload.js
  // without this marker and stays profile-wide. Main resolves WHICH window
  // from the IPC sender, never from here.
  revoke: (origin, permission) =>
    ipcRenderer.invoke('permissions:revoke', origin, permission, { scope: 'window' }),
  revokeOrigin: (origin) =>
    ipcRenderer.invoke('permissions:revoke-origin', origin, { scope: 'window' }),
  // The pop-up-blocked icon's "Always allow pop-ups on this site" (#442).
  // Recorded as the site's `popups` permission in this window's scope
  // (persisted from a normal window, partition-only from a private one);
  // main resolves which window from the IPC sender.
  allowPopups: (origin) => ipcRenderer.invoke('popups:allow-site', origin),
});

// Screen sharing (#951): the picker a site's getDisplayMedia() opens in this
// window. Main sends {id, guestId, origin, audio: {tab, screen}, platform};
// the picker lists one pane at a time ('tab' | 'window' | 'screen') and
// answers with a listed source id, or null to cancel.
contextBridge.exposeInMainWorld('screenShare', {
  onPickerOpen: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('screen-share:picker-open', handler);
    return () => ipcRenderer.removeListener('screen-share:picker-open', handler);
  },
  // Main ended the request without a pick ({id}): the tab navigated or closed.
  onPickerClose: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('screen-share:picker-close', handler);
    return () => ipcRenderer.removeListener('screen-share:picker-close', handler);
  },
  // A page asked through getUserMedia's chromeMediaSource and was stopped
  // ({origin, guestId}).
  onBlocked: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('screen-share:blocked', handler);
    return () => ipcRenderer.removeListener('screen-share:blocked', handler);
  },
  // A tab in this window is being shared ({guestId}), or no longer is.
  onTabShared: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('screen-share:tab-shared', handler);
    return () => ipcRenderer.removeListener('screen-share:tab-shared', handler);
  },
  onTabUnshared: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('screen-share:tab-unshared', handler);
    return () => ipcRenderer.removeListener('screen-share:tab-unshared', handler);
  },
  listSources: (id, kind) => ipcRenderer.invoke('screen-share:list-sources', { id, kind }),
  respond: (id, sourceId, audio) =>
    ipcRenderer.invoke('screen-share:respond', { id, sourceId, audio }),
  openSystemSettings: (id) => ipcRenderer.invoke('screen-share:open-system-settings', { id }),
});

// External-protocol URLs typed into the address bar (magnet:, mailto:, …).
// Resolves {opened, reason?}; `opened: false` means "not ours — search it"
// (no OS handler for the scheme) or a blocked scheme. See #406.
contextBridge.exposeInMainWorld('externalProtocol', {
  openFromAddressBar: (url) =>
    ipcRenderer.invoke('external-protocol:open-from-address-bar', url),
});

// Page prompts (freedom-core design 0011, "The prompt protocol"; PRQ-4).
// Main issues every prompt a page's request needs, holds a background
// tab's until it comes to the front, and says which one this window shows;
// the chrome renders it and answers with a decision for that handle alone.
// The chrome reports the tab in front at its first tab and every switch.
const onPagePrompt = (channel) => (callback) => {
  const handler = (_event, message) => callback(message);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};
contextBridge.exposeInMainWorld('pagePrompts', {
  onPending: onPagePrompt('page:prompt-pending'),
  onPrompt: onPagePrompt('page:prompt'),
  onHidden: onPagePrompt('page:prompt-hidden'),
  onClosed: onPagePrompt('page:prompt-closed'),
  // A decided prompt now waits on a Ledger the user can still reject from
  // the screen (core Ledger backend; `cancel` then answers the page).
  onWaiting: onPagePrompt('page:prompt-waiting'),
  // Main's approvals panel or phone panel shows or hides at the panel's
  // place: { panel: 'approvals' | 'phone', visible }. Layout only: the
  // chrome makes room for it, or lets it cover the sidebar (0011 APS-2).
  onPanelVisible: onPagePrompt('page:panel-visible'),
  decide: (handle, approve, choices) => ipcRenderer.invoke('page:decide', { handle, approve, choices }),
  // Reject while the Ledger waits: main cancels the device's request and
  // answers the page rejected -> { ok, notice } | { ok: false, reason }.
  cancel: (handle) => ipcRenderer.invoke('page:cancel', { handle }),
  // A send, so it reaches main in order with the tab switches around it.
  foreground: (guest) => ipcRenderer.send('page:foreground', { guest }),
  // Where the content area starts, so main places the approvals panel below
  // the toolbar (0011 APS-1).
  anchor: (top) => ipcRenderer.send('page:approvals-anchor', { top }),
  // Whether main shows prompts in the window's approvals document, beside
  // which the chrome makes room (APS-2). Keep the switch in sync with
  // APPROVALS_RENDERER_ARG in approvals-document.js (a sandboxed preload
  // cannot require it; preload.test.js pins the two together).
  approvalsDocument: process.argv.includes('--freedom-approvals-document'),
});

// A site's grants and rules, read and narrowed by its permission screens.
// Every window.ethereum, window.swarm and window.radicle request is main's
// (freedom-core design 0011): main writes every grant and turns every rule
// on itself, from its own prompts, so the chrome has no grant writes.
contextBridge.exposeInMainWorld('dappPermissions', {
  getPermission: (origin) => ipcRenderer.invoke('dapp:get-permission', origin),
  revokePermission: (origin) => ipcRenderer.invoke('dapp:revoke-permission', origin),
  getAllPermissions: () => ipcRenderer.invoke('dapp:get-all-permissions'),
  getSigningAutoApprove: (origin) => ipcRenderer.invoke('dapp:get-signing-auto-approve', origin),
  setSigningAutoApprove: (origin, enabled) =>
    ipcRenderer.invoke('dapp:set-signing-auto-approve', origin, enabled),
  removeTransactionAutoApprove: (origin, to, selector, chainId) =>
    ipcRenderer.invoke('dapp:remove-tx-auto-approve', origin, to, selector, chainId),
});

contextBridge.exposeInMainWorld('swarmPermissions', {
  getPermission: (origin) => ipcRenderer.invoke('swarm:get-permission', origin),
  revokePermission: (origin) => ipcRenderer.invoke('swarm:revoke-permission', origin),
  getAllPermissions: () => ipcRenderer.invoke('swarm:get-all-permissions'),
  setAutoApprove: (origin, type, enabled) =>
    ipcRenderer.invoke('swarm:set-auto-approve', origin, type, enabled),
  revokeMessaging: (origin) => ipcRenderer.invoke('swarm:revoke-messaging', origin),
  hasMessagingGrant: (origin) => ipcRenderer.invoke('swarm:has-messaging-grant', origin),
  // Storage access (#1416): only revoked here, as messaging.
  revokeStorage: (origin) => ipcRenderer.invoke('swarm:revoke-storage', origin),
  hasStorageGrant: (origin) => ipcRenderer.invoke('swarm:has-storage-grant', origin),
  // ACT publishers a site may open without asking (#1187): listed and
  // removed here; only main's ACT prompt allows one.
  revokeAct: (origin, publisher) => ipcRenderer.invoke('swarm:revoke-act', origin, publisher),
  getActGrants: (origin) => ipcRenderer.invoke('swarm:get-act-grants', origin),
});

// A site's manifest record, read and narrowed by the site's permission
// screen. Main alone checks a page's manifest and decides its consent
// (freedom-core design 0011, PRQ-7d).
contextBridge.exposeInMainWorld('swarmManifest', {
  get: (origin) => ipcRenderer.invoke('swarm:manifest-get', origin),
  useIndividual: (origin, capability) =>
    ipcRenderer.invoke('swarm:manifest-use-individual', { origin, capability }),
  disconnect: (origin) => ipcRenderer.invoke('swarm:manifest-disconnect', origin),
});

// Page-facing Radicle provider plumbing. Distinct from the host-chrome
// `window.radicle` namespace above (node lifecycle controls). Every
// window.radicle request is main's (freedom-core design 0011, PRQ-8): the
// chrome has no route for one and no grant writes. These read the site's
// grants, revoke them and turn its rules off.
contextBridge.exposeInMainWorld('radiclePermissions', {
  getPermission: (origin) => ipcRenderer.invoke('radicle:get-permission', origin),
  revokePermission: (origin) => ipcRenderer.invoke('radicle:revoke-permission', origin),
  getAllPermissions: () => ipcRenderer.invoke('radicle:get-all-permissions'),
  setAutoApprove: (origin, type, enabled) =>
    ipcRenderer.invoke('radicle:set-auto-approve', origin, type, enabled),
});

contextBridge.exposeInMainWorld('swarmFeedStore', {
  getAllOrigins: () => ipcRenderer.invoke('swarm:get-all-origins'),
  hasFeedIdentity: (origin) => ipcRenderer.invoke('swarm:has-feed-identity', origin),
  getIdentityMode: (origin) => ipcRenderer.invoke('swarm:get-identity-mode', origin),
  getOriginIdentities: (origin) => ipcRenderer.invoke('swarm:get-origin-identities', origin),
  createAppScopedIdentity: (origin, options) =>
    ipcRenderer.invoke('swarm:create-app-scoped-identity', origin, options),
  ensureAntWalletIdentity: (origin, options) =>
    ipcRenderer.invoke('swarm:ensure-ant-wallet-identity', origin, options),
  activateFeedIdentity: (origin, identityId) =>
    ipcRenderer.invoke('swarm:activate-feed-identity', origin, identityId),
  revokeFeedAccess: (origin) => ipcRenderer.invoke('swarm:revoke-feed-access', origin),
});

// E2E harness bridge, present only when the main process switched the harness
// on (src/main/test-mode.js) and said so with TEST_HARNESS_RENDERER_ARG on this
// window's command line (windows/mainWindow.js); the main-process `test:*`
// handlers in test-harness.js exist only then too. Not read from
// FREEDOM_TEST_MODE here: a packaged build ignores that variable on its own. The packaged smoke
// tests drive the app over CDP, since the EnableNodeCliInspectArguments fuse
// takes Playwright's main-process evaluate away (test-e2e/packaged-launch.js),
// and reach the harness through this. A fixed list of named operations, never
// a generic channel: see appFacts() in test-harness.js for why.
const TEST_HARNESS_OPS = new Set(['app-facts', 'set-content-fixture']);
// Keep in sync with TEST_HARNESS_RENDERER_ARG in test-mode.js (a sandboxed
// preload cannot require it; preload.test.js pins the two together).
if (process.argv.includes('--freedom-test-harness')) {
  contextBridge.exposeInMainWorld('freedomTest', {
    invoke: (op, payload) =>
      TEST_HARNESS_OPS.has(op)
        ? ipcRenderer.invoke(`test:${op}`, payload)
        : Promise.reject(new Error(`Unknown test harness operation: ${op}`)),
  });
}

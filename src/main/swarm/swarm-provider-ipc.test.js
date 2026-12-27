const ipcHandlers = {};
const mockWebContentsFromId = jest.fn();
const mockGetAllWebContents = jest.fn(() => []);
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
  webContents: {
    fromId: mockWebContentsFromId,
    getAllWebContents: mockGetAllWebContents,
  },
}));

jest.mock('electron-log', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockGetPermission = jest.fn();
const mockHasMessagingGrant = jest.fn();
const mockOnRevoke = jest.fn();
const mockHasStorageGrant = jest.fn(() => false);
const mockRecordStorageBatch = jest.fn(() => true);
const mockGetStorageBatches = jest.fn(() => []);
const mockRemoveStorageBatch = jest.fn(() => true);
const mockFindStorageBatchOrigin = jest.fn(() => null);
jest.mock('./swarm-permissions', () => ({
  getPermission: mockGetPermission,
  hasMessagingGrant: mockHasMessagingGrant,
  hasStorageGrant: (...args) => mockHasStorageGrant(...args),
  recordStorageBatch: (...args) => mockRecordStorageBatch(...args),
  getStorageBatches: (...args) => mockGetStorageBatches(...args),
  removeStorageBatch: (...args) => mockRemoveStorageBatch(...args),
  findStorageBatchOrigin: (...args) => mockFindStorageBatchOrigin(...args),
  onRevoke: mockOnRevoke,
}));

// Storage extension: storage-service is tested on its own
// (storage-service.test.js); here only how the provider routes to it.
const mockStorage = {
  getStorageOwner: jest.fn(),
  describeAddBatch: jest.fn(),
  connectBatch: jest.fn(),
  signIn: jest.fn(),
};
jest.mock('./storage-service', () => {
  const actual = jest.requireActual('./storage-service');
  return {
    MAX_STORAGE_BATCHES_PER_ORIGIN: actual.MAX_STORAGE_BATCHES_PER_ORIGIN,
    storageStatus: actual.storageStatus,
    getStorageOwner: (...args) => mockStorage.getStorageOwner(...args),
    describeAddBatch: (...args) => mockStorage.describeAddBatch(...args),
    connectBatch: (...args) => mockStorage.connectBatch(...args),
    signIn: (...args) => mockStorage.signIn(...args),
    // The param checks are the real ones: they read nothing.
    checkAddBatchParams: actual.checkAddBatchParams,
    checkSignInRequest: actual.checkSignInRequest,
  };
});
const mockGetStamps = jest.fn(async () => []);
jest.mock('./stamp-service', () => ({ getStamps: (...args) => mockGetStamps(...args) }));

const mockGetMessagingIdentity = jest.fn();
const mockDeriveGsoc = jest.fn();
const mockResolvePssTopicHex = jest.fn();
const mockSendPss = jest.fn();
const mockSendGsoc = jest.fn();
const mockOpenSubscriptionSocket = jest.fn();
jest.mock('./messaging-service', () => ({
  getMessagingIdentity: mockGetMessagingIdentity,
  deriveGsoc: mockDeriveGsoc,
  resolvePssTopicHex: mockResolvePssTopicHex,
  sendPss: mockSendPss,
  sendGsoc: mockSendGsoc,
  openSubscriptionSocket: mockOpenSubscriptionSocket,
  MAX_MESSAGE_BYTES: 4000,
  MAX_TARGET_DEPTH: 3,
  DEFAULT_TARGET_DEPTH: 2,
}));

const mockRegistrySubscribe = jest.fn();
const mockRegistryUnsubscribe = jest.fn();
const mockRegistryConfigure = jest.fn();
const mockRegistryCancelByWebContents = jest.fn();
const mockRegistryCancelStaleByWebContents = jest.fn();
const mockIsManagedAntNode = jest.fn(() => true);
const mockIsBundledAntNode = jest.fn(() => true);
jest.mock('./subscription-registry', () => ({
  configure: mockRegistryConfigure,
  subscribe: mockRegistrySubscribe,
  unsubscribe: mockRegistryUnsubscribe,
  cancelByWebContents: mockRegistryCancelByWebContents,
  cancelStaleByWebContents: mockRegistryCancelStaleByWebContents,
  cancelByOrigin: jest.fn(),
}));

const mockGetBeeApiUrl = jest.fn();
jest.mock('../service-registry', () => ({
  getAntApiUrl: mockGetBeeApiUrl,
}));

// The write pre-flight is the publish setup service's readiness, tested in
// publish-setup-service.test.js. Each test here says what it answers.
const mockGetPublishReadiness = jest.fn();
jest.mock('./publish-setup-service', () => ({
  getPublishReadiness: (...args) => mockGetPublishReadiness(...args),
}));

// Whether the node is past a start, stop or planned restart (#988), tested
// in ant-manager.test.js. Settled unless a test says otherwise.
const mockWaitForNodeSettled = jest.fn();
const mockIsNodeSettled = jest.fn();
jest.mock('../ant-manager', () => ({
  waitForNodeSettled: (...args) => mockWaitForNodeSettled(...args),
  isNodeSettled: (...args) => mockIsNodeSettled(...args),
  isManagedAntNode: (...args) => mockIsManagedAntNode(...args),
  isBundledAntNode: (...args) => mockIsBundledAntNode(...args),
}));

const mockPublishData = jest.fn();
const mockPublishFilesFromContent = jest.fn();
const mockGetUploadStatus = jest.fn();
jest.mock('./publish-service', () => ({
  publishData: mockPublishData,
  publishFilesFromContent: mockPublishFilesFromContent,
  getUploadStatus: mockGetUploadStatus,
}));

const mockCreateFeed = jest.fn();
const mockUpdateFeed = jest.fn();
const mockWriteFeedPayload = jest.fn();
const mockReadFeedPayload = jest.fn();
const mockBuildTopicString = jest.fn((origin, name) => `${origin}/${name}`);
jest.mock('./feed-service', () => ({
  createFeed: mockCreateFeed,
  updateFeed: mockUpdateFeed,
  writeFeedPayload: mockWriteFeedPayload,
  readFeedPayload: mockReadFeedPayload,
  buildTopicString: mockBuildTopicString,
  unwritablePayloadError: () =>
    Object.assign(new Error('A feed entry needs at least 1 byte of data'), { reason: 'payload_too_large' }),
}));

const mockPublishChunk = jest.fn();
const mockReadChunk = jest.fn();
const mockReadDataRoot = jest.fn();
const mockReadData = jest.fn();
const mockWriteSingleOwnerChunk = jest.fn();
const mockReadSingleOwnerChunk = jest.fn();
const mockGetSignerAddress = jest.fn();
const mockPublishSignedSoc = jest.fn();
const mockSignedSocError = jest.fn(() => null);
jest.mock('./chunk-service', () => ({
  publishChunk: mockPublishChunk,
  readChunk: mockReadChunk,
  readDataRoot: mockReadDataRoot,
  readData: mockReadData,
  writeSingleOwnerChunk: mockWriteSingleOwnerChunk,
  publishSignedSingleOwnerChunk: mockPublishSignedSoc,
  signedSingleOwnerChunkError: mockSignedSocError,
  readSingleOwnerChunk: mockReadSingleOwnerChunk,
  getSignerAddress: mockGetSignerAddress,
}));

// Mock bee-js Topic for readFeedEntry topic resolution
class MockTopic {
  constructor(hex) { this._hex = hex; }
  toHex() { return this._hex; }
  static fromString(s) { return new MockTopic(s.slice(0, 64).padEnd(64, '0')); }
}
jest.mock('@ethersphere/bee-js', () => ({
  Topic: MockTopic,
}));

const mockGetOriginEntry = jest.fn();
const mockGetFeed = jest.fn();
const mockSetFeed = jest.fn();
const mockUpdateFeedReference = jest.fn();
const mockHasFeedGrant = jest.fn();
const mockGetAllFeeds = jest.fn();
// The real rule's mode half; app-scoped sharing is set per test.
const mockIsIdentityShared = jest.fn(
  (_origin, identity) => (identity?.mode || identity?.identityMode) !== 'app-scoped'
);
jest.mock('./feed-store', () => ({
  getOriginEntry: mockGetOriginEntry,
  getFeed: mockGetFeed,
  setFeed: mockSetFeed,
  updateFeedReference: mockUpdateFeedReference,
  hasFeedGrant: mockHasFeedGrant,
  getAllFeeds: mockGetAllFeeds,
  isIdentitySharedWithOtherOrigins: (...args) => mockIsIdentityShared(...args),
}));

const mockGetDerivedKeys = jest.fn();
const mockGetPublisherKey = jest.fn();
const mockGetSitePublisherKey = jest.fn();
const mockGetSiteEncryptionKey = jest.fn();
const mockGetUserWalletKey = jest.fn();
const mockGetFreedomSigningAddresses = jest.fn();
jest.mock('../identity-manager', () => ({
  getDerivedKeys: mockGetDerivedKeys,
  getPublisherKey: mockGetPublisherKey,
  getSitePublisherKey: mockGetSitePublisherKey,
  getSiteEncryptionKey: mockGetSiteEncryptionKey,
  getUserWalletKey: mockGetUserWalletKey,
  getFreedomSigningAddresses: (...args) => mockGetFreedomSigningAddresses(...args),
}));

const mockAddEntry = jest.fn().mockReturnValue({ id: 'test-id' });
const mockUpdateEntry = jest.fn();
jest.mock('./publish-history', () => ({
  addEntry: mockAddEntry,
  updateEntry: mockUpdateEntry,
}));

// Mock global fetch for the read reachability check
global.fetch = jest.fn();

const {
  registerSwarmProviderIpc,
  checkSwarmRequestParams,
  PARAM_CHECKS,
  KNOWN_METHODS,
  checkSwarmPreFlight,
  checkBeeReachable,
  validateVirtualPath,
  validateFeedName,
  clearTagOwnership,
  clearPermissionFreeReadBudgets,
  LIMITS,
} = require('./swarm-provider-ipc');

registerSwarmProviderIpc();

async function invokeProvider(method, params, origin, meta) {
  const handler = ipcHandlers['swarm:provider-execute'];
  return handler({}, { method, params, origin, meta });
}

  function mockV2FeedCapability(origin, activeIdentityId = 'app-scoped:2') {
    const identities = {
      'app-scoped:1': {
        id: 'app-scoped:1',
        mode: 'app-scoped',
        publisherKeyIndex: 1,
      },
      'app-scoped:2': {
        id: 'app-scoped:2',
        mode: 'app-scoped',
        publisherKeyIndex: 2,
      },
      'ethereum-wallet:2': {
        id: 'ethereum-wallet:2',
        mode: 'ethereum-wallet',
        walletIndex: 2,
      },
      'app-scoped:site:0': {
        id: 'app-scoped:site:0',
        mode: 'app-scoped',
        publisherKeyIndex: null,
        siteKey: { site: origin, index: 0 },
      },
    };
  const activeIdentity = identities[activeIdentityId];
  mockGetPermission.mockReturnValue({ origin, connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
  mockHasFeedGrant.mockReturnValue(true);
  mockGetOriginEntry.mockReturnValue({
    activeIdentityId,
    identities,
    identityMode: activeIdentity.mode,
    publisherKeyIndex: activeIdentity.publisherKeyIndex,
    feeds: {},
  });
}

// The live URL of the subscribing document (a bzz:// page keyed to
// ORIGIN below). A webview keeps its webContents across navigations, so
// its permission key is what tells main whether the origin that
// subscribed is still the origin on screen.
const PAGE_URL = 'bzz://myapp.eth/#/lobby';

function fakeWebContents(url = PAGE_URL) {
  return {
    isDestroyed: () => false,
    getURL: () => url,
    on: jest.fn(),
    once: jest.fn(),
    send: jest.fn(),
  };
}

describe('swarm-provider-ipc', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPermissionFreeReadBudgets();
    mockGetPublishReadiness.mockReset().mockResolvedValue({ ok: false, reason: 'node-stopped' });
    mockWaitForNodeSettled.mockReset().mockResolvedValue(true);
    mockIsNodeSettled.mockReset().mockReturnValue(true);
    mockIsManagedAntNode.mockReset().mockReturnValue(true);
    mockIsBundledAntNode.mockReset().mockReturnValue(true);
  });

  test('registers swarm:provider-execute handler', () => {
    expect(ipcHandlers['swarm:provider-execute']).toBeDefined();
  });

  describe('method dispatch', () => {
    test('unknown method returns 4200', async () => {
      const result = await invokeProvider('swarm_unknownMethod', {}, 'test.eth');
      expect(result.error).toBeDefined();
      expect(result.error.code).toBe(4200);
      expect(result.error.message).toContain('Unknown method');
    });

    test('missing method returns -32602', async () => {
      const result = await invokeProvider(null, {}, 'test.eth');
      expect(result.error).toBeDefined();
      expect(result.error.code).toBe(-32602);
    });

    test('empty string method returns -32602', async () => {
      const result = await invokeProvider('', {}, 'test.eth');
      expect(result.error).toBeDefined();
      expect(result.error.code).toBe(-32602);
    });
  });

  describe('swarm_requestAccess', () => {
    test('returns connected for authorized origin', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
      const result = await invokeProvider('swarm_requestAccess', {}, 'myapp.eth');
      expect(result.result).toEqual({
        connected: true,
        origin: 'myapp.eth',
        capabilities: ['publish'],
      });
    });

    test('returns 4100 for unauthorized origin', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_requestAccess', {}, 'unknown.eth');
      expect(result.error).toBeDefined();
      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('not_connected');
    });
  });

  describe('swarm_getCapabilities', () => {
    test('returns full capabilities when node is ready', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });

      const result = await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth');
      expect(result.result).toEqual({
        specVersion: '1.0',
        canPublish: true,
        reason: null,
        publisherIdentityModes: ['app-scoped', 'bee-wallet', 'ethereum-wallet'],
        storageOwnerModes: ['bee-wallet'],
        features: ['messaging', 'encryption-key', 'storage'],
        extensions: {
          ethereumWalletPublisherIdentity: true,
          publisherSigning: true,
          encryptionKey: true,
          pageSignedSingleOwnerChunks: true,
          actShares: true,
          pssHistory: true,
        },
        limits: {
          maxDataBytes: LIMITS.maxDataBytes,
          maxFilesBytes: LIMITS.maxFilesBytes,
          maxFileCount: LIMITS.maxFileCount,
          maxPathBytes: LIMITS.maxPathBytes,
          maxChunkPayloadBytes: LIMITS.maxChunkPayloadBytes,
          maxMessageBytes: LIMITS.maxMessageBytes,
          maxTargetDepth: LIMITS.maxTargetDepth,
          maxSubscriptions: LIMITS.maxSubscriptions,
          maxSharedSecretKeys: LIMITS.maxSharedSecretKeys,
          maxStorageBatchesPerOrigin: LIMITS.maxStorageBatchesPerOrigin,
        },
      });
    });

    test('returns canPublish false when node is stopped', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth');
      expect(result.result.canPublish).toBe(false);
      expect(result.result.reason).toBe('node-stopped');
    });

    test('answers node-not-ready at once while the node restarts (#988)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockIsNodeSettled.mockReturnValue(false);

      const result = await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth');
      expect(result.result.canPublish).toBe(false);
      expect(result.result.reason).toBe('node-not-ready');
      // A status read does not wait for the node, nor ask publish setup.
      expect(mockWaitForNodeSettled).not.toHaveBeenCalled();
      expect(mockGetPublishReadiness).not.toHaveBeenCalled();
    });

    test('pssHistory: own antd true, reused/external false, still starting true until settled (#1157)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValue({ ok: true });
      const pssHistory = async () =>
        (await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth')).result.extensions.pssHistory;

      expect(await pssHistory()).toBe(true);

      // Settled on a node on the port that is not Freedom's own antd.
      mockIsBundledAntNode.mockReturnValue(false);
      mockIsManagedAntNode.mockReturnValue(false);
      expect(await pssHistory()).toBe(false);

      // Settled but the mode is not BUNDLED (a reused node in a state that
      // isManagedAntNode alone would not catch): still false.
      mockIsManagedAntNode.mockReturnValue(true);
      expect(await pssHistory()).toBe(false);

      // Still starting: nothing is known yet; swarm_subscribe decides later.
      mockIsNodeSettled.mockReturnValue(false);
      expect(await pssHistory()).toBe(true);
      mockIsManagedAntNode.mockReturnValue(false);
      expect(await pssHistory()).toBe(false);
    });

    test('returns canPublish false in ultra-light mode', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: false, reason: 'ultra-light-mode' });

      const result = await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth');
      expect(result.result.canPublish).toBe(false);
      expect(result.result.reason).toBe('ultra-light-mode');
    });

    test('returns canPublish false with no usable stamps', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: false, reason: 'no-usable-stamps' });

      const result = await invokeProvider('swarm_getCapabilities', {}, 'myapp.eth');
      expect(result.result.canPublish).toBe(false);
      expect(result.result.reason).toBe('no-usable-stamps');
    });

    test('returns not-connected when origin has no permission', async () => {
      mockGetPermission.mockReturnValue(null);
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });

      const result = await invokeProvider('swarm_getCapabilities', {}, 'unknown.eth');
      expect(result.result.canPublish).toBe(false);
      expect(result.result.reason).toBe('not-connected');
    });

    test('always includes limits', async () => {
      mockGetPermission.mockReturnValue(null);
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await invokeProvider('swarm_getCapabilities', {}, 'test.eth');
      expect(result.result.limits).toEqual({
        maxDataBytes: LIMITS.maxDataBytes,
        maxFilesBytes: LIMITS.maxFilesBytes,
        maxFileCount: LIMITS.maxFileCount,
        maxPathBytes: LIMITS.maxPathBytes,
        maxChunkPayloadBytes: LIMITS.maxChunkPayloadBytes,
        maxMessageBytes: LIMITS.maxMessageBytes,
        maxTargetDepth: LIMITS.maxTargetDepth,
        maxSubscriptions: LIMITS.maxSubscriptions,
        maxSharedSecretKeys: LIMITS.maxSharedSecretKeys,
        maxStorageBatchesPerOrigin: LIMITS.maxStorageBatchesPerOrigin,
      });
      expect(result.result.specVersion).toBe('1.0');
    });
  });

  describe('swarm_publishData', () => {
    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    test('Agent custody refuses an auto-approved write; a prompted one runs', async () => {
      const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
      const chrome = { id: 1 };
      const guest = { ...fakeWebContents(), hostWebContents: chrome };
      mockWebContentsFromId.mockImplementation((id) => (id === 9 ? guest : undefined));
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', autoApprove: { publish: true } });
      mockPublishData.mockResolvedValue({ reference: 'abc', bzzUrl: 'bzz://abc', tagUid: null, batchIdUsed: 'b' });
      const handler = ipcHandlers['swarm:provider-execute'];
      const call = (method, meta) => handler(
        { sender: chrome },
        { method, params: { data: 'x', contentType: 'text/plain' }, origin: 'myapp.eth', meta }
      );
      setAgentPageCustody(guest, true);
      try {
        for (const meta of [{ webContentsId: 9, approval: 'auto' }, { webContentsId: 9 }]) {
          const refused = await call('swarm_publishData', meta);
          expect(refused.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
        }
        const send = await call('swarm_sendPss', { webContentsId: 9, approval: 'auto' });
        expect(send.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
        expect(mockPublishData).not.toHaveBeenCalled();

        mockPreFlightOk();
        const prompted = await call('swarm_publishData', { webContentsId: 9, approval: 'user' });
        expect(prompted.result).toEqual({ reference: 'abc', bzzUrl: 'bzz://abc' });
      } finally {
        setAgentPageCustody(guest, false);
      }

      mockPreFlightOk();
      const owned = await call('swarm_publishData', { webContentsId: 9, approval: 'auto' });
      expect(owned.result).toEqual({ reference: 'abc', bzzUrl: 'bzz://abc' });
      // An automatic request main cannot tie to a guest of this window is refused.
      for (const meta of [{ approval: 'auto' }, { webContentsId: 10, approval: 'auto' }]) {
        const refused = await call('swarm_publishData', meta);
        expect(refused.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
      }
      const otherWindow = await handler(
        { sender: { id: 2 } },
        { method: 'swarm_publishData', params: { data: 'x' }, origin: 'myapp.eth', meta: { webContentsId: 9, approval: 'auto' } }
      );
      expect(otherWindow.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
      expect(mockPublishData).toHaveBeenCalledTimes(2);
    });

    test('a batch the network does not know yet is node-not-ready, not an internal error', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishData.mockRejectedValue(new Error("Unprocessable Entity: {\"code\":422,\"message\":\"push chunk failed: pushsync: postage batch 0xb8be73e4475fe3166d58a935d31bcfae417e6265143ba037cd271e89430b6ab1 rejected by 2 peer(s) as not found on-chain (peer said: invalid stamp: batchstore get: get batch b8be73e4475fe3166d58a935d31bcfae417e6265143ba037cd271e89430b6ab1: storage: not found, not found)\"}"));

      const result = await invokeProvider(
        'swarm_publishData',
        { data: 'Hello world', contentType: 'text/plain' },
        'myapp.eth'
      );
      expect(result.error).toEqual({
        code: 4900,
        message: 'Your storage is still reaching the Swarm network. Try again in a minute.',
        data: { reason: 'node-not-ready' },
      });

      mockPreFlightOk();
      mockPublishData.mockRejectedValue(new Error('disk full'));
      const other = await invokeProvider(
        'swarm_publishData',
        { data: 'Hello world', contentType: 'text/plain' },
        'myapp.eth'
      );
      expect(other.error).toMatchObject({ code: -32603, message: 'disk full' });
    });

    test('no batch with room for the upload is no-usable-stamps, so the page routes to setup', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      const { noUsableBatchError, NO_USABLE_BATCH_MESSAGE } = jest.requireActual('./batch-errors');
      mockPublishData.mockRejectedValue(noUsableBatchError());

      const result = await invokeProvider(
        'swarm_publishData',
        { data: 'Hello world', contentType: 'text/plain' },
        'myapp.eth'
      );
      expect(result.error).toEqual({
        code: 4900,
        message: NO_USABLE_BATCH_MESSAGE,
        data: { reason: 'no-usable-stamps' },
      });
    });

    test('publishes data and returns reference + bzzUrl', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishData.mockResolvedValue({
        reference: 'abc123',
        bzzUrl: 'bzz://abc123',
        tagUid: null,
        batchIdUsed: 'batch1',
      });

      const result = await invokeProvider('swarm_publishData', {
        data: 'Hello world',
        contentType: 'text/plain',
        name: 'greeting',
      }, 'myapp.eth');

      expect(result.result).toEqual({ reference: 'abc123', bzzUrl: 'bzz://abc123' });
      expect(mockPublishData).toHaveBeenCalledWith('Hello world', {
        contentType: 'text/plain',
        name: 'greeting',
      });
      expect(mockAddEntry).toHaveBeenCalledWith({
        type: 'data',
        name: 'greeting',
        status: 'uploading',
        origin: 'myapp.eth',
        bytesSize: Buffer.byteLength('Hello world', 'utf-8'),
      });
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({ status: 'completed' }));
    });

    test('publishes binary data (Buffer) and returns reference + bzzUrl', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishData.mockResolvedValue({
        reference: 'def456',
        bzzUrl: 'bzz://def456',
        tagUid: null,
        batchIdUsed: 'batch2',
      });

      const binaryData = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG header bytes
      const result = await invokeProvider('swarm_publishData', {
        data: binaryData,
        contentType: 'image/png',
        name: 'test.png',
      }, 'myapp.eth');

      expect(result.result).toEqual({ reference: 'def456', bzzUrl: 'bzz://def456' });
      expect(mockPublishData).toHaveBeenCalledWith(binaryData, {
        contentType: 'image/png',
        name: 'test.png',
      });
    });

    test('normalizes ArrayBuffer to Buffer and publishes', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishData.mockResolvedValue({
        reference: 'ghi789',
        bzzUrl: 'bzz://ghi789',
        tagUid: null,
        batchIdUsed: 'batch3',
      });

      const ab = new ArrayBuffer(4);
      new Uint8Array(ab).set([0x47, 0x49, 0x46, 0x38]); // GIF header
      const result = await invokeProvider('swarm_publishData', {
        data: ab,
        contentType: 'image/gif',
      }, 'myapp.eth');

      expect(result.result).toEqual({ reference: 'ghi789', bzzUrl: 'bzz://ghi789' });
      // Should arrive as Buffer (normalized from ArrayBuffer)
      const calledData = mockPublishData.mock.calls[0][0];
      expect(Buffer.isBuffer(calledData)).toBe(true);
      expect(calledData.length).toBe(4);
    });

    test('rejects non-string non-buffer data', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishData', {
        data: 12345,
        contentType: 'text/plain',
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.message).toContain('string, Uint8Array, or ArrayBuffer');
    });

    test('returns -32602 when contentType is missing', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishData', {
        data: 'Hello',
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('missing_content_type');
    });

    test('returns -32602 when data is missing', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishData', {
        contentType: 'text/plain',
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
    });

    test('returns -32602 when params is null', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishData', null, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
    });

    test('returns -32602 payload_too_large when data exceeds limit', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const bigData = 'x'.repeat(LIMITS.maxDataBytes + 1); // exactly 1 byte over
      const result = await invokeProvider('swarm_publishData', {
        data: bigData,
        contentType: 'text/plain',
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('payload_too_large');
      expect(result.error.data.limit).toBe(LIMITS.maxDataBytes);
    });

    test('returns 4900 when node is stopped', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await invokeProvider('swarm_publishData', {
        data: 'Hello',
        contentType: 'text/plain',
      }, 'myapp.eth');

      expect(result.error.code).toBe(4900);
    });

    test('returns 4100 without permission', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_publishData', {
        data: 'Hello',
        contentType: 'text/plain',
      }, 'unauthorized.eth');

      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('not_connected');
    });

    test('records failed history on publish error', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishData.mockRejectedValue(new Error('Bee upload failed'));

      const result = await invokeProvider('swarm_publishData', {
        data: 'Hello',
        contentType: 'text/plain',
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', {
        status: 'failed',
        errorMessage: 'Bee upload failed',
      });
    });
  });

  describe('swarm_publishFiles', () => {
    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function makeFiles(paths) {
      return paths.map((p) => ({ path: p, bytes: Buffer.from('content') }));
    }

    test('publishes files and returns reference + bzzUrl + tagUid', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishFilesFromContent.mockResolvedValue({
        reference: 'site123',
        bzzUrl: 'bzz://site123',
        tagUid: 42,
        batchIdUsed: 'batch1',
      });

      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['index.html', 'style.css']),
        indexDocument: 'index.html',
      }, 'myapp.eth');

      expect(result.result).toEqual({ reference: 'site123', bzzUrl: 'bzz://site123', tagUid: 42 });
      expect(mockPublishFilesFromContent).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ path: 'index.html' }),
          expect.objectContaining({ path: 'style.css' }),
        ]),
        { indexDocument: 'index.html' }
      );
    });

    test('rejects empty files array', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishFiles', { files: [] }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('empty_files');
    });

    test('rejects too many files', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const files = Array.from({ length: 101 }, (_, i) => ({ path: `file${i}.txt`, bytes: Buffer.from('x') }));
      const result = await invokeProvider('swarm_publishFiles', { files }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('too_many_files');
    });

    test('rejects duplicate paths', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['index.html', 'index.html']),
      }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('duplicate_path');
    });

    test('rejects total size exceeding limit', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const bigFile = { path: 'big.bin', bytes: Buffer.alloc(LIMITS.maxFilesBytes + 1) };
      const result = await invokeProvider('swarm_publishFiles', { files: [bigFile] }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('payload_too_large');
    });

    test('rejects invalid indexDocument', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['page.html']),
        indexDocument: 'nonexistent.html',
      }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_index_document');
    });

    test('rejects without permission', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['index.html']),
      }, 'unauthorized.eth');
      expect(result.error.code).toBe(4100);
    });

    test('rejects when node is stopped', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue(null);
      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['index.html']),
      }, 'myapp.eth');
      expect(result.error.code).toBe(4900);
    });

    test('records failed history on publish error', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishFilesFromContent.mockRejectedValue(new Error('Upload failed'));

      const result = await invokeProvider('swarm_publishFiles', {
        files: makeFiles(['index.html']),
      }, 'myapp.eth');
      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', {
        status: 'failed',
        errorMessage: 'Upload failed',
      });
    });
  });

  describe('validateVirtualPath', () => {
    test('accepts valid paths', () => {
      expect(validateVirtualPath('index.html').valid).toBe(true);
      expect(validateVirtualPath('assets/style.css').valid).toBe(true);
      expect(validateVirtualPath('deep/nested/path/file.txt').valid).toBe(true);
    });

    test('rejects backslashes', () => {
      expect(validateVirtualPath('path\\file.txt').valid).toBe(false);
    });

    test('rejects .. segments', () => {
      expect(validateVirtualPath('../etc/passwd').valid).toBe(false);
      expect(validateVirtualPath('assets/../secret').valid).toBe(false);
    });

    test('rejects . segments', () => {
      expect(validateVirtualPath('./file.txt').valid).toBe(false);
    });

    test('rejects leading slash', () => {
      expect(validateVirtualPath('/index.html').valid).toBe(false);
    });

    test('rejects empty segments', () => {
      expect(validateVirtualPath('foo//bar.txt').valid).toBe(false);
    });

    test('rejects empty string', () => {
      expect(validateVirtualPath('').valid).toBe(false);
    });

    test('rejects path over maxPathBytes UTF-8 bytes', () => {
      expect(validateVirtualPath('a'.repeat(LIMITS.maxPathBytes + 1)).valid).toBe(false);
      expect(validateVirtualPath('é'.repeat(51)).valid).toBe(false);
    });

    test('rejects null bytes', () => {
      expect(validateVirtualPath('file\x00.txt').valid).toBe(false);
    });

    test('rejects control characters', () => {
      expect(validateVirtualPath('file\x01.txt').valid).toBe(false);
    });

    test('rejects colons (Windows drives and alternate data streams)', () => {
      expect(validateVirtualPath('C:/Windows/evil.txt').valid).toBe(false);
      expect(validateVirtualPath('index.html:stream').valid).toBe(false);
      expect(validateVirtualPath('assets/a:b.css').message).toBe('Colons are not allowed');
    });

    test.each([
      'NUL', 'nul', 'con', 'PRN', 'aux', 'COM1', 'com9', 'LPT1', 'lpt0', 'COM\u00b9',
      'CONIN$', 'conout$', 'nul.txt', 'Con.html', 'aux.tar.gz', 'NUL ', 'nul .txt', 'com1.',
    ])('rejects the Windows device name %j in any segment', (name) => {
      expect(validateVirtualPath(name).valid).toBe(false);
      expect(validateVirtualPath(`assets/${name}`).valid).toBe(false);
      expect(validateVirtualPath(`${name}/index.html`).valid).toBe(false);
    });

    test.each(['foo.', 'foo ', '.. ', '. ', '...', 'a/b./c.txt', 'dir /index.html', 'index.html.'])(
      'rejects %j: Win32 trims a trailing dot or space from a segment',
      (p) => {
        const result = validateVirtualPath(p);
        expect(result.valid).toBe(false);
        expect(result.message).toBe('Path segments may not end in a dot or space');
      }
    );

    test.each(['.well-known/a.txt', '.hidden', 'a b/c d.txt', 'v1.2/x.js'])(
      'still accepts the inner-dot/space name %j',
      (p) => {
        expect(validateVirtualPath(p).valid).toBe(true);
      }
    );

    test.each(['console.log', 'null', 'nullable.txt', 'com10', 'lpt', 'auxiliary/a.css', 'my-con.txt', 'icon.png'])(
      'still accepts the ordinary name %j',
      (name) => {
        expect(validateVirtualPath(name).valid).toBe(true);
      }
    );
  });

  describe('normalizeBytes via publishFiles', () => {
    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    test('normalizes JSON-serialized Buffer bytes', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishFilesFromContent.mockResolvedValue({
        reference: 'r1', bzzUrl: 'bzz://r1', tagUid: 1, batchIdUsed: 'b1',
      });

      await invokeProvider('swarm_publishFiles', {
        files: [{ path: 'test.txt', bytes: { type: 'Buffer', data: [104, 105] } }],
      }, 'myapp.eth');

      const calledFiles = mockPublishFilesFromContent.mock.calls[0][0];
      expect(Buffer.isBuffer(calledFiles[0].bytes)).toBe(true);
      expect(calledFiles[0].bytes.toString()).toBe('hi');
    });
  });

  describe('swarm_getUploadStatus', () => {
    beforeEach(() => {
      clearTagOwnership();
    });

    test('returns status for owned tag', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
      mockPublishFilesFromContent.mockResolvedValue({
        reference: 'ref1', bzzUrl: 'bzz://ref1', tagUid: 99, batchIdUsed: 'b1',
      });

      // First publish to create tag ownership
      await invokeProvider('swarm_publishFiles', {
        files: [{ path: 'test.txt', bytes: Buffer.from('hi') }],
      }, 'myapp.eth');

      // Now query status
      mockGetUploadStatus.mockResolvedValue({
        tagUid: 99, split: 10, sent: 5, progress: 50, done: false,
      });
      const result = await invokeProvider('swarm_getUploadStatus', { tagUid: 99 }, 'myapp.eth');
      expect(result.result).toEqual({ tagUid: 99, split: 10, sent: 5, progress: 50, done: false });
    });

    test('rejects unowned tag', async () => {
      mockGetPermission.mockReturnValue({ origin: 'other.eth' });
      const result = await invokeProvider('swarm_getUploadStatus', { tagUid: 99 }, 'other.eth');
      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('tag_ownership_mismatch');
    });

    test('rejects invalid tagUid', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_getUploadStatus', { tagUid: 'abc' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects negative tagUid', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_getUploadStatus', { tagUid: -1 }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });
  });

  describe('chunk methods', () => {
    const VALID_REF = 'aa'.repeat(32);
    const VALID_IDENTIFIER = 'bb'.repeat(32);
    const VALID_OWNER = '0x' + 'cd'.repeat(20);

    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function mockReachable() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ beeMode: 'light' }) });
    }

    function mockFeedCapability(origin, mode = 'app-scoped', keyIndex = 0) {
      mockGetPermission.mockReturnValue({ origin, connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
      mockHasFeedGrant.mockReturnValue(true);
      mockGetOriginEntry.mockReturnValue({
        identityMode: mode,
        publisherKeyIndex: keyIndex,
        feeds: {},
      });
    }

    test('publishes a CAC chunk and records history', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishChunk.mockResolvedValue({ reference: VALID_REF, batchIdUsed: 'batch1' });

      const result = await invokeProvider('swarm_publishChunk', { data: 'hello' }, 'myapp.eth');

      expect(result.result).toEqual({ reference: VALID_REF });
      expect(mockPublishChunk).toHaveBeenCalledWith(Buffer.from('hello'), { span: undefined });
      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'chunk',
        name: 'CAC chunk',
        bytesSize: 5,
      }));
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({
        status: 'completed',
        reference: VALID_REF,
      }));
    });

    test('rejects empty chunk payload before publishing', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });

      const result = await invokeProvider('swarm_publishChunk', { data: '' }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_params');
      expect(mockPublishChunk).not.toHaveBeenCalled();
    });

    test('rejects oversized chunk payload', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });

      const result = await invokeProvider('swarm_publishChunk', {
        data: Buffer.alloc(LIMITS.maxChunkPayloadBytes + 1),
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('payload_too_large');
    });

    test('rejects unsafe numeric span', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });

      const result = await invokeProvider('swarm_publishChunk', {
        data: 'hello',
        span: Number.MAX_SAFE_INTEGER + 1,
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_span');
    });

    test('rejects unsupported chunk options', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });

      const result = await invokeProvider('swarm_publishChunk', {
        data: 'hello',
        options: { deferred: true },
      }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('unsupported_option');
    });

    test('reads CAC chunks without connection permission', async () => {
      mockGetPermission.mockReturnValue(null);
      mockReachable();
      mockReadChunk.mockResolvedValue({
        data: Buffer.from('hello').toString('base64'),
        encoding: 'base64',
        span: 5,
      });

      const result = await invokeProvider('swarm_readChunk', { reference: VALID_REF }, 'unknown.eth');

      expect(result.result).toEqual({
        data: Buffer.from('hello').toString('base64'),
        encoding: 'base64',
        span: 5,
      });
      expect(mockReadChunk).toHaveBeenCalledWith(VALID_REF);
    });

    test('maps read chunk type mismatch', async () => {
      mockGetPermission.mockReturnValue(null);
      mockReachable();
      const err = new Error('wrong type');
      err.reason = 'chunk_type_mismatch';
      mockReadChunk.mockRejectedValue(err);

      const result = await invokeProvider('swarm_readChunk', { reference: VALID_REF }, 'unknown.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('chunk_type_mismatch');
    });

    test('keeps transient chunk read errors internal', async () => {
      mockGetPermission.mockReturnValue(null);
      mockReachable();
      mockReadChunk.mockRejectedValue(new Error('Bee gateway timed out'));

      const result = await invokeProvider('swarm_readChunk', { reference: VALID_REF }, 'unknown.eth');

      expect(result.error.code).toBe(-32603);
      expect(result.error.message).toBe('Bee gateway timed out');
    });

    test('rejects invalid chunk reference', async () => {
      mockGetPermission.mockReturnValue(null);

      const result = await invokeProvider('swarm_readChunk', { reference: 'not-hex' }, 'unknown.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_reference');
    });

    describe('swarm_readData', () => {
      const KIB = 1024;
      const MIB = 1024 * KIB;

      // Several reads per test, each with its own reachability probe.
      beforeEach(() => {
        mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
        global.fetch.mockResolvedValue({ ok: true, json: async () => ({ beeMode: 'light' }) });
      });
      afterEach(() => {
        global.fetch.mockReset();
      });

      // A blob of `size` bytes: the root read reports its size, the join
      // returns that many bytes.
      // The root chunk on the wire is its 8-byte span plus up to 4 KiB.
      const rootChunk = (size) => ({
        size: BigInt(size),
        payload: Buffer.alloc(0),
        chunkBytes: 8 + Math.min(size, 4096),
      });
      function mockBlob(size) {
        mockReadDataRoot.mockResolvedValue(rootChunk(size));
        mockReadData.mockResolvedValue({
          data: Buffer.alloc(size, 0x61).toString('base64'),
          encoding: 'base64',
        });
      }

      test('reads a whole blob without connection permission', async () => {
        mockGetPermission.mockReturnValue(null);
        const root = { size: 9000n, payload: Buffer.alloc(64), chunkBytes: 72 };
        mockReadDataRoot.mockResolvedValue(root);
        mockReadData.mockResolvedValue({
          data: Buffer.alloc(9000, 0x61).toString('base64'),
          encoding: 'base64',
        });

        const result = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(result.result).toEqual({
          data: Buffer.alloc(9000, 0x61).toString('base64'),
          encoding: 'base64',
        });
        expect(mockReadDataRoot).toHaveBeenCalledWith(VALID_REF);
        // The join is handed the root that was already read and size-checked.
        expect(mockReadData).toHaveBeenCalledWith(VALID_REF, root);
      });

      test('is one request against the read budget, whatever the blob size', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(10);

        // Anonymous budget: 120 requests per window.
        for (let i = 0; i < 120; i++) {
          const ok = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');
          expect(ok.result).toBeDefined();
        }
        const refused = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(refused.error.code).toBe(-32602);
        expect(refused.error.data).toMatchObject({ reason: 'rate_limited', maxRequests: 120 });
      });

      test('counts returned bytes against the budget shared with swarm_readChunk', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(300 * KIB);

        const first = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');
        expect(first.result).toBeDefined();

        // 300 KiB of the anonymous 512 KiB are spent; a 4 KiB chunk still fits…
        mockReadChunk.mockResolvedValue({
          data: Buffer.alloc(4 * KIB).toString('base64'),
          encoding: 'base64',
          span: 4 * KIB,
        });
        const chunk = await invokeProvider('swarm_readChunk', { reference: VALID_REF }, 'unknown.eth');
        expect(chunk.result).toBeDefined();

        // …but a second 300 KiB blob does not, and is refused before the join.
        mockReadData.mockClear();
        const second = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(second.error.code).toBe(-32602);
        expect(second.error.data).toMatchObject({ reason: 'rate_limited', maxBytes: 512 * KIB });
        expect(mockReadData).not.toHaveBeenCalled();
      });

      test('a refused blob does not spend the byte budget', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(400 * KIB);
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).result).toBeDefined();
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).error.data.reason)
          .toBe('rate_limited');

        // The 400 KiB that were refused were never returned, so 112 KiB remain.
        mockBlob(100 * KIB);
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).result).toBeDefined();
      });

      test('reserves the size before the join, so concurrent reads cannot all start one', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(100 * KIB);
        // Hold every join open until all reads have been issued.
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        mockReadData.mockImplementation(async () => {
          await gate;
          return { data: Buffer.alloc(100 * KIB).toString('base64'), encoding: 'base64' };
        });

        const pending = Array.from({ length: 20 }, () =>
          invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth'));
        // Let every read get past its root read and budget check.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        release();
        const results = await Promise.all(pending);

        // 512 KiB / 100 KiB: five joins fit, the other fifteen never start.
        expect(mockReadData).toHaveBeenCalledTimes(5);
        expect(results.filter((r) => r.result)).toHaveLength(5);
        const refused = results.filter((r) => r.error);
        expect(refused).toHaveLength(15);
        for (const r of refused) expect(r.error.data.reason).toBe('rate_limited');
      });

      test('charges the root chunk even when the blob is refused as too large', async () => {
        mockGetPermission.mockReturnValue(null);
        mockReadDataRoot.mockResolvedValue({
          size: BigInt(512 * KIB + 1), payload: Buffer.alloc(0), chunkBytes: 4104,
        });
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).error.data.reason)
          .toBe('data_too_large');

        // 4104 bytes are spent, so a blob of exactly what is left fits and
        // one byte more does not.
        mockBlob(512 * KIB - 4104);
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).result).toBeDefined();
        clearPermissionFreeReadBudgets();
        mockReadDataRoot.mockResolvedValue({
          size: BigInt(512 * KIB + 1), payload: Buffer.alloc(0), chunkBytes: 4104,
        });
        await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');
        mockReadData.mockClear();
        mockBlob(512 * KIB - 4104 + 1);
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).error.data.reason)
          .toBe('rate_limited');
        expect(mockReadData).not.toHaveBeenCalled();
      });

      test('a single-chunk blob is charged its root chunk only', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(4096); // 4104 bytes on the wire, charged once, not twice
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).result).toBeDefined();

        mockBlob(512 * KIB - 4104);
        expect((await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth')).result).toBeDefined();
      });

      test('refuses a blob larger than the anonymous byte budget without downloading it', async () => {
        mockGetPermission.mockReturnValue(null);
        mockReadDataRoot.mockResolvedValue(rootChunk(512 * KIB + 1));

        const result = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(result.error.code).toBe(-32602);
        expect(result.error.data).toEqual({
          reason: 'data_too_large',
          limit: 512 * KIB,
          actual: 512 * KIB + 1,
        });
        expect(mockReadData).not.toHaveBeenCalled();
      });

      test('the cap follows the origin tier: a connected origin may read up to 5 MiB', async () => {
        mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
        mockBlob(5 * MIB);

        const ok = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'myapp.eth');
        expect(ok.result).toBeDefined();

        clearPermissionFreeReadBudgets();
        mockReadData.mockClear();
        mockReadDataRoot.mockResolvedValue(rootChunk(5 * MIB + 1));
        const tooLarge = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'myapp.eth');

        expect(tooLarge.error.data).toMatchObject({ reason: 'data_too_large', limit: 5 * MIB });
        expect(mockReadData).not.toHaveBeenCalled();
      });

      test('reports a size beyond Number.MAX_SAFE_INTEGER as a BigInt', async () => {
        mockGetPermission.mockReturnValue(null);
        mockReadDataRoot.mockResolvedValue({ size: 1n << 60n, payload: Buffer.alloc(0), chunkBytes: 4104 });

        const result = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(result.error.data).toMatchObject({ reason: 'data_too_large', actual: 1n << 60n });
        expect(mockReadData).not.toHaveBeenCalled();
      });

      test.each([
        ['root read', () => mockReadDataRoot],
        ['join', () => mockReadData],
      ])('maps a missing chunk in the %s to chunk_not_found', async (_label, getMock) => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(9000);
        const err = new Error('Data not found');
        err.reason = 'chunk_not_found';
        getMock().mockRejectedValue(err);

        const result = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(result.error.code).toBe(-32602);
        expect(result.error.data.reason).toBe('chunk_not_found');
      });

      test('keeps transient read errors internal', async () => {
        mockGetPermission.mockReturnValue(null);
        mockBlob(9000);
        mockReadData.mockRejectedValue(new Error('Bee gateway timed out'));

        const result = await invokeProvider('swarm_readData', { reference: VALID_REF }, 'unknown.eth');

        expect(result.error.code).toBe(-32603);
        expect(result.error.message).toBe('Bee gateway timed out');
      });

      test.each([
        ['not hex', 'not-hex'],
        ['short', 'ab'.repeat(31)],
        ['0x-prefixed', `0x${VALID_REF}`],
        ['encrypted (128 hex)', 'ab'.repeat(64)],
        ['missing', undefined],
      ])('rejects a %s reference without touching the node', async (_label, reference) => {
        mockGetPermission.mockReturnValue(null);

        const result = await invokeProvider('swarm_readData', { reference }, 'unknown.eth');

        expect(result.error.code).toBe(-32602);
        expect(result.error.data.reason).toBe('invalid_reference');
        expect(mockReadDataRoot).not.toHaveBeenCalled();
      });

      test('rejects unsupported options', async () => {
        mockGetPermission.mockReturnValue(null);

        const result = await invokeProvider('swarm_readData', {
          reference: VALID_REF,
          options: { redundancyStrategy: 1 },
        }, 'unknown.eth');

        expect(result.error.data.reason).toBe('unsupported_option');
        expect(mockReadDataRoot).not.toHaveBeenCalled();
      });
    });

    test('writes an SOC with feed signing identity', async () => {
      mockFeedCapability('myapp.eth');
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteSingleOwnerChunk.mockResolvedValue({
        reference: VALID_REF,
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
        batchIdUsed: 'batch1',
      });

      const result = await invokeProvider('swarm_writeSingleOwnerChunk', {
        identifier: VALID_IDENTIFIER,
        data: 'hello',
      }, 'myapp.eth');

      expect(result.result).toEqual({
        reference: VALID_REF,
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
      });
      expect(mockWriteSingleOwnerChunk).toHaveBeenCalledWith('0xkey', VALID_IDENTIFIER, Buffer.from('hello'), { span: undefined, epoch: expect.any(Number) });
      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'soc',
        name: 'SOC chunk',
        bytesSize: 5,
      }));
    });

    test('writes an SOC with a site-derived publisher key (#1155)', async () => {
      mockV2FeedCapability('myapp.eth', 'app-scoped:site:0');
      mockPreFlightOk();
      mockGetSitePublisherKey.mockResolvedValue({ privateKey: '0xsitekey' });
      mockWriteSingleOwnerChunk.mockResolvedValue({
        reference: VALID_REF,
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
        batchIdUsed: 'batch1',
      });

      const result = await invokeProvider('swarm_writeSingleOwnerChunk', {
        identifier: VALID_IDENTIFIER,
        data: 'hello',
      }, 'myapp.eth');

      expect(result.result).toMatchObject({ reference: VALID_REF });
      expect(mockGetSitePublisherKey).toHaveBeenCalledWith('myapp.eth', 0);
      expect(mockGetPublisherKey).not.toHaveBeenCalled();
      expect(mockWriteSingleOwnerChunk).toHaveBeenCalledWith('0xsitekey', VALID_IDENTIFIER, Buffer.from('hello'), { span: undefined, epoch: expect.any(Number) });
    });

    test.each([
      ['a browser wallet account', 'ethereum-wallet:2'],
      ['an app-scoped key another site also holds', 'app-scoped:2'],
    ])('refuses an SOC under %s: the identity is shared (SW-1)', async (_label, identityId) => {
      mockV2FeedCapability('myapp.eth', identityId);
      if (identityId.startsWith('app-scoped')) mockIsIdentityShared.mockReturnValueOnce(true);
      mockPreFlightOk();
      mockGetUserWalletKey.mockResolvedValue({ privateKey: '0xwalletkey' });
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });

      const result = await invokeProvider('swarm_writeSingleOwnerChunk', {
        identifier: VALID_IDENTIFIER,
        data: 'hello',
      }, 'myapp.eth');

      expect(result.error.code).toBe(4100);
      expect(result.error.data).toEqual({ reason: 'shared_identity' });
      expect(mockIsIdentityShared).toHaveBeenCalledWith(
        'myapp.eth',
        expect.objectContaining({ id: identityId })
      );
      expect(mockGetUserWalletKey).not.toHaveBeenCalled();
      expect(mockGetPublisherKey).not.toHaveBeenCalled();
      expect(mockWriteSingleOwnerChunk).not.toHaveBeenCalled();
      expect(mockAddEntry).not.toHaveBeenCalled();
    });

    test('refuses an SOC under the Ant wallet identity (SW-1)', async () => {
      mockFeedCapability('myapp.eth', 'bee-wallet', null);
      mockPreFlightOk();
      mockGetDerivedKeys.mockReturnValue({ beeWallet: { privateKey: '0xbee' } });

      const result = await invokeProvider('swarm_writeSingleOwnerChunk', {
        identifier: VALID_IDENTIFIER,
        data: 'hello',
      }, 'myapp.eth');

      expect(result.error.data).toEqual({ reason: 'shared_identity' });
      expect(mockWriteSingleOwnerChunk).not.toHaveBeenCalled();
    });

    test('a shared identity still signs feeds and discloses its owner (SW-1)', async () => {
      mockV2FeedCapability('myapp.eth', 'ethereum-wallet:2');
      mockGetUserWalletKey.mockResolvedValue({ privateKey: `0x${'11'.repeat(32)}` });

      const result = await invokeProvider('swarm_getSigningIdentity', {}, 'myapp.eth');

      expect(result.error).toBeUndefined();
      expect(result.result.identityMode).toBe('ethereum-wallet');
    });

    test('rejects SOC writes without feed grant', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockHasFeedGrant.mockReturnValue(false);

      const result = await invokeProvider('swarm_writeSingleOwnerChunk', {
        identifier: VALID_IDENTIFIER,
        data: 'hello',
      }, 'myapp.eth');

      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('feed_not_granted');
    });

    test('reads SOC chunks by owner and identifier without connection permission', async () => {
      mockGetPermission.mockReturnValue(null);
      mockReachable();
      mockReadSingleOwnerChunk.mockResolvedValue({
        data: Buffer.from('hello').toString('base64'),
        encoding: 'base64',
        span: 5,
        reference: VALID_REF,
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
        signature: 'ee'.repeat(65),
      });

      const result = await invokeProvider('swarm_readSingleOwnerChunk', {
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
      }, 'unknown.eth');

      expect(result.result.reference).toBe(VALID_REF);
      expect(mockReadSingleOwnerChunk).toHaveBeenCalledWith({
        owner: VALID_OWNER,
        identifier: VALID_IDENTIFIER,
      });
    });

    test('rejects malformed SOC read coordinates', async () => {
      mockGetPermission.mockReturnValue(null);

      const result = await invokeProvider('swarm_readSingleOwnerChunk', {
        owner: VALID_OWNER,
      }, 'unknown.eth');

      expect(result.error.code).toBe(-32602);
    });

    test('returns signing identity after feed grant', async () => {
      mockFeedCapability('myapp.eth', 'bee-wallet');
      mockGetDerivedKeys.mockReturnValue({ beeWallet: { privateKey: '0xbeekey' } });
      mockGetSignerAddress.mockReturnValue(VALID_OWNER);

      const result = await invokeProvider('swarm_getSigningIdentity', {}, 'myapp.eth');

      expect(result.result).toEqual({
        owner: VALID_OWNER,
        identityMode: 'bee-wallet',
      });
      expect(mockGetSignerAddress).toHaveBeenCalledWith('0xbeekey');
    });

    test('returns signing identity for browser wallet identities', async () => {
      mockV2FeedCapability('myapp.eth', 'ethereum-wallet:2');
      mockGetUserWalletKey.mockResolvedValue({ privateKey: '0xwalletkey' });
      mockGetSignerAddress.mockReturnValue(VALID_OWNER);

      const result = await invokeProvider('swarm_getSigningIdentity', {}, 'myapp.eth');

      expect(result.result).toEqual({
        owner: VALID_OWNER,
        identityMode: 'ethereum-wallet',
      });
      expect(mockGetUserWalletKey).toHaveBeenCalledWith(2);
      expect(mockGetSignerAddress).toHaveBeenCalledWith('0xwalletkey');
    });

    test('rejects signing identity without feed grant using spec-shaped 4100', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockHasFeedGrant.mockReturnValue(false);

      const result = await invokeProvider('swarm_getSigningIdentity', {}, 'myapp.eth');

      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('feed_not_granted');
    });
  });

  describe('encryption key (#991)', () => {
    const { SigningKey } = jest.requireActual('ethers');
    const SITE_KEY = `0x${'11'.repeat(32)}`;
    const PEER_KEY = `0x${'22'.repeat(32)}`;
    const OTHER_PEER_KEY = `0x${'33'.repeat(32)}`;
    const sitePublic = SigningKey.computePublicKey(SITE_KEY, true);
    const peerPublic = SigningKey.computePublicKey(PEER_KEY, true);
    const otherPeerPublic = SigningKey.computePublicKey(OTHER_PEER_KEY, true);
    // What the other side computes with its own key: ECDH x coordinate.
    const xOf = (privateKey, publicKey) =>
      new SigningKey(privateKey).computeSharedSecret(publicKey).slice(4, 68);

    function grant(mode = 'app-scoped') {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', connectedAt: 1, lastUsed: 1, autoApprove: {} });
      mockHasFeedGrant.mockReturnValue(true);
      mockGetOriginEntry.mockReturnValue({ identityMode: mode, publisherKeyIndex: 0, walletIndex: 0, feeds: {} });
      mockGetSiteEncryptionKey.mockResolvedValue({ privateKey: SITE_KEY });
    }

    test.each(['app-scoped', 'bee-wallet', 'ethereum-wallet'])(
      'returns the site key when the site signs with %s, never a signing key',
      async (mode) => {
        grant(mode);

        const result = await invokeProvider('swarm_getEncryptionKey', {}, 'myapp.eth');

        expect(result.result).toEqual({ publicKey: sitePublic.slice(2), curve: 'secp256k1' });
        expect(mockGetSiteEncryptionKey).toHaveBeenCalledWith('myapp.eth');
        expect(mockGetDerivedKeys).not.toHaveBeenCalled();
        expect(mockGetPublisherKey).not.toHaveBeenCalled();
        expect(mockGetUserWalletKey).not.toHaveBeenCalled();
      }
    );

    test('needs the connection and the feed grant', async () => {
      grant();
      mockGetPermission.mockReturnValue(null);
      for (const [method, params] of [
        ['swarm_getEncryptionKey', {}],
        ['swarm_deriveSharedSecrets', { publicKeys: [peerPublic] }],
      ]) {
        const result = await invokeProvider(method, params, 'myapp.eth');
        expect(result.error).toMatchObject({ code: 4100, data: { reason: 'not_connected' } });
      }

      grant();
      mockHasFeedGrant.mockReturnValue(false);
      for (const [method, params] of [
        ['swarm_getEncryptionKey', {}],
        ['swarm_deriveSharedSecrets', { publicKeys: [peerPublic] }],
      ]) {
        const result = await invokeProvider(method, params, 'myapp.eth');
        expect(result.error).toMatchObject({ code: 4100, data: { reason: 'feed_not_granted' } });
      }
      expect(mockGetSiteEncryptionKey).not.toHaveBeenCalled();
    });

    test('a locked vault is an internal error that names it', async () => {
      grant();
      mockGetSiteEncryptionKey.mockRejectedValue(new Error('Vault must be unlocked to derive encryption keys'));

      for (const [method, params] of [
        ['swarm_getEncryptionKey', {}],
        ['swarm_deriveSharedSecrets', { publicKeys: [peerPublic] }],
      ]) {
        const result = await invokeProvider(method, params, 'myapp.eth');
        expect(result.error).toMatchObject({
          code: -32603,
          message: 'Vault must be unlocked to derive encryption keys',
        });
      }
    });

    test('derives what the other side derives, for each key in order', async () => {
      grant();
      const peerUncompressed = SigningKey.computePublicKey(PEER_KEY, false);

      const result = await invokeProvider('swarm_deriveSharedSecrets', {
        publicKeys: [peerPublic, otherPeerPublic, peerUncompressed, peerPublic.slice(2).toUpperCase()],
      }, 'myapp.eth');

      const peerSecret = xOf(PEER_KEY, sitePublic);
      expect(result.result).toEqual({
        sharedSecrets: [peerSecret, xOf(OTHER_PEER_KEY, sitePublic), peerSecret, peerSecret],
      });
      expect(peerSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(mockGetSiteEncryptionKey).toHaveBeenCalledTimes(1);
    });

    test('derives with the site key itself, as ACT does for the publisher', async () => {
      grant();

      const result = await invokeProvider('swarm_deriveSharedSecrets', { publicKeys: [sitePublic] }, 'myapp.eth');

      expect(result.result.sharedSecrets).toEqual([xOf(SITE_KEY, sitePublic)]);
    });

    test.each([
      ['no params', null, 'invalid_params', undefined],
      ['no publicKeys', {}, 'invalid_public_key', undefined],
      ['an empty list', { publicKeys: [] }, 'invalid_public_key', undefined],
      ['a string instead of a list', { publicKeys: 'abc' }, 'invalid_public_key', undefined],
      ['a short key', { publicKeys: [peerPublic, '0x02abcd'] }, 'invalid_public_key', 1],
      ['a wrong prefix', { publicKeys: [`0x05${'ab'.repeat(32)}`] }, 'invalid_public_key', 0],
      ['a non-hex key', { publicKeys: [`02${'zz'.repeat(32)}`] }, 'invalid_public_key', 0],
      ['a number', { publicKeys: [7] }, 'invalid_public_key', 0],
      ['a megabyte string', { publicKeys: ['02'.repeat(500000)] }, 'invalid_public_key', 0],
      ['an option', { publicKeys: [peerPublic], options: { raw: true } }, 'unsupported_option', undefined],
    ])('refuses %s before deriving anything', async (_label, params, reason, index) => {
      grant();

      const result = await invokeProvider('swarm_deriveSharedSecrets', params, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe(reason);
      if (index !== undefined) expect(result.error.data.index).toBe(index);
      expect(mockGetSiteEncryptionKey).not.toHaveBeenCalled();
    });

    test('refuses a key that is not a point on the curve', async () => {
      grant();
      // x = 2^256 - 1 is above the field prime, so no such point exists.
      const result = await invokeProvider('swarm_deriveSharedSecrets', {
        publicKeys: [peerPublic, `02${'ff'.repeat(32)}`],
      }, 'myapp.eth');

      expect(result.error).toMatchObject({ code: -32602, data: { reason: 'invalid_public_key', index: 1 } });
    });

    test('caps the number of keys per call', async () => {
      grant();
      const publicKeys = new Array(LIMITS.maxSharedSecretKeys + 1).fill(peerPublic);

      const result = await invokeProvider('swarm_deriveSharedSecrets', { publicKeys }, 'myapp.eth');

      expect(result.error).toMatchObject({
        code: -32602,
        data: { reason: 'payload_too_large', limit: 256, actual: 257 },
      });
      const atLimit = await invokeProvider(
        'swarm_deriveSharedSecrets',
        { publicKeys: publicKeys.slice(1) },
        'myapp.eth'
      );
      expect(atLimit.result.sharedSecrets).toHaveLength(256);
    });

    test('Agent custody refuses an auto-approved use; a prompted one runs', async () => {
      const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
      const chrome = { id: 1 };
      const guest = { ...fakeWebContents(), hostWebContents: chrome };
      mockWebContentsFromId.mockImplementation((id) => (id === 9 ? guest : undefined));
      grant();
      const handler = ipcHandlers['swarm:provider-execute'];
      const call = (method, params, meta) =>
        handler({ sender: chrome }, { method, params, origin: 'myapp.eth', meta });
      setAgentPageCustody(guest, true);
      try {
        for (const [method, params] of [
          ['swarm_getEncryptionKey', {}],
          ['swarm_deriveSharedSecrets', { publicKeys: [peerPublic] }],
        ]) {
          const refused = await call(method, params, { webContentsId: 9, approval: 'auto' });
          expect(refused.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
          const prompted = await call(method, params, { webContentsId: 9, approval: 'user' });
          expect(prompted.result).toBeDefined();
        }
      } finally {
        setAgentPageCustody(guest, false);
      }
    });
  });

  describe('swarm_publishSingleOwnerChunk (#647)', () => {
    const OWNER = '0x' + 'ab'.repeat(20);
    const IDENTIFIER = 'cd'.repeat(32);
    const SIGNATURE = '0x' + 'ef'.repeat(64) + '1b';
    const REFERENCE = '12'.repeat(32);
    const params = (extra = {}) => ({
      owner: OWNER,
      identifier: IDENTIFIER,
      signature: SIGNATURE,
      data: 'hello',
      ...extra,
    });

    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function heldAddresses(addresses = [], complete = true) {
      mockGetFreedomSigningAddresses.mockResolvedValue({
        addresses: new Set(addresses.map((a) => a.replace(/^0x/, '').toLowerCase())),
        complete,
      });
    }

    function verifiedPublish() {
      mockPublishSignedSoc.mockImplementation(async (args) => {
        args.onVerified();
        return {
          reference: REFERENCE,
          owner: '0x' + 'AB'.repeat(20),
          identifier: IDENTIFIER,
          batchIdUsed: 'batch1',
        };
      });
    }

    function expectNoFreedomKeyUsed() {
      expect(mockGetDerivedKeys).not.toHaveBeenCalled();
      expect(mockGetPublisherKey).not.toHaveBeenCalled();
      expect(mockGetUserWalletKey).not.toHaveBeenCalled();
      expect(mockWriteSingleOwnerChunk).not.toHaveBeenCalled();
    }

    beforeEach(() => {
      heldAddresses();
      mockHasFeedGrant.mockReturnValue(false);
    });

    test('publishes a page-signed SOC with the connection grant alone', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      verifiedPublish();

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params({ span: 5 }), 'myapp.eth');

      expect(result.result).toEqual({
        reference: REFERENCE,
        owner: '0x' + 'AB'.repeat(20),
        identifier: IDENTIFIER,
      });
      expect(mockPublishSignedSoc).toHaveBeenCalledWith(expect.objectContaining({
        owner: 'ab'.repeat(20),
        identifier: IDENTIFIER,
        signature: SIGNATURE,
        data: Buffer.from('hello'),
        span: 5n,
      }));
      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'soc',
        name: 'Signed SOC chunk',
        origin: 'myapp.eth',
        bytesSize: 5,
      }));
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({
        status: 'completed',
        reference: REFERENCE,
      }));
      expect(mockHasFeedGrant).not.toHaveBeenCalled();
      expectNoFreedomKeyUsed();
    });

    test('is refused without the connection grant', async () => {
      mockGetPermission.mockReturnValue(null);

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');

      expect(result.error).toMatchObject({ code: 4100, data: { reason: 'not_connected' } });
      expect(mockPublishSignedSoc).not.toHaveBeenCalled();
    });

    test('a signature that does not verify is invalid_signature, with no history entry', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishSignedSoc.mockRejectedValue(Object.assign(
        new Error('The signature does not recover to owner for this identifier and chunk'),
        { reason: 'invalid_signature' }
      ));

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');

      expect(result.error).toMatchObject({ code: -32602, data: { reason: 'invalid_signature' } });
      expect(mockAddEntry).not.toHaveBeenCalled();
      expect(mockUpdateEntry).not.toHaveBeenCalled();
    });

    test.each([
      ['the Ant wallet', '0x' + '11'.repeat(20)],
      ['a wallet account', '0x' + 'AB'.repeat(20)],
    ])('an owner that is %s is refused before anything is stamped', async (_label, held) => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', autoApprove: { publish: true } });
      heldAddresses(['0x' + '11'.repeat(20), '0x' + 'AB'.repeat(20)]);

      // Matched whatever the case and 0x prefix the page sends.
      const result = await invokeProvider(
        'swarm_publishSingleOwnerChunk',
        params({ owner: held.toLowerCase() }),
        'myapp.eth'
      );

      expect(result.error).toMatchObject({ code: 4100, data: { reason: 'freedom_identity' } });
      expect(mockGetPublishReadiness).not.toHaveBeenCalled();
      expect(mockPublishSignedSoc).not.toHaveBeenCalled();
      expect(mockAddEntry).not.toHaveBeenCalled();
      expectNoFreedomKeyUsed();
    });

    test('an owner check that cannot complete fails closed', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      heldAddresses([], false);
      const incomplete = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');
      expect(incomplete.error).toMatchObject({ code: -32603, data: { reason: 'vault_locked' } });

      mockGetFreedomSigningAddresses.mockRejectedValue(new Error('meta unreadable'));
      const thrown = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');
      expect(thrown.error.code).toBe(-32603);

      expect(mockPublishSignedSoc).not.toHaveBeenCalled();
      expect(mockAddEntry).not.toHaveBeenCalled();
    });

    test.each([
      ['owner', { owner: '0x1234' }, 'invalid_owner'],
      ['identifier', { identifier: '0x' + 'cd'.repeat(32) }, 'invalid_identifier'],
      ['signature length', { signature: 'ef'.repeat(64) }, 'invalid_signature'],
      ['signature hex', { signature: 'zz'.repeat(65) }, 'invalid_signature'],
      ['empty data', { data: '' }, 'invalid_params'],
      ['oversized data', { data: Buffer.alloc(4097) }, 'payload_too_large'],
      ['span', { span: -1 }, 'invalid_span'],
      ['options', { options: { pin: false } }, 'unsupported_option'],
    ])('validates %s before the owner check', async (_label, extra, reason) => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params(extra), 'myapp.eth');

      expect(result.error).toMatchObject({ code: -32602, data: { reason } });
      expect(mockGetFreedomSigningAddresses).not.toHaveBeenCalled();
      expect(mockPublishSignedSoc).not.toHaveBeenCalled();
    });

    test('a node that is not ready is reported with the pre-flight reason', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: false, reason: 'no-usable-stamps' });

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');

      expect(result.error).toMatchObject({ code: 4900, data: { reason: 'no-usable-stamps' } });
      expect(mockPublishSignedSoc).not.toHaveBeenCalled();
    });

    test('an upload failure after verification marks the history entry failed', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockPreFlightOk();
      mockPublishSignedSoc.mockImplementation(async (args) => {
        args.onVerified();
        throw new Error('SOC upload failed (500): boom');
      });

      const result = await invokeProvider('swarm_publishSingleOwnerChunk', params(), 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({
        status: 'failed',
      }));
    });

    test('Agent custody refuses an auto-approved signed-SOC write', async () => {
      const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
      const chrome = { id: 1 };
      const guest = { ...fakeWebContents(), hostWebContents: chrome };
      mockWebContentsFromId.mockImplementation((id) => (id === 9 ? guest : undefined));
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', autoApprove: { publish: true } });
      setAgentPageCustody(guest, true);
      try {
        const refused = await ipcHandlers['swarm:provider-execute'](
          { sender: chrome },
          {
            method: 'swarm_publishSingleOwnerChunk',
            params: params(),
            origin: 'myapp.eth',
            meta: { webContentsId: 9, approval: 'auto' },
          }
        );
        expect(refused.error).toMatchObject({ code: 4100, data: { reason: 'agent_custody' } });
        expect(mockPublishSignedSoc).not.toHaveBeenCalled();
      } finally {
        setAgentPageCustody(guest, false);
      }
    });
  });

  describe('checkSwarmPreFlight', () => {
    test('returns ok when the publish setup says the node can publish', async () => {
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true, reason: null, message: 'Ready' });
      await expect(checkSwarmPreFlight()).resolves.toEqual({ ok: true });
    });

    test.each(['node-stopped', 'node-not-ready', 'ultra-light-mode', 'no-usable-stamps'])(
      'passes the %s reason through unchanged',
      async (reason) => {
        mockGetPublishReadiness.mockResolvedValueOnce({ ok: false, reason, message: 'Not yet' });
        await expect(checkSwarmPreFlight()).resolves.toEqual({ ok: false, reason });
      }
    );

    test('reports node-stopped when the readiness check itself fails', async () => {
      mockGetPublishReadiness.mockRejectedValueOnce(new Error('boom'));
      await expect(checkSwarmPreFlight()).resolves.toEqual({ ok: false, reason: 'node-stopped' });
    });

    test('waits for a node Freedom is restarting, then asks publish setup (#988)', async () => {
      let settle;
      mockWaitForNodeSettled.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true, reason: null, message: 'Ready' });

      const preFlight = checkSwarmPreFlight();
      await Promise.resolve();
      expect(mockWaitForNodeSettled).toHaveBeenCalledWith(30_000);
      expect(mockGetPublishReadiness).not.toHaveBeenCalled();

      settle(true);
      await expect(preFlight).resolves.toEqual({ ok: true });
    });

    test('reports node-not-ready, not node-stopped, for a node still restarting (#988)', async () => {
      mockWaitForNodeSettled.mockResolvedValueOnce(false);
      await expect(checkSwarmPreFlight()).resolves.toEqual({ ok: false, reason: 'node-not-ready' });
      expect(mockGetPublishReadiness).not.toHaveBeenCalled();
    });
  });

  describe('validateFeedName', () => {
    test('accepts valid names', () => {
      expect(validateFeedName('blog').valid).toBe(true);
      expect(validateFeedName('my-feed').valid).toBe(true);
      expect(validateFeedName('feed_123').valid).toBe(true);
    });

    test('rejects empty string', () => {
      expect(validateFeedName('').valid).toBe(false);
    });

    test('rejects non-string', () => {
      expect(validateFeedName(123).valid).toBe(false);
      expect(validateFeedName(null).valid).toBe(false);
    });

    test('rejects names longer than 64 chars', () => {
      expect(validateFeedName('a'.repeat(65)).valid).toBe(false);
      expect(validateFeedName('a'.repeat(64)).valid).toBe(true);
    });

    test('rejects names containing /', () => {
      expect(validateFeedName('path/name').valid).toBe(false);
    });

    test('rejects names containing control characters', () => {
      expect(validateFeedName('feed\x00name').valid).toBe(false);
      expect(validateFeedName('feed\nname').valid).toBe(false);
    });
  });

  describe('swarm_createFeed', () => {
    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function mockFeedCapability(origin, mode = 'app-scoped', keyIndex = 0) {
      mockGetPermission.mockReturnValue({ origin, connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
      mockHasFeedGrant.mockReturnValue(true);
      mockGetOriginEntry.mockReturnValue({
        identityMode: mode,
        publisherKeyIndex: keyIndex,
        feeds: {},
      });
    }

    test('rejects missing name', async () => {
      const result = await invokeProvider('swarm_createFeed', {}, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_feed_name');
    });

    test('rejects name too long', async () => {
      const result = await invokeProvider('swarm_createFeed', { name: 'a'.repeat(65) }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_feed_name');
    });

    test('rejects name with /', async () => {
      const result = await invokeProvider('swarm_createFeed', { name: 'bad/name' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_feed_name');
    });

    test('rejects without connection permission', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');
      expect(result.error.code).toBe(4100);
      expect(result.error.data.reason).toBe('not_connected');
    });

    test('rejects without feed capability (connected but no feed grant)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockHasFeedGrant.mockReturnValue(false);
      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');
      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('feed_not_granted');
    });

    test('returns existing feed when idempotent', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({
        topic: 'aaa',
        owner: '0xBBB',
        manifestReference: 'ccc',
        createdAt: 1000,
      });

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');
      expect(result.result.feedId).toBe('blog');
      expect(result.result.owner).toBe('0xBBB');
      expect(result.result.manifestReference).toBe('ccc');
      expect(result.result.bzzUrl).toBe('bzz://ccc');
      expect(result.result.identityMode).toBe('app-scoped');
      // Should NOT call createFeed
      expect(mockCreateFeed).not.toHaveBeenCalled();
    });

    test('returns 4900 when node is stopped', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue(null);
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');
      expect(result.error.code).toBe(4900);
    });

    test('creates feed successfully with app-scoped identity', async () => {
      mockFeedCapability('myapp.eth', 'app-scoped', 0);
      mockGetFeed.mockReturnValue(null);
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xpublisherkey' });
      mockCreateFeed.mockResolvedValue({
        topic: 'topichex',
        owner: '0xOwnerAddr',
        manifestReference: 'manifesthex',
        bzzUrl: 'bzz://manifesthex',
      });

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');

      expect(result.result.feedId).toBe('blog');
      expect(result.result.owner).toBe('0xOwnerAddr');
      expect(result.result.bzzUrl).toBe('bzz://manifesthex');
      expect(result.result.identityMode).toBe('app-scoped');
      expect(mockCreateFeed).toHaveBeenCalledWith('0xpublisherkey', 'myapp.eth/blog');
      expect(mockSetFeed).toHaveBeenCalledWith('myapp.eth', 'blog', expect.objectContaining({
        topic: 'topichex',
        owner: '0xOwnerAddr',
      }));
    });

    test('creates feed with bee-wallet identity', async () => {
      mockFeedCapability('myapp.eth', 'bee-wallet');
      mockGetFeed.mockReturnValue(null);
      mockPreFlightOk();
      mockGetDerivedKeys.mockReturnValue({ beeWallet: { privateKey: '0xbeekey' } });
      mockCreateFeed.mockResolvedValue({
        topic: 'topichex',
        owner: '0xBeeOwner',
        manifestReference: 'mref',
        bzzUrl: 'bzz://mref',
      });

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');

      expect(result.result.identityMode).toBe('bee-wallet');
      expect(mockCreateFeed).toHaveBeenCalledWith('0xbeekey', 'myapp.eth/blog');
      expect(mockGetPublisherKey).not.toHaveBeenCalled();
    });

    test('creates feed with browser wallet identity', async () => {
      mockV2FeedCapability('myapp.eth', 'ethereum-wallet:2');
      mockGetFeed.mockReturnValue(null);
      mockPreFlightOk();
      mockGetUserWalletKey.mockResolvedValue({ privateKey: '0xwalletkey' });
      mockCreateFeed.mockResolvedValue({
        topic: 'topichex',
        owner: '0xWalletOwner',
        manifestReference: 'mref',
        bzzUrl: 'bzz://mref',
      });

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');

      expect(result.result.identityMode).toBe('ethereum-wallet');
      expect(mockGetUserWalletKey).toHaveBeenCalledWith(2);
      expect(mockCreateFeed).toHaveBeenCalledWith('0xwalletkey', 'myapp.eth/blog');
      expect(mockSetFeed).toHaveBeenCalledWith('myapp.eth', 'blog', expect.objectContaining({
        identityId: 'ethereum-wallet:2',
      }));
    });

    test('records publish history on success', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue(null);
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockCreateFeed.mockResolvedValue({
        topic: 't', owner: 'o', manifestReference: 'm', bzzUrl: 'bzz://m',
      });

      await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');

      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'feed-create',
        name: 'blog',
        status: 'uploading',
      }));
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({
        status: 'completed',
      }));
    });

    test('records failure in publish history', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue(null);
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockCreateFeed.mockRejectedValue(new Error('bee error'));

      const result = await invokeProvider('swarm_createFeed', { name: 'blog' }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', {
        status: 'failed',
        errorMessage: 'bee error',
      });
    });
  });

  describe('swarm_updateFeed', () => {
    const VALID_REF = 'aa'.repeat(32);

    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function mockFeedCapability(origin, mode = 'app-scoped', keyIndex = 0) {
      mockGetPermission.mockReturnValue({ origin, connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
      mockHasFeedGrant.mockReturnValue(true);
      mockGetOriginEntry.mockReturnValue({
        identityMode: mode,
        publisherKeyIndex: keyIndex,
        feeds: {},
      });
    }

    test('rejects missing feedId', async () => {
      const result = await invokeProvider('swarm_updateFeed', { reference: VALID_REF }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects missing reference', async () => {
      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_reference');
    });

    test('rejects invalid reference format', async () => {
      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: 'not-hex' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_reference');
    });

    test('rejects without feed capability', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: VALID_REF }, 'myapp.eth');
      expect(result.error.code).toBe(4100);
    });

    test('rejects when feed not found', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue(null);
      const result = await invokeProvider('swarm_updateFeed', { feedId: 'nonexistent', reference: VALID_REF }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('feed_not_found');
    });

    test('updates feed successfully and returns index', async () => {
      mockFeedCapability('myapp.eth', 'app-scoped', 0);
      mockGetFeed.mockReturnValue({
        topic: 'topichex',
        owner: '0xOwner',
        manifestReference: 'mref',
      });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xpubkey' });
      mockUpdateFeed.mockResolvedValue({ index: 7 });

      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: VALID_REF }, 'myapp.eth');

      expect(result.result.feedId).toBe('blog');
      expect(result.result.reference).toBe(VALID_REF);
      expect(result.result.bzzUrl).toBe('bzz://mref');
      expect(result.result.index).toBe(7);
      expect(mockUpdateFeed).toHaveBeenCalledWith('0xpubkey', 'myapp.eth/blog', VALID_REF, undefined, { epoch: expect.any(Number) });
      expect(mockUpdateFeedReference).toHaveBeenCalledWith('myapp.eth', 'blog', VALID_REF);
    });

    test('updates feed with the identity that created it', async () => {
      mockV2FeedCapability('myapp.eth', 'app-scoped:2');
      mockGetFeed.mockReturnValue({
        topic: 'topichex',
        owner: '0xOwner',
        manifestReference: 'mref',
        identityId: 'app-scoped:1',
      });
      mockPreFlightOk();
      mockGetPublisherKey.mockImplementation(async (index) => ({ privateKey: `0xpubkey${index}` }));
      mockUpdateFeed.mockResolvedValue({ index: 8 });

      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: VALID_REF }, 'myapp.eth');

      expect(result.result.index).toBe(8);
      expect(mockGetPublisherKey).toHaveBeenCalledWith(1);
      expect(mockUpdateFeed).toHaveBeenCalledWith('0xpubkey1', 'myapp.eth/blog', VALID_REF, undefined, { epoch: expect.any(Number) });
    });

    test('records publish history as feed-update', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: 'o', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockUpdateFeed.mockResolvedValue({ index: 0 });

      await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: VALID_REF }, 'myapp.eth');

      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'feed-update',
        name: 'blog',
      }));
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({
        status: 'completed',
      }));
    });

    test('records failure in publish history', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: 'o', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockUpdateFeed.mockRejectedValue(new Error('network error'));

      const result = await invokeProvider('swarm_updateFeed', { feedId: 'blog', reference: VALID_REF }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', {
        status: 'failed',
        errorMessage: 'network error',
      });
    });
  });

  describe('swarm_writeFeedEntry', () => {
    function mockPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    function mockFeedCapability(origin, mode = 'app-scoped', keyIndex = 0) {
      mockGetPermission.mockReturnValue({ origin, connectedAt: 1, lastUsed: 1, autoApprove: { publish: false, feeds: false } });
      mockHasFeedGrant.mockReturnValue(true);
      mockGetOriginEntry.mockReturnValue({
        identityMode: mode,
        publisherKeyIndex: keyIndex,
        feeds: {},
      });
    }

    test('rejects missing params', async () => {
      const result = await invokeProvider('swarm_writeFeedEntry', null, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects missing name', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_writeFeedEntry', { data: 'hello' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects missing data', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects invalid index (negative)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: -1 }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects invalid index (non-integer)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: 1.5 }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects without permission', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');
      expect(result.error.code).toBe(4100);
    });

    test('rejects without feed grant', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockHasFeedGrant.mockReturnValue(false);
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');
      expect(result.error.code).toBe(4100);
      expect(result.error.message).toBe('The origin is not authorized for this operation');
      expect(result.error.data.reason).toBe('feed_not_granted');
    });

    test('rejects when feed does not exist', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue(null);
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'nonexistent', data: 'hello' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('feed_not_found');
    });

    test('writes feed entry successfully', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockResolvedValue({ index: 0 });

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');

      expect(result.result).toEqual({ index: 0 });
      expect(mockWriteFeedPayload).toHaveBeenCalledWith('0xkey', 'myapp.eth/feed', 'hello', { index: undefined, epoch: expect.any(Number) });
    });

    test('writes feed entry with the identity that created the feed', async () => {
      mockV2FeedCapability('myapp.eth', 'app-scoped:2');
      mockGetFeed.mockReturnValue({
        topic: 't',
        owner: '0xOwner',
        manifestReference: 'm',
        identityId: 'app-scoped:1',
      });
      mockPreFlightOk();
      mockGetPublisherKey.mockImplementation(async (index) => ({ privateKey: `0xkey${index}` }));
      mockWriteFeedPayload.mockResolvedValue({ index: 0 });

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');

      expect(result.result).toEqual({ index: 0 });
      expect(mockGetPublisherKey).toHaveBeenCalledWith(1);
      expect(mockWriteFeedPayload).toHaveBeenCalledWith('0xkey1', 'myapp.eth/feed', 'hello', { index: undefined, epoch: expect.any(Number) });
    });

    test('passes explicit index to writeFeedPayload', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockResolvedValue({ index: 5 });

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: 5 }, 'myapp.eth');

      expect(result.result).toEqual({ index: 5 });
      expect(mockWriteFeedPayload).toHaveBeenCalledWith('0xkey', 'myapp.eth/feed', 'hello', { index: 5, epoch: expect.any(Number) });
    });

    test('records publish history on success', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockResolvedValue({ index: 0 });

      await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');

      expect(mockAddEntry).toHaveBeenCalledWith(expect.objectContaining({
        type: 'feed-entry',
        name: 'feed',
        status: 'uploading',
      }));
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', expect.objectContaining({ status: 'completed' }));
    });

    test('records failure in publish history', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockRejectedValue(new Error('upload failed'));

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello' }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(mockUpdateEntry).toHaveBeenCalledWith('test-id', {
        status: 'failed',
        errorMessage: 'upload failed',
      });
    });

    test('translates index_already_exists error', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      const err = new Error('Feed entry already exists at index 0');
      err.reason = 'index_already_exists';
      mockWriteFeedPayload.mockRejectedValue(err);

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: 0 }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('index_already_exists');
    });

    test('a node error from the overwrite check is a retryable -32603, not a free index (#1054)', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      // feed-service throws the node's 500 for the entry instead of writing.
      mockWriteFeedPayload.mockRejectedValue(
        Object.assign(new Error('Internal Server Error: read chunk failed'), { status: 500 })
      );

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: 0 }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(result.error.message).toBe('Internal Server Error: read chunk failed');
      expect(result.error.data).toBeUndefined();
    });

    test('an empty payload refused by feed-service says so, not that it is too large', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      // feed-service's own refusal of the page's payload, marked by reason.
      mockWriteFeedPayload.mockRejectedValue(
        Object.assign(new Error('A feed entry needs at least 1 byte of data'), { reason: 'payload_too_large' })
      );

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: '' }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.message).toBe('A feed entry needs at least 1 byte of data');
      expect(result.error.data).toEqual({ reason: 'payload_too_large' });
    });

    test.each([
      // bee-js's text for a node's malformed (4,202-byte) chunk.
      ['payload size 4097 exceeds maximum chunk payload size 4096'],
      ['chunk too large'],
    ])('a node error that reads "%s" stays a retryable -32603 (#1054)', async (message) => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockRejectedValue(new Error(message));

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: 'hello', index: 0 }, 'myapp.eth');

      expect(result.error.code).toBe(-32603);
      expect(result.error.message).toBe(message);
    });

    test('accepts binary data', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockResolvedValue({ index: 0 });

      const buf = Buffer.from([1, 2, 3]);
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data: buf }, 'myapp.eth');

      expect(result.result).toEqual({ index: 0 });
    });

    // publishData's limit applies to feed entries too (#1053), counted in
    // bytes: 'é' is two UTF-8 bytes.
    test.each([
      ['a string', 'x'.repeat(LIMITS.maxDataBytes - 1) + 'é'],
      ['binary data', new Uint8Array(LIMITS.maxDataBytes + 1)],
    ])('refuses %s one byte over maxDataBytes before anything is written', async (_label, data) => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });

      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.message).toBe(`Payload exceeds maximum size of ${LIMITS.maxDataBytes} bytes`);
      expect(result.error.data).toEqual({
        reason: 'payload_too_large',
        limit: LIMITS.maxDataBytes,
        actual: LIMITS.maxDataBytes + 1,
      });
      expect(mockGetPublisherKey).not.toHaveBeenCalled();
      expect(mockWriteFeedPayload).not.toHaveBeenCalled();
    });

    test('writes a payload of exactly maxDataBytes', async () => {
      mockFeedCapability('myapp.eth');
      mockGetFeed.mockReturnValue({ topic: 't', owner: '0xOwner', manifestReference: 'm' });
      mockPreFlightOk();
      mockGetPublisherKey.mockResolvedValue({ privateKey: '0xkey' });
      mockWriteFeedPayload.mockResolvedValue({ index: 0 });

      const data = new Uint8Array(LIMITS.maxDataBytes);
      const result = await invokeProvider('swarm_writeFeedEntry', { name: 'feed', data }, 'myapp.eth');

      expect(result.result).toEqual({ index: 0 });
      expect(mockWriteFeedPayload).toHaveBeenCalledTimes(1);
    });
  });

  describe('swarm_readFeedEntry', () => {
    const VALID_TOPIC = 'ab'.repeat(32);
    const VALID_OWNER = '0x' + 'cd'.repeat(20);

    test('rejects missing params', async () => {
      const result = await invokeProvider('swarm_readFeedEntry', null, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('rejects when both topic and name provided', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, name: 'feed', owner: VALID_OWNER }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.message).toContain('either topic or name');
    });

    test('rejects when neither topic nor name provided', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { owner: VALID_OWNER }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.message).toContain('Either topic or name');
    });

    test('rejects invalid topic hex', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { topic: 'not-hex', owner: VALID_OWNER }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_topic');
    });

    test('rejects missing owner with topic', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_owner');
    });

    test('rejects invalid owner address', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: 'bad' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('invalid_owner');
    });

    test('rejects invalid index', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER, index: -1 }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
    });

    test('does NOT require connection permission (public data read)', async () => {
      // Feeds are public Swarm data — readable from any Bee gateway without
      // auth. Gating this behind requestAccess would force prompts for
      // passive use cases like viewing on-chain-discovered profile feeds.
      mockGetPermission.mockReturnValue(null);
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // /node
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('public data'),
        index: 0,
        nextIndex: 1,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');

      expect(result.result).toBeDefined();
      expect(result.result.data).toBeTruthy();
      expect(result.error).toBeUndefined();
    });

    test('does NOT require feed grant', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockHasFeedGrant.mockReturnValue(false); // no feed grant
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // /node
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('test data'),
        index: 0,
        nextIndex: 1,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');

      // Should succeed — no feed grant needed for reads
      expect(result.result).toBeDefined();
      expect(result.result.data).toBeTruthy();
    });

    test('reads entry with topic + owner and returns base64', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('hello world'),
        index: 3,
        nextIndex: 4,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');

      expect(result.result.data).toBe(Buffer.from('hello world').toString('base64'));
      expect(result.result.encoding).toBe('base64');
      expect(result.result.index).toBe(3);
      expect(result.result.nextIndex).toBe(4);
    });

    test('reads specific index', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('index 5 data'),
        index: 5,
        nextIndex: null,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER, index: 5 }, 'myapp.eth');

      expect(result.result.index).toBe(5);
      expect(result.result.nextIndex).toBeNull();
      expect(mockReadFeedPayload).toHaveBeenCalledWith(
        'cd'.repeat(20),
        expect.any(MockTopic),
        5,
        expect.objectContaining({ maxBytes: 5 * 1024 * 1024 }),
      );
    });

    test('reads with name and infers owner from feed store', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetFeed.mockReturnValue({ topic: 'topichex', owner: '0x' + 'ee'.repeat(20), manifestReference: 'm' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('my data'),
        index: 0,
        nextIndex: 1,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { name: 'my-feed' }, 'myapp.eth');

      expect(result.result).toBeDefined();
      expect(mockReadFeedPayload).toHaveBeenCalledWith(
        'ee'.repeat(20),
        expect.any(MockTopic),
        undefined,
        expect.objectContaining({ maxBytes: 5 * 1024 * 1024 }),
      );
    });

    test('rejects name without owner when feed not in store', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetFeed.mockReturnValue(null);
      const result = await invokeProvider('swarm_readFeedEntry', { name: 'nonexistent' }, 'myapp.eth');
      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('feed_not_found');
    });

    test('reads with name + explicit owner', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('other user data'),
        index: 10,
        nextIndex: 11,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { name: 'feed', owner: VALID_OWNER }, 'myapp.eth');

      expect(result.result.index).toBe(10);
      // Should NOT have looked up feed store — owner was explicit
      expect(mockGetFeed).not.toHaveBeenCalled();
    });

    test('translates feed_empty error', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      const err = new Error('Feed is empty');
      err.reason = 'feed_empty';
      mockReadFeedPayload.mockRejectedValue(err);

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('feed_empty');
    });

    test('translates entry_not_found error', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      const err = new Error('Feed entry not found at index 99');
      err.reason = 'entry_not_found';
      mockReadFeedPayload.mockRejectedValue(err);

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER, index: 99 }, 'myapp.eth');

      expect(result.error.code).toBe(-32602);
      expect(result.error.data.reason).toBe('entry_not_found');
    });

    describe('the read budget (#1051)', () => {
      const KIB = 1024;

      beforeEach(() => {
        mockGetPermission.mockReturnValue(null);
        mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
        global.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
      });
      afterEach(() => {
        global.fetch.mockReset();
      });

      // What feed-service does with the meter, end to end in
      // feed-read-budget.http.test.js: reserve before reading, or give up.
      function readReserving(bytes) {
        mockReadFeedPayload.mockImplementation(async (_owner, _topic, _index, meter) => {
          const refusal = meter.reserve(bytes);
          if (refusal) throw Object.assign(new Error('refused'), { refusal });
          return { payload: Buffer.alloc(bytes), index: 0, nextIndex: 1 };
        });
      }

      test('the meter reserves against the origin\'s byte budget, before the read', async () => {
        readReserving(400 * KIB);
        const first = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        expect(Buffer.from(first.result.data, 'base64')).toHaveLength(400 * KIB);

        const second = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        expect(second.error.code).toBe(-32602);
        expect(second.error.data).toMatchObject({ reason: 'rate_limited', maxBytes: 512 * KIB });

        // The refused 400 KiB were never reserved: 112 KiB are left.
        readReserving(100 * KIB);
        const third = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        expect(third.result).toBeDefined();
      });

      test('nothing more is charged after the read', async () => {
        readReserving(512 * KIB);
        const whole = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        // The whole budget, reserved once: not charged a second time.
        expect(whole.result).toBeDefined();
      });

      test('the meter\'s limit is the origin\'s byte budget', async () => {
        await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        expect(mockReadFeedPayload.mock.calls[0][3].maxBytes).toBe(512 * KIB);
      });

      test('an entry larger than the budget is data_too_large', async () => {
        const tooLarge = Object.assign(new Error('Feed entry exceeds the maximum read size of 524288 bytes'), {
          reason: 'data_too_large',
          limit: 512 * KIB,
          actual: 10 * 1024 * KIB,
        });
        mockReadFeedPayload.mockRejectedValueOnce(tooLarge);
        const known = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER, index: 2 }, 'unknown.eth');
        expect(known.error.code).toBe(-32602);
        expect(known.error.message).toBe('Feed entry exceeds the maximum read size of 524288 bytes');
        expect(known.error.data).toEqual({ reason: 'data_too_large', limit: 512 * KIB, actual: 10 * 1024 * KIB });

        // A body with no declared length: its size is not known.
        delete tooLarge.actual;
        mockReadFeedPayload.mockRejectedValueOnce(tooLarge);
        const unknown = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'unknown.eth');
        expect(unknown.error.data).toEqual({ reason: 'data_too_large', limit: 512 * KIB });
      });
    });

    test('returns NODE_UNAVAILABLE when Bee is not reachable', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');

      expect(result.error.code).toBe(4900);
    });

    test('uses checkBeeReachable (not full pre-flight)', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      // Only mock /node — no /readiness or /stamps needed
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ beeMode: 'ultra-light' }) });
      mockReadFeedPayload.mockResolvedValue({
        payload: Buffer.from('data'),
        index: 0,
        nextIndex: 1,
      });

      const result = await invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');

      // Should succeed even on ultra-light mode — reads don't check mode
      expect(result.result).toBeDefined();
      // fetch should only have been called once (/node)
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    test('a read made during a restart is answered once the node is back (#988)', async () => {
      let settle;
      mockWaitForNodeSettled.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth' });
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
      mockReadFeedPayload.mockResolvedValue({ payload: Buffer.from('data'), index: 0, nextIndex: 1 });

      const read = invokeProvider('swarm_readFeedEntry', { topic: VALID_TOPIC, owner: VALID_OWNER }, 'myapp.eth');
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockReadFeedPayload).not.toHaveBeenCalled();

      settle(true);
      const result = await read;
      expect(result.error).toBeUndefined();
      expect(mockReadFeedPayload).toHaveBeenCalledTimes(1);
    });
  });

  describe('checkBeeReachable', () => {
    test('returns ok when /node responds', async () => {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      const result = await checkBeeReachable();
      expect(result).toEqual({ ok: true });
      // A node that stops answering must not hang the page's read.
      expect(global.fetch).toHaveBeenCalledWith('http://127.0.0.1:1633/node', {
        signal: expect.any(AbortSignal),
      });
    });

    test('returns not-ok when no Bee URL', async () => {
      mockGetBeeApiUrl.mockReturnValue(null);

      const result = await checkBeeReachable();
      expect(result).toEqual({ ok: false, reason: 'node-stopped' });
    });

    test('returns not-ok when /node returns error', async () => {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      const cancel = jest.fn().mockResolvedValue();
      global.fetch.mockResolvedValueOnce({ ok: false, body: { cancel } });

      const result = await checkBeeReachable();
      expect(result).toEqual({ ok: false, reason: 'node-stopped' });
      // The unread body is released, not left streaming until GC.
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    test('returns not-ok when fetch throws', async () => {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockRejectedValueOnce(new Error('network error'));

      const result = await checkBeeReachable();
      expect(result).toEqual({ ok: false, reason: 'node-stopped' });
    });

    test('waits for a node Freedom is restarting before probing it (#988)', async () => {
      let settle;
      mockWaitForNodeSettled.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) });

      const reachable = checkBeeReachable();
      await Promise.resolve();
      expect(mockWaitForNodeSettled).toHaveBeenCalledWith(30_000);
      expect(global.fetch).not.toHaveBeenCalled();

      settle(true);
      await expect(reachable).resolves.toEqual({ ok: true });
    });

    test('reports node-not-ready for a node still restarting after the wait (#988)', async () => {
      mockWaitForNodeSettled.mockResolvedValueOnce(false);
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');

      await expect(checkBeeReachable()).resolves.toEqual({ ok: false, reason: 'node-not-ready' });
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('swarm_listFeeds', () => {
    test('returns empty array for origin with no feeds', async () => {
      mockGetAllFeeds.mockReturnValue({});
      const result = await invokeProvider('swarm_listFeeds', {}, 'newapp.eth');
      expect(result.result).toEqual([]);
      expect(result.error).toBeUndefined();
    });

    test('returns array of feed records with full coordinates', async () => {
      mockGetAllFeeds.mockReturnValue({
        'user-feed': {
          topic: 'a1b2c3',
          owner: '0xOwner1',
          manifestReference: 'mref1',
          createdAt: 1000,
          lastUpdated: 2000,
          lastReference: 'ref1',
        },
        'comments': {
          topic: 'd4e5f6',
          owner: '0xOwner1',
          manifestReference: 'mref2',
          createdAt: 1500,
          lastUpdated: null,
          lastReference: null,
        },
      });

      const result = await invokeProvider('swarm_listFeeds', {}, 'myapp.eth');

      expect(result.result).toHaveLength(2);
      expect(result.result).toContainEqual({
        name: 'user-feed',
        topic: 'a1b2c3',
        owner: '0xOwner1',
        manifestReference: 'mref1',
        bzzUrl: 'bzz://mref1',
        createdAt: 1000,
        lastUpdated: 2000,
        lastReference: 'ref1',
      });
      expect(result.result).toContainEqual({
        name: 'comments',
        topic: 'd4e5f6',
        owner: '0xOwner1',
        manifestReference: 'mref2',
        bzzUrl: 'bzz://mref2',
        createdAt: 1500,
        lastUpdated: null,
        lastReference: null,
      });
    });

    test('does NOT require connection permission (origin-scoped introspection)', async () => {
      // After revocation an origin should still be able to introspect its
      // preserved feed records — the metadata persists by design so a
      // re-granted origin sees its prior feeds, and listing them doesn't
      // leak anything beyond what the origin already created.
      mockGetPermission.mockReturnValue(null);
      mockGetAllFeeds.mockReturnValue({
        'user-feed': {
          topic: 'a1b2c3',
          owner: '0xOwner',
          manifestReference: 'mref',
          createdAt: 1000,
          lastUpdated: null,
          lastReference: null,
        },
      });

      const result = await invokeProvider('swarm_listFeeds', {}, 'revoked.eth');

      expect(result.result).toHaveLength(1);
      expect(result.error).toBeUndefined();
    });

    test('scopes results to caller origin', async () => {
      mockGetAllFeeds.mockReturnValue({});
      await invokeProvider('swarm_listFeeds', {}, 'specific-origin.eth');
      expect(mockGetAllFeeds).toHaveBeenCalledWith('specific-origin.eth');
    });
  });

  describe('storage extension (#1405)', () => {
    const ORIGIN = 'https://storage.example';
    const BATCH = 'ab'.repeat(32);
    const RELAY = 'wss://relay.storage.example/chunks/stream';
    const OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
    const USER_APPROVED = { approval: 'user' };

    beforeEach(() => {
      mockGetPermission.mockReturnValue({ origin: ORIGIN });
      mockHasStorageGrant.mockReset().mockReturnValue(true);
      mockGetStorageBatches.mockReset().mockReturnValue([]);
      mockRecordStorageBatch.mockReset().mockReturnValue(true);
      mockRemoveStorageBatch.mockReset().mockReturnValue(true);
      mockFindStorageBatchOrigin.mockReset().mockReturnValue(null);
      mockGetStamps.mockReset().mockResolvedValue([]);
      mockStorage.getStorageOwner.mockReset().mockReturnValue({
        ok: true,
        value: { owner: OWNER, identityMode: 'bee-wallet' },
      });
      mockStorage.describeAddBatch.mockReset().mockResolvedValue({
        ok: true,
        value: { batchId: BATCH, owner: OWNER, depth: 22, expiresAt: null, relay: RELAY },
      });
      mockStorage.connectBatch.mockReset().mockResolvedValue({ ok: true });
      mockStorage.signIn.mockReset();
    });

    test('every method needs the storage grant', async () => {
      mockHasStorageGrant.mockReturnValue(false);
      for (const method of ['swarm_getStorageOwner', 'swarm_addBatch', 'swarm_getStorageStatus', 'swarm_signIn']) {
        const result = await invokeProvider(method, {}, ORIGIN);
        expect(result.error).toMatchObject({ code: 4100, data: { reason: 'storage_not_granted' } });
      }
      expect(mockStorage.connectBatch).not.toHaveBeenCalled();
    });

    test('swarm_getStorageOwner answers the node wallet', async () => {
      const result = await invokeProvider('swarm_getStorageOwner', undefined, ORIGIN);
      expect(result.result).toEqual({ owner: OWNER, identityMode: 'bee-wallet' });
    });

    test('a locked vault is -32603 vault_locked, so the site can ask the user to unlock', async () => {
      mockStorage.getStorageOwner.mockReturnValue({
        ok: false,
        code: -32603,
        reason: 'vault_locked',
        message: 'Vault is locked',
      });
      const result = await invokeProvider('swarm_getStorageOwner', undefined, ORIGIN);
      expect(result.error).toEqual({
        code: -32603,
        message: 'Vault is locked',
        data: { reason: 'vault_locked' },
      });
    });

    test('swarm_addBatch has the node adopt a checked batch and remembers it', async () => {
      mockGetStamps.mockResolvedValue([
        {
          batchId: BATCH,
          depth: 22,
          usable: true,
          sizeBytes: 7_700_000_000,
          remainingBytes: 7_000_000_000,
          fullness: 0.25,
          stampedChunks: 1000,
          expiresApprox: '2026-12-31T00:00:00.000Z',
          relay: RELAY,
        },
      ]);
      const result = await invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN, USER_APPROVED);
      expect(mockStorage.connectBatch).toHaveBeenCalledWith({ batchId: BATCH, relay: RELAY });
      expect(mockRecordStorageBatch).toHaveBeenCalledWith(ORIGIN, BATCH, RELAY);
      expect(result.result.added).toBe(true);
      // The status as the node reports it right after.
      mockGetStorageBatches.mockReturnValue([{ batchId: BATCH, relay: RELAY }]);
      const status = await invokeProvider('swarm_getStorageStatus', undefined, ORIGIN);
      expect(status.result.batches).toEqual([
        {
          batchId: BATCH,
          owner: OWNER,
          depth: 22,
          capacityBytes: 7_700_000_000,
          usedBytes: 4_096_000,
          fullness: 0.25,
          expiresAt: '2026-12-31T00:00:00.000Z',
          relay: RELAY,
          usable: true,
          reason: null,
        },
      ]);
    });

    test('swarm_addBatch refuses what the chain check refuses, before the node sees it', async () => {
      mockStorage.describeAddBatch.mockResolvedValue({
        ok: false,
        code: -32602,
        reason: 'not_batch_owner',
        message: 'The batch is owned by another address',
      });
      const result = await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      expect(result.error).toMatchObject({ code: -32602, data: { reason: 'not_batch_owner' } });
      expect(mockStorage.connectBatch).not.toHaveBeenCalled();
      expect(mockRecordStorageBatch).not.toHaveBeenCalled();
    });

    test('swarm_addBatch has main describe the batch for this origin, with the claim lookup', async () => {
      await invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN, USER_APPROVED);
      expect(mockStorage.describeAddBatch).toHaveBeenCalledWith(
        { batchId: BATCH, relay: RELAY },
        { origin: ORIGIN, claimedBy: expect.any(Function) }
      );
      const { claimedBy } = mockStorage.describeAddBatch.mock.calls[0][1];
      mockFindStorageBatchOrigin.mockReturnValue('https://a.example');
      expect(claimedBy(BATCH)).toBe('https://a.example');
      expect(mockFindStorageBatchOrigin).toHaveBeenCalledWith(BATCH);
    });

    test('swarm_addBatch maps a node that cannot adopt batches to 4900, and drops its claim', async () => {
      mockStorage.connectBatch.mockResolvedValue({
        ok: false,
        code: 4900,
        reason: 'node-not-ready',
        message: 'This node cannot adopt batches yet; update Ant',
      });
      const result = await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      expect(result.error).toMatchObject({ code: 4900, data: { reason: 'node-not-ready' } });
      // Claimed before the node was asked, dropped on its refusal.
      expect(mockRecordStorageBatch).toHaveBeenCalledWith(ORIGIN, BATCH, RELAY);
      expect(mockRemoveStorageBatch).toHaveBeenCalledWith(ORIGIN, BATCH);
    });

    test('a connect with no answer keeps the claim, so this origin can retry and no other can', async () => {
      mockStorage.connectBatch.mockResolvedValue({
        ok: false,
        code: 4900,
        reason: 'node-not-ready',
        message: 'timed out',
        uncertain: true,
      });
      const result = await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      expect(result.error).toMatchObject({ code: 4900 });
      expect(mockRecordStorageBatch).toHaveBeenCalledWith(ORIGIN, BATCH, RELAY);
      expect(mockRemoveStorageBatch).not.toHaveBeenCalled();
    });

    test('a re-add by the origin that added the batch keeps its record, and its relay when none is given', async () => {
      mockGetStorageBatches.mockReturnValue([{ batchId: BATCH, relay: RELAY }]);
      mockFindStorageBatchOrigin.mockReturnValue(ORIGIN);
      mockStorage.describeAddBatch.mockResolvedValue({
        ok: true,
        value: { batchId: BATCH, owner: OWNER, depth: 22, expiresAt: null, relay: null },
      });
      mockStorage.connectBatch.mockResolvedValue({ ok: false, code: 4900, reason: 'node-not-ready', message: 'x' });
      await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      // A refused re-add doesn't drop the earlier record.
      expect(mockRemoveStorageBatch).not.toHaveBeenCalled();
      expect(mockRecordStorageBatch).not.toHaveBeenCalled();

      mockStorage.connectBatch.mockResolvedValue({ ok: true });
      await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      expect(mockRecordStorageBatch).toHaveBeenCalledWith(ORIGIN, BATCH, RELAY);
    });

    // R1-F1: Ant's connect re-binds a registered batch's relay, and the
    // per-origin queue doesn't order two origins. The claim is taken in the
    // tick the re-check passes, so the second origin is refused instead of
    // re-binding the first one's batch to its own relay.
    test('two origins adding the same batch at once: one claims it, the other is refused', async () => {
      const claims = new Map();
      mockFindStorageBatchOrigin.mockImplementation((id) => claims.get(id) ?? null);
      mockRecordStorageBatch.mockImplementation((origin, id) => {
        claims.set(id, origin);
        return true;
      });
      mockRemoveStorageBatch.mockImplementation((origin, id) => {
        if (claims.get(id) === origin) claims.delete(id);
        return true;
      });
      // Both describe (the chain and node reads) before either claims.
      mockStorage.describeAddBatch.mockImplementation(async ({ batchId, relay }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ok: true, value: { batchId, owner: OWNER, depth: 22, expiresAt: null, relay } };
      });
      mockStorage.connectBatch.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ok: true };
      });
      const OTHER = 'https://other.example';
      const OTHER_RELAY = 'wss://other.example/chunks/stream';
      const [a, b] = await Promise.all([
        invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN, USER_APPROVED),
        invokeProvider('swarm_addBatch', { batchId: BATCH, relay: OTHER_RELAY }, OTHER, USER_APPROVED),
      ]);
      expect(a.result?.added).toBe(true);
      expect(b.error).toMatchObject({ code: -32602, data: { reason: 'batch_in_use' } });
      expect(mockStorage.connectBatch).toHaveBeenCalledTimes(1);
      expect(mockStorage.connectBatch).toHaveBeenCalledWith({ batchId: BATCH, relay: RELAY });
      expect(claims.get(BATCH)).toBe(ORIGIN);
    });

    // R2-M1: batch owners are public, so a site with the storage
    // auto-approve could claim a batch another site's provider bought for
    // the node wallet. Only a re-add runs without the user's yes.
    test('a first add needs the user\'s approval; the auto-approve answers only a re-add', async () => {
      for (const meta of [undefined, { webContentsId: 41 }, { approval: 'auto' }]) {
        const refused = await invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN, meta);
        expect(refused.error).toMatchObject({ code: 4100 });
      }
      const unasked = await invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN);
      expect(unasked.error.data).toEqual({ reason: 'batch_not_approved' });
      expect(mockRecordStorageBatch).not.toHaveBeenCalled();
      expect(mockStorage.connectBatch).not.toHaveBeenCalled();

      // This origin added it before: a new relay or a retry may run unasked.
      mockGetStorageBatches.mockReturnValue([{ batchId: BATCH, relay: null }]);
      mockFindStorageBatchOrigin.mockReturnValue(ORIGIN);
      const readded = await invokeProvider('swarm_addBatch', { batchId: BATCH, relay: RELAY }, ORIGIN);
      expect(readded.result?.added).toBe(true);
      expect(mockStorage.connectBatch).toHaveBeenCalledWith({ batchId: BATCH, relay: RELAY });
    });

    test('an origin may add at most maxStorageBatchesPerOrigin batches', async () => {
      mockGetStorageBatches.mockReturnValue(
        Array.from({ length: LIMITS.maxStorageBatchesPerOrigin }, (_, i) => ({
          batchId: i.toString(16).padStart(64, '0'),
          relay: null,
        })),
      );
      const result = await invokeProvider('swarm_addBatch', { batchId: BATCH }, ORIGIN, USER_APPROVED);
      expect(result.error).toMatchObject({ code: -32602, data: { reason: 'limit_exceeded' } });
      expect(mockStorage.connectBatch).not.toHaveBeenCalled();
    });

    test('concurrent swarm_addBatch calls cannot pass the limit together', async () => {
      const recorded = [];
      mockGetStorageBatches.mockImplementation(() => recorded.map((batchId) => ({ batchId, relay: null })));
      // Keyed by batch, like the real record (claimed, then updated on success).
      mockRecordStorageBatch.mockImplementation((_origin, batchId) => {
        if (!recorded.includes(batchId)) recorded.push(batchId);
        return true;
      });
      mockStorage.describeAddBatch.mockImplementation(async ({ batchId }) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { ok: true, value: { batchId, owner: OWNER, depth: 22, expiresAt: null, relay: null } };
      });
      mockStorage.connectBatch.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { ok: true };
      });
      const ids = Array.from({ length: 30 }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
      const results = await Promise.all(ids.map((batchId) => invokeProvider('swarm_addBatch', { batchId }, ORIGIN, USER_APPROVED)));
      const accepted = results.filter((r) => r.result?.added);
      const refused = results.filter((r) => r.error?.data?.reason === 'limit_exceeded');
      expect(accepted).toHaveLength(LIMITS.maxStorageBatchesPerOrigin);
      expect(refused).toHaveLength(30 - LIMITS.maxStorageBatchesPerOrigin);
      expect(recorded).toHaveLength(LIMITS.maxStorageBatchesPerOrigin);
      expect(mockStorage.connectBatch).toHaveBeenCalledTimes(LIMITS.maxStorageBatchesPerOrigin);
    });

    test('swarm_signIn signs for the origin it was asked from', async () => {
      mockStorage.signIn.mockResolvedValue({
        ok: true,
        value: { message: 'm', signature: '0x00', address: OWNER },
      });
      const result = await invokeProvider('swarm_signIn', { nonce: 'abcdefgh1234' }, ORIGIN);
      expect(mockStorage.signIn).toHaveBeenCalledWith(ORIGIN, { nonce: 'abcdefgh1234' });
      expect(result.result.address).toBe(OWNER);
    });

    test('canPublish never promises a write the pre-flight refuses, relay batch or not', async () => {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPermission.mockReturnValue({
        origin: ORIGIN,
        autoApprove: { publish: true, feeds: false, signing: false, messaging: false, storage: false },
      });
      mockGetPublishReadiness.mockResolvedValue({ ok: false, reason: 'ultra-light-mode' });
      mockGetStorageBatches.mockReturnValue([{ batchId: BATCH, relay: RELAY }]);
      mockGetStamps.mockResolvedValue([
        { batchId: BATCH, usable: true, sizeBytes: 1, remainingBytes: 1, relay: RELAY },
      ]);
      const caps = await invokeProvider('swarm_getCapabilities', {}, ORIGIN);
      expect(caps.result).toMatchObject({ canPublish: false, reason: 'ultra-light-mode' });
      const publish = await invokeProvider('swarm_publishData', { data: 'hi', contentType: 'text/plain' }, ORIGIN);
      expect(publish.error).toMatchObject({ code: 4900, data: { reason: 'ultra-light-mode' } });
    });
  });

  describe('messaging extension', () => {
    const ORIGIN = 'myapp.eth';
    const GSOC_ADDRESS = 'ab'.repeat(32);
    const PSS_TOPIC_HEX = 'cd'.repeat(32);
    const RECIPIENT = '02' + 'ef'.repeat(32);
    const META = { webContentsId: 7 };

    function mockConnected() {
      mockGetPermission.mockReturnValue({
        origin: ORIGIN,
        connectedAt: 1,
        lastUsed: 1,
        autoApprove: { publish: false, feeds: false, signing: false, messaging: false },
      });
    }

    function mockMessagingGranted() {
      mockConnected();
      mockHasMessagingGrant.mockReturnValue(true);
    }

    function mockReachable() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      global.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ beeMode: 'light' }) });
    }

    function mockSendPreFlightOk() {
      mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');
      mockGetPublishReadiness.mockResolvedValueOnce({ ok: true });
    }

    describe('capabilities', () => {
      test('advertise the messaging feature and limits', async () => {
        mockGetBeeApiUrl.mockReturnValue(null);
        const result = await invokeProvider('swarm_getCapabilities', {}, ORIGIN);
        expect(result.result.features).toContain('messaging');
        expect(result.result.limits.maxMessageBytes).toBe(4000);
        expect(result.result.limits.maxTargetDepth).toBe(3);
        expect(result.result.limits.maxSubscriptions).toBe(32);
      });
    });

    describe('swarm_getMessagingIdentity', () => {
      test('requires connection permission', async () => {
        mockGetPermission.mockReturnValue(null);
        const result = await invokeProvider('swarm_getMessagingIdentity', {}, ORIGIN);
        expect(result.error.code).toBe(4100);
        expect(result.error.data.reason).toBe('not_connected');
      });

      test('requires the messaging grant', async () => {
        mockConnected();
        mockHasMessagingGrant.mockReturnValue(false);
        const result = await invokeProvider('swarm_getMessagingIdentity', {}, ORIGIN);
        expect(result.error.code).toBe(4100);
        expect(result.error.data.reason).toBe('messaging_not_granted');
      });

      test('returns the compressed key and a truncated pssTarget, never the overlay', async () => {
        mockMessagingGranted();
        mockReachable();
        mockGetMessagingIdentity.mockResolvedValue({
          pssPublicKey: RECIPIENT,
          overlay: 'ff'.repeat(32),
        });

        const result = await invokeProvider('swarm_getMessagingIdentity', {}, ORIGIN);
        expect(result.result.pssPublicKey).toBe(RECIPIENT);
        expect(result.result.pssTarget).toBe('ffff'); // 2 bytes (L=16 convention), not 32
        expect(result.result.identityMode).toBe('bee-wallet');
        expect(JSON.stringify(result.result)).not.toContain('ff'.repeat(32));
      });
    });

    describe('swarm_sendPss', () => {
      const validParams = { topic: 'dm:alice', recipient: RECIPIENT, targets: 'aabb', data: 'hi' };

      test('rejects an invalid recipient', async () => {
        const result = await invokeProvider('swarm_sendPss', { ...validParams, recipient: 'zz' }, ORIGIN);
        expect(result.error.data.reason).toBe('invalid_recipient');
      });

      test('accepts only a compressed key: not x ‖ y, uncompressed, or prefixless (#1062)', async () => {
        mockMessagingGranted();
        const xy = 'ef'.repeat(64);
        for (const recipient of [xy, `04${xy}`, `0x${xy}`, 'ef'.repeat(32), `04${'ef'.repeat(32)}`, `${RECIPIENT}ef`]) {
          const result = await invokeProvider('swarm_sendPss', { ...validParams, recipient }, ORIGIN);
          expect(result.error.data.reason).toBe('invalid_recipient');
        }
        expect(mockSendPss).not.toHaveBeenCalled();
      });

      test('requires targets (2-3 whole bytes of hex)', async () => {
        // undefined/empty, odd hex, 1-byte (below the storability floor),
        // and 4-byte (over the mining cap) are all invalid_target.
        for (const targets of [undefined, '', 'a', 'aa', 'aabbc', 'aazz', 'aa bb', 'aabbccdd']) {
          const result = await invokeProvider('swarm_sendPss', { ...validParams, targets }, ORIGIN);
          expect(result.error.data.reason).toBe('invalid_target');
        }
      });

      test('refuses an oversize targets string before any regexp scans it', async () => {
        // A grouped-loop hex pattern on megabytes of input overflows V8's
        // regexp backtrack stack once the isolate stops optimising regexps
        // (#478): the page would get an internal error, not invalid_target.
        const targets = 'ab'.repeat(1.5 * 1024 * 1024); // 3 MB of valid hex
        const testSpy = jest.spyOn(RegExp.prototype, 'test');
        try {
          const result = await invokeProvider('swarm_sendPss', { ...validParams, targets }, ORIGIN);
          expect(result.error.data.reason).toBe('invalid_target');
          expect(testSpy.mock.calls.some(([input]) => input === targets)).toBe(false);
        } finally {
          testSpy.mockRestore();
        }
      });

      test('accepts 2-byte and 3-byte targets', async () => {
        mockMessagingGranted();
        mockSendPss.mockResolvedValue();
        for (const targets of ['aabb', 'aabbcc']) {
          mockSendPreFlightOk(); // preflight fetches are one-shot per send
          const result = await invokeProvider('swarm_sendPss', { ...validParams, targets }, ORIGIN);
          expect(result.result).toEqual({ sent: true });
        }
      });

      test('rejects an oversize payload with payload_too_large', async () => {
        const result = await invokeProvider(
          'swarm_sendPss',
          { ...validParams, data: 'x'.repeat(4001) },
          ORIGIN
        );
        expect(result.error.code).toBe(-32602);
        expect(result.error.data.reason).toBe('payload_too_large');
      });

      test('requires the messaging grant', async () => {
        mockConnected();
        mockHasMessagingGrant.mockReturnValue(false);
        const result = await invokeProvider('swarm_sendPss', validParams, ORIGIN);
        expect(result.error.data.reason).toBe('messaging_not_granted');
      });

      test('sends with normalized targets and recipient', async () => {
        mockMessagingGranted();
        mockSendPreFlightOk();
        mockSendPss.mockResolvedValue();

        const result = await invokeProvider(
          'swarm_sendPss',
          { ...validParams, targets: 'AABB', recipient: `0x${RECIPIENT.toUpperCase()}` },
          ORIGIN
        );
        expect(result.result).toEqual({ sent: true });
        expect(mockSendPss).toHaveBeenCalledWith({
          topic: 'dm:alice',
          targets: 'aabb',
          recipient: RECIPIENT,
          data: expect.any(Buffer),
        });
      });

      test('accepts an empty payload (trojan framing carries a length)', async () => {
        mockMessagingGranted();
        mockSendPreFlightOk();
        mockSendPss.mockResolvedValue();

        const result = await invokeProvider('swarm_sendPss', { ...validParams, data: '' }, ORIGIN);
        expect(result.result).toEqual({ sent: true });
        expect(mockSendPss.mock.calls[0][0].data).toHaveLength(0);
      });
    });

    describe('swarm_sendGsoc', () => {
      test('rejects raw-address sends (no key to sign with)', async () => {
        const result = await invokeProvider('swarm_sendGsoc', { address: GSOC_ADDRESS, data: 'x' }, ORIGIN);
        expect(result.error.data.reason).toBe('invalid_address');
      });

      test('rejects a missing topic', async () => {
        const result = await invokeProvider('swarm_sendGsoc', { data: 'x' }, ORIGIN);
        expect(result.error.data.reason).toBe('invalid_topic');
      });

      test('rejects an empty payload with invalid_payload (empty SOC is inexpressible)', async () => {
        const result = await invokeProvider('swarm_sendGsoc', { topic: 't', data: '' }, ORIGIN);
        expect(result.error.code).toBe(-32602);
        expect(result.error.data.reason).toBe('invalid_payload');
      });

      test('sends and returns the derived address', async () => {
        mockMessagingGranted();
        mockSendPreFlightOk();
        mockSendGsoc.mockResolvedValue({ address: GSOC_ADDRESS });

        const result = await invokeProvider('swarm_sendGsoc', { topic: 'room:doc', data: 'hello' }, ORIGIN);
        expect(result.result).toEqual({ sent: true, address: GSOC_ADDRESS });
        expect(mockSendGsoc).toHaveBeenCalledWith({ topic: 'room:doc', data: expect.any(Buffer), origin: ORIGIN });
      });

      test('a new-topic budget refusal reaches the page as rate_limited (#503)', async () => {
        mockMessagingGranted();
        mockSendPreFlightOk();
        const err = new Error('Too many new messaging topics');
        Object.assign(err, { reason: 'topic_rate_limited', limit: 16, windowMs: 60000, retryAfterMs: 12000 });
        mockSendGsoc.mockRejectedValueOnce(err);

        const result = await invokeProvider('swarm_sendGsoc', { topic: 'room:new', data: 'hello' }, ORIGIN);
        expect(result.error.code).toBe(-32602);
        expect(result.error.message).toBe('Too many new messaging topics');
        expect(result.error.data).toEqual({
          reason: 'rate_limited', limit: 16, windowMs: 60000, retryAfterMs: 12000,
        });
      });

      test('a mining timeout is an internal error carrying its reason (#503)', async () => {
        mockMessagingGranted();
        mockSendPreFlightOk();
        const err = new Error('GSOC mining failed: timed out after 15000 ms');
        err.reason = 'gsoc_mining_timeout';
        mockSendGsoc.mockRejectedValueOnce(err);

        const result = await invokeProvider('swarm_sendGsoc', { topic: 'room:new', data: 'hello' }, ORIGIN);
        expect(result.error.code).toBe(-32603);
        expect(result.error.data).toEqual({ reason: 'gsoc_mining_timeout' });
      });
    });

    describe('swarm_subscribe', () => {
      test('rejects an invalid kind', async () => {
        const result = await invokeProvider('swarm_subscribe', { kind: 'feed', topic: 't' }, ORIGIN, META);
        expect(result.error.data.reason).toBe('invalid_kind');
      });

      test('gsoc requires exactly one of topic or address', async () => {
        let result = await invokeProvider('swarm_subscribe', { kind: 'gsoc' }, ORIGIN, META);
        expect(result.error.code).toBe(-32602);
        result = await invokeProvider(
          'swarm_subscribe',
          { kind: 'gsoc', topic: 't', address: GSOC_ADDRESS },
          ORIGIN,
          META
        );
        expect(result.error.code).toBe(-32602);
      });

      test('pss history asks the registry for the mailbox (#1157)', async () => {
        mockMessagingGranted();
        mockReachable();
        mockResolvePssTopicHex.mockReturnValue(PSS_TOPIC_HEX);
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-3' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const result = await invokeProvider(
          'swarm_subscribe',
          { kind: 'pss', topic: 'dm:alice', history: true },
          ORIGIN,
          META
        );
        expect(result.result).toEqual({ subscriptionId: 'sub-3', kind: 'pss', key: PSS_TOPIC_HEX });
        expect(mockRegistrySubscribe).toHaveBeenCalledWith({
          origin: ORIGIN,
          webContentsId: 7,
          kind: 'pss',
          key: PSS_TOPIC_HEX,
          history: true,
        });
      });

      test('history is refused on a node Freedom does not run itself (#1157)', async () => {
        mockMessagingGranted();
        mockIsManagedAntNode.mockReturnValueOnce(false);
        const result = await invokeProvider(
          'swarm_subscribe',
          { kind: 'pss', topic: 'dm:alice', history: true },
          ORIGIN,
          META
        );
        expect(result.error.code).toBe(-32602);
        expect(result.error.data).toEqual({ reason: 'unsupported_option', option: 'history' });
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('history is refused once a starting node settles on reusing a foreign node (#1157)', async () => {
        // Launch: Ant is STARTING (mode NONE), so it may still spawn its own
        // antd. The settle wait inside checkBeeReachable is where the port
        // probe picks a Bee already on the port instead (mode REUSED).
        mockMessagingGranted();
        let settle;
        mockWaitForNodeSettled.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
        mockIsBundledAntNode.mockReturnValue(false);
        mockReachable();
        mockResolvePssTopicHex.mockReturnValue(PSS_TOPIC_HEX);
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const pending = invokeProvider(
          'swarm_subscribe',
          { kind: 'pss', topic: 'dm:alice', history: true },
          ORIGIN,
          META
        );
        await new Promise((r) => setImmediate(r));
        mockIsManagedAntNode.mockReturnValue(false);
        settle(true);
        const result = await pending;

        expect(result.error.code).toBe(-32602);
        expect(result.error.data).toEqual({ reason: 'unsupported_option', option: 'history' });
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('history waits for a starting node and opens once it is Freedom\'s own antd (#1157)', async () => {
        mockMessagingGranted();
        let settle;
        mockWaitForNodeSettled.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
        mockIsBundledAntNode.mockReturnValue(false);
        mockReachable();
        mockResolvePssTopicHex.mockReturnValue(PSS_TOPIC_HEX);
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-4' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const pending = invokeProvider(
          'swarm_subscribe',
          { kind: 'pss', topic: 'dm:alice', history: true },
          ORIGIN,
          META
        );
        await new Promise((r) => setImmediate(r));
        mockIsBundledAntNode.mockReturnValue(true);
        settle(true);
        const result = await pending;

        expect(result.result).toEqual({ subscriptionId: 'sub-4', kind: 'pss', key: PSS_TOPIC_HEX });
        expect(mockRegistrySubscribe).toHaveBeenCalledWith(expect.objectContaining({ history: true }));
      });

      test('history must be a boolean; false is accepted, and gsoc ignores it', async () => {
        mockMessagingGranted();
        let result = await invokeProvider('swarm_subscribe', { kind: 'pss', topic: 't', history: 'yes' }, ORIGIN, META);
        expect(result.error.data.reason).toBe('invalid_params');
        result = await invokeProvider('swarm_subscribe', { kind: 'pss', topic: 't', history: null }, ORIGIN, META);
        expect(result.error.data.reason).toBe('invalid_params');

        mockResolvePssTopicHex.mockReturnValue('ab'.repeat(32));
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-1' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());
        mockReachable();
        result = await invokeProvider('swarm_subscribe', { kind: 'pss', topic: 't', history: false }, ORIGIN, META);
        expect(result.result).toMatchObject({ subscriptionId: 'sub-1', kind: 'pss' });

        expect(mockRegistrySubscribe).toHaveBeenLastCalledWith(expect.not.objectContaining({ history: true }));

        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockReachable();
        result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't', history: true }, ORIGIN, META);
        expect(result.result).toMatchObject({ subscriptionId: 'sub-1', kind: 'gsoc' });
        expect(mockRegistrySubscribe).toHaveBeenLastCalledWith(expect.not.objectContaining({ history: true }));
      });

      test('pss rejects an address param', async () => {
        const result = await invokeProvider(
          'swarm_subscribe',
          { kind: 'pss', address: GSOC_ADDRESS },
          ORIGIN,
          META
        );
        expect(result.error.code).toBe(-32602);
      });

      test('requires the messaging grant', async () => {
        mockConnected();
        mockHasMessagingGrant.mockReturnValue(false);
        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.data.reason).toBe('messaging_not_granted');
      });

      test('gsoc topic subscribe derives the address and registers with the webContents target', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-1' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 'room:doc' }, ORIGIN, META);
        expect(result.result).toEqual({ subscriptionId: 'sub-1', kind: 'gsoc', key: GSOC_ADDRESS });
        expect(mockRegistrySubscribe).toHaveBeenCalledWith({
          origin: ORIGIN,
          webContentsId: 7,
          kind: 'gsoc',
          key: GSOC_ADDRESS,
        });
      });

      test('gsoc topic subscribe charges the derivation to the requesting origin (#503)', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-1' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 'room:doc' }, ORIGIN, META);
        expect(mockDeriveGsoc).toHaveBeenCalledWith('room:doc', { origin: ORIGIN });
      });

      test('gsoc topic subscribe over the new-topic budget is rate_limited and registers nothing (#503)', async () => {
        mockMessagingGranted();
        mockReachable();
        const err = new Error('Too many new messaging topics');
        Object.assign(err, { reason: 'topic_rate_limited', limit: 16, windowMs: 60000, retryAfterMs: 5000 });
        mockDeriveGsoc.mockReset();
        mockDeriveGsoc.mockRejectedValueOnce(err);
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 'room:new' }, ORIGIN, META);
        expect(result.error.code).toBe(-32602);
        expect(result.error.data).toEqual({
          reason: 'rate_limited', limit: 16, windowMs: 60000, retryAfterMs: 5000,
        });
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('pss subscribe resolves the hashed topic as key', async () => {
        mockMessagingGranted();
        mockReachable();
        mockResolvePssTopicHex.mockReturnValue(PSS_TOPIC_HEX);
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-2' });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const result = await invokeProvider('swarm_subscribe', { kind: 'pss', topic: 'dm:alice' }, ORIGIN, META);
        expect(result.result).toEqual({ subscriptionId: 'sub-2', kind: 'pss', key: PSS_TOPIC_HEX });
      });

      test('maps registry cap and node slot refusals to distinct errors', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());
        const capError = new Error('cap');
        capError.reason = 'too_many_subscriptions';
        mockRegistrySubscribe.mockRejectedValueOnce(capError);

        let result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.code).toBe(-32602);
        expect(result.error.data.reason).toBe('too_many_subscriptions');

        mockReachable();
        const slotError = new Error('no lurker slot available');
        slotError.reason = 'node_subscription_limit';
        mockRegistrySubscribe.mockRejectedValueOnce(slotError);

        // Node-wide capacity exhaustion is a retryable 4900, per spec —
        // distinct from the per-origin -32602 cap above.
        result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.code).toBe(4900);
        expect(result.error.data.reason).toBe('node_subscription_limit');
      });

      test('arms teardown before establishment settles', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });

        // Establishment that never settles — a node that stopped answering
        // while its socket reconnects forever.
        mockRegistrySubscribe.mockReturnValue(new Promise(() => {}));
        const listeners = {};
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => PAGE_URL,
          on: (event, handler) => { listeners[event] = handler; },
          once: (event, handler) => { listeners[event] = handler; },
        });

        invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, { webContentsId: 77 });
        await new Promise((resolve) => setImmediate(resolve));

        // Navigating away or closing the tab must tear the pending
        // subscription down even though subscribe() has not returned.
        expect(typeof listeners['did-navigate']).toBe('function');
        listeners['did-navigate']();
        expect(mockRegistryCancelByWebContents).toHaveBeenCalledWith(77);
        mockRegistrySubscribe.mockReset();
      });

      test('maps a stuck or cancelled establishment to a retryable 4900', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockWebContentsFromId.mockReturnValue(fakeWebContents());

        const timeout = new Error('Subscription did not establish within 30000ms');
        timeout.reason = 'establish_timeout';
        mockRegistrySubscribe.mockRejectedValueOnce(timeout);
        let result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.code).toBe(4900);
        expect(result.error.data.reason).toBe('establish_timeout');

        mockReachable();
        const cancelled = new Error('Subscription was cancelled before it was established');
        cancelled.reason = 'subscription_cancelled';
        mockRegistrySubscribe.mockRejectedValueOnce(cancelled);
        result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.code).toBe(4900);
        expect(result.error.data.reason).toBe('subscription_cancelled');
      });

      test('refuses to bind the subscription when the page navigated while we waited', async () => {
        mockMessagingGranted();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockGetBeeApiUrl.mockReturnValue('http://127.0.0.1:1633');

        // The grant prompt and the reachability probe are user-paced: the
        // tab can land on another site before subscribe() resumes. The
        // webview reports the new page from then on.
        let currentUrl = PAGE_URL;
        global.fetch.mockImplementationOnce(async () => {
          currentUrl = 'bzz://evil.eth/index.html';
          return { ok: true, json: async () => ({ beeMode: 'light' }) };
        });
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => currentUrl,
          on: jest.fn(),
          once: jest.fn(),
          send: jest.fn(),
        });

        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);

        // Retryable 4900, same as any other teardown-while-establishing —
        // and crucially no registry entry aimed at the new page.
        expect(result.error.code).toBe(4900);
        expect(result.error.data.reason).toBe('subscription_cancelled');
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('refuses a same-origin cross-document navigation during the awaits', async () => {
        mockMessagingGranted();
        mockReachable();

        // The URL stays on the same origin the whole time (myapp.eth), so the
        // origin re-check passes — but a cross-document navigation fires
        // did-navigate mid-await, replacing the subscribing document. The
        // navigation-epoch snapshot must catch it. Fire the navigation from
        // the (post-reachability, pre-re-check) key-derivation step so the
        // epoch is bumped inside the await window without depending on mock
        // ordering. Use a webContents id no other test uses: the epoch
        // listener attaches once per id and that state is module-level, so a
        // shared id would already be wired to an earlier test's mock.
        const wcId = 90901;
        const listeners = {};
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => PAGE_URL, // same origin throughout
          on: (event, handler) => { listeners[event] = handler; },
          once: (event, handler) => { listeners[event] = handler; },
          send: jest.fn(),
        });
        // Reset first: clearAllMocks() does not drain queued *Once implementations,
        // so an unconsumed mockReturnValueOnce from an earlier test would win here.
        mockDeriveGsoc.mockReset();
        mockDeriveGsoc.mockImplementation(async () => {
          listeners['did-navigate']?.(); // cross-document nav while we waited
          return { address: GSOC_ADDRESS };
        });

        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, { webContentsId: wcId });

        expect(result.error.code).toBe(4900);
        expect(result.error.data.reason).toBe('subscription_cancelled');
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('rejects a webContents that is already gone', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockWebContentsFromId.mockReturnValue(null);

        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, META);
        expect(result.error.code).toBe(-32602);
        expect(mockRegistrySubscribe).not.toHaveBeenCalled();
      });

      test('requires a webContents target from the renderer', async () => {
        mockMessagingGranted();
        const result = await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, undefined);
        expect(result.error.code).toBe(-32602);
      });
    });

    describe('swarm_unsubscribe', () => {
      test('returns unsubscribed on success', async () => {
        mockConnected();
        mockRegistryUnsubscribe.mockReturnValue(undefined);
        const result = await invokeProvider('swarm_unsubscribe', { subscriptionId: 'sub-1' }, ORIGIN);
        expect(result.result).toEqual({ unsubscribed: true });
        expect(mockRegistryUnsubscribe).toHaveBeenCalledWith(ORIGIN, 'sub-1');
      });

      test('an unknown, closed or foreign id resolves the same as a live one (#1157)', async () => {
        mockConnected();
        const err = new Error('missing');
        err.reason = 'subscription_not_found';
        mockRegistryUnsubscribe.mockImplementation(() => {
          throw err;
        });
        const result = await invokeProvider('swarm_unsubscribe', { subscriptionId: 'nope' }, ORIGIN);
        expect(result).toEqual({ result: { unsubscribed: true } });
      });

      test('still requires a well-formed id and the connection', async () => {
        mockConnected();
        let result = await invokeProvider('swarm_unsubscribe', { subscriptionId: '' }, ORIGIN);
        expect(result.error.data.reason).toBe('invalid_params');

        mockGetPermission.mockReturnValue(null);
        result = await invokeProvider('swarm_unsubscribe', { subscriptionId: 'sub-1' }, ORIGIN);
        expect(result.error.code).toBe(4100);
      });

      test('other registry failures stay errors', async () => {
        mockConnected();
        mockRegistryUnsubscribe.mockImplementation(() => {
          throw new Error('boom');
        });
        const result = await invokeProvider('swarm_unsubscribe', { subscriptionId: 'sub-1' }, ORIGIN);
        expect(result.error.code).toBe(-32603);
      });
    });

    describe('disconnect broadcast (#1158)', () => {
      test("a revoked connection is announced to every chrome window, never to a page", () => {
        registerSwarmProviderIpc();
        const listeners = mockOnRevoke.mock.calls.map(([listener]) => listener);
        const chromeUrl = require('url').pathToFileURL(
          require('path').resolve(__dirname, '..', '..', 'renderer', 'index.html')
        ).href;
        const firstWindow = { getURL: () => chromeUrl, send: jest.fn() };
        const secondWindow = { getURL: () => chromeUrl, send: jest.fn() };
        const page = { getURL: () => 'bzz://other.eth/', send: jest.fn() };
        const destroyed = { getURL: () => { throw new Error('destroyed'); }, send: jest.fn() };
        mockGetAllWebContents.mockReturnValue([firstWindow, page, destroyed, secondWindow]);

        // Revoking only the messaging tier leaves the origin connected.
        for (const listener of listeners) listener(ORIGIN, { scope: 'messaging' });
        expect(firstWindow.send).not.toHaveBeenCalled();

        for (const listener of listeners) listener(ORIGIN, { scope: 'connection' });

        for (const window of [firstWindow, secondWindow]) {
          expect(window.send).toHaveBeenCalledTimes(1);
          expect(window.send).toHaveBeenCalledWith('swarm:origin-disconnected', { origin: ORIGIN });
        }
        expect(page.send).not.toHaveBeenCalled();
        expect(destroyed.send).not.toHaveBeenCalled();
      });
    });

    describe('subscription message delivery', () => {
      // beforeEach clears mock call records, so re-register to capture the
      // configure arguments (idempotent — the electron mock just overwrites).
      test('registry is configured with a deliverer that targets the subscribing webContents', () => {
        registerSwarmProviderIpc();
        const { deliver, openSocket, maxSubscriptionsPerOrigin } = mockRegistryConfigure.mock.calls[0][0];
        expect(openSocket).toBe(mockOpenSubscriptionSocket);
        expect(maxSubscriptionsPerOrigin).toBe(32);

        const send = jest.fn();
        mockWebContentsFromId.mockReturnValue({ isDestroyed: () => false, getURL: () => PAGE_URL, send });

        const subscription = { id: 'sub-1', origin: ORIGIN, webContentsId: 7, kind: 'gsoc', key: GSOC_ADDRESS };
        deliver(subscription, Buffer.from('hello'));

        expect(mockWebContentsFromId).toHaveBeenCalledWith(7);
        expect(send).toHaveBeenCalledWith('swarm:provider-event', {
          event: 'message',
          data: {
            type: 'swarm_subscription',
            subscription: 'sub-1',
            result: {
              kind: 'gsoc',
              key: GSOC_ADDRESS,
              data: Buffer.from('hello').toString('base64'),
              encoding: 'base64',
              receivedAt: expect.any(Number),
            },
          },
        });
      });

      test('delivery is dropped (and torn down) once another origin has navigated in', () => {
        registerSwarmProviderIpc();
        const { deliver } = mockRegistryConfigure.mock.calls[0][0];

        const send = jest.fn();
        // Same webContents, different origin: the user navigated to
        // another site while the subscription was still live.
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => 'bzz://evil.eth/index.html',
          send,
        });

        deliver(
          { id: 'sub-1', origin: ORIGIN, webContentsId: 7, kind: 'gsoc', key: GSOC_ADDRESS },
          Buffer.from('secret')
        );

        expect(send).not.toHaveBeenCalled();
        // Only the origins that are gone — a subscription the page now on
        // screen already opened on this webview stays live.
        expect(mockRegistryCancelStaleByWebContents).toHaveBeenCalledWith(7, 'evil.eth');
        expect(mockRegistryCancelByWebContents).not.toHaveBeenCalled();
      });

      test('delivery survives an in-page navigation (hash route / pushState)', () => {
        registerSwarmProviderIpc();
        const { deliver } = mockRegistryConfigure.mock.calls[0][0];

        const send = jest.fn();
        // A hash-routed SPA moving from #/lobby to #/room/42: no
        // did-navigate, same document, same grant — messaging must keep
        // working (and nothing may be torn down).
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => 'bzz://myapp.eth/#/room/42',
          send,
        });

        deliver(
          { id: 'sub-1', origin: ORIGIN, webContentsId: 7, kind: 'pss', key: PSS_TOPIC_HEX },
          Buffer.from('hello')
        );

        expect(send).toHaveBeenCalledTimes(1);
        expect(mockRegistryCancelStaleByWebContents).not.toHaveBeenCalled();
        expect(mockRegistryCancelByWebContents).not.toHaveBeenCalled();
      });

      test('delivery is dropped for destroyed webContents', () => {
        registerSwarmProviderIpc();
        const { deliver } = mockRegistryConfigure.mock.calls[0][0];
        mockWebContentsFromId.mockReturnValue(null);
        expect(() => deliver({ id: 's', webContentsId: 9, kind: 'pss', key: PSS_TOPIC_HEX }, Buffer.from('x'))).not.toThrow();
      });
    });

    describe('subscription teardown wiring', () => {
      test('navigation and destroy listeners cancel the webContents subscriptions', async () => {
        mockMessagingGranted();
        mockReachable();
        mockDeriveGsoc.mockResolvedValue({ address: GSOC_ADDRESS });
        mockRegistrySubscribe.mockResolvedValue({ subscriptionId: 'sub-1' });

        const listeners = {};
        mockWebContentsFromId.mockReturnValue({
          isDestroyed: () => false,
          getURL: () => PAGE_URL,
          on: (event, handler) => { listeners[event] = handler; },
          once: (event, handler) => { listeners[event] = handler; },
        });

        await invokeProvider('swarm_subscribe', { kind: 'gsoc', topic: 't' }, ORIGIN, { webContentsId: 42 });

        listeners['did-navigate']();
        expect(mockRegistryCancelByWebContents).toHaveBeenCalledWith(42);

        listeners['destroyed']();
        expect(mockRegistryCancelByWebContents).toHaveBeenCalledTimes(2);
      });
    });
  });

  // #1609: the chrome asks main for these checks before any prompt.
  describe('param checks before a prompt (swarm:provider-check-params)', () => {
    const HEX64 = 'a'.repeat(64);
    const checkParams = (method, params, origin = 'https://app.example') =>
      ipcHandlers['swarm:provider-check-params']({}, { method, params, origin });

    // One request main refuses for its params alone, per method that has
    // params and prompts.
    const INVALID = {
      swarm_publishData: { data: 'x' },
      swarm_publishFiles: { files: [] },
      swarm_getUploadStatus: { tagUid: 0 },
      swarm_publishChunk: { data: '' },
      swarm_publishSingleOwnerChunk: { owner: '0x12', identifier: HEX64, signature: 'b'.repeat(130), data: 'x' },
      swarm_createFeed: { name: '' },
      swarm_updateFeed: { feedId: 'feed', reference: 'xyz' },
      swarm_writeFeedEntry: { name: 'feed' },
      swarm_writeSingleOwnerChunk: { identifier: `0x${HEX64}`, data: 'x' },
      swarm_deriveSharedSecrets: { publicKeys: [] },
      swarm_sendPss: { topic: 't', recipient: 'zz', targets: 'abcd', data: 'x' },
      swarm_sendGsoc: { topic: '', data: 'x' },
      swarm_subscribe: { kind: 'chat', topic: 't' },
      swarm_openAct: { reference: 'nope' },
      swarm_addBatch: { batchId: 'nope' },
      swarm_signIn: {},
    };

    test('registers swarm:provider-check-params', () => {
      expect(ipcHandlers['swarm:provider-check-params']).toBeDefined();
    });

    test('every method that prompts has a check, or takes no params', () => {
      const PUBLIC = [
        'swarm_getCapabilities',
        'swarm_readFeedEntry',
        'swarm_readChunk',
        'swarm_readData',
        'swarm_readSingleOwnerChunk',
        'swarm_listFeeds',
        'swarm_unsubscribe',
      ];
      const NO_PARAMS = [
        'swarm_requestAccess',
        'swarm_getSigningIdentity',
        'swarm_getEncryptionKey',
        'swarm_getMessagingIdentity',
        'swarm_getStorageOwner',
        'swarm_getStorageStatus',
      ];
      const unaccounted = KNOWN_METHODS.filter(
        (method) => !PUBLIC.includes(method) && !NO_PARAMS.includes(method) && !(method in PARAM_CHECKS)
      );
      expect(unaccounted).toEqual([]);
      expect(Object.keys(INVALID).sort()).toEqual(Object.keys(PARAM_CHECKS).sort());
    });

    test.each(Object.entries(INVALID))('%s: an invalid request gets -32602', (method, params) => {
      const error = checkParams(method, params);
      expect(error).toEqual(expect.objectContaining({ code: -32602 }));
      expect(typeof error.message).toBe('string');
    });

    test('the three requests from #1609 get main\'s exact errors', () => {
      expect(checkParams('swarm_signIn', {})).toEqual({
        code: -32602,
        message: 'nonce must be at least 8 alphanumeric characters',
        data: { reason: 'invalid_params' },
      });
      expect(checkParams('swarm_writeSingleOwnerChunk', { identifier: `0x${HEX64}`, data: 'x' })).toEqual({
        code: -32602,
        message: 'identifier must be a 64-character hex string',
        data: { reason: 'invalid_identifier' },
      });
      mockSignedSocError.mockReturnValueOnce(
        Object.assign(new Error('signature must end in a recovery byte of 27 or 28'), { reason: 'invalid_signature' })
      );
      expect(
        checkParams('swarm_publishSingleOwnerChunk', {
          owner: `0x${'1'.repeat(40)}`,
          identifier: HEX64,
          signature: `0x${'b'.repeat(128)}00`,
          data: 'x',
        })
      ).toEqual({
        code: -32602,
        message: 'signature must end in a recovery byte of 27 or 28',
        data: { reason: 'invalid_signature' },
      });
      expect(mockSignedSocError).toHaveBeenCalledWith(
        expect.objectContaining({ owner: '1'.repeat(40), identifier: HEX64, signature: `0x${'b'.repeat(128)}00` })
      );
    });

    // Two checks the handlers run later, at write time, are in the
    // pre-prompt check too; execute keeps its own order for them.
    test('an empty feed entry is refused before the prompt, as feed-service refuses it', () => {
      expect(checkParams('swarm_writeFeedEntry', { name: 'feed', data: '' })).toEqual({
        code: -32602,
        message: 'A feed entry needs at least 1 byte of data',
        data: { reason: 'payload_too_large' },
      });
      expect(checkParams('swarm_writeFeedEntry', { name: 'feed', data: 'x' })).toBeNull();
    });

    test('execute leaves the SOC signature check to the publish, after the owner checks', async () => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', connectedAt: 1, lastUsed: 1, autoApprove: {} });
      mockGetFreedomSigningAddresses.mockResolvedValue({ addresses: new Set(['1'.repeat(40)]), complete: true });
      const result = await invokeProvider('swarm_publishSingleOwnerChunk', {
        owner: `0x${'1'.repeat(40)}`,
        identifier: HEX64,
        signature: `0x${'b'.repeat(128)}00`,
        data: 'x',
      }, 'myapp.eth', { approval: 'user' });
      expect(result.error).toEqual(expect.objectContaining({ code: 4100, data: { reason: 'freedom_identity' } }));
      expect(mockSignedSocError).not.toHaveBeenCalled();
    });

    test('a sign-in from a page that cannot sign in is refused too', () => {
      expect(checkParams('swarm_signIn', { nonce: 'abcdefgh' }, 'bzz://myapp.eth')).toEqual(
        expect.objectContaining({ code: -32602, data: { reason: 'unsupported_origin' } })
      );
      expect(checkParams('swarm_signIn', { nonce: 'abcdefgh' }, 'https://app.example')).toBeNull();
    });

    test.each([
      ['swarm_publishData', { data: 'hello', contentType: 'text/plain' }],
      ['swarm_writeSingleOwnerChunk', { identifier: HEX64, data: 'x' }],
      ['swarm_createFeed', { name: 'feed' }],
      ['swarm_sendGsoc', { topic: 'room', data: 'x' }],
      ['swarm_subscribe', { kind: 'gsoc', topic: 'room' }],
      ['swarm_addBatch', { batchId: HEX64 }],
      ['swarm_getSigningIdentity', undefined],
      ['swarm_unknownMethod', { anything: true }],
      ['toString', {}],
    ])('%s: a request with nothing wrong in its params gets null', (method, params) => {
      expect(checkParams(method, params)).toBeNull();
    });

    // Main still refuses on execute, with the same error: the check is the
    // handlers' own first step, not a copy.
    test.each(
      Object.entries(INVALID).filter(([method]) =>
        // Their handlers hand the params to the (mocked) storage-service,
        // which runs the same check (storage-service.test.js); openAct
        // refuses an unclassifiable sender first.
        !['swarm_addBatch', 'swarm_signIn', 'swarm_openAct'].includes(method)
      )
    )('%s: execute answers with the same error', async (method, params) => {
      mockGetPermission.mockReturnValue({ origin: 'myapp.eth', connectedAt: 1, lastUsed: 1, autoApprove: {} });
      mockHasFeedGrant.mockReturnValue(true);
      mockHasMessagingGrant.mockReturnValue(true);
      const expected = checkParams(method, params);
      const result = await invokeProvider(method, params, 'myapp.eth', { webContentsId: 7, approval: 'user' });
      expect(result.error).toEqual(expected);
      expect(mockGetPublishReadiness).not.toHaveBeenCalled();
    });

    test('an unconnected origin still gets 4100 from execute, before its params', async () => {
      mockGetPermission.mockReturnValue(null);
      const result = await invokeProvider('swarm_signIn', {}, 'myapp.eth');
      expect(result.error.code).toBe(4100);
    });

    test('a check that throws leaves the decision to execute', () => {
      mockSignedSocError.mockImplementationOnce(() => {
        throw new Error('boom');
      });
      expect(
        checkSwarmRequestParams('swarm_publishSingleOwnerChunk', {
          owner: `0x${'1'.repeat(40)}`,
          identifier: HEX64,
          signature: `0x${'b'.repeat(128)}1b`,
          data: 'x',
        }, 'myapp.eth')
      ).toBeNull();
    });
  });
});

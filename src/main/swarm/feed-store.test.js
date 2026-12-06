const path = require('path');
const fs = require('fs');
const os = require('os');

// Mock electron with IPC capture
const ipcHandlers = {};
jest.mock('electron', () => ({
  app: { getPath: jest.fn() },
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
    removeHandler: () => {},
  },
}));

jest.mock('electron-log', () => ({
  info: jest.fn(),
  error: jest.fn(),
}));

const mockGetDerivedKeys = jest.fn();
const mockGetPublisherKey = jest.fn();
const mockGetSitePublisherKey = jest.fn();
const mockGetDerivedWallets = jest.fn();

jest.mock('../identity-manager', () => ({
  getDerivedKeys: (...args) => mockGetDerivedKeys(...args),
  getPublisherKey: (...args) => mockGetPublisherKey(...args),
  getSitePublisherKey: (...args) => mockGetSitePublisherKey(...args),
  getDerivedWallets: (...args) => mockGetDerivedWallets(...args),
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger' },
}));

const { app } = require('electron');

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-store-test-'));
  app.getPath.mockReturnValue(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const IPC = require('../../shared/ipc-channels');

const {
  getOriginEntry,
  setOriginEntry,
  allocatePublisherKeyIndex,
  getOriginIdentityState,
  getOriginIdentityStateWithOwners,
  previewAppScopedIdentity,
  getAppScopedKey,
  createAppScopedIdentity,
  ensureAntWalletIdentity,
  ensureEthereumWalletIdentity,
  activateIdentity,
  getFeed,
  setFeed,
  updateFeedReference,
  getAllFeeds,
  getAllOriginEntries,
  isIdentitySharedWithOtherOrigins,
  getEthereumWalletIdentityReferences,
  hasIdentityMode,
  hasFeedGrant,
  grantFeedAccess,
  revokeFeedAccess,
  onManifestMutation,
  registerFeedStoreIpc,
  _resetCache,
} = require('./feed-store');

beforeEach(() => {
  _resetCache();
  mockGetDerivedKeys.mockReturnValue({
    beeWallet: {
      address: '0xBee0000000000000000000000000000000000000',
      privateKey: '0xbeekey',
    },
  });
  mockGetPublisherKey.mockImplementation(async (index) => ({
    address: `0xPublisher${index}`,
    privateKey: `0xpublisher${index}`,
  }));
  mockGetSitePublisherKey.mockImplementation(async (site, index) => ({
    address: `0xSite:${site}:${index}`,
    privateKey: `0xsite:${site}:${index}`,
  }));
  mockGetDerivedWallets.mockResolvedValue([
    { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000' },
    { index: 2, name: 'Trading Wallet', address: '0xWallet222222222222222222222222222222222222' },
  ]);
});

function getFeedsFilePath() {
  return path.join(tmpDir, 'swarm-feeds.json');
}

function readFeedsFile() {
  return JSON.parse(fs.readFileSync(getFeedsFilePath(), 'utf-8'));
}

describe('feed-store', () => {
  describe('origin entries', () => {
    test('getOriginEntry returns null for unknown origin', () => {
      expect(getOriginEntry('unknown.eth')).toBeNull();
    });

    test('setOriginEntry creates entry with app-scoped mode', () => {
      const entry = setOriginEntry('myapp.eth', {
        identityMode: 'app-scoped',
        publisherKeyIndex: 0,
      });
      expect(entry.identityMode).toBe('app-scoped');
      expect(entry.publisherKeyIndex).toBe(0);
      expect(entry.activeIdentityId).toBe('app-scoped:0');
      expect(entry.identities['app-scoped:0']).toMatchObject({
        mode: 'app-scoped',
        publisherKeyIndex: 0,
      });
      expect(entry.grantedAt).toEqual(expect.any(Number));
      expect(entry.feeds).toEqual({});
    });

    test('setOriginEntry creates entry with bee-wallet mode', () => {
      const entry = setOriginEntry('myapp.eth', {
        identityMode: 'bee-wallet',
      });
      expect(entry.identityMode).toBe('bee-wallet');
      expect(entry.publisherKeyIndex).toBeNull();
      expect(entry.activeIdentityId).toBe('bee-wallet');
    });

    test('setOriginEntry creates entry with ethereum-wallet mode', () => {
      const entry = setOriginEntry('myapp.eth', {
        identityMode: 'ethereum-wallet',
        walletIndex: 2,
      });
      expect(entry.identityMode).toBe('ethereum-wallet');
      expect(entry.publisherKeyIndex).toBeNull();
      expect(entry.walletIndex).toBe(2);
      expect(entry.activeIdentityId).toBe('ethereum-wallet:2');
      expect(entry.identities['ethereum-wallet:2']).toMatchObject({
        mode: 'ethereum-wallet',
        walletIndex: 2,
      });
    });

    test('getOriginEntry returns entry after set', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      const entry = getOriginEntry('myapp.eth');
      expect(entry).not.toBeNull();
      expect(entry.identityMode).toBe('app-scoped');
    });

    test('setOriginEntry preserves existing feeds on update', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      setFeed('myapp.eth', 'blog', {
        topic: 'abc',
        owner: 'def',
        manifestReference: '123',
      });
      // Update identity mode (shouldn't happen in practice, but tests preservation)
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      expect(getFeed('myapp.eth', 'blog')).not.toBeNull();
    });

    test('setOriginEntry normalizes origin', () => {
      setOriginEntry('bzz://ABC123/path', { identityMode: 'bee-wallet' });
      expect(getOriginEntry('bzz://ABC123')).not.toBeNull();
    });
  });

  describe('publisher key index allocation', () => {
    test('allocates indices sequentially starting from 0', () => {
      expect(allocatePublisherKeyIndex()).toBe(0);
      expect(allocatePublisherKeyIndex()).toBe(1);
      expect(allocatePublisherKeyIndex()).toBe(2);
    });

    test('indices persist across cache reset', () => {
      allocatePublisherKeyIndex(); // 0
      allocatePublisherKeyIndex(); // 1
      _resetCache();
      expect(allocatePublisherKeyIndex()).toBe(2);
    });
  });

  describe('identity management', () => {
    test('getOriginIdentityState lists identities for an origin', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const state = getOriginIdentityState('myapp.eth');

      expect(state.origin).toBe('myapp.eth');
      expect(state.activeIdentityId).toBe('app-scoped:0');
      expect(state.identities).toHaveLength(1);
      expect(state.identities[0]).toMatchObject({
        id: 'app-scoped:0',
        mode: 'app-scoped',
      });
    });

    test('createAppScopedIdentity adds and activates a site-derived identity, keeping older ones (#1155)', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const entry = createAppScopedIdentity('myapp.eth', { label: '  Testing identity  ' });

      expect(entry.activeIdentityId).toBe('app-scoped:site:0');
      expect(entry.identities['app-scoped:0']).toMatchObject({ publisherKeyIndex: 0 });
      expect(entry.identities['app-scoped:site:0']).toMatchObject({
        mode: 'app-scoped',
        publisherKeyIndex: null,
        siteKey: { site: 'myapp.eth', index: 0 },
        label: 'Testing identity',
      });
      expect(entry.siteKey).toEqual({ site: 'myapp.eth', index: 0 });
      // The counter is for identities created before #1155 only.
      expect(allocatePublisherKeyIndex()).toBe(1);

      const next = createAppScopedIdentity('myapp.eth');
      expect(next.activeIdentityId).toBe('app-scoped:site:1');
      expect(next.identities['app-scoped:site:1']).toMatchObject({
        siteKey: { site: 'myapp.eth', index: 1 },
        label: 'App-scoped identity 2',
      });
    });

    test('a site-derived identity does not repeat a legacy identity\'s default label on the same site (#1155)', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      expect(getOriginEntry('myapp.eth').identities['app-scoped:0'].label).toBe('App-scoped identity 1');

      const entry = createAppScopedIdentity('myapp.eth');
      expect(entry.identities['app-scoped:site:0']).toMatchObject({
        siteKey: { site: 'myapp.eth', index: 0 },
        label: 'App-scoped identity 2',
      });
      const labels = Object.values(entry.identities).map((identity) => identity.label);
      expect(new Set(labels).size).toBe(labels.length);
    });

    test('site-derived identities are numbered per site and keyed by the normalized site', () => {
      createAppScopedIdentity('MyApp.ETH');
      createAppScopedIdentity('other.eth');
      expect(getOriginEntry('myapp.eth').identities['app-scoped:site:0'].siteKey).toEqual({ site: 'myapp.eth', index: 0 });
      expect(getOriginEntry('other.eth').identities['app-scoped:site:0'].siteKey).toEqual({ site: 'other.eth', index: 0 });
    });

    test('getAppScopedKey derives either kind of app-scoped key', async () => {
      await expect(getAppScopedKey({ mode: 'app-scoped', publisherKeyIndex: 3 }))
        .resolves.toMatchObject({ address: '0xPublisher3' });
      await expect(getAppScopedKey({ mode: 'app-scoped', publisherKeyIndex: null, siteKey: { site: 'myapp.eth', index: 1 } }))
        .resolves.toMatchObject({ address: '0xSite:myapp.eth:1' });
      await expect(getAppScopedKey({ mode: 'app-scoped', publisherKeyIndex: null }))
        .rejects.toThrow('missing a publisher key index');
      await expect(getAppScopedKey({ mode: 'app-scoped', siteKey: { site: '', index: 0 } }))
        .rejects.toThrow('missing a publisher key index');
    });

    test('ensureAntWalletIdentity can add Bee wallet without activating it', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const entry = ensureAntWalletIdentity('myapp.eth');

      expect(entry.activeIdentityId).toBe('app-scoped:0');
      expect(entry.identities['bee-wallet']).toMatchObject({
        mode: 'bee-wallet',
        publisherKeyIndex: null,
      });
    });

    test('ensureAntWalletIdentity can activate Bee wallet identity', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const entry = ensureAntWalletIdentity('myapp.eth', { activate: true });

      expect(entry.activeIdentityId).toBe('bee-wallet');
      expect(entry.identityMode).toBe('bee-wallet');
      expect(entry.publisherKeyIndex).toBeNull();
    });

    test('ensureEthereumWalletIdentity can add and activate a browser wallet identity', async () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const entry = await ensureEthereumWalletIdentity('myapp.eth', 2, { activate: true });

      expect(entry.activeIdentityId).toBe('ethereum-wallet:2');
      expect(entry.identityMode).toBe('ethereum-wallet');
      expect(entry.walletIndex).toBe(2);
      expect(entry.identities['ethereum-wallet:2']).toMatchObject({
        mode: 'ethereum-wallet',
        walletIndex: 2,
        label: 'Trading Wallet',
      });
    });

    test('ensureEthereumWalletIdentity rejects missing browser wallets', async () => {
      await expect(ensureEthereumWalletIdentity('myapp.eth', 99))
        .rejects.toThrow('Wallet with index 99 does not exist');
    });

    test('ensureEthereumWalletIdentity rejects hardware wallet accounts', async () => {
      mockGetDerivedWallets.mockResolvedValue([
        { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000', type: 'mnemonic' },
        { index: 1, name: 'Ledger 1', address: '0xLedger11111111111111111111111111111111111', type: 'ledger' },
      ]);

      await expect(ensureEthereumWalletIdentity('myapp.eth', 1, { activate: true }))
        .rejects.toThrow('Hardware wallet accounts cannot be used as a Swarm publisher identity');
      // Nothing persisted: the origin never gets a broken active identity.
      expect(getOriginEntry('myapp.eth')).toBeNull();
    });

    test('hardware wallet accounts are not offered as publisher identities', async () => {
      mockGetDerivedWallets.mockResolvedValue([
        { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000', type: 'mnemonic' },
        { index: 1, name: 'Ledger 1', address: '0xLedger11111111111111111111111111111111111', type: 'ledger' },
      ]);
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      const state = await getOriginIdentityStateWithOwners('myapp.eth');
      const walletIndexes = state.identities
        .filter((identity) => identity.mode === 'ethereum-wallet')
        .map((identity) => identity.walletIndex);

      expect(walletIndexes).toEqual([0]);
    });

    test('an already-stored hardware wallet identity is reported as unavailable', async () => {
      mockGetDerivedWallets.mockResolvedValue([
        { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000', type: 'mnemonic' },
        { index: 1, name: 'Ledger 1', address: '0xLedger11111111111111111111111111111111111', type: 'mnemonic' },
      ]);
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      await ensureEthereumWalletIdentity('myapp.eth', 1, { activate: true });

      // The account later turns out to be (or is replaced by) a Ledger one.
      mockGetDerivedWallets.mockResolvedValue([
        { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000', type: 'mnemonic' },
        { index: 1, name: 'Ledger 1', address: '0xLedger11111111111111111111111111111111111', type: 'ledger' },
      ]);

      const state = await getOriginIdentityStateWithOwners('myapp.eth');
      const stored = state.identities.find((identity) => identity.id === 'ethereum-wallet:1');

      expect(stored).toMatchObject({ unavailable: true });
    });

    test('reports which identities other sites share (SW-1)', async () => {
      mockGetDerivedWallets.mockResolvedValue([
        { index: 0, name: 'Main Wallet', address: '0xWallet000000000000000000000000000000000000', type: 'mnemonic' },
      ]);
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 4 });
      setOriginEntry('other.eth', { identityMode: 'app-scoped', publisherKeyIndex: 5 });

      const own = getOriginEntry('myapp.eth').identities['app-scoped:4'];
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', own)).toBe(false);
      // The Ant wallet and Ethereum wallet accounts are shared by nature.
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', { mode: 'bee-wallet' })).toBe(true);
      expect(
        isIdentitySharedWithOtherOrigins('myapp.eth', { mode: 'ethereum-wallet', walletIndex: 0 })
      ).toBe(true);
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', null)).toBe(true);

      // A publisher key another origin also holds is shared.
      setOriginEntry('copycat.eth', { identityMode: 'app-scoped', publisherKeyIndex: 4 });
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', own)).toBe(true);

      const state = await getOriginIdentityStateWithOwners('other.eth');
      const shared = Object.fromEntries(state.identities.map((i) => [i.id, i.shared]));
      expect(shared).toEqual({
        'app-scoped:5': false,
        'bee-wallet': true,
        'ethereum-wallet:0': true,
      });
      await expect(previewAppScopedIdentity('other.eth')).resolves.toMatchObject({ shared: false });
    });

    test('a site-derived identity is its own site\'s, unless another origin holds the same key (#1155)', async () => {
      const own = getOriginEntry('myapp.eth') || createAppScopedIdentity('myapp.eth');
      const identity = own.identities['app-scoped:site:0'];
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', identity)).toBe(false);

      const state = await getOriginIdentityStateWithOwners('myapp.eth');
      expect(state.identities.find((i) => i.id === 'app-scoped:site:0').shared).toBe(false);

      // Another site's own key with the same number is a different key.
      createAppScopedIdentity('other.eth');
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', identity)).toBe(false);

      // The same key held by a second origin (a hand-edited or merged store)
      // is shared.
      const file = path.join(tmpDir, 'swarm-feeds.json');
      const stored = JSON.parse(fs.readFileSync(file, 'utf-8'));
      stored.origins['copycat.eth'] = {
        ...stored.origins['myapp.eth'],
        identities: { [identity.id]: { ...identity } },
        activeIdentityId: identity.id,
      };
      fs.writeFileSync(file, JSON.stringify(stored));
      _resetCache();
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', identity)).toBe(true);
    });

    test('a record with both key fields is judged by the counter key it signs with', async () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 7 });
      setOriginEntry('other.eth', { identityMode: 'app-scoped', publisherKeyIndex: 7 });
      const mixed = { mode: 'app-scoped', publisherKeyIndex: 7, siteKey: { site: 'myapp.eth', index: 0 } };
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', mixed)).toBe(true);
      await expect(getAppScopedKey(mixed)).resolves.toMatchObject({ address: '0xPublisher7' });

      // And another origin's mixed record signs with its counter key, so it
      // doesn't hold this site's key.
      const siteOnly = { mode: 'app-scoped', publisherKeyIndex: null, siteKey: { site: 'myapp.eth', index: 0 } };
      const file = path.join(tmpDir, 'swarm-feeds.json');
      const stored = JSON.parse(fs.readFileSync(file, 'utf-8'));
      stored.origins['other.eth'].identities['app-scoped:7'].siteKey = { site: 'myapp.eth', index: 0 };
      fs.writeFileSync(file, JSON.stringify(stored));
      _resetCache();
      expect(isIdentitySharedWithOtherOrigins('myapp.eth', siteOnly)).toBe(false);
    });

    test('getEthereumWalletIdentityReferences lists active and feed-pinned identities', async () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      await ensureEthereumWalletIdentity('myapp.eth', 2, { activate: true });
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });

      setOriginEntry('other.eth', { identityMode: 'app-scoped', publisherKeyIndex: 1 });
      await ensureEthereumWalletIdentity('other.eth', 2);
      setFeed('other.eth', 'archive', {
        topic: 'd',
        owner: 'e',
        manifestReference: 'f',
        identityId: 'ethereum-wallet:2',
      });

      setOriginEntry('unused.eth', { identityMode: 'app-scoped', publisherKeyIndex: 2 });
      await ensureEthereumWalletIdentity('unused.eth', 2);

      expect(getEthereumWalletIdentityReferences(2)).toEqual([
        {
          origin: 'myapp.eth',
          identityId: 'ethereum-wallet:2',
          active: true,
          feedNames: ['blog'],
          feedCount: 1,
        },
        {
          origin: 'other.eth',
          identityId: 'ethereum-wallet:2',
          active: false,
          feedNames: ['archive'],
          feedCount: 1,
        },
      ]);
    });

    test('getEthereumWalletIdentityReferences returns empty list for unreferenced wallet', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      expect(getEthereumWalletIdentityReferences(2)).toEqual([]);
    });

    test('activateIdentity switches active identity without retagging existing feeds', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });
      createAppScopedIdentity('myapp.eth');

      const entry = activateIdentity('myapp.eth', 'app-scoped:0');

      expect(entry.activeIdentityId).toBe('app-scoped:0');
      expect(getFeed('myapp.eth', 'blog').identityId).toBe('app-scoped:0');
    });

    test('activateIdentity rejects unknown identities', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });

      expect(() => activateIdentity('myapp.eth', 'missing')).toThrow('Publisher identity not found');
    });
  });

  describe('feed entries', () => {
    beforeEach(() => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
    });

    test('getFeed returns null for a prototype key that is not a feed', () => {
      expect(getFeed('myapp.eth', 'toString')).toBeNull();
      expect(getFeed('myapp.eth', 'constructor')).toBeNull();
      expect(getFeed('myapp.eth', 'hasOwnProperty')).toBeNull();
      expect(getFeed('myapp.eth', '__proto__')).toBeNull();
    });

    test('setFeed stores a feed named after an Object.prototype key', () => {
      const feed = setFeed('myapp.eth', 'toString', {
        topic: 'topic-1',
        owner: 'owner-1',
        manifestReference: 'ref-1',
      });
      expect(feed.topic).toBe('topic-1');
      expect(getFeed('myapp.eth', 'toString').topic).toBe('topic-1');
    });

    test('setFeed stores a feed named __proto__ without changing the feed map prototype', () => {
      const feed = setFeed('myapp.eth', '__proto__', {
        topic: 'topic-2',
        owner: 'owner-2',
        manifestReference: 'ref-2',
      });
      expect(feed.topic).toBe('topic-2');
      expect(getFeed('myapp.eth', '__proto__').topic).toBe('topic-2');

      const stored = readFeedsFile();
      expect(Object.keys(Object.values(stored.origins)[0].feeds)).toContain('__proto__');
      expect(getFeed('myapp.eth', 'toString')).toBeNull();
    });

    test('getAllFeeds lists a feed named __proto__ next to other feeds', () => {
      setFeed('myapp.eth', '__proto__', { topic: 't1', owner: 'o1', manifestReference: 'r1' });
      setFeed('myapp.eth', 'blog', { topic: 't2', owner: 'o2', manifestReference: 'r2' });

      const all = getAllFeeds('myapp.eth');
      expect(Object.keys(all).sort()).toEqual(['__proto__', 'blog']);
      expect(Object.hasOwn(all, '__proto__')).toBe(true);
      expect(all['__proto__'].topic).toBe('t1');
    });

    test('a feed named __proto__ survives a reload from disk', () => {
      setFeed('myapp.eth', '__proto__', { topic: 't1', owner: 'o1', manifestReference: 'r1' });
      setFeed('myapp.eth', 'blog', { topic: 't2', owner: 'o2', manifestReference: 'r2' });
      _resetCache();

      expect(getFeed('myapp.eth', '__proto__').topic).toBe('t1');
      expect(Object.keys(getAllFeeds('myapp.eth')).sort()).toEqual(['__proto__', 'blog']);
    });

    test('a feed named __proto__ survives sanitizing the store and the next save', () => {
      setFeed('myapp.eth', '__proto__', { topic: 't1', owner: 'o1', manifestReference: 'r1' });
      setFeed('myapp.eth', 'blog', { topic: 't2', owner: 'o2', manifestReference: 'r2' });

      // An invalid sibling origin makes validateV2Store rebuild every entry
      // through sanitizeV2OriginEntry on the next load.
      const stored = readFeedsFile();
      stored.origins['bad.eth'] = 5;
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify(stored), 'utf-8');
      _resetCache();

      expect(getFeed('myapp.eth', '__proto__').topic).toBe('t1');
      setFeed('myapp.eth', 'x', { topic: 't3', owner: 'o3', manifestReference: 'r3' });

      const saved = readFeedsFile();
      expect(Object.keys(saved.origins['myapp.eth'].feeds).sort()).toEqual([
        '__proto__',
        'blog',
        'x',
      ]);
      _resetCache();
      expect(getFeed('myapp.eth', '__proto__').topic).toBe('t1');
    });

    test('v1 migration keeps a feed named __proto__', () => {
      // Written as raw JSON: an object literal with a __proto__ key would set
      // the prototype instead of creating the key.
      fs.writeFileSync(
        getFeedsFilePath(),
        `{
        "version": 1,
        "nextPublisherKeyIndex": 1,
        "origins": {
          "old.eth": {
            "identityMode": "app-scoped",
            "publisherKeyIndex": 0,
            "feeds": {
              "__proto__": { "topic": "t1", "owner": "o1", "manifestReference": "r1" },
              "blog": { "topic": "t2", "owner": "o2", "manifestReference": "r2" }
            }
          }
        }
      }`,
        'utf-8'
      );
      _resetCache();

      expect(getFeed('old.eth', '__proto__').topic).toBe('t1');
      expect(Object.keys(getAllFeeds('old.eth')).sort()).toEqual(['__proto__', 'blog']);
    });

    test('getFeed returns null for unknown feed', () => {
      expect(getFeed('myapp.eth', 'unknown')).toBeNull();
    });

    test('getFeed returns null for unknown origin', () => {
      expect(getFeed('unknown.eth', 'blog')).toBeNull();
    });

    test('setFeed creates feed entry', () => {
      const feed = setFeed('myapp.eth', 'blog', {
        topic: 'abc123',
        owner: 'def456',
        manifestReference: '789abc',
      });
      expect(feed.topic).toBe('abc123');
      expect(feed.owner).toBe('def456');
      expect(feed.manifestReference).toBe('789abc');
      expect(feed.identityId).toBe('app-scoped:0');
      expect(feed.createdAt).toEqual(expect.any(Number));
      expect(feed.lastUpdated).toBeNull();
      expect(feed.lastReference).toBeNull();
    });

    test('setFeed is idempotent — preserves createdAt', () => {
      const realDateNow = Date.now;
      Date.now = () => 1000;
      try {
        setFeed('myapp.eth', 'blog', {
          topic: 'abc',
          owner: 'def',
          manifestReference: '123',
        });
        Date.now = () => 2000;
        setFeed('myapp.eth', 'blog', {
          topic: 'abc',
          owner: 'def',
          manifestReference: '123',
        });
        const feed = getFeed('myapp.eth', 'blog');
        expect(feed.createdAt).toBe(1000);
      } finally {
        Date.now = realDateNow;
      }
    });

    test('setFeed throws for unknown origin', () => {
      expect(() => setFeed('unknown.eth', 'blog', {
        topic: 'abc',
        owner: 'def',
        manifestReference: '123',
      })).toThrow('No origin entry');
    });

    test('getFeed returns entry after set', () => {
      setFeed('myapp.eth', 'blog', {
        topic: 'abc',
        owner: 'def',
        manifestReference: '123',
      });
      const feed = getFeed('myapp.eth', 'blog');
      expect(feed).not.toBeNull();
      expect(feed.topic).toBe('abc');
    });

    test('updateFeedReference updates lastReference and lastUpdated', () => {
      setFeed('myapp.eth', 'blog', {
        topic: 'abc',
        owner: 'def',
        manifestReference: '123',
      });
      updateFeedReference('myapp.eth', 'blog', 'newref456');
      const feed = getFeed('myapp.eth', 'blog');
      expect(feed.lastReference).toBe('newref456');
      expect(feed.lastUpdated).toEqual(expect.any(Number));
    });

    test('updateFeedReference throws for unknown feed', () => {
      expect(() => updateFeedReference('myapp.eth', 'unknown', 'ref')).toThrow('not found');
    });

    test('getAllFeeds returns all feeds for origin', () => {
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });
      setFeed('myapp.eth', 'profile', { topic: 'd', owner: 'e', manifestReference: 'f' });
      const feeds = getAllFeeds('myapp.eth');
      expect(Object.keys(feeds)).toHaveLength(2);
      expect(feeds.blog).toBeDefined();
      expect(feeds.profile).toBeDefined();
    });

    test('getAllFeeds returns empty object for unknown origin', () => {
      expect(getAllFeeds('unknown.eth')).toEqual({});
    });
  });

  describe('persistence', () => {
    test('data survives cache reset', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });
      _resetCache();
      const feed = getFeed('myapp.eth', 'blog');
      expect(feed).not.toBeNull();
      expect(feed.topic).toBe('a');
    });

    test('mutating returned origin entry does not corrupt cache', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });

      const entry = getOriginEntry('myapp.eth');
      // Mutate the returned object at every level
      entry.identityMode = 'corrupted';
      entry.identities['app-scoped:0'].mode = 'corrupted';
      entry.feeds.blog.owner = 'corrupted';
      entry.feeds.newFeed = { topic: 'injected' };

      // Cache should be unaffected
      const fresh = getOriginEntry('myapp.eth');
      expect(fresh.identityMode).toBe('app-scoped');
      expect(fresh.identities['app-scoped:0'].mode).toBe('app-scoped');
      expect(fresh.feeds.blog.owner).toBe('b');
      expect(fresh.feeds.newFeed).toBeUndefined();
    });

    test('writes to disk', () => {
      setOriginEntry('myapp.eth', { identityMode: 'bee-wallet' });
      const filePath = getFeedsFilePath();
      expect(fs.existsSync(filePath)).toBe(true);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(data.version).toBe(2);
      expect(data.origins['myapp.eth']).toBeDefined();
      expect(data.origins['myapp.eth'].activeIdentityId).toBe('bee-wallet');
    });
  });

  describe('store migration', () => {
    test('migrates v1 app-scoped origin entries to v2 identities', () => {
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify({
        version: 1,
        nextPublisherKeyIndex: 7,
        origins: {
          'myapp.eth': {
            identityMode: 'app-scoped',
            publisherKeyIndex: 3,
            feedGranted: true,
            grantedAt: 1234,
            feeds: {
              blog: {
                topic: 'topic',
                owner: 'owner',
                manifestReference: 'manifest',
                createdAt: 1300,
                lastUpdated: 1400,
                lastReference: 'reference',
              },
            },
          },
        },
      }), 'utf-8');

      const entry = getOriginEntry('myapp.eth');
      expect(entry.identityMode).toBe('app-scoped');
      expect(entry.publisherKeyIndex).toBe(3);
      expect(entry.activeIdentityId).toBe('app-scoped:3');
      expect(entry.identities['app-scoped:3']).toMatchObject({
        id: 'app-scoped:3',
        mode: 'app-scoped',
        publisherKeyIndex: 3,
        label: 'App-scoped identity 4',
        createdAt: 1234,
      });
      expect(entry.feeds.blog.identityId).toBe('app-scoped:3');

      const persisted = readFeedsFile();
      expect(persisted.version).toBe(2);
      expect(persisted.nextPublisherKeyIndex).toBe(7);
      expect(persisted.origins['myapp.eth'].feeds.blog.identityId).toBe('app-scoped:3');
      expect(fs.existsSync(path.join(tmpDir, 'swarm-feeds.v1-backup.json'))).toBe(true);
    });

    test('migrates v1 bee-wallet origin entries to v2 identities', () => {
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify({
        version: 1,
        nextPublisherKeyIndex: 2,
        origins: {
          'beeapp.eth': {
            identityMode: 'bee-wallet',
            feedGranted: false,
            grantedAt: 2345,
            feeds: {},
          },
        },
      }), 'utf-8');

      const entry = getOriginEntry('beeapp.eth');
      expect(entry.identityMode).toBe('bee-wallet');
      expect(entry.publisherKeyIndex).toBeNull();
      expect(entry.activeIdentityId).toBe('bee-wallet');
      expect(entry.identities['bee-wallet']).toMatchObject({
        id: 'bee-wallet',
        mode: 'bee-wallet',
        publisherKeyIndex: null,
        label: 'Bee wallet identity',
      });
    });

    test('preserves missing version files instead of overwriting them', () => {
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify({
        nextPublisherKeyIndex: 99,
        origins: {
          'myapp.eth': {
            identityMode: 'app-scoped',
            publisherKeyIndex: 0,
          },
        },
      }), 'utf-8');

      expect(getOriginEntry('myapp.eth')).toBeNull();
      const persisted = readFeedsFile();
      expect(persisted.version).toBeUndefined();
      expect(persisted.nextPublisherKeyIndex).toBe(99);
      expect(fs.existsSync(path.join(tmpDir, 'swarm-feeds.unsupported.json'))).toBe(true);
    });

    test('preserves unknown version files instead of overwriting them', () => {
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify({
        version: 999,
        nextPublisherKeyIndex: 99,
        origins: {},
      }), 'utf-8');

      expect(getAllOriginEntries()).toEqual([]);
      const persisted = readFeedsFile();
      expect(persisted.version).toBe(999);
      expect(persisted.nextPublisherKeyIndex).toBe(99);
      expect(fs.existsSync(path.join(tmpDir, 'swarm-feeds.unsupported.json'))).toBe(true);
    });

    test('skips invalid v1 entries while migrating valid entries', () => {
      fs.writeFileSync(getFeedsFilePath(), JSON.stringify({
        version: 1,
        nextPublisherKeyIndex: 4,
        origins: {
          'valid.eth': {
            identityMode: 'app-scoped',
            publisherKeyIndex: 2,
            feedGranted: true,
            grantedAt: 1234,
            feeds: {},
          },
          'bad.eth': {
            identityMode: 'missing-mode',
            feedGranted: true,
            feeds: {},
          },
        },
      }), 'utf-8');

      expect(getOriginEntry('valid.eth')?.activeIdentityId).toBe('app-scoped:2');
      expect(getOriginEntry('bad.eth')).toBeNull();
      expect(readFeedsFile().origins['valid.eth']).toBeDefined();
      expect(readFeedsFile().origins['bad.eth']).toBeUndefined();
    });
  });

  describe('hasIdentityMode', () => {
    test('returns false for unknown origin', () => {
      expect(hasIdentityMode('unknown.eth')).toBe(false);
    });

    test('returns true after identity set', () => {
      setOriginEntry('myapp.eth', { identityMode: 'bee-wallet' });
      expect(hasIdentityMode('myapp.eth')).toBe(true);
    });
  });

  describe('feed grant lifecycle', () => {
    test('hasFeedGrant returns false for unknown origin', () => {
      expect(hasFeedGrant('unknown.eth')).toBe(false);
    });

    test('hasFeedGrant returns false after setOriginEntry without feedGranted', () => {
      setOriginEntry('myapp.eth', { identityMode: 'bee-wallet' });
      expect(hasFeedGrant('myapp.eth')).toBe(false);
    });

    test('hasFeedGrant returns true after setOriginEntry with feedGranted', () => {
      setOriginEntry('myapp.eth', { identityMode: 'bee-wallet', feedGranted: true });
      expect(hasFeedGrant('myapp.eth')).toBe(true);
    });

    test('grantFeedAccess sets feedGranted to true', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0 });
      expect(hasFeedGrant('myapp.eth')).toBe(false);
      grantFeedAccess('myapp.eth');
      expect(hasFeedGrant('myapp.eth')).toBe(true);
    });

    test('revokeFeedAccess clears feedGranted but preserves identity', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0, feedGranted: true });
      setFeed('myapp.eth', 'blog', { topic: 'a', owner: 'b', manifestReference: 'c' });

      revokeFeedAccess('myapp.eth');

      expect(hasFeedGrant('myapp.eth')).toBe(false);
      // Identity metadata preserved
      expect(hasIdentityMode('myapp.eth')).toBe(true);
      const entry = getOriginEntry('myapp.eth');
      expect(entry.identityMode).toBe('app-scoped');
      expect(entry.publisherKeyIndex).toBe(0);
      // Feeds preserved
      expect(getFeed('myapp.eth', 'blog')).not.toBeNull();
    });

    test('re-granting after revoke uses same identity', () => {
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 5, feedGranted: true });
      revokeFeedAccess('myapp.eth');
      grantFeedAccess('myapp.eth');

      const entry = getOriginEntry('myapp.eth');
      expect(entry.feedGranted).toBe(true);
      expect(entry.publisherKeyIndex).toBe(5); // Same key, not re-allocated
    });

    test('feedGranted survives cache reset', () => {
      setOriginEntry('myapp.eth', { identityMode: 'bee-wallet', feedGranted: true });
      _resetCache();
      expect(hasFeedGrant('myapp.eth')).toBe(true);
    });
  });

  // A permission manifest can own the feed grant and the publisher identity
  // of an origin. When the user changes either by hand, that ownership has to
  // be detached or the manifest record keeps claiming the flag and re-asserts
  // it on the next projection.
  describe('manifest ownership detach', () => {
    let mutations;

    beforeEach(() => {
      mutations = [];
      onManifestMutation((origin, projection) => mutations.push([origin, projection]));
      setOriginEntry('myapp.eth', { identityMode: 'app-scoped', publisherKeyIndex: 0, feedGranted: true });
      mutations.length = 0;
    });

    afterEach(() => {
      onManifestMutation(null);
    });

    test('a user revoking feed access detaches manifest ownership of the grant', () => {
      revokeFeedAccess('myapp.eth');
      expect(mutations).toEqual([['myapp.eth', 'feedGrant']]);
    });

    test('a manifest projecting the feed grant reports no user mutation', () => {
      revokeFeedAccess('myapp.eth', { source: 'manifest' });
      grantFeedAccess('myapp.eth', { source: 'manifest' });
      createAppScopedIdentity('myapp.eth', { activate: true, source: 'manifest' });
      expect(mutations).toEqual([]);
    });

    test('a user switching the publisher identity detaches manifest ownership of it', () => {
      createAppScopedIdentity('myapp.eth');
      expect(mutations).toEqual([['myapp.eth', 'identity']]);

      mutations.length = 0;
      activateIdentity('myapp.eth', 'app-scoped:0');
      expect(mutations).toEqual([['myapp.eth', 'identity']]);
    });

    test('re-activating the identity that is already active detaches nothing', () => {
      const entry = getOriginEntry('myapp.eth');
      activateIdentity('myapp.eth', entry.activeIdentityId);
      expect(mutations).toEqual([]);
    });

    test('a renderer cannot pass itself off as the manifest over IPC', async () => {
      registerFeedStoreIpc();
      await ipcHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]({}, 'myapp.eth', { source: 'manifest' });
      expect(mutations).toEqual([['myapp.eth', 'identity']]);
    });

    test('an unknown origin never reports a mutation', () => {
      revokeFeedAccess('nothing-here.eth');
      grantFeedAccess('nothing-here.eth');
      expect(mutations).toEqual([]);
    });
  });

  describe('IPC handlers', () => {
    beforeAll(() => {
      registerFeedStoreIpc();
    });

    test('registers expected channels', () => {
      expect(ipcHandlers[IPC.SWARM_HAS_FEED_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_PREVIEW_APP_SCOPED_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_ENSURE_ETHEREUM_WALLET_IDENTITY]).toBeDefined();
      expect(ipcHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]).toBeDefined();
    });

    test('has-feed-identity returns false for unknown origin', () => {
      _resetCache();
      const result = ipcHandlers[IPC.SWARM_HAS_FEED_IDENTITY]({}, 'unknown.eth');
      expect(result).toBe(false);
    });

    test('set-feed-identity creates origin entry with app-scoped mode', async () => {
      _resetCache();
      const result = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-test.eth', 'app-scoped');
      expect(result.identityMode).toBe('app-scoped');
      expect(result.activeIdentityId).toBe('app-scoped:site:0');
      expect(result.siteKey).toEqual({ site: 'ipc-test.eth', index: 0 });
      expect(result.publisherKeyIndex).toBeNull();
    });

    test('set-feed-identity is idempotent — does not allocate new key index', async () => {
      _resetCache();
      const first = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-idem.eth', 'app-scoped');
      const second = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-idem.eth', 'app-scoped');
      expect(second.activeIdentityId).toBe(first.activeIdentityId);
      expect(Object.keys(second.identities)).toEqual(Object.keys(first.identities));
    });

    test('set-feed-identity ignores different mode on re-grant', async () => {
      _resetCache();
      await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-mode.eth', 'app-scoped');
      const second = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-mode.eth', 'bee-wallet');
      // Should return existing entry, not switch mode
      expect(second.identityMode).toBe('app-scoped');
    });

    test('set-feed-identity rejects invalid identity mode', async () => {
      _resetCache();
      await expect(ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-bad.eth', 'invalid'))
        .rejects.toThrow('Invalid identity mode');
    });

    test('set-feed-identity rejects ethereum-wallet for a new origin without wallet index setup', async () => {
      _resetCache();
      await expect(ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-eth.eth', 'ethereum-wallet'))
        .rejects.toThrow('ensureEthereumWalletIdentity');
    });

    test('has-feed-identity returns true after identity set', async () => {
      _resetCache();
      await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-test2.eth', 'bee-wallet');
      const result = ipcHandlers[IPC.SWARM_HAS_FEED_IDENTITY]({}, 'ipc-test2.eth');
      expect(result).toBe(true);
    });

    test('set-feed-identity also grants feed access', async () => {
      _resetCache();
      await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-grant.eth', 'app-scoped');
      expect(hasFeedGrant('ipc-grant.eth')).toBe(true);
    });

    test('revoke-feed-access clears feed grant', async () => {
      _resetCache();
      await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-revoke.eth', 'bee-wallet');
      expect(hasFeedGrant('ipc-revoke.eth')).toBe(true);
      await ipcHandlers[IPC.SWARM_REVOKE_FEED_ACCESS]({}, 'ipc-revoke.eth');
      expect(hasFeedGrant('ipc-revoke.eth')).toBe(false);
      // Identity preserved
      expect(hasIdentityMode('ipc-revoke.eth')).toBe(true);
    });

    test('set-feed-identity re-grants after revocation without new key', async () => {
      _resetCache();
      const first = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-regrant.eth', 'app-scoped');
      await ipcHandlers[IPC.SWARM_REVOKE_FEED_ACCESS]({}, 'ipc-regrant.eth');
      const second = await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-regrant.eth', 'app-scoped');
      expect(second.feedGranted).toBe(true);
      expect(second.publisherKeyIndex).toBe(first.publisherKeyIndex);
    });

    test('identity management IPC creates, ensures, and activates identities', async () => {
      _resetCache();
      await ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-manage.eth', 'app-scoped');

      const withNewIdentity = await ipcHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]({}, 'ipc-manage.eth', {
        label: 'Second identity',
      });
      expect(withNewIdentity.activeIdentityId).toBe('app-scoped:site:1');
      expect(withNewIdentity.identities.find((identity) => identity.id === 'app-scoped:site:1')).toMatchObject({
        label: 'Second identity',
        owner: '0xSite:ipc-manage.eth:1',
        stored: true,
      });

      const withBeeIdentity = await ipcHandlers[IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY]({}, 'ipc-manage.eth');
      expect(withBeeIdentity.activeIdentityId).toBe('app-scoped:site:1');
      expect(withBeeIdentity.identities.find((identity) => identity.id === 'bee-wallet')).toMatchObject({
        owner: '0xBee0000000000000000000000000000000000000',
        stored: true,
      });

      const withWalletIdentity = await ipcHandlers[IPC.SWARM_ENSURE_ETHEREUM_WALLET_IDENTITY]({}, 'ipc-manage.eth', 2);
      expect(withWalletIdentity.activeIdentityId).toBe('app-scoped:site:1');
      expect(withWalletIdentity.identities.find((identity) => identity.id === 'ethereum-wallet:2')).toMatchObject({
        label: 'Trading Wallet',
        owner: '0xWallet222222222222222222222222222222222222',
        stored: true,
      });

      const switched = await ipcHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, 'ipc-manage.eth', 'ethereum-wallet:2');
      expect(switched.activeIdentityId).toBe('ethereum-wallet:2');
      expect(switched.identityMode).toBe('ethereum-wallet');
      expect(switched.walletIndex).toBe(2);

      const state = await ipcHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, 'ipc-manage.eth');
      expect(state.activeIdentityId).toBe('ethereum-wallet:2');
      expect(state.identities.map((identity) => identity.id)).toEqual([
        'app-scoped:site:0',
        'app-scoped:site:1',
        'bee-wallet',
        'ethereum-wallet:2',
        'ethereum-wallet:0',
      ]);
    });

    test('preview-app-scoped-identity does not allocate or persist until approval', async () => {
      _resetCache();

      const preview = await previewAppScopedIdentity('preview.eth');

      expect(preview).toMatchObject({
        id: 'app-scoped:site:0',
        mode: 'app-scoped',
        publisherKeyIndex: null,
        siteKey: { site: 'preview.eth', index: 0 },
        owner: '0xSite:preview.eth:0',
        stored: false,
        preview: true,
      });
      expect(getOriginEntry('preview.eth')).toBeNull();
      expect(allocatePublisherKeyIndex()).toBe(0);

      // The preview names the key the site would get next.
      createAppScopedIdentity('preview.eth');
      await expect(previewAppScopedIdentity('preview.eth')).resolves.toMatchObject({
        id: 'app-scoped:site:1',
        owner: '0xSite:preview.eth:1',
      });
    });

    test('get-origin-identities includes Bee wallet as an available identity', async () => {
      _resetCache();
      ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-available.eth', 'app-scoped');

      const state = await ipcHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, 'ipc-available.eth');
      const beeIdentity = state.identities.find((identity) => identity.id === 'bee-wallet');

      expect(beeIdentity).toMatchObject({
        mode: 'bee-wallet',
        owner: '0xBee0000000000000000000000000000000000000',
        stored: false,
      });
    });

    test('get-origin-identities includes browser wallets as available identities', async () => {
      _resetCache();
      ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-wallets.eth', 'app-scoped');

      const state = await ipcHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, 'ipc-wallets.eth');
      const walletIdentities = state.identities.filter((identity) => identity.mode === 'ethereum-wallet');

      expect(walletIdentities).toEqual([
        expect.objectContaining({
          id: 'ethereum-wallet:0',
          label: 'Main Wallet',
          walletIndex: 0,
          owner: '0xWallet000000000000000000000000000000000000',
          stored: false,
        }),
        expect.objectContaining({
          id: 'ethereum-wallet:2',
          label: 'Trading Wallet',
          walletIndex: 2,
          owner: '0xWallet222222222222222222222222222222222222',
          stored: false,
        }),
      ]);
    });

    test('get-origin-identities requires unlocked vault for owner inspection', async () => {
      _resetCache();
      ipcHandlers[IPC.SWARM_SET_FEED_IDENTITY]({}, 'ipc-locked.eth', 'app-scoped');
      mockGetDerivedKeys.mockReturnValue(null);

      await expect(ipcHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, 'ipc-locked.eth'))
        .rejects.toThrow('Vault must be unlocked');
    });
  });
});

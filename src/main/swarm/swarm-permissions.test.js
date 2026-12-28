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

const { useSimulatedGrantCore, testPage } = require('../../../test/helpers/simulated-grant-core');

// Must require after mocks are set up
const {
  getPermission,
  grantPermission,
  revokePermission,
  getAllPermissions,
  updateLastUsed,
  getAutoApprove,
  setAutoApprove,
  grantMessaging,
  revokeMessaging,
  hasMessagingGrant,
  grantActPublisher,
  revokeActPublisher,
  hasActGrant,
  getActGrants,
  describeActRequest,
  hasStorageGrant,
  grantStorage: grantStorageAs,
  revokeStorage,
  takeBackStorage,
  onRevoke,
  registerSwarmPermissionsIpc,
} = require('./swarm-permissions');
const { grantStore } = require('../core/grants');

// The identity core writes swarm-permissions.json (freedom-core design
// 0012, APB-3): the store reads the core's records and sends each change
// to it, a page's under `page` for its own key.
let core;
const page = (origin) => ({ page: testPage(origin) });

beforeEach(async () => {
  core = await useSimulatedGrantCore();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('swarm-permissions', () => {
  describe('CRUD', () => {
    test('getPermission returns null for unknown origin', async () => {
      expect(getPermission('unknown.eth')).toBeNull();
    });

    test('grantPermission creates entry with correct schema', async () => {
      const perm = await grantPermission('myapp.eth', page('myapp.eth'));
      expect(perm).toEqual({
        origin: 'myapp.eth',
        connectedAt: expect.any(Number),
        lastUsed: expect.any(Number),
        autoApprove: { publish: false, feeds: false, signing: false, messaging: false, storage: false },
      });
    });

    test('supports signing auto-approve separately from feeds', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));

      expect(getAutoApprove('myapp.eth', 'feeds')).toBe(false);
      expect(getAutoApprove('myapp.eth', 'signing')).toBe(false);

      expect(await setAutoApprove('myapp.eth', 'signing', true, page('myapp.eth'))).toBe(true);
      expect(getAutoApprove('myapp.eth', 'feeds')).toBe(false);
      expect(getAutoApprove('myapp.eth', 'signing')).toBe(true);
    });

    test('messaging grant requires connection and persists on the entry', async () => {
      expect(await grantMessaging('myapp.eth', page('myapp.eth'))).toBe(false);
      expect(hasMessagingGrant('myapp.eth')).toBe(false);

      await grantPermission('myapp.eth', page('myapp.eth'));
      expect(hasMessagingGrant('myapp.eth')).toBe(false);

      expect(await grantMessaging('myapp.eth', page('myapp.eth'))).toBe(true);
      expect(hasMessagingGrant('myapp.eth')).toBe(true);
      expect(getPermission('myapp.eth').messaging.grantedAt).toEqual(expect.any(Number));

      await revokePermission('myapp.eth');
      expect(hasMessagingGrant('myapp.eth')).toBe(false);
    });

    test('revocation notifies the registered revoke listener', async () => {
      const listener = jest.fn();
      const secondListener = jest.fn();
      onRevoke(listener);
      onRevoke(secondListener);
      await grantPermission('myapp.eth', page('myapp.eth'));

      await revokePermission('myapp.eth');
      expect(listener).toHaveBeenCalledWith('myapp.eth');
      expect(secondListener).toHaveBeenCalledWith('myapp.eth');

      listener.mockClear();
      await revokePermission('myapp.eth');
      expect(listener).not.toHaveBeenCalled();
      onRevoke(null);
    });

    test('messaging revocation cancels live resources without dropping the base grant', async () => {
      const listener = jest.fn();
      onRevoke(listener);
      await grantPermission('myapp.eth', page('myapp.eth'));
      await grantMessaging('myapp.eth', page('myapp.eth'));

      expect(await revokeMessaging('myapp.eth')).toBe(true);
      expect(listener).toHaveBeenCalledWith('myapp.eth');
      expect(getPermission('myapp.eth')).not.toBeNull();
      expect(hasMessagingGrant('myapp.eth')).toBe(false);
      onRevoke(null);
    });

    test('supports messaging auto-approve as a distinct type', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      expect(getAutoApprove('myapp.eth', 'messaging')).toBe(false);
      expect(await setAutoApprove('myapp.eth', 'messaging', true, page('myapp.eth'))).toBe(true);
      expect(getAutoApprove('myapp.eth', 'messaging')).toBe(true);
      expect(getAutoApprove('myapp.eth', 'publish')).toBe(false);
    });

    test('getPermission returns entry after grant', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      const perm = getPermission('myapp.eth');
      expect(perm).not.toBeNull();
      expect(perm.origin).toBe('myapp.eth');
    });

    test('grantPermission normalizes origin', async () => {
      await grantPermission('bzz://ABC123/path', page('bzz://ABC123'));
      expect(getPermission('bzz://ABC123')).not.toBeNull();
      expect(getPermission('bzz://ABC123')?.origin).toBe('bzz://ABC123');
    });

    test('revokePermission removes entry', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      expect(await revokePermission('myapp.eth')).toBe(true);
      expect(getPermission('myapp.eth')).toBeNull();
    });

    test('revokePermission returns false for unknown origin', async () => {
      expect(await revokePermission('unknown.eth')).toBe(false);
    });

    test('getAllPermissions returns sorted by lastUsed desc', async () => {
      const realDateNow = Date.now;
      let mockTime = 1000;
      Date.now = () => mockTime;
      try {
        await grantPermission('first.eth', page('first.eth'));
        mockTime = 2000;
        await grantPermission('second.eth', page('second.eth'));
        const sorted = getAllPermissions();
        expect(sorted).toHaveLength(2);
        expect(sorted[0].origin).toBe('second.eth');
        expect(sorted[1].origin).toBe('first.eth');
      } finally {
        Date.now = realDateNow;
      }
    });

    test('updateLastUsed updates timestamp', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      const original = getPermission('myapp.eth').lastUsed;
      // Small delay to ensure different timestamp
      const result = await updateLastUsed('myapp.eth', page('myapp.eth'));
      expect(result).toBe(true);
      expect(getPermission('myapp.eth').lastUsed).toBeGreaterThanOrEqual(original);
    });

    test('updateLastUsed returns false for unknown origin', async () => {
      expect(await updateLastUsed('unknown.eth', page('unknown.eth'))).toBe(false);
    });
  });

  describe('through the identity core', () => {
    test('a page writes its own key, under page', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      await setAutoApprove('myapp.eth', 'publish', true, page('myapp.eth'));
      await grantMessaging('myapp.eth', page('myapp.eth'));
      await updateLastUsed('myapp.eth', page('myapp.eth'));
      expect(core.calls.map(({ method, params, caller }) => [method, params, caller])).toEqual([
        ['approval.grant', { store: 'swarm', change: { op: 'connect' } }, 'page'],
        ['approval.grant', { store: 'swarm', change: { op: 'flag', flag: 'publish' } }, 'page'],
        ['approval.grant', { store: 'swarm', change: { op: 'messaging' } }, 'page'],
        ['approval.touch', { store: 'swarm' }, 'page'],
      ]);
      await expect(grantPermission('other.eth', page('myapp.eth'))).rejects.toThrow(
        'A page changes only its own Swarm grant'
      );
    });

    test("a manifest's projection is main's own (shell), naming the key", async () => {
      await grantPermission('myapp.eth', { source: 'manifest' });
      await setAutoApprove('myapp.eth', 'feeds', true, { source: 'manifest' });
      await grantMessaging('myapp.eth', { source: 'manifest' });
      await revokeMessaging('myapp.eth', { source: 'manifest' });
      await setAutoApprove('myapp.eth', 'feeds', false, { source: 'manifest' });
      await revokePermission('myapp.eth', { source: 'manifest' });
      expect(core.calls.map(({ method, params, caller }) => [method, params, caller])).toEqual([
        ['approval.grant', { store: 'swarm', change: { op: 'connect', key: 'myapp.eth' } }, 'shell'],
        ['approval.grant', { store: 'swarm', change: { op: 'flag', flag: 'feeds', key: 'myapp.eth' } }, 'shell'],
        ['approval.grant', { store: 'swarm', change: { op: 'messaging', key: 'myapp.eth' } }, 'shell'],
        ['approval.revoke', { store: 'swarm', key: 'myapp.eth', what: 'messaging' }, 'shell'],
        ['approval.revoke', { store: 'swarm', key: 'myapp.eth', what: { flag: 'feeds' } }, 'shell'],
        ['approval.revoke', { store: 'swarm', key: 'myapp.eth', what: 'grant' }, 'shell'],
      ]);
    });

    test("the chrome's changes only narrow; a widening needs a page or a manifest", async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      await grantMessaging('myapp.eth', page('myapp.eth'));
      core.calls.length = 0;
      await expect(grantPermission('myapp.eth')).rejects.toThrow('A Swarm grant is written only from its prompt or a manifest');
      await expect(setAutoApprove('myapp.eth', 'publish', true)).rejects.toThrow('A Swarm grant');
      await expect(grantMessaging('myapp.eth')).rejects.toThrow('A Swarm grant');
      expect(core.calls).toEqual([]);
      expect(await setAutoApprove('myapp.eth', 'publish', false)).toBe(true);
      expect(await revokeMessaging('myapp.eth')).toBe(true);
      expect(await revokePermission('myapp.eth')).toBe(true);
      expect(core.calls.map(({ method, caller }) => [method, caller])).toEqual([
        ['approval.revoke', 'chrome'],
        ['approval.revoke', 'chrome'],
        ['approval.revoke', 'chrome'],
      ]);
    });

    test('a last use is only a page\'s', async () => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      core.calls.length = 0;
      expect(await updateLastUsed('myapp.eth')).toBe(false);
      expect(core.calls).toEqual([]);
    });

    test('reads are the core\'s records, as main last read them', async () => {
      core = await useSimulatedGrantCore({
        swarm: {
          'seeded.eth': {
            origin: 'seeded.eth',
            connectedAt: 1,
            lastUsed: 2,
            autoApprove: { publish: true, feeds: false, signing: false, messaging: false },
            messaging: { grantedAt: 3 },
          },
        },
      });
      expect(getAutoApprove('seeded.eth', 'publish')).toBe(true);
      expect(hasMessagingGrant('seeded.eth')).toBe(true);
      // A copy: changing it changes nothing main reads.
      getPermission('seeded.eth').autoApprove.publish = false;
      expect(getAutoApprove('seeded.eth', 'publish')).toBe(true);
    });

    test('a widening the core could not save is not applied, and rejects', async () => {
      core.failNext('approval.grant', Object.assign(new Error('The permission file could not be written'), {
        code: 'storage',
        data: { store: 'swarm', applied: false },
      }));
      await expect(grantPermission('myapp.eth', page('myapp.eth'))).rejects.toMatchObject({ code: 'storage' });
      expect(getPermission('myapp.eth')).toBeNull();
    });

    // A Disconnect the core made but couldn't save stands, and says so with
    // the core's reason: a disconnect whose owed feed revoke isn't on disk
    // yet (`feed_revoke_owed`, freedom-core #704) could give the site its
    // feed access back after a restart until the core makes it.
    test.each([
      [{}, "The site was disconnected, but the change couldn't be saved: it would come back at the next start", null],
      [
        { reason: 'feed_revoke_owed' },
        "The site was disconnected, but Freedom couldn't save it yet: its feed access could come back after a restart until Freedom finishes the disconnect",
        'feed_revoke_owed',
      ],
    ])('a Disconnect the core could not save stands, and says so (%o)', async (extra, message, reason) => {
      await grantPermission('myapp.eth', page('myapp.eth'));
      core.failNext('approval.revoke', Object.assign(new Error('The permission file could not be written'), {
        code: 'storage',
        data: { store: 'swarm', applied: true, ...extra },
      }));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const revoked = jest.fn();
      const stop = onRevoke(revoked);
      try {
        await expect(revokePermission('myapp.eth')).rejects.toMatchObject({ message, saved: false, reason });
        expect(getPermission('myapp.eth')).toBeNull();
        expect(revoked).toHaveBeenCalledWith('myapp.eth');
      } finally {
        stop();
        warn.mockRestore();
      }
    });

    // #1599: a grant the chrome revoked that the core applied but couldn't
    // save would come back at the next start, as a rule's does
    // (`setAutoApprove`): main rejects, saying so, so the site's screen can
    // tell an unsaved change from a saved one. The revoke stands until then,
    // and its listeners hear it.
    test.each([
      ['messaging', (origin) => grantMessaging(origin, page(origin)), (origin) => revokeMessaging(origin), hasMessagingGrant, 'Messaging access'],
      ['storage', (origin) => grantStore('swarm').grant({ op: 'storage' }, testPage(origin)), (origin) => revokeStorage(origin), hasStorageGrant, 'Storage access'],
    ])('a %s revoke the core could not save rejects as not saved, and stands until a restart', async (_label, grant, revoke, held, what) => {
      const listener = jest.fn();
      onRevoke(listener);
      await grantPermission('myapp.eth', page('myapp.eth'));
      await grant('myapp.eth');
      expect(held('myapp.eth')).toBe(true);
      core.failNext('approval.revoke', Object.assign(new Error('The permission file could not be written'), {
        code: 'storage',
        data: { store: 'swarm', applied: true },
      }));
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(revoke('myapp.eth')).rejects.toThrow(
        `${what} was turned off, but the change couldn't be saved: it would come back at the next start`
      );
      expect(held('myapp.eth')).toBe(false);
      expect(listener).toHaveBeenCalledWith('myapp.eth');
      onRevoke(null);
    });
  });

  // #1416 on the core (freedom-core #674, #675): the storage grant and its
  // rule are a page's own decision on main's storage prompt; the chrome only
  // narrows them, and the batches the site added stay its claims.
  describe('the storage grant (#1416)', () => {
    const SITE = 'https://storage.example';
    const BATCH = 'ab'.repeat(32);
    // What main's storage prompt writes (page-swarm.js, with the add flow).
    const grantStorage = () => grantStore('swarm').grant({ op: 'storage' }, testPage(SITE));
    const claimed = (relay = null) => ({ [BATCH]: { relay, addedAt: 5 } });

    test('is held while grantedAt is there, a page grants it, and the chrome revokes it: the claims stay', async () => {
      await grantPermission(SITE, page(SITE));
      expect(hasStorageGrant(SITE)).toBe(false);
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
      await grantStorage();
      expect(hasStorageGrant(SITE)).toBe(true);
      expect(await setAutoApprove(SITE, 'storage', true, page(SITE))).toBe(true);
      expect(getAutoApprove(SITE, 'storage')).toBe(true);
      // The core's swarm thread records a claim (swarm_addBatch).
      core.entries.swarm[SITE].storage.batches = claimed('wss://relay.example/chunks/stream');

      core.calls.length = 0;
      expect(await revokeStorage(SITE)).toBe(true);
      expect(core.calls).toEqual([
        { method: 'approval.revoke', params: { store: 'swarm', key: SITE, what: 'storage' }, caller: 'chrome' },
      ]);
      expect(hasStorageGrant(SITE)).toBe(false);
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
      expect(getPermission(SITE).storage).toEqual({ batches: claimed('wss://relay.example/chunks/stream') });
      // Nothing more to revoke: nothing is sent.
      core.calls.length = 0;
      expect(await revokeStorage(SITE)).toBe(false);
      expect(core.calls).toEqual([]);
    });

    // As main's revokeStorage: the revoke listeners hear it (the provider
    // ends the site's live subscriptions); the messaging grant stays.
    test('a storage revoke notifies the revoke listeners, and keeps the messaging grant', async () => {
      const listener = jest.fn();
      onRevoke(listener);
      await grantPermission(SITE, page(SITE));
      await grantMessaging(SITE, page(SITE));
      await grantStorage();
      expect(await revokeStorage(SITE)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(SITE);
      expect(hasMessagingGrant(SITE)).toBe(true);
      // Nothing to revoke: nobody is told.
      listener.mockClear();
      expect(await revokeStorage(SITE)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      onRevoke(null);
    });

    // Codex on #1648: a grant main's request just made, taken back when the
    // core refused the request's own params (page-swarm.js): under the page,
    // the claims kept, and none of a user's revoke's side effects (the site's
    // live subscriptions stay).
    test('takeBackStorage: the grant and its rule go under the page, the listeners hear nothing, the claims stay', async () => {
      const listener = jest.fn();
      onRevoke(listener);
      await grantPermission(SITE, page(SITE));
      await grantStorage();
      core.entries.swarm[SITE].storage.batches = claimed();
      core.calls.length = 0;
      expect(await takeBackStorage(SITE, page(SITE))).toBe(true);
      expect(core.calls).toEqual([
        { method: 'approval.revoke', params: { store: 'swarm', key: SITE, what: 'storage' }, caller: 'page' },
      ]);
      expect(hasStorageGrant(SITE)).toBe(false);
      expect(getPermission(SITE).storage).toEqual({ batches: claimed() });
      expect(listener).not.toHaveBeenCalled();
      // Nothing held: nothing sent.
      core.calls.length = 0;
      expect(await takeBackStorage(SITE, page(SITE))).toBe(false);
      expect(core.calls).toEqual([]);
      onRevoke(null);
    });

    // The caller's last check, after the writer's own read: false, and the
    // core is asked for no write.
    test('grantStorage and setAutoApprove write nothing when the caller\'s last check fails after their read', async () => {
      await grantPermission(SITE, page(SITE));
      core.calls.length = 0;
      expect(await grantStorageAs(SITE, { ...page(SITE), beforeWrite: () => false })).toBe(false);
      expect(hasStorageGrant(SITE)).toBe(false);
      await grantStorage();
      expect(await setAutoApprove(SITE, 'storage', true, { ...page(SITE), beforeWrite: () => false })).toBe(false);
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
      expect(core.calls.filter((call) => call.method === 'approval.grant' && call.caller !== 'page')).toEqual([]);
      expect(core.calls.filter((call) => call.method === 'approval.grant').map((call) => call.params.change)).toEqual([{ op: 'storage' }]);
    });

    // Main's own write of the grant, from the user's approval on its storage
    // prompt (page-swarm.js): under `page` alone, for that page's key.
    test('grantStorage is a page\'s own grant: never the chrome\'s, a manifest\'s or another page\'s', async () => {
      expect(await grantStorageAs(SITE, page(SITE))).toBe(false);
      await grantPermission(SITE, page(SITE));
      await expect(grantStorageAs(SITE)).rejects.toThrow('only from its own prompt');
      await expect(grantStorageAs(SITE, { source: 'manifest' })).rejects.toThrow('only from its own prompt');
      await expect(grantStorageAs(SITE, page('https://other.example'))).rejects.toThrow('only its own');
      expect(hasStorageGrant(SITE)).toBe(false);
      core.calls.length = 0;
      expect(await grantStorageAs(SITE, page(SITE))).toBe(true);
      expect(core.calls).toEqual([
        { method: 'approval.grant', params: { store: 'swarm', change: { op: 'storage' } }, caller: 'page' },
      ]);
      expect(hasStorageGrant(SITE)).toBe(true);
      // The rule stays off: only its own "Always allow" turns it on.
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
    });

    test("a page revokes only its own; the rule is turned off by the chrome, on only by a page", async () => {
      await grantPermission(SITE, page(SITE));
      await grantStorage();
      await expect(revokeStorage(SITE, page('https://other.example'))).rejects.toThrow('only its own');
      expect(hasStorageGrant(SITE)).toBe(true);
      await expect(setAutoApprove(SITE, 'storage', true)).rejects.toThrow('only from its prompt or a manifest');
      expect(await setAutoApprove(SITE, 'storage', true, page(SITE))).toBe(true);
      expect(await setAutoApprove(SITE, 'storage', false)).toBe(true);
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
      expect(await revokeStorage(SITE, page(SITE))).toBe(true);
      expect(hasStorageGrant(SITE)).toBe(false);
    });

    test('a disconnect parks the claims, and a connect brings them back without the grant', async () => {
      await grantPermission(SITE, page(SITE));
      await grantStorage();
      core.entries.swarm[SITE].storage.batches = claimed();
      expect(await revokePermission(SITE)).toBe(true);
      expect(getPermission(SITE)).toBeNull();
      expect(core.claims[SITE]).toEqual({ batches: claimed() });

      await grantPermission(SITE, page(SITE));
      expect(getPermission(SITE).storage).toEqual({ batches: claimed() });
      expect(hasStorageGrant(SITE)).toBe(false);
      expect(core.claims[SITE]).toBeUndefined();
    });
  });

  describe('IPC handlers', () => {
    beforeAll(() => {
      registerSwarmPermissionsIpc();
    });

    test('registers the grant channels', () => {
      expect(ipcHandlers['swarm:get-permission']).toBeDefined();
      expect(ipcHandlers['swarm:grant-permission']).toBeDefined();
      expect(ipcHandlers['swarm:revoke-permission']).toBeDefined();
      expect(ipcHandlers['swarm:get-all-permissions']).toBeDefined();
      // Main marks a site used and reads its rules itself, for a page's
      // request it serves (freedom-core design 0011, PRQ-9).
      expect(ipcHandlers['swarm:update-last-used']).toBeUndefined();
      expect(ipcHandlers['swarm:get-auto-approve']).toBeUndefined();
      // The site's screen reads messaging and storage from the permission.
      expect(ipcHandlers['swarm:has-messaging-grant']).toBeUndefined();
      expect(ipcHandlers['swarm:has-storage-grant']).toBeUndefined();
    });

    test('get-permission handler works', async () => {
      await grantPermission('ipc-test.eth', page('ipc-test.eth'));
      const result = await ipcHandlers['swarm:get-permission']({}, 'ipc-test.eth');
      expect(result).not.toBeNull();
      expect(result.origin).toBe('ipc-test.eth');
      expect(await ipcHandlers['swarm:get-permission']({}, 'none.eth')).toBeNull();
    });

    // #1599: a read that says whether it succeeded, so a rule is said to be
    // off only on positive evidence, never on an empty mirror.
    test('read-permission: the grant read from the core, a site with none included', async () => {
      await grantPermission('read-test.eth', page('read-test.eth'));
      expect(await ipcHandlers['swarm:read-permission']({}, 'read-test.eth')).toEqual({
        read: true,
        permission: expect.objectContaining({ origin: 'read-test.eth', autoApprove: expect.objectContaining({ feeds: false }) }),
        actGrants: [],
      });
      expect(await ipcHandlers['swarm:read-permission']({}, 'never-connected.eth')).toEqual({ read: true, permission: null, actGrants: [] });
    });

    // Codex's seventh review of #1599, §3: a write for the site still in
    // flight hides its key. The chrome's read waits for the site's own
    // changes, and one it can't wait for (a page's, main's own) reads as
    // unknown, never as no grant.
    test("read-permission: another of the site's changes on its way: read after it, the feed rule still on", async () => {
      await grantPermission('held-test.eth', page('held-test.eth'));
      await setAutoApprove('held-test.eth', 'feeds', true, { source: 'manifest' });
      await setAutoApprove('held-test.eth', 'publish', true, { source: 'manifest' });
      const revoke = core.revoke;
      let release;
      const held = new Promise((resolve) => (release = resolve));
      core.revoke = async (...args) => {
        await held;
        return revoke.apply(core, args);
      };
      try {
        const turningOff = ipcHandlers['swarm:set-auto-approve']({}, 'held-test.eth', 'publish', false);
        const reading = ipcHandlers['swarm:read-permission']({}, 'held-test.eth');
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await turningOff;
        expect(await reading).toEqual({
          read: true,
          permission: expect.objectContaining({ autoApprove: expect.objectContaining({ feeds: true, publish: false }) }),
          actGrants: [],
        });
      } finally {
        core.revoke = revoke;
      }
    });

    test('read-permission: a write the read can\'t wait for still in flight: unknown, not no grant', async () => {
      await grantPermission('hidden-test.eth', page('hidden-test.eth'));
      await setAutoApprove('hidden-test.eth', 'feeds', true, { source: 'manifest' });
      await setAutoApprove('hidden-test.eth', 'publish', true, { source: 'manifest' });
      const revoke = core.revoke;
      let release;
      const held = new Promise((resolve) => (release = resolve));
      core.revoke = async (...args) => {
        await held;
        return revoke.apply(core, args);
      };
      try {
        // Not through the chrome's lock: as a page's or main's own change.
        const turningOff = setAutoApprove('hidden-test.eth', 'publish', false);
        await new Promise((resolve) => setImmediate(resolve));
        expect(getPermission('hidden-test.eth')).toBeNull();
        expect(await ipcHandlers['swarm:read-permission']({}, 'hidden-test.eth')).toEqual({ read: false });
        release();
        await turningOff;
      } finally {
        core.revoke = revoke;
      }
    });

    test('read-permission: a read the core never answers ends at the watchdog, as unknown', async () => {
      await grantPermission('slow-test.eth', page('slow-test.eth'));
      const grants = core.grants;
      core.grants = (params) => (params.key !== undefined ? new Promise(() => {}) : grants(params));
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        const reading = ipcHandlers['swarm:read-permission']({}, 'slow-test.eth');
        await new Promise((resolve) => setImmediate(resolve));
        jest.advanceTimersByTime(require('../core/core-deadlines').watchdogMs('approval.grants') + 1);
        expect(await reading).toEqual({ read: false });
      } finally {
        jest.useRealTimers();
        core.grants = grants;
      }
    });

    test("read-permission: a read the core can't answer says so, rather than no grant", async () => {
      await grantPermission('unread-test.eth', page('unread-test.eth'));
      const grants = core.grants;
      core.grants = async (params) => {
        if (params.key !== undefined) throw new Error('the core went away');
        return grants(params);
      };
      try {
        expect(await ipcHandlers['swarm:read-permission']({}, 'unread-test.eth')).toEqual({ read: false });
      } finally {
        core.grants = grants;
      }
    });

    // #1416: the chrome reads and narrows the storage grant, never widens it;
    // main describes a batch for its own add prompt, so the chrome has no
    // describe channel.
    test("the storage channels: the chrome can't grant it or turn its rule on, and revokes it", async () => {
      const SITE = 'https://storage.example';
      await grantPermission(SITE, page(SITE));
      await grantStore('swarm').grant({ op: 'storage' }, testPage(SITE));
      await grantStore('swarm').grant({ op: 'flag', flag: 'storage' }, testPage(SITE));
      core.calls.length = 0;

      expect(() => ipcHandlers['swarm:grant-storage']({}, SITE)).toThrow(
        'Swarm storage is granted only from its own prompt'
      );
      expect(() => ipcHandlers['swarm:set-auto-approve']({}, SITE, 'storage', true)).toThrow(
        'Storage auto-approve is turned on only from a storage prompt'
      );
      expect(ipcHandlers['swarm:describe-storage-batch']).toBeUndefined();
      expect(core.calls).toEqual([]);

      // The chrome reads the grant from the site's permission
      // (swarm:get-permission): there is no channel of its own.
      expect(ipcHandlers['swarm:has-storage-grant']).toBeUndefined();
      expect((await ipcHandlers['swarm:get-permission']({}, SITE)).storage.grantedAt).toEqual(expect.any(Number));
      expect(await ipcHandlers['swarm:set-auto-approve']({}, SITE, 'storage', false)).toBe(true);
      expect(getAutoApprove(SITE, 'storage')).toBe(false);
      expect(await ipcHandlers['swarm:revoke-storage']({}, SITE)).toBe(true);
      expect((await ipcHandlers['swarm:get-permission']({}, SITE)).storage?.grantedAt).toBeUndefined();
      expect(core.calls.map(({ params, caller }) => [params.what, caller])).toEqual([
        [{ flag: 'storage' }, 'chrome'],
        ['storage', 'chrome'],
      ]);
    });
  });
});

// #1187 on the core (freedom-core #668): a site's ACT grant per publisher,
// a page's own from main's ACT prompt; the chrome lists and removes them.
describe('ACT grants per publisher (#1187)', () => {
  const SITE = 'https://app.example';
  const KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  const WHOLE =
    '0x0479BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8';

  test("a page's own grant, under any spelling of the key, for that publisher alone; the chrome only removes", async () => {
    expect(await grantActPublisher(SITE, KEY, page(SITE))).toBe(false);
    await grantPermission(SITE, page(SITE));
    await expect(grantActPublisher(SITE, KEY)).rejects.toThrow('only from its own prompt');
    await expect(grantActPublisher(SITE, KEY, page('https://other.example'))).rejects.toThrow('only its own');
    expect(await grantActPublisher(SITE, 'not a key', page(SITE))).toBe(false);
    core.calls.length = 0;
    expect(await grantActPublisher(SITE, WHOLE, page(SITE))).toBe(true);
    expect(core.calls).toEqual([
      { method: 'approval.grant', params: { store: 'swarm', change: { op: 'act', publisher: KEY } }, caller: 'page' },
    ]);
    expect(hasActGrant(SITE, `0x${KEY.toUpperCase()}`)).toBe(true);
    expect(hasActGrant(SITE, `03${KEY.slice(2)}`)).toBe(false);
    expect(getActGrants(SITE)).toEqual([
      { publicKey: KEY, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', grantedAt: expect.any(Number) },
    ]);
    expect(describeActRequest(SITE, { reference: 'A1'.repeat(32), publisher: WHOLE, historyAddress: 'b2'.repeat(32) })).toEqual({
      valid: true,
      request: {
        reference: 'a1'.repeat(32),
        publisher: KEY,
        address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
        historyAddress: 'b2'.repeat(32),
      },
      publicKey: KEY,
      address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
      granted: true,
    });
    expect(describeActRequest(SITE, { reference: 'x' })).toEqual({
      valid: false,
      reason: 'invalid_reference',
      message: 'reference must be a 64- or 128-character hex string',
    });
    core.calls.length = 0;
    expect(await revokeActPublisher(SITE, WHOLE)).toBe(true);
    expect(core.calls).toEqual([
      { method: 'approval.revoke', params: { store: 'swarm', key: SITE, what: { act: KEY } }, caller: 'chrome' },
    ]);
    expect(hasActGrant(SITE, KEY)).toBe(false);
    expect(getActGrants(SITE)).toEqual([]);
    expect(await revokeActPublisher(SITE, KEY)).toBe(false);
  });

  test('the chrome may list and remove, never allow: swarm:grant-act is refused', async () => {
    registerSwarmPermissionsIpc();
    await grantPermission(SITE, page(SITE));
    await grantActPublisher(SITE, KEY, page(SITE));
    expect(() => ipcHandlers['swarm:grant-act']({}, SITE, KEY)).toThrow('only from its own prompt');
    expect(ipcHandlers['swarm:get-act-grants']({}, SITE)).toHaveLength(1);
    expect(await ipcHandlers['swarm:revoke-act']({}, SITE, KEY)).toBe(true);
    expect(ipcHandlers['swarm:get-act-grants']({}, SITE)).toEqual([]);
  });

  // Codex's tenth review of #1599: the site's screen draws its publishers
  // from the same read as its switches, as getActGrants lists them.
  test("the site's read carries its publishers, normalized, from the same record", async () => {
    registerSwarmPermissionsIpc();
    await grantPermission(SITE, page(SITE));
    await grantActPublisher(SITE, WHOLE, page(SITE));
    const answer = await ipcHandlers['swarm:read-permission']({}, SITE);
    expect(answer.read).toBe(true);
    expect(answer.actGrants).toEqual([
      { publicKey: KEY, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', grantedAt: expect.any(Number) },
    ]);
    expect(Object.keys(answer.permission.act)).toEqual([KEY]);
  });

  // Codex's review of #1599's merge of #1629, §5: the screen's confirmed
  // read (swarm:get-permission) carries its publishers, normalized, from
  // that same record, never from main's mirror; a record without any
  // carries none.
  test("the screen's confirmed read carries its publishers from the same record, none for a record without", async () => {
    registerSwarmPermissionsIpc();
    await grantPermission(SITE, page(SITE));
    expect((await ipcHandlers['swarm:get-permission']({}, SITE)).actGrants).toEqual([]);
    await grantActPublisher(SITE, WHOLE, page(SITE));
    const record = await ipcHandlers['swarm:get-permission']({}, SITE);
    expect(Object.keys(record.act)).toEqual([KEY]);
    expect(record.actGrants).toEqual([
      { publicKey: KEY, address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', grantedAt: expect.any(Number) },
    ]);
    expect(await ipcHandlers['swarm:get-permission']({}, 'https://none.example')).toBeNull();
  });
});

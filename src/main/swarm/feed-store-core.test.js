/**
 * feed-store.js on the core's feed store (freedom-core design 0015, D3, D7
 * and D8; the SWM-6 to SWM-9 plan's PR 6.2 and row 9.3), against the
 * simulated core (test/helpers/simulated-swarm-stores-core.js), through
 * main's real client (core/swarm-stores.js). The store is always the
 * core's: main has no writer of its own. feed-store.integration.test.js
 * plays the same cases on the real core.
 *
 * - the feed store's cases (test/helpers/feed-store-cases.js):
 *   each answer of main's equals the reference's
 *   (test/helpers/reference-feed-store.js, on a root of its own) for the
 *   same sequence, the core asked the op the channel or function names, as
 *   `chrome` or `shell`, and the store's files end the same.
 * - An `fs` spy: main's feed-store.js opens no feed-store file (the
 *   simulated core's reference, in this process, does).
 * - main's module offers only the core's paths: no function reads or
 *   writes the file.
 * - page-swarm.js's feed prompt on the core's store gives what it gave on
 *   main's own (the reference's): the prompt's views, the store's state and
 *   the write.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// The chrome's handlers go to `mockIpc.handlers`: main's and the
// reference's apart.
const mockIpc = { handlers: null };
jest.mock('electron', () => ({
  app: { getPath: jest.fn() },
  ipcMain: {
    handle: (channel, handler) => {
      mockIpc.handlers[channel] = handler;
    },
    removeHandler: () => {},
  },
  webContents: { fromId: () => null },
}));
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

// The vault's owners, as identity-manager.js reads them (its messages when
// locked).
const mockVault = { unlocked: true };
jest.mock('../identity-manager', () => ({
  getBeeWalletAddress: async () =>
    mockVault.unlocked ? '0xBee0000000000000000000000000000000000000' : null,
  getPublisherAddress: async (index) => {
    if (!mockVault.unlocked) throw new Error('Vault must be unlocked to derive publisher keys');
    return `0xPublisher${index}`;
  },
  // A site's own key number n (#1155).
  getSitePublisherAddress: async (site, index) => {
    if (!mockVault.unlocked) throw new Error('Vault must be unlocked to derive publisher keys');
    return `0xSite${index}:${site}`;
  },
  getDerivedWallets: async () => [],
}));

// The test chooses the core main's requests go to.
const mockMove = { client: null };
jest.mock('../core/core-process', () => ({ getCoreClient: () => mockMove.client }));

const IPC = require('../../shared/ipc-channels');
const feeds = require('./feed-store');
const { simulatedSwarmStores } = require('../../../test/helpers/simulated-swarm-stores-core');
const {
  FEED_STORE_CASES,
  mainOpArgs,
  normalized,
  playFeedStoreCase,
} = require('../../../test/helpers/feed-store-cases');

const FEEDS_FILE = 'swarm-feeds.json';
const MAIN_FEED_STORE = path.join('src', 'main', 'swarm', 'feed-store.js');
const SPIED = [
  'existsSync',
  'readFileSync',
  'writeFileSync',
  'renameSync',
  'copyFileSync',
  'openSync',
  'statSync',
  'unlinkSync',
  'rmSync',
  'appendFileSync',
  'createReadStream',
  'createWriteStream',
];

const { app } = require('electron');
const sim = simulatedSwarmStores();
// The simulated core's feed store is the reference module; between a case's
// two runs it is the reference's, on a root of its own.
const referenceFeeds = sim.references().feeds;
const mockHandlers = {};
const referenceHandlers = {};
mockIpc.handlers = mockHandlers;
feeds.registerFeedStoreIpc();
mockIpc.handlers = referenceHandlers;
referenceFeeds.registerFeedStoreIpc();
mockIpc.handlers = mockHandlers;

const dirs = [];
function tempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `feed-store-core-${name}-`));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  mockVault.unlocked = true;
  mockMove.client = { request: sim.request };
  sim.calls.length = 0;
  sim.unnormalized.length = 0;
  // A new world: the core's store loads again from its root.
  sim.restart();
});

afterEach(() => {
  mockMove.client = null;
});

/** The first frame of `stack` outside this file, node and node_modules. */
function callerOf(stack) {
  return stack
    .split('\n')
    .slice(1)
    .find(
      (line) =>
        !line.includes(__filename) && !line.includes('node:') && !line.includes('node_modules')
    );
}

/**
 * Spies on `fs` for any touch of a feed-store file (the file, its backups,
 * its temporary file), from main's feed-store.js: `fromMain()` lists them,
 * `restore()` removes the spies. The simulated core's reference, in this
 * process, touches the file itself; only main's frames count.
 */
function spyMainFeedStore() {
  const hits = [];
  const spies = SPIED.map((name) => {
    const original = fs[name];
    return jest.spyOn(fs, name).mockImplementation(function (...args) {
      if (args.some((arg) => typeof arg === 'string' && arg.includes('swarm-feeds'))) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 64;
        const { stack } = new Error();
        Error.stackTraceLimit = limit;
        hits.push({ name, target: args[0], from: callerOf(stack) || '' });
      }
      return original.apply(this, args);
    });
  });
  return {
    all: () => hits,
    fromMain: () => hits.filter((hit) => hit.from.includes(MAIN_FEED_STORE)),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

/** Main, its hello naming `swarm_stores`: its handlers and `coreOps`. */
const mainSide = {
  chrome: (channel, args) => mockHandlers[channel]({}, ...args),
  main: (op, args) => feeds.coreOps[op](...mainOpArgs(op, args)[0]),
  vault: (state) => {
    mockVault.unlocked = state === 'unlock';
  },
};

/** The reference (test/helpers/reference-feed-store.js) on its own file: its handlers and functions. */
const referenceSide = {
  chrome: (channel, args) => referenceHandlers[channel]({}, ...args),
  main: (op, args) => referenceFeeds[op](...mainOpArgs(op, args)[1]),
  vault: (state) => {
    mockVault.unlocked = state === 'unlock';
  },
};

/** The op a step asks the core, `[method, op, caller]`, or none. */
function askedOf([kind, name]) {
  if (kind === 'chrome') return ['swarm.identities', name.replace(/^swarm:/, ''), 'chrome'];
  if (kind === 'main') return ['swarm.identities', name, 'shell'];
  return null;
}

const readStore = (dir) => {
  const file = path.join(dir, FEEDS_FILE);
  return fs.existsSync(file) ? normalized(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
};

describe("feed-store.js's store cases on the simulated core", () => {
  test.each(FEED_STORE_CASES.map((kase) => [kase.name, kase]))('%s', async (_name, kase) => {
    const coreDir = tempDir('core');
    const referenceDir = tempDir('reference');
    if (kase.seed) {
      fs.writeFileSync(path.join(coreDir, FEEDS_FILE), kase.seed);
      fs.writeFileSync(path.join(referenceDir, FEEDS_FILE), kase.seed);
    }
    mockVault.unlocked = kase.vault !== 'locked';
    app.getPath.mockReturnValue(coreDir);

    const spy = spyMainFeedStore();
    let fromMain;
    let coreTouches;
    let played;
    try {
      played = await playFeedStoreCase(kase, {
        main: mainSide,
        reference: referenceSide,
        between: () => {
          fromMain = spy.fromMain();
          coreTouches = spy.all().length;
          // The reference's run: on its own root, the vault as the case
          // starts.
          referenceFeeds._resetCache();
          app.getPath.mockReturnValue(referenceDir);
          mockVault.unlocked = kase.vault !== 'locked';
        },
      });
    } finally {
      spy.restore();
    }

    // Each answer is the reference's, step by step.
    expect(played.map(({ step, main }) => [step, main])).toEqual(
      played.map(({ step, reference: answer }) => [step, answer])
    );
    // The core was asked each op once, as the caller main relays it for,
    // each site by its permission key: the core normalizes none again.
    expect(sim.calls).toEqual(played.map(({ step }) => askedOf(step)).filter(Boolean));
    expect(sim.unnormalized).toEqual([]);
    // Main touched no feed-store file in its run; the core's store did.
    expect(fromMain).toEqual([]);
    expect(coreTouches).toBeGreaterThan(0);
    // The store ends as the reference's.
    expect(readStore(coreDir)).toEqual(readStore(referenceDir));
  });

  test('the cases cover every op main relays or sends', () => {
    const { OPS } = require('../core/swarm-stores');
    const asked = new Set(
      FEED_STORE_CASES.flatMap((kase) =>
        kase.steps
          .map(askedOf)
          .filter(Boolean)
          .map(([, op]) => op)
      )
    );
    expect([...asked].sort()).toEqual(Object.keys(OPS['swarm.identities']).sort());
  });
});

// The released build (v0.8.8) has no #1164: it reads swarm-feeds.json as
// test/helpers/released-feed-store.js does. A site's own publisher key
// (`siteKey`, `publisherKeyIndex: null`), which the core makes since #667,
// is what a rollback to it finds.
describe('a rollback to the released build with a site-key identity (#1164)', () => {
  const SITE = 'blog.eth';
  const OTHER = 'other.eth';
  const readFile = (dir) => JSON.parse(fs.readFileSync(path.join(dir, FEEDS_FILE), 'utf8'));

  test("the released build can't sign with it or show its owner, keeps it whole when it writes, and the core uses it again after", async () => {
    const dir = tempDir('rollback-site-key');
    app.getPath.mockReturnValue(dir);

    // This build, on the core: the site's own key, active, with feed access.
    await mainSide.chrome(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, [SITE, { label: 'Blog key' }]);
    await mainSide.main('grantFeedAccess', [SITE]);
    const made = await mainSide.chrome(IPC.SWARM_GET_ORIGIN_IDENTITIES, [SITE]);
    const siteKey = made.identities.find((one) => one.stored && one.mode === 'app-scoped');
    expect(siteKey).toMatchObject({
      id: 'app-scoped:site:0',
      publisherKeyIndex: null,
      siteKey: { site: SITE, index: 0 },
      owner: `0xSite0:${SITE}`,
    });
    expect(made.activeIdentityId).toBe(siteKey.id);
    const written = readFile(dir).origins[SITE].identities[siteKey.id];

    // The released build on the same file.
    const released = require('../../../test/helpers/released-feed-store');
    released._resetCache();
    const state = released.getOriginIdentityState(SITE);
    expect(state).toMatchObject({ activeIdentityId: siteKey.id, identityMode: 'app-scoped', feedGranted: true });
    // It signs with the active identity's publisherKeyIndex (swarm-signer.js
    // at acd434535: "App-scoped identity is missing a publisher key index"
    // when there is none), and shows its owner the same way: neither works.
    expect(state.publisherKeyIndex).toBeNull();
    await expect(released.getOriginIdentityStateWithOwners(SITE)).rejects.toThrow(
      'App-scoped identity is missing a publisher key index'
    );
    // Taken as shared with other sites, so it would sign no raw SOC either.
    expect(released.isIdentitySharedWithOtherOrigins(SITE, state.identities.find((one) => one.id === siteKey.id))).toBe(
      true
    );

    // What the released build writes: another site's identity (the whole
    // file rewritten), and the site's own changes, its identity switched
    // away and back, its feed access revoked and granted again.
    released.createAppScopedIdentity(OTHER, { label: 'Other key' });
    released.ensureAntWalletIdentity(SITE, { activate: true });
    expect(released.getOriginIdentityState(SITE).activeIdentityId).toBe('bee-wallet');
    released.activateIdentity(SITE, siteKey.id);
    released.revokeFeedAccess(SITE);
    released.grantFeedAccess(SITE);
    const rewritten = readFile(dir);
    // The site-key identity survives every write as the core wrote it.
    expect(rewritten.origins[SITE].identities[siteKey.id]).toEqual({
      ...written,
      lastUsedAt: expect.any(Number),
    });
    expect(rewritten.origins[SITE].identities[siteKey.id].siteKey).toEqual({ site: SITE, index: 0 });
    expect(rewritten.origins[SITE].activeIdentityId).toBe(siteKey.id);
    // Its own new identity is a counter-numbered one, as it always made.
    expect(Object.values(rewritten.origins[OTHER].identities)).toEqual([
      expect.objectContaining({ id: 'app-scoped:0', publisherKeyIndex: 0 }),
    ]);

    // Back on this build: the core uses the site's own key again.
    sim.restart();
    const back = await mainSide.chrome(IPC.SWARM_GET_ORIGIN_IDENTITIES, [SITE]);
    expect(back.activeIdentityId).toBe(siteKey.id);
    expect(back.identities.find((one) => one.id === siteKey.id)).toMatchObject({
      siteKey: { site: SITE, index: 0 },
      owner: `0xSite0:${SITE}`,
    });
  });
});

describe("the feed store is the core's: main never opens its file", () => {
  test("main's module offers only the core's paths: no function reads or writes the file", () => {
    expect(Object.keys(feeds).sort()).toEqual(['coreOps', 'registerFeedStoreIpc']);
    expect(Object.keys(feeds.coreOps).sort()).toEqual(
      [
        'activateIdentity',
        'assertFeedGrantable',
        'createAppScopedIdentityAt',
        'ensureAntWalletIdentity',
        'getEthereumWalletIdentityReferences',
        'getOriginIdentityStateWithOwners',
        'grantFeedAccess',
        'hasFeedGrant',
        'previewAppScopedIdentity',
      ].sort()
    );
  });

  test("a protocol error reaches the chrome as the core's, and main writes nothing", async () => {
    const dir = tempDir('failed');
    app.getPath.mockReturnValue(dir);
    sim.fail = async () => {
      throw Object.assign(new Error('The core is busy'), { code: 'busy' });
    };
    try {
      await expect(
        mockHandlers[IPC.SWARM_REVOKE_FEED_ACCESS]({}, 'busy.eth')
      ).rejects.toMatchObject({ name: 'CoreError', code: 'busy' });
      await expect(feeds.coreOps.hasFeedGrant('busy.eth')).rejects.toMatchObject({ code: 'busy' });
    } finally {
      sim.fail = null;
    }
    expect(fs.existsSync(path.join(dir, FEEDS_FILE))).toBe(false);
  });

  test('without a running core, a call fails core_unavailable', async () => {
    mockMove.client = null;
    await expect(mockHandlers[IPC.SWARM_GET_ALL_ORIGINS]({})).rejects.toMatchObject({
      code: 'core_unavailable',
    });
  });
});

describe("page-swarm.js's feed prompt on the core's feed store", () => {
  const KEY = `bzz://${'a'.repeat(64)}`;
  const { createSwarmDispatchers } = require('../page/page-swarm');

  /**
   * A feed request through main's dispatcher, every dependency but the
   * feed store's (and main's lock) a stub: `answer(view, shown)` is the
   * user's decision on the prompt, shown for the `shown`th time.
   */
  async function feedRequest(answer, state) {
    const execute = jest.fn(async () => ({ result: { reference: 'ef'.repeat(32) } }));
    const dispatchers = createSwarmDispatchers({
      identityWalletEnabled: () => true,
      execute,
      grantsLoaded: async () => true,
      getPermission: () => ({ origin: KEY }),
      updateLastUsed: async () => {},
      getAutoApprove: (key, rule) => state.rules.has(`${key} ${rule}`),
      setAutoApprove: async (key, rule, enabled) => {
        if (enabled) state.rules.add(`${key} ${rule}`);
      },
      checkManifest: async () => ({ kind: 'none' }),
      guestContents: () => null,
      inCustody: () => false,
      isVaultUnlocked: async () => true,
      endDocumentSubscriptions: () => {},
      routeToSetup: () => {},
    });
    let shown = 0;
    const context = {
      requester: { key: KEY, url: `${KEY}/`, guest: 7, navigation: 1, window: 1 },
      method: 'swarm_createFeed',
      params: { name: 'blog' },
      nameHolds: async () => true,
      holdsKey: () => true,
      pageContext: () => ({ transport_key: 'k' }),
      onDocumentEnded: () => {},
      isCurrent: () => true,
      copied: () => {},
      signal: undefined,
      prompt: async ({ kind, view }) => {
        shown += 1;
        state.views.push(normalized({ kind, view }));
        return answer(view, shown);
      },
    };
    const out = await dispatchers['swarm:swarm_createFeed'](context);
    return { out, execute };
  }

  /**
   * The prompt's run, the user's pick `pick` (`'new'` or an identity's id):
   * for a new identity another site first takes the key the prompt showed
   * (`takeKey`), so the choice is refused (`identity_taken`) and the prompt
   * shows the next key, taken with "always allow"; then a second request,
   * which the site's rule answers.
   */
  async function promptRun(pick, takeKey) {
    const state = { rules: new Set(), views: [] };
    const first = await feedRequest(async (view, shown) => {
      if (pick !== 'new') return { approve: true, choices: { identity: pick, alwaysAllow: true } };
      if (shown === 1) await takeKey();
      return { approve: true, choices: { identity: view.newIdentity.id, alwaysAllow: shown > 1 } };
    }, state);
    const second = await feedRequest(() => {
      throw new Error('no prompt expected');
    }, state);
    return { state, first, second };
  }

  // A site's new key is its own next number (#1155): only an identity the
  // site itself makes meanwhile, from its settings, takes it.
  const takeKey = () =>
    mockHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]({}, KEY, { activate: true });

  test.each([
    [
      'a new identity, its key taken meanwhile',
      'new',
      [
        'shell hasFeedGrant',
        'shell previewAppScopedIdentity',
        'shell getOriginIdentityStateWithOwners',
        'chrome create-app-scoped-identity',
        'shell createAppScopedIdentityAt',
        'shell previewAppScopedIdentity',
        'shell getOriginIdentityStateWithOwners',
        'shell createAppScopedIdentityAt',
        'shell assertFeedGrantable',
        'shell hasFeedGrant',
        'shell grantFeedAccess',
        // The second request: the site's rule answers it.
        'shell hasFeedGrant',
      ],
      { activeIdentityId: 'app-scoped:site:1', feedGranted: true },
    ],
    [
      "the Ant wallet's identity",
      'bee-wallet',
      [
        'shell hasFeedGrant',
        'shell previewAppScopedIdentity',
        'shell getOriginIdentityStateWithOwners',
        'shell ensureAntWalletIdentity',
        'shell assertFeedGrantable',
        'shell hasFeedGrant',
        'shell grantFeedAccess',
        'shell hasFeedGrant',
      ],
      { activeIdentityId: 'bee-wallet', feedGranted: true },
    ],
  ])(
    "%s: the core's ops, the write and the end state",
    async (_name, pick, asked, ends) => {
      // On the core's store.
      const coreDir = tempDir('prompt-core');
      app.getPath.mockReturnValue(coreDir);
      const spy = spyMainFeedStore();
      let onCore;
      try {
        onCore = await promptRun(pick, takeKey);
      } finally {
        spy.restore();
      }
      expect(spy.fromMain()).toEqual([]);
      expect(sim.calls.map(([, op, caller]) => `${caller} ${op}`)).toEqual(asked);
      const coreState = normalized(await feeds.coreOps.getOriginIdentityStateWithOwners(KEY));

      // Main's own store (the JS path) is gone: the prompt's write is the
      // core's ops above, and its end state the fixed one the JS path
      // reached.
      expect(onCore.first.execute).toHaveBeenCalledTimes(1);
      expect(onCore.first.out.error).toBeUndefined();
      expect(coreState).toMatchObject(ends);
    }
  );

  test("a failed op fails the prompt's write, nothing granted", async () => {
    const dir = tempDir('prompt-failed');
    app.getPath.mockReturnValue(dir);
    sim.fail = async (_method, params) => {
      if (params.op === 'grantFeedAccess')
        throw Object.assign(new Error('Storage error'), { code: 'storage' });
    };
    let run;
    try {
      run = await feedRequest(
        (view) => ({ approve: true, choices: { identity: view.newIdentity.id } }),
        { rules: new Set(), views: [] }
      );
    } finally {
      sim.fail = null;
    }
    expect(run.out).toEqual({ error: { code: -32603, message: 'Storage error' } });
    expect(run.execute).not.toHaveBeenCalled();
    expect(await feeds.coreOps.hasFeedGrant(KEY)).toBe(false);
  });
});

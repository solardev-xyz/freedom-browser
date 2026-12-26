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
const { useSimulatedGrantCore } = require('../../../test/helpers/simulated-grant-core');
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

beforeEach(async () => {
  // The Swarm grants a signer switch's feed rule goes to (feed-store.js
  // `switchingSigner`): none, so the rule is off.
  await useSimulatedGrantCore();
  signerAnswers.length = 0;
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
// Main's own word on the feed rule a signer switch turns off
// (`feedAutoApprove`, feed-store.js `switchingSigner`), which the reference
// has no part in: kept apart from the answers compared, by channel.
const signerAnswers = [];
async function mainChrome(channel, args) {
  const answer = await mockHandlers[channel]({}, ...args);
  if (!answer || typeof answer !== 'object' || !Object.hasOwn(answer, 'feedAutoApprove')) return answer;
  const { feedAutoApprove, ...state } = answer;
  signerAnswers.push([channel, feedAutoApprove]);
  return state;
}

const mainSide = {
  chrome: mainChrome,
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

// The chrome's changes that can switch a site's signer: main reads the
// site's identities live before each (feed-store.js `switchingSigner`).
const SIGNER_CHANNELS = new Set([
  IPC.SWARM_CREATE_APP_SCOPED_IDENTITY,
  IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY,
  IPC.SWARM_ACTIVATE_FEED_IDENTITY,
]);

/** The ops a step asks the core, each `[method, op, caller]`. */
function askedOf([kind, name]) {
  if (kind === 'chrome') {
    const asked = ['swarm.identities', name.replace(/^swarm:/, ''), 'chrome'];
    return SIGNER_CHANNELS.has(name) ? [['swarm.identities', 'get-origin-identities', 'chrome'], asked] : [asked];
  }
  if (kind === 'main') return [['swarm.identities', name, 'shell']];
  return [];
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
    // A signer switch's feed rule is off: no site here is connected.
    expect(signerAnswers.filter(([, value]) => value !== 'off')).toEqual([]);
    // The core was asked each op once, as the caller main relays it for,
    // each site by its permission key: the core normalizes none again.
    expect(sim.calls).toEqual(played.flatMap(({ step }) => askedOf(step)));
    expect(sim.unnormalized).toEqual([]);
    // Main touched no feed-store file in its run; the core's store did.
    expect(fromMain).toEqual([]);
    expect(coreTouches).toBeGreaterThan(0);
    // The store ends as the reference's.
    expect(readStore(coreDir)).toEqual(readStore(referenceDir));
  });

  // `getFeedSigningIdentity` is the core's own (freedom-core #756), with no
  // reference function to play it against: the core's ops vectors pin it,
  // and main's real-core suites read it (swarm-stores.integration).
  const CORE_ONLY_OPS = new Set(['getFeedSigningIdentity']);
  test('the cases cover every op main relays or sends', () => {
    const { OPS } = require('../core/swarm-stores');
    const asked = new Set(
      FEED_STORE_CASES.flatMap((kase) =>
        kase.steps.flatMap(askedOf).map(([, op]) => op)
      )
    );
    expect([...asked].sort()).toEqual(Object.keys(OPS['swarm.identities']).filter((op) => !CORE_ONLY_OPS.has(op)).sort());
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
        'getFeedSigningIdentity',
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
      // "Always allow" binds the rule to the signer the prompt's write left
      // active (freedom-cored 0.49.0), so the core's reading says it covers it.
      setAutoApprove: async (key, rule, enabled) => {
        if (enabled) state.rules.add(`${key} ${rule}`);
      },
      confirmPermission: async (key) => {
        const on = (rule) => state.rules.has(`${key} ${rule}`);
        return {
          origin: key,
          autoApprove: { feeds: on('feeds'), signing: on('signing') },
          ...(on('feeds') ? { feedsSignerMatches: true } : {}),
          ...(on('signing') ? { signingSignerMatches: true } : {}),
        };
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
   * (`takeKey`), so the choice is refused (`identity_taken`, by main's own
   * read of the site under the lock) and the prompt shows the next key,
   * taken with "always allow"; then a second request, which the site's rule
   * answers.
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
        // The site's own create, its identities read live first.
        'chrome get-origin-identities',
        'chrome create-app-scoped-identity',
        // The write reads the site again under the lock: the key the
        // prompt showed is taken, so nothing is sent and it asks again.
        'shell getOriginIdentityStateWithOwners',
        'shell previewAppScopedIdentity',
        'shell previewAppScopedIdentity',
        'shell getOriginIdentityStateWithOwners',
        'shell getOriginIdentityStateWithOwners',
        'shell previewAppScopedIdentity',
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
        // The site as it is when the write runs.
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

// Before anything that can switch a site's signer, main takes its feed
// auto-approve off and confirms it off, in the same task under the site's
// lock (feed-store.js `switchingSigner`): the core may write a switch and
// then fail, so the rule never outlives its signer, and a rule the core
// can't confirm off refuses the switch, unsent.
describe("feed auto-approve goes off, confirmed, before a site's signer can change", () => {
  const A = 'a.eth';
  const B = 'b.eth';
  const SWITCHES = new Set(['activate-feed-identity', 'create-app-scoped-identity', 'ensure-ant-wallet-identity']);
  const connected = (origin) => ({
    origin,
    connectedAt: 1,
    lastUsed: 1,
    autoApprove: { publish: false, feeds: true, signing: false, messaging: false, storage: false },
  });
  const permissions = require('./swarm-permissions');
  let grantCore;
  // Each identity op that can switch a signer the core received, with A's
  // feed rule in the core then.
  let received;
  let held;

  beforeEach(async () => {
    app.getPath.mockReturnValue(tempDir('signer'));
    // Both sites connected, their feed rule on.
    grantCore = await useSimulatedGrantCore({ swarm: { [A]: connected(A), [B]: connected(B) } });
    received = [];
    held = null;
    mockMove.client = {
      request: async (method, params, ...rest) => {
        if (method === 'swarm.identities' && SWITCHES.has(params.op)) {
          received.push([params.op, grantCore.entries.swarm[A].autoApprove.feeds]);
          if (held) await held.gate;
        }
        return sim.request(method, params, ...rest);
      },
    };
  });

  /** The next switching op held at the core until `release()`. */
  function holdNext() {
    let release;
    held = { gate: new Promise((resolve) => (release = resolve)) };
    return release;
  }

  /**
   * A with two distinct signers, its own app-scoped key active and the Ant
   * wallet's beside it, and feed access: activating the Ant wallet's is a
   * real switch.
   */
  async function twoSigners() {
    await feeds.coreOps.createAppScopedIdentityAt(A, 0, { activate: true });
    await feeds.coreOps.ensureAntWalletIdentity(A, { activate: false });
    await feeds.coreOps.grantFeedAccess(A);
    const state = await feeds.coreOps.getOriginIdentityStateWithOwners(A);
    expect(state.activeIdentityId).not.toBe('bee-wallet');
    expect(state.identities.map(({ id }) => id)).toContain('bee-wallet');
    received = [];
    grantCore.calls.length = 0;
    return state;
  }

  test.each([
    ['activating an identity', IPC.SWARM_ACTIVATE_FEED_IDENTITY, 'activate-feed-identity', [A, 'bee-wallet']],
    ['creating one', IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, 'create-app-scoped-identity', [A, { label: 'New' }]],
  ])('%s, held at the core while the screen that asked is gone: the rule was off first, and only A\'s', async (_name, channel, op, args) => {
    const before = await twoSigners();
    const release = holdNext();
    const switching = mockHandlers[channel]({}, ...args);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const answer = await switching;
    expect(answer.activeIdentityId).not.toBe(before.activeIdentityId);
    expect({
      received,
      feedAutoApprove: answer.feedAutoApprove,
      core: [grantCore.entries.swarm[A].autoApprove.feeds, grantCore.entries.swarm[B].autoApprove.feeds],
      mirror: permissions.getPermission(A).autoApprove.feeds,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({
      received: [[op, false]],
      feedAutoApprove: 'off',
      core: [false, true],
      mirror: false,
      writes: [{ method: 'approval.revoke', params: { store: 'swarm', key: A, what: { flag: 'feeds' } }, caller: 'chrome' }],
    });
  });

  // A pick of the signer the site has, read live under the lock, whatever
  // the screen that sent it showed (one whose identities read failed claims
  // none active): nothing switches, so the rule stays. A real switch after
  // it still turns the rule off first.
  test.each([
    ['the active identity picked again', IPC.SWARM_ACTIVATE_FEED_IDENTITY, (active) => [A, active], 'activate-feed-identity'],
    ["the Ant wallet's ensured while it is active", IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY, () => [A, { activate: true }], 'ensure-ant-wallet-identity'],
  ])('%s: nothing switches, the rule stays on; a switch after it turns it off first', async (_name, channel, args, op) => {
    const before = await twoSigners();
    let active = before.activeIdentityId;
    if (channel === IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY) {
      await feeds.coreOps.activateIdentity(A, 'bee-wallet');
      active = 'bee-wallet';
      received = [];
      grantCore.calls.length = 0;
    }
    const kept = await mockHandlers[channel]({}, ...args(active));
    expect({
      active: kept.activeIdentityId,
      feedAutoApprove: Object.hasOwn(kept, 'feedAutoApprove'),
      received,
      rule: grantCore.entries.swarm[A].autoApprove.feeds,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({ active, feedAutoApprove: false, received: [[op, true]], rule: true, writes: [] });
    // Another identity now: a real switch.
    const other = before.identities.find(({ id }) => id !== active).id;
    const switched = await mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, other);
    expect({
      active: switched.activeIdentityId,
      feedAutoApprove: switched.feedAutoApprove,
      received: received.slice(1),
      rule: grantCore.entries.swarm[A].autoApprove.feeds,
    }).toEqual({ active: other, feedAutoApprove: 'off', received: [['activate-feed-identity', false]], rule: false });
  });

  // Ensuring the Ant wallet's with `activate` not given keeps an active
  // signer (the core activates it only when asked to, or when the site has
  // none): no switch, so the rule stays on.
  test("the Ant wallet's ensured with options omitted while another identity is active: the signer and the rule stay", async () => {
    const before = await twoSigners();
    const answer = await mockHandlers[IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY]({}, A);
    expect({
      active: answer.activeIdentityId,
      feedAutoApprove: Object.hasOwn(answer, 'feedAutoApprove'),
      received,
      rule: grantCore.entries.swarm[A].autoApprove.feeds,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({
      active: before.activeIdentityId,
      feedAutoApprove: false,
      received: [['ensure-ant-wallet-identity', true]],
      rule: true,
      writes: [],
    });
  });

  // The site's identities can't be read (the vault locked): whether a pick
  // would switch the signer is unknown, so nothing is sent, nothing
  // revoked; the refusal says why, and the screens offer to unlock.
  test.each([
    ['the active identity picked again', IPC.SWARM_ACTIVATE_FEED_IDENTITY, (active) => [A, active]],
    ['another identity picked', IPC.SWARM_ACTIVATE_FEED_IDENTITY, () => [A, 'bee-wallet']],
    ['an identity created', IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, () => [A, { label: 'While locked', activate: true }]],
  ])('the vault locked, %s: refused unsent, the rule stays on, and the refusal says why', async (_name, channel, args) => {
    const before = await twoSigners();
    mockVault.unlocked = false;
    const outcome = await mockHandlers[channel]({}, ...args(before.activeIdentityId)).then(
      () => 'answered',
      (err) => ({ code: err.code, message: err.message })
    );
    mockVault.unlocked = true;
    const after = await mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A);
    expect({
      outcome,
      received,
      signer: after.activeIdentityId,
      count: after.identities.length,
      rule: grantCore.entries.swarm[A].autoApprove.feeds,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({
      outcome: {
        code: 'identities_unread',
        message: expect.stringMatching(/^The identity was not changed: this site's identities couldn't be read \(.+\)\.$/),
      },
      received: [],
      signer: before.activeIdentityId,
      count: before.identities.length,
      rule: true,
      writes: [],
    });
  });

  // The vault locks while the switch waits: the core may write the switch,
  // then fail to read owners. The rule was off before it either way.
  test('the vault locking while a switch waits: the signer never changes with the rule on', async () => {
    await twoSigners();
    const release = holdNext();
    const switching = mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet');
    await new Promise((resolve) => setImmediate(resolve));
    mockVault.unlocked = false;
    release();
    const outcome = await switching.then(
      (answer) => ({ feedAutoApprove: answer.feedAutoApprove }),
      (err) => ({ error: err.message })
    );
    if (outcome.error) expect(outcome.error).toMatch(/Feed auto-approve was turned off first, and stays off\.$/);
    // After the vault opens again, a fresh read: whichever signer A has, its
    // rule is off.
    mockVault.unlocked = true;
    const after = await mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A);
    expect({
      received,
      signer: typeof after.activeIdentityId,
      core: grantCore.entries.swarm[A].autoApprove.feeds,
      mirror: (await permissions.confirmPermission(A)).autoApprove.feeds,
    }).toEqual({ received: [['activate-feed-identity', false]], signer: 'string', core: false, mirror: false });
  });

  test("the rule can't be read first: no switch is sent, the rule stands, and the refusal says why", async () => {
    await twoSigners();
    const read = grantCore.grants.bind(grantCore);
    grantCore.grants = async (params) => {
      if (params.key !== undefined) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    const before = await mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A);
    await expect(mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet')).rejects.toThrow(
      "The identity was not changed: feed auto-approve couldn't be confirmed off first"
    );
    grantCore.grants = read;
    const after = await mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A);
    expect({
      received,
      signer: after.activeIdentityId,
      core: grantCore.entries.swarm[A].autoApprove.feeds,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({ received: [], signer: before.activeIdentityId, core: true, writes: [] });
  });

  // A revoke the core applies but can't save (`{ saved: false }`) is no
  // rule off: a restart would bring it back for the new signer. The switch
  // is refused; a retry sends the revoke again, and goes once it's saved.
  test("a revoke the core couldn't save refuses the switch, unsent; a retry saves it, then switches", async () => {
    const before = await twoSigners();
    const unsaved = Object.assign(new Error('disk full'), { code: 'storage', data: { applied: true } });
    grantCore.failNext('approval.revoke', unsaved);
    await expect(mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet')).rejects.toThrow(
      /^The identity was not changed: feed auto-approve couldn't be confirmed off first \(Feed auto-approve was turned off, but the change couldn't be saved: it would come back at the next start\)\. Feed auto-approve may already be off\.$/
    );
    expect({ received, active: (await feeds.coreOps.getOriginIdentityStateWithOwners(A)).activeIdentityId }).toEqual({
      received: [],
      active: before.activeIdentityId,
    });
    // The retry: the rule reads off (in memory), and a rewrite goes again,
    // as main's own (`shell`): it only saves what the core applied, no
    // second change of the user's.
    grantCore.calls.length = 0;
    const answer = await mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet');
    expect({
      active: answer.activeIdentityId,
      received,
      revokes: grantCore.calls.filter(({ method }) => method === 'approval.revoke').map(({ params, caller }) => [params.what, caller]),
      rule: grantCore.entries.swarm[A].autoApprove.feeds,
    }).toEqual({ active: 'bee-wallet', received: [['activate-feed-identity', false]], revokes: [[{ flag: 'feeds' }, 'shell']], rule: false });
  });

  test("a switch the chrome turned off that the core couldn't save fails: it isn't off", async () => {
    await twoSigners();
    grantCore.failNext('approval.revoke', Object.assign(new Error('disk full'), { code: 'storage', data: { applied: true } }));
    await expect(permissions.setAutoApprove(A, 'feeds', false)).rejects.toThrow("couldn't be saved");
  });

  // The chrome's switch turned off, unsaved: a later signer switch saves it
  // first (as `shell`), then switches; an off rule already saved would send
  // nothing.
  test("the chrome's toggle-off left unsaved, then a switch: the rewrite goes as shell first, then the switch", async () => {
    const before = await twoSigners();
    grantCore.failNext('approval.revoke', Object.assign(new Error('disk full'), { code: 'storage', data: { applied: true } }));
    await expect(permissions.setAutoApprove(A, 'feeds', false)).rejects.toThrow("couldn't be saved");
    grantCore.calls.length = 0;
    const answer = await mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet');
    expect({
      active: answer.activeIdentityId,
      received,
      revokes: grantCore.calls.filter(({ method }) => method === 'approval.revoke').map(({ params, caller }) => [params.what, caller]),
    }).toEqual({ active: 'bee-wallet', received: [['activate-feed-identity', false]], revokes: [[{ flag: 'feeds' }, 'shell']] });
    // Saved now: the next switch sends nothing.
    grantCore.calls.length = 0;
    received.length = 0;
    await mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, before.activeIdentityId);
    expect(grantCore.calls.filter(({ method }) => method === 'approval.revoke')).toEqual([]);
  });

  test('the rule revoked, then its confirmation failing: no switch, and the refusal says it may already be off', async () => {
    await twoSigners();
    const read = grantCore.grants.bind(grantCore);
    grantCore.grants = async (params) => {
      const revoked = grantCore.calls.some(({ method }) => method === 'approval.revoke');
      if (params.key !== undefined && revoked) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    await expect(mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet')).rejects.toThrow(
      /^The identity was not changed: .* Feed auto-approve may already be off\.$/
    );
    grantCore.grants = read;
    expect({ received, rule: grantCore.entries.swarm[A].autoApprove.feeds }).toEqual({ received: [], rule: false });
  });

  // The core counts a user's revoke of a flag, even one already off, as the
  // user's change, which takes that rule out of the site's manifest for
  // good: an off rule, saved, sends nothing before a switch.
  test('a switch on a site whose rule is off and saved: no revoke', async () => {
    await twoSigners();
    grantCore.entries.swarm[A].autoApprove.feeds = false;
    await permissions.confirmPermission(A);
    grantCore.calls.length = 0;
    const answer = await mockHandlers[IPC.SWARM_ACTIVATE_FEED_IDENTITY]({}, A, 'bee-wallet');
    expect({
      active: answer.activeIdentityId,
      writes: grantCore.calls.filter(({ method }) => method !== 'approval.touch'),
    }).toEqual({ active: 'bee-wallet', writes: [] });
  });

  // The create dialog's Save holds the site's lock while main turns the
  // feed rule off and the core makes the identity: a screen's identity read
  // meanwhile (after Back during Save, say) answers once the Save is done,
  // with what it made, never the signer before it.
  test("a screen's identity read during a Save answers after it, with what it made", async () => {
    await twoSigners();
    const release = holdNext();
    const saving = mockHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]({}, A, { label: 'Saved', activate: true });
    await new Promise((resolve) => setImmediate(resolve));
    let read = null;
    const reading = mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A).then((state) => {
      read = state;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(read).toBeNull();
    release();
    const made = await saving;
    await reading;
    expect(read.activeIdentityId).toBe(made.activeIdentityId);
  });

  // With no active identity, the core activates what it creates or ensures,
  // even when asked not to: the rule goes off first all the same.
  test.each([
    ['creating', IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, 'create-app-scoped-identity', [A, { label: 'New', activate: false }]],
    ['ensuring the Ant wallet\'s', IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY, 'ensure-ant-wallet-identity', [A, { activate: false }]],
  ])('%s with no active identity and activate: false: the rule was off before the switch', async (_name, channel, op, args) => {
    const answer = await mockHandlers[channel]({}, ...args);
    expect({
      received,
      active: typeof answer.activeIdentityId,
      feedAutoApprove: answer.feedAutoApprove,
      core: [grantCore.entries.swarm[A].autoApprove.feeds, grantCore.entries.swarm[B].autoApprove.feeds],
    }).toEqual({ received: [[op, false]], active: 'string', feedAutoApprove: 'off', core: [false, true] });
  });

  // The screens make a site's own identity only while it has none, read
  // again under the lock: a signer chosen meanwhile stays, the rule too.
  test('a screen\'s identity for a site with none, after a signer was chosen meanwhile: nothing made, nothing written', async () => {
    await twoSigners();
    const before = await mockHandlers[IPC.SWARM_GET_ORIGIN_IDENTITIES]({}, A);
    const answer = await mockHandlers[IPC.SWARM_CREATE_APP_SCOPED_IDENTITY]({}, A, { ifNoIdentity: true });
    expect({
      received,
      active: answer.activeIdentityId,
      count: answer.identities.length,
      core: grantCore.entries.swarm[A].autoApprove.feeds,
    }).toEqual({ received: [], active: before.activeIdentityId, count: before.identities.length, core: true });
  });
});

// Two feed prompts of one site open at once, in two tabs: each decides
// from the site as it is when its write runs, read again under the lock,
// with the real feedRuleOffFirst on the real grant mirror and the core's
// identity store.
describe('a feed prompt decides from the site as it is when its write runs', () => {
  const SITE = 'site.eth';
  const permissions = require('./swarm-permissions');
  const { createSwarmDispatchers } = require('../page/page-swarm');
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let grantCore;
  let dispatchers;

  beforeEach(async () => {
    app.getPath.mockReturnValue(tempDir('prompts'));
    grantCore = await useSimulatedGrantCore({
      swarm: {
        [SITE]: {
          origin: SITE,
          connectedAt: 1,
          lastUsed: 1,
          autoApprove: { publish: false, feeds: false, signing: false, messaging: false, storage: false },
        },
      },
    });
    dispatchers = createSwarmDispatchers({
      identityWalletEnabled: () => true,
      execute: async () => ({ result: { ok: true } }),
      guestContents: () => ({ isDestroyed: () => false }),
      inCustody: () => false,
      isVaultUnlocked: async () => true,
      checkManifest: async () => ({ kind: 'legacy' }),
      releaseManifest: () => {},
    });
    // The site's own key active, the Ant wallet's beside it, feed access.
    await feeds.coreOps.createAppScopedIdentityAt(SITE, 0, { activate: true });
    await feeds.coreOps.ensureAntWalletIdentity(SITE, { activate: false });
    await feeds.coreOps.grantFeedAccess(SITE);
  });

  /** A page request of `method` from tab `tab`: its answer, and each prompt it shows, to decide. */
  function ask(tab, method, params = {}) {
    const requester = Object.freeze({ guest: tab, window: tab, frame: 1, navigation: tab, url: `bzz://${SITE}/`, key: SITE, transportKey: SITE, topKey: SITE });
    const prompts = [];
    const context = {
      id: tab,
      requester,
      provider: 'swarm',
      method,
      params,
      isCurrent: () => true,
      nameHolds: async () => true,
      keylessOnceUnheld: () => {},
      holdsKey: () => true,
      prompt: (spec) => new Promise((decide) => prompts.push({ view: spec.view, decide })),
      pageContext: () => ({ origin: SITE, top_origin: SITE, frame: 1, navigation: tab, agent: false }),
      signal: new AbortController().signal,
      afterAnswer: () => {},
      liveDocuments: () => [],
      sendEvent: async () => ({ ok: true }),
      onDocumentEnded: () => () => {},
      copied: () => {},
    };
    return { prompts, answer: dispatchers[`swarm:${method}`](context) };
  }

  const ruleOf = () => grantCore.entries.swarm[SITE].autoApprove.feeds;
  const activeOf = async () => (await feeds.coreOps.getOriginIdentityStateWithOwners(SITE)).activeIdentityId;
  const revokes = () => grantCore.calls.filter(({ method }) => method === 'approval.revoke');

  /** The signing prompt open with the site's own key active; then, in another tab, B approved for feeds with "Always allow". */
  async function signingOpenThenFeedsAllowed() {
    const signing = ask(1, 'swarm_getSigningIdentity');
    await tick();
    expect(signing.prompts).toHaveLength(1);
    const own = signing.prompts[0].view.activeIdentityId;
    const feed = ask(2, 'swarm_createFeed', { name: 'notes' });
    await tick();
    feed.prompts[0].decide({ approve: true, choices: { identity: 'bee-wallet', alwaysAllow: true } });
    expect(await feed.answer).toEqual({ result: { ok: true } });
    expect([await activeOf(), ruleOf()]).toEqual(['bee-wallet', true]);
    grantCore.calls.length = 0;
    return { signing, own };
  }

  test("B allowed for feeds in another tab, then the signing prompt picks the old signer: the rule goes off before the switch", async () => {
    const { signing, own } = await signingOpenThenFeedsAllowed();
    signing.prompts[0].decide({ approve: true, choices: { identity: own } });
    expect(await signing.answer).toEqual({ result: { ok: true } });
    expect({ active: await activeOf(), rule: ruleOf(), revokes: revokes().length }).toEqual({ active: own, rule: false, revokes: 1 });
  });

  test('B allowed for feeds in another tab, then the signing prompt picks B, already active: no revoke', async () => {
    const { signing } = await signingOpenThenFeedsAllowed();
    signing.prompts[0].decide({ approve: true, choices: { identity: 'bee-wallet' } });
    expect(await signing.answer).toEqual({ result: { ok: true } });
    expect({ active: await activeOf(), rule: ruleOf(), revokes: revokes() }).toEqual({ active: 'bee-wallet', rule: true, revokes: [] });
  });

  test('both prompts previewing the same new identity, the other made it first: asked again, nothing revoked', async () => {
    const signing = ask(1, 'swarm_getSigningIdentity');
    const feed = ask(2, 'swarm_createFeed', { name: 'notes' });
    await tick();
    const previewed = signing.prompts[0].view.newIdentity.id;
    expect(feed.prompts[0].view.newIdentity.id).toBe(previewed);
    feed.prompts[0].decide({ approve: true, choices: { identity: previewed, alwaysAllow: true } });
    expect(await feed.answer).toEqual({ result: { ok: true } });
    expect([await activeOf(), ruleOf()]).toEqual([previewed, true]);
    grantCore.calls.length = 0;
    // The signing prompt picks the identity it previewed, now taken.
    signing.prompts[0].decide({ approve: true, choices: { identity: previewed } });
    await tick();
    expect(signing.prompts).toHaveLength(2);
    expect(signing.prompts[1].view.newIdentity.id).not.toBe(previewed);
    signing.prompts[1].decide({ closed: true });
    const answer = await signing.answer;
    expect({ code: answer.error.code, noted: /turned off/.test(answer.error.message), rule: ruleOf(), revokes: revokes() }).toEqual({
      code: 4001,
      noted: false,
      rule: true,
      revokes: [],
    });
  });

  test('a switch that fails after the rule went off, then a retry rejected: the answer says the rule was turned off', async () => {
    await permissions.setAutoApprove(SITE, 'feeds', true, { page: { origin: SITE, top_origin: SITE, frame: 1, navigation: 1, agent: false } });
    expect(ruleOf()).toBe(true);
    // The core refuses the new identity's key once, after the rule is off.
    const request = mockMove.client.request;
    let refused = false;
    mockMove.client = {
      request: async (method, params, ...rest) => {
        if (method === 'swarm.identities' && params.op === 'createAppScopedIdentityAt' && !refused) {
          refused = true;
          return { error_typed: require('../core/swarm-typed').writeTyped({ name: 'Error', message: 'identity taken', code: 'identity_taken' }) };
        }
        return request(method, params, ...rest);
      },
    };
    const signing = ask(1, 'swarm_getSigningIdentity');
    await tick();
    signing.prompts[0].decide({ approve: true, choices: { identity: signing.prompts[0].view.newIdentity.id } });
    await tick();
    expect(signing.prompts).toHaveLength(2);
    signing.prompts[1].decide({ closed: true });
    const answer = await signing.answer;
    expect({ code: answer.error.code, message: answer.error.message, rule: ruleOf() }).toEqual({
      code: 4001,
      message: expect.stringMatching(/ Feed auto-approve was turned off\.$/),
      rule: false,
    });
  });
});

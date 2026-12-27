/**
 * The gates of SWM-6's store move (freedom-core design 0015: SWM-6's
 * Done-when, D3, D10 and the 2026-11-28 amendment; the SWM-6 to SWM-9
 * plan's PR 6.5, with its points 1, 2 and 5): the three Swarm stores,
 * swarm-feeds.json, swarm-manifest-grants.json and publish-history.sqlite,
 * on the real freedom-cored. Every build's hello names `swarm_stores`
 * (`STORE_MOVED`), and main has no writer of its own for any of them
 * (the plan's row 9.3).
 *
 * - **Each module's suite against the core:** feed-store.js's,
 *   permission-manifests.js's and publish-history.js's store cases
 *   (test/helpers/{feed-store,permission-manifest,publish-history}-cases.js),
 *   played through main's handlers and own calls against the pinned core,
 *   each case on a core of its own: each answer equals the reference's
 *   (test/helpers/reference-*.js, on a root of its own) for the same
 *   sequence, and the core's files end as the reference's (the manifest
 *   store's .bak among them).
 * - **An `fs` spy over the whole run** (store-handover.js
 *   `watchFileTouches`): every `fs` call that takes a path, in every form,
 *   and every better-sqlite3 open, of any of the three stores' files (their
 *   backups, temporary files, `.bak`, `-wal`, `-shm` and the legacy
 *   publish-history.json included), with the stack it came from. Main
 *   (src/main, in any registry) makes none while the core holds the stores;
 *   on Linux it also holds no descriptor of one (`/proc/self/fd`) after each
 *   of its runs. The reference modules' touches and the test's own are told
 *   apart by their stacks.
 * - **Both ways with the reference** (point 2), in the profile's root
 *   layout and in the Freedom root layout (a moved profile, the legacy file
 *   at the profile's root): one run on the real core makes identities, feed
 *   records (a page's `swarm_createFeed` through main's dispatcher on the
 *   core, page-swarm-core.js, against a node on loopback), grants (a feed
 *   grant, and a manifest's projections), manifest records and history rows
 *   (completed, failed, and the legacy publish-history.json the core
 *   imports at its start, D10); then the released build's stores
 *   (test/helpers/released-feed-store.js and
 *   released-permission-manifests.js, before main's #1153 and #1164, and
 *   reference-publish-history.js) load those
 *   files and give the core's answers (`get-all-origins`,
 *   `get-origin-identities`, manifest `get`, history `list`) and its feed's
 *   record. The other way, the core loads what the reference wrote and
 *   gives the same answers, and the reference reads back what the core then
 *   wrote, a grant it changed among it. At each boundary the Swarm grants
 *   (swarm-permissions.json, the core's grant store) are compared whole: as
 *   the core holds them (`approval.grants`), as the file has them, and as
 *   the next start reads them (a core with set A's hello). Each row comes
 *   back once: reference→core→reference, and core→reference where the core
 *   was the first to import the legacy file. Only the deviations the
 *   amendment names differ, each asserted as that difference:
 *   `history-bound`'s trim, `store-shapes`' repairs, and D10's import.
 *   After the manifest store's recovery from its .bak, that .bak is left as
 *   it was (the journal still pending, the primary past it), and a restart
 *   that finds the primary torn recovers from it again, the core and the
 *   reference to the same record, grants and files.
 *
 * Skipped without the binary; FREEDOM_CORED_STORES_TEST=1 requires it (npm
 * run core:download, npm run core:download:previous).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');
const {
  coredBinaries,
  openFiles,
  startCore,
  watchFileTouches,
} = require('../../../test/helpers/store-handover');
const { startFakeHttpNode } = require('../../../test/helpers/fake-http-node');
const { useSimulatedGrantCore } = require('../../../test/helpers/simulated-grant-core');
const feedCases = require('../../../test/helpers/feed-store-cases');
const manifestCases = require('../../../test/helpers/permission-manifest-cases');
const historyCases = require('../../../test/helpers/publish-history-cases');
const { sitePublisherAddress } = require('../../../test/helpers/site-publisher-keys');
const IPC = require('../../shared/ipc-channels');
const { getAddress, id } = require('ethers');

// A core per case, and a run of 10,003 rows.
jest.setTimeout(180_000);

const { current } = coredBinaries();
const describeIfCurrent = current && fs.existsSync(current) ? describe : describe.skip;

const PASSWORD = 'swarm-stores-gate-pass-1';
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PUBLISHERS = [0, 1, 2, 3, 4, 5, 6, 7];
const shell = { caller: 'shell' };
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FEEDS_FILE = 'swarm-feeds.json';
const MANIFESTS_FILE = 'swarm-manifest-grants.json';
const GRANTS_FILE = 'swarm-permissions.json';
const { HISTORY_FILE, LEGACY_FILE } = historyCases;

/** The three stores' files: each name, its backups, temporary files and SQLite's. */
const STORE_STEMS = ['swarm-feeds', 'swarm-manifest-grants', 'publish-history'];
function isStoreFile(target) {
  const base = String(target).split(/[\\/]/).pop();
  return STORE_STEMS.some((stem) => base.startsWith(`${stem}.`)) && !base.endsWith('.js');
}

// Every touch of a store's file, from the suite's first hook to its last
// (installed only where the suite runs: Node's fs is the worker's).
let watch = null;

/** The store files this process holds open (Linux), or null elsewhere. */
function heldStoreFiles() {
  const held = openFiles(process.pid);
  return held && held.filter(isStoreFile);
}

/** Main's touches since `mark`, as `[call, path]`. */
function mainTouchesSince(mark) {
  return watch
    .since(mark)
    .filter((touch) => touch.main)
    .map(({ name, path: file }) => [name, file]);
}

const quietLog = () => ({
  info() {},
  warn() {},
  error() {},
  debug() {},
  transports: { file: {}, console: {} },
});

/** better-sqlite3, each open recorded in the watch, for main's registry and the reference's. */
function spiedDatabase() {
  const Real = jest.requireActual('better-sqlite3');
  return function SpiedDatabase(file, options) {
    watch.record('better-sqlite3', file);
    return new Real(file, options);
  };
}

/**
 * The reference's owners, as identity-manager.js reads them from the vault:
 * the core's addresses for the same phrase, and its messages while locked;
 * a site's own key (#1164) as the core's vault derives it from the phrase
 * (site-publisher-keys.js, held to keys.json).
 */
function ownersOf(state) {
  return {
    getBeeWalletAddress: async () => (state.unlocked ? state.addresses.bee_wallet : null),
    getPublisherAddress: async (index) => {
      if (!state.unlocked) throw new Error('Vault must be unlocked to derive publisher keys');
      const found = state.addresses.publishers.find((one) => one.origin_index === index);
      if (!found) throw new Error(`no address for publisher ${index} in the test`);
      return found.address;
    },
    getSitePublisherAddress: async (site, index) => {
      if (!state.unlocked) throw new Error('Vault must be unlocked to derive publisher keys');
      return sitePublisherAddress(ABANDON, site, index);
    },
    getDerivedWallets: async () => state.wallets,
  };
}

/**
 * One fresh registry whose profile is `userDataDir`, as `kind` says:
 * - `'core'`: main's three store modules on the core (`world.core`, set by
 *   `startNamed`; their hello names `swarm_stores`), and the reference
 *   modules beside them on `userDataDir`'s Freedom root, for the module
 *   suites;
 * - `'reference'`: the released build's modules alone (a build before
 *   SWM-6, and before main's #1153 and #1164: released-feed-store.js and
 *   released-permission-manifests.js), for the rollback and rollout tests.
 * A manifest's fetch answers `serving.spec` (permission-manifest-cases.js
 * `responseFor`) and is kept in `fetched`; the node's API is `nodeUrl`.
 */
function loadWorld({ userDataDir, kind = 'core', owners, nodeUrl = null }) {
  // The core, once started on this registry's client (`startNamed`).
  const world = { core: null, kind };
  const serving = { spec: undefined };
  const fetched = [];
  const handleBzzRequest = jest.fn(async (request) => {
    fetched.push(request.url);
    const response = manifestCases.responseFor(serving.spec);
    if (!response) throw new Error('fetch failed');
    return response;
  });
  // A fresh registry with the mocks below (anchored on a module with no
  // dependencies); the store modules are required into it after.
  const { ipcMain } = loadMainModule(require.resolve('../../shared/ipc-channels'), {
    userDataDir,
    electronOverrides: {
      session: {
        defaultSession: { partition: 'default' },
        fromPartition: (partition) => ({ partition }),
      },
    },
    extraMocks: {
      [require.resolve('../core/core-process')]: () => ({ getCoreClient: () => world.core }),
      [require.resolve('../identity-manager')]: () => owners,
      [require.resolve('../logger')]: quietLog,
      'electron-log': quietLog,
      'better-sqlite3': spiedDatabase,
      [require.resolve('../private/private-windows')]: () => ({
        getPartitionForWebContents: () => null,
        isPrivateWebContents: () => false,
      }),
      [require.resolve('./bzz-protocol')]: () => ({
        ...jest.requireActual('./bzz-protocol'),
        handleBzzRequest,
      }),
      [require.resolve('../service-registry')]: () => ({
        MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
        getAntApiUrl: () => nodeUrl,
        getService: () => ({ mode: 'bundled' }),
      }),
      [require.resolve('../profile-resolver')]: () => ({ getActiveProfile: () => null }),
      [require.resolve('../core/dweb-verify')]: () => ({ dwebVerifier: () => null }),
      [require.resolve('../core/naming')]: () => ({ namingDriver: () => null }),
    },
  });
  /** `modules` loaded and their IPC registered: the modules, and their handlers by channel. */
  const register = (modules) => {
    modules.feeds.registerFeedStoreIpc();
    modules.manifests.registerPermissionManifestIpc();
    modules.history.registerPublishHistoryIpc();
    const handlers = new Map(ipcMain.handlers);
    ipcMain.handlers.clear();
    return handlers;
  };
  let main = null;
  let mainHandlers = null;
  let reference;
  let referenceHandlers;
  if (kind !== 'reference') {
    main = {
      feeds: require('./feed-store'),
      manifests: require('./permission-manifests'),
      history: require('./publish-history'),
    };
    mainHandlers = register(main);
  }
  // The module cases' oracle takes #1153 and #1164 as the core does; the
  // released build, which the rollback and rollout tests stand for, has
  // neither.
  reference =
    kind === 'reference'
      ? {
          feeds: require('../../../test/helpers/released-feed-store'),
          manifests: require('../../../test/helpers/released-permission-manifests'),
          history: require('../../../test/helpers/reference-publish-history'),
        }
      : {
          feeds: require('../../../test/helpers/reference-feed-store'),
          manifests: require('../../../test/helpers/reference-permission-manifests'),
          history: require('../../../test/helpers/reference-publish-history'),
        };
  referenceHandlers = register(reference);
  return Object.assign(world, {
    main,
    reference,
    mainHandlers,
    referenceHandlers,
    serving,
    fetched,
    // The registry's own, for the page path and the grants.
    require: (request) => require(request),
  });
}

/**
 * Main's Swarm executor (core/swarm-shell.js, its manifest fetch the
 * registry's permission-manifests.js) and `approval.recheck` on `client`,
 * and main's dispatcher on the core (page/page-swarm-core.js) through
 * them, for a world loaded with the client: the executor's switch reads
 * `core`, and freedom://publish's readiness is ready.
 */
function attachSwarm(world, client) {
  const { registerSwarmShell } = world.require('../core/swarm-shell');
  const { createCoreRequests } = world.require('../page/page-core-requests');
  const { createSwarmCoreExecute } = world.require('../page/page-swarm-core');
  const { antBackend } = world.require('./bzz-protocol');
  const swarmShell = registerSwarmShell(client, {
    backendKind: () => 'core',
    publishReadiness: async () => ({ ok: true }),
    // ant-manager.js isn't loadable in this world; the node here only runs.
    node: { isNodeSettled: () => true, waitForNodeSettled: async () => true },
  });
  const coreRequests = createCoreRequests();
  client.handle('approval.recheck', (params, context) => coreRequests.recheck(params, context));
  world.execute = createSwarmCoreExecute({
    coreClient: () => client,
    swarmShell: () => swarmShell,
    coreRequests,
    nodeBackend: () => antBackend({ session: null }),
    resetVaultTimer: () => {},
    log: quietLog(),
  });
  return world;
}

/** A page's request context for `key`, live, as page-requests.js gives page-swarm.js one. */
function pageRequest(key) {
  const page = { origin: key, top_origin: key, frame: 1001, navigation: 1, agent: false };
  return {
    requester: { key, topKey: key, transportKey: key, guest: 1, navigation: 1 },
    pageContext: () => page,
    signal: new AbortController().signal,
    isCurrent: () => true,
    holdsKey: () => true,
    whenAnswered: async () => ({ delivered: true }),
  };
}

const BATCH = 'a1'.repeat(32);
const STAMPS = JSON.stringify({
  stamps: [
    {
      batchID: BATCH,
      utilization: 0,
      usable: true,
      label: 'freedom',
      depth: 22,
      amount: '100000000000',
      bucketDepth: 16,
      blockNumber: 1000,
      immutableFlag: true,
      exists: true,
      batchTTL: 864000,
    },
  ],
});
const FEED_MANIFEST = 'fe'.repeat(32);

/** A node on loopback: `/stamps` and a feed manifest's `POST /feeds/<owner>/<topic>`. */
async function startNode() {
  const node = await startFakeHttpNode();
  node.calls = [];
  node.handle((req, res) => {
    const { pathname } = new URL(req.url, 'http://node');
    node.calls.push(`${req.method} ${pathname}`);
    if (req.method === 'GET' && pathname === '/stamps') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(STAMPS),
      });
      res.end(STAMPS);
      return;
    }
    if (req.method === 'POST' && pathname.startsWith('/feeds/')) {
      req.resume();
      req.on('end', () => {
        const body = JSON.stringify({ reference: FEED_MANIFEST });
        res.writeHead(201, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404, message: 'Not Found' }));
  });
  return node;
}

describeIfCurrent('the Swarm stores on the pinned freedom-cored (SWM-6 gates)', () => {
  const dirs = [];
  let chosen;
  // The core's addresses and derived wallets for ABANDON.
  let ADDRESSES;
  let WALLETS;

  const tempDir = (name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `swarm-stores-${name}-`));
    dirs.push(dir);
    return dir;
  };

  /** ABANDON's vault on `core`: imported, or unlocked on a restart that finds it. */
  async function importVault(core) {
    try {
      await core.request(
        'vault.import',
        {
          password_b64: b64(PASSWORD),
          mnemonic_b64: b64(ABANDON),
          overwrite: false,
          user_knows_password: true,
        },
        shell
      );
    } catch (err) {
      if (!/already exists/.test(err?.message)) throw err;
      await core.request('vault.unlock', { password_b64: b64(PASSWORD) }, shell);
    }
  }

  beforeAll(async () => {
    watch = watchFileTouches(isStoreFile, { skip: [__filename] });
    ({ STORE_MOVED: chosen } = jest.requireActual('../core/core-client'));
    const core = await startCore({ binary: current, root: tempDir('addresses') });
    try {
      await importVault(core);
      ADDRESSES = await core.request(
        'keys.addresses',
        { accounts: [], publishers: PUBLISHERS },
        shell
      );
      WALLETS = (await core.request('accounts.list', {}, shell)).wallets;
    } finally {
      await core.stop();
    }
  });

  afterAll(() => {
    watch?.restore();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A core on `root` whose hello names `swarm_stores`, on `world`'s
   * registry (its client's classes main's, JsonText's among them), with
   * main's Swarm executor and dispatcher attached when `swarm`.
   */
  async function startNamed(root, world, { swarm = false, ...options } = {}) {
    const core = await startCore({
      binary: current,
      root,
      storeMoved: chosen,
      ...options,
      beforeStart: (client) => {
        world.core = client;
        if (swarm) attachSwarm(world, client);
      },
    });
    expect(core.hello.store_moved).toEqual([...chosen]);
    return core;
  }

  const unlockedOwners = () => ownersOf({ unlocked: true, addresses: ADDRESSES, wallets: WALLETS });

  // ---- Each module's suite against the core ----

  describe("feed-store.js's store cases", () => {
    test.each(feedCases.FEED_STORE_CASES.map((kase) => [kase.name, kase]))(
      '%s',
      async (_name, kase) => {
        const root = tempDir('feeds-core');
        const referenceDir = tempDir('feeds-reference');
        if (kase.seed) {
          // Before the core starts: its swarm thread loads the store then.
          fs.writeFileSync(path.join(root, FEEDS_FILE), kase.seed);
          fs.writeFileSync(path.join(referenceDir, FEEDS_FILE), kase.seed);
        }
        const state = { unlocked: true, addresses: ADDRESSES, wallets: WALLETS };
        const world = loadWorld({ userDataDir: referenceDir, owners: ownersOf(state) });
        const core = await startNamed(root, world);
        try {
          await importVault(core);
          if (kase.vault === 'locked') await core.request('vault.lock', {}, shell);

          // A signer switch's answer from main carries main's own word on
          // the feed rule it turns off (feed-store.js `switchingSigner`),
          // which the reference has no part in: left out of the answers
          // compared.
          const side = (feeds, handlers, vault, which) => ({
            chrome: async (channel, args) => {
              const answer = await handlers.get(channel)({}, ...args);
              if (!answer || typeof answer !== 'object' || !Object.hasOwn(answer, 'feedAutoApprove')) return answer;
              const { feedAutoApprove: _feedAutoApprove, ...state } = answer;
              return state;
            },
            main: (op, args) => feeds[op](...feedCases.mainOpArgs(op, args)[which]),
            vault,
          });
          const mainSide = side(
            world.main.feeds.coreOps,
            world.mainHandlers,
            (to) =>
              to === 'unlock'
                ? core.request('vault.unlock', { password_b64: b64(PASSWORD) }, shell)
                : core.request('vault.lock', {}, shell),
            0
          );
          const referenceSide = side(
            world.reference.feeds,
            world.referenceHandlers,
            (to) => {
              state.unlocked = to === 'unlock';
            },
            1
          );

          const mark = watch.mark();
          let mainTouches;
          let held;
          const played = await feedCases.playFeedStoreCase(kase, {
            main: mainSide,
            reference: referenceSide,
            between: () => {
              mainTouches = mainTouchesSince(mark);
              held = heldStoreFiles();
              // The reference's run starts from the case's vault.
              state.unlocked = kase.vault !== 'locked';
            },
          });

          expect(mainTouches).toEqual([]);
          if (held) expect(held).toEqual([]);
          // Each answer is the reference's, step by step.
          expect(played.map(({ step, main }) => [step, main])).toEqual(
            played.map(({ step, reference }) => [step, reference])
          );
          // The core's file ends as the reference's.
          const read = (dir) =>
            feedCases.normalized(JSON.parse(fs.readFileSync(path.join(dir, FEEDS_FILE), 'utf8')));
          if (fs.existsSync(path.join(referenceDir, FEEDS_FILE))) {
            expect(read(root)).toEqual(read(referenceDir));
          } else {
            expect(fs.existsSync(path.join(root, FEEDS_FILE))).toBe(false);
          }
        } finally {
          await core.stop();
        }
      }
    );
  });

  describe("permission-manifests' store cases", () => {
    // The manifest store's .bak too: each write copies the file to it first,
    // in the core as in the reference.
    const MANIFEST_FILES = [MANIFESTS_FILE, `${MANIFESTS_FILE}.bak`, GRANTS_FILE, FEEDS_FILE];
    const OWNERS = {
      getBeeWalletAddress: async () => '0xBee0000000000000000000000000000000000000',
      getPublisherAddress: async (index) => `0xPublisher${index}`,
      getDerivedWallets: async () => [],
    };

    /** A store file of `dir`, parsed and normalized; its text where it isn't JSON; or null. */
    const fileOf = (dir, name) => {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) return null;
      const text = fs.readFileSync(file, 'utf8');
      try {
        return manifestCases.normalized(JSON.parse(text));
      } catch {
        return text;
      }
    };

    // The reference's files are the case's, less those its
    // `referenceFiles` give for a rule of the real core's own (a journal its
    // load found, cored 0.48.0: permission-manifest-cases.js `loadedJournal`).
    const seeded = (dir, kase, { reference = false } = {}) => {
      const files = { ...(kase.seed?.files ?? {}), ...(reference ? (kase.seed?.referenceFiles ?? {}) : {}) };
      for (const [file, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, file), text);
      }
    };

    /** `kase` played on `module`'s page path and the chrome's `handlers`. */
    const playOn = (world, module, handlers) => (kase) =>
      manifestCases.playPermissionManifestCase(kase, {
        serve: (spec) => {
          world.serving.spec = spec;
        },
        guest: () => ({ isDestroyed: () => false }),
        check: (request) => module.checkPageManifest(request),
        decide: (...args) => module.decidePageManifest(...args),
        release: (token) => module.releasePageManifest(token),
        handlers: Object.fromEntries(handlers),
      });

    test.each(manifestCases.PERMISSION_MANIFEST_CASES.map((kase) => [kase.name, kase]))(
      '%s',
      async (_name, kase) => {
        const root = tempDir('manifests-core');
        const referenceDir = tempDir('manifests-reference');
        // Before the core starts: its swarm thread loads the stores then, and
        // its grant store the Swarm grants.
        seeded(root, kase);
        const grantSeed = kase.seed?.grants?.swarm;
        if (grantSeed) {
          fs.writeFileSync(path.join(root, GRANTS_FILE), JSON.stringify(grantSeed, null, 2), {
            mode: 0o600,
          });
        }
        seeded(referenceDir, kase, { reference: true });

        const world = loadWorld({ userDataDir: referenceDir, owners: OWNERS });
        const core = await startNamed(root, world, { swarm: true });
        const mark = watch.mark();
        let mainRun;
        try {
          mainRun = await playOn(world, world.main.manifests, world.mainHandlers)(kase);
        } finally {
          await core.stop();
        }
        expect(mainTouchesSince(mark)).toEqual([]);
        const held = heldStoreFiles();
        if (held) expect(held).toEqual([]);
        expect(world.main.manifests._manifestAskCountForTests()).toBe(0);
        const mainFetched = world.fetched.splice(0);

        // The reference's run, on its own files, its Swarm
        // grants on a simulated grant core.
        // Each rule a manifest turns on records the signer the core gives it
        // (freedom-cored 0.49.0, freedom-core #753): none here, where the
        // core runs with no vault.
        const grantCore = await useSimulatedGrantCore({ swarm: grantSeed ?? {} }, { signerOf: () => null });
        const referenceRun = await playOn(
          world,
          world.reference.manifests,
          world.referenceHandlers
        )(kase);
        fs.writeFileSync(path.join(referenceDir, GRANTS_FILE), grantCore.file('swarm'));

        // Each answer is the reference's, step by step, and so is each fetch.
        expect(
          manifestCases.normalized(mainRun).map((outcome, i) => [kase.steps[i], outcome])
        ).toEqual(
          manifestCases.normalized(referenceRun).map((outcome, i) => [kase.steps[i], outcome])
        );
        expect(mainFetched).toEqual(world.fetched);
        // The core's files end as the reference's (its grants as the
        // simulated grant core writes them; none where it holds none). A
        // `.bak` the reference still holds as the seed its `referenceFiles`
        // gave is the case's own seed in the core's, as the core loaded it.
        for (const file of MANIFEST_FILES) {
          let expected = fileOf(referenceDir, file);
          const base = file.replace(/\.bak$/, '');
          const referenceSeed = kase.seed?.referenceFiles?.[base];
          if (
            file !== base &&
            referenceSeed !== undefined &&
            JSON.stringify(expected) === JSON.stringify(manifestCases.normalized(JSON.parse(referenceSeed)))
          ) {
            expected = manifestCases.normalized(JSON.parse(kase.seed.files[base]));
          }
          const empty = file === GRANTS_FILE && expected && Object.keys(expected).length === 0;
          expect([file, fileOf(root, file) ?? (empty ? {} : null)]).toEqual([file, expected]);
        }
      }
    );
  });

  describe("publish-history.js's cases", () => {
    test.each(historyCases.PUBLISH_HISTORY_CASES.map((kase) => [kase.name, kase]))(
      '%s',
      async (_name, kase) => {
        const root = tempDir('history-core');
        const referenceDir = tempDir('history-reference');
        // Before the core starts: its history opens, and imports, from then.
        historyCases.seedLegacy(kase, root);
        historyCases.seedLegacy(kase, referenceDir);
        const world = loadWorld({ userDataDir: referenceDir, owners: unlockedOwners() });
        const core = await startNamed(root, world);
        try {
          const mainSide = {
            chrome: (channel) => world.mainHandlers.get(channel)({}),
            main: (fn, args) => world.main.history.coreOps[fn](...args),
          };
          const referenceSide = {
            chrome: (channel) => world.referenceHandlers.get(channel)({}),
            main: (fn, args) => world.reference.history[fn](...args),
          };
          const mark = watch.mark();
          let mainTouches;
          let held;
          let coreFiles;
          let played;
          try {
            played = await historyCases.playPublishHistoryCase(kase, {
              main: mainSide,
              reference: referenceSide,
              between: () => {
                mainTouches = mainTouchesSince(mark);
                held = heldStoreFiles();
                coreFiles = historyCases.legacyFiles(root);
              },
            });
          } finally {
            world.reference.history.closeDb();
          }
          expect(mainTouches).toEqual([]);
          if (held) expect(held).toEqual([]);
          expect(played.map(({ step, main }) => [step, main])).toEqual(
            played.map(({ step, reference }) => [step, reference])
          );
          expect(coreFiles).toEqual(historyCases.legacyFiles(referenceDir));
          await core.stop();
          expect(readRows(root)).toEqual(readRows(referenceDir));
        } finally {
          await core.stop();
        }
      }
    );
  });

  // ---- Rollback both ways (the plan, point 2) ----

  /**
   * A profile in `layout`: `'root'` (the Freedom root the profile's
   * directory) or `'freedom'` (a moved profile: `freedom/` with its
   * layout.json). The legacy publish-history.json, where `legacy` is
   * given, at the profile's root, where the browser kept it.
   */
  function profileIn(layout, name, legacy) {
    const profile = tempDir(`${name}-${layout}`);
    const root = layout === 'freedom' ? path.join(profile, 'freedom') : profile;
    if (layout === 'freedom') {
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, 'layout.json'), JSON.stringify({ version: 1 }));
    }
    if (legacy !== undefined) fs.writeFileSync(path.join(profile, LEGACY_FILE), legacy);
    return { profile, root, layout };
  }

  /** The core on a profile, as main starts it: grant root the Freedom root, user_data_dir the profile. */
  async function startOnProfile({ profile, root }, world, options = {}) {
    const core = await startNamed(profile, world, {
      ...options,
      grantRoot: root,
      userDataDir: profile,
    });
    expect(core.service.helloParams(core)).toMatchObject({
      grant_root: root,
      user_data_dir: profile,
    });
    return core;
  }

  /**
   * What the chrome reads of the three stores through `handlers` (main's,
   * relayed to the core or on its own files, or the reference's): every
   * site's entry, each of `SITES`' identities with their owners and its
   * manifest record, and the history's rows.
   */
  async function answersOf(handlers) {
    const call = (channel, ...args) => handlers.get(channel)({}, ...args);
    const identities = {};
    const manifests = {};
    for (const site of SITES) {
      identities[site] = await call(IPC.SWARM_GET_ORIGIN_IDENTITIES, site);
      manifests[site] = await call(IPC.SWARM_MANIFEST_GET, site);
    }
    return {
      origins: await call(IPC.SWARM_GET_ALL_ORIGINS),
      identities,
      manifests,
      history: await call('swarm:get-publish-history'),
    };
  }

  /**
   * The core's answers as the released build gives the same state: since
   * main's #1164 (core #667) an identity state, and each identity in it,
   * carries `siteKey`, null for one that isn't a site's own key; the
   * released build's answers have no such member. A real site key stays:
   * the released build can't show one (feed-store-core.test.js).
   */
  function asReleased(answers) {
    const strip = (value) => {
      if (Array.isArray(value)) return value.map(strip);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key, member]) => !(key === 'siteKey' && member === null))
          .map(([key, member]) => [key, strip(member)])
      );
    };
    return strip(answers);
  }

  /**
   * The Swarm grants as `core`'s grant store holds them (`approval.grants`,
   * main's read), keyed by site as swarm-permissions.json keeps them. The
   * read's own reading of each rule's signer (`feedsSignerMatches`,
   * `signingSignerMatches`, freedom-cored 0.49.0) is no stored field, so it
   * is left out; the stored signers (`feedsSigner`, `signingSigner`) stay.
   */
  async function grantsOf(core) {
    const { records } = await core.request('approval.grants', { store: 'swarm' }, shell);
    return Object.fromEntries(
      records.map(({ feedsSignerMatches: _feeds, signingSignerMatches: _signing, ...record }) => [record.origin, record])
    );
  }

  /** `place`'s swarm-permissions.json as written, parsed, or null. */
  function grantsFileOf(place) {
    const file = path.join(place.root, GRANTS_FILE);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }

  /**
   * The Swarm grants the next start reads on `place`: the grant store is
   * the core's in every build since APB-3, so a core whose hello names set
   * A but no `swarm_stores` (the released build's) loads
   * swarm-permissions.json and answers `approval.grants`.
   */
  async function grantsAtNextStart(place) {
    const { SET_A_STORES } = jest.requireActual('../core/core-client');
    const core = await startCore({
      binary: current,
      root: place.profile,
      storeMoved: SET_A_STORES,
      grantRoot: place.root,
      userDataDir: place.profile,
    });
    try {
      expect(core.hello.store_moved).not.toContain('swarm_stores');
      return await grantsOf(core);
    } finally {
      await core.stop();
    }
  }

  /** A reference world on `profile` (`loadWorld`'s `'reference'`). */
  function referenceWorld(profile) {
    return loadWorld({ userDataDir: profile, kind: 'reference', owners: unlockedOwners() });
  }

  /**
   * The next start on the reference modules, on `place`, in a registry of
   * their own. Resolves `{ answers, read }`: the chrome's reads, and
   * `read(modules)`'s.
   */
  async function nextStartOnReference(place, read = () => null) {
    return watch.allowed(async () => {
      const world = referenceWorld(place.profile);
      try {
        return {
          answers: await answersOf(world.referenceHandlers),
          read: await read(world.reference),
        };
      } finally {
        world.reference.history.closeDb();
        // Registration's own reads (an interrupted change's recovery) end first.
        await pause(20);
      }
    });
  }

  /** No row twice: each id once, and no two rows alike but for their id. */
  function expectNoRowTwice(rows) {
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    const alike = rows.map(({ id: _id, ...rest }) => JSON.stringify(rest));
    expect(new Set(alike).size).toBe(rows.length);
  }

  const LEGACY_ENTRIES = [
    {
      id: 'legacy-1',
      type: 'directory',
      name: 'old-site',
      status: 'completed',
      reference: 'legacyref',
      bzzUrl: 'bzz://legacyref',
      tagUid: 100,
      batchIdUsed: 'legacybatch',
      timestamp: '2026-04-15T19:30:32.540Z',
    },
    {
      id: 'legacy-2',
      type: 'feed-create',
      name: 'feed-x',
      status: 'failed',
      timestamp: '2026-04-15T19:31:00.000Z',
    },
  ];
  const LEGACY_TEXT = JSON.stringify({ version: 1, entries: LEGACY_ENTRIES });
  /** Each legacy entry's rows, by its name. */
  const legacyRows = (rows) =>
    Object.fromEntries(
      LEGACY_ENTRIES.map(({ name }) => [name, rows.filter((row) => row.name === name).length])
    );
  const ONCE = { 'old-site': 1, 'feed-x': 1 };

  const BLOG = 'blog.eth';
  const SHOP = 'shop.eth';
  const APP = 'app.eth';
  const SITES = [BLOG, SHOP, APP, 'none.eth'];
  const APP_MANIFEST = manifestCases.manifest({
    publish: { why: 'Publish releases' },
    feeds: { why: 'Update the app feed' },
  });

  /** A site's stored identities, of its `get-origin-identities` answer (not the Ant wallet's offer). */
  const storedOf = (state) => state.identities.filter((identity) => identity.stored);

  /** A page's feed topic, as feed-service.js derives it: keccak256 of `<key>/<name>`. */
  const topicOf = (key, name) => id(`${key}/${name}`).slice(2);

  /** The address of an identity, as the core's vault derives it for the same phrase. */
  function addressOf(identity) {
    return identity.mode === 'bee-wallet'
      ? ADDRESSES.bee_wallet
      : ADDRESSES.publishers.find((one) => one.origin_index === identity.publisherKeyIndex).address;
  }

  /**
   * The app-scoped identities both directions start from, as the released
   * build makes them on `place`: one made by the chrome (the blog's), one at
   * the index a feed prompt previewed (the shop's), and the manifest site's,
   * which its allow then keeps. Counter-numbered keys, which the released
   * build reads. The core makes a site's own key instead (#1164), which the
   * released build can neither show nor sign with (feed-store-core.test.js's
   * rollback case for one), so no rollback run has the core make an
   * app-scoped identity. The history stays unopened: its legacy file is the
   * next start's to import.
   */
  async function makeIdentities(place) {
    await watch.allowed(async () => {
      const js = referenceWorld(place.profile);
      const call = (channel, ...args) => js.referenceHandlers.get(channel)({}, ...args);
      const { feeds } = js.reference;
      await call(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, BLOG, { label: 'Blog key' });
      await pause(3);
      const preview = await feeds.previewAppScopedIdentity(SHOP);
      feeds.createAppScopedIdentityAt(SHOP, preview.publisherKeyIndex, {
        activate: true,
        source: 'user',
      });
      await pause(3);
      await call(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, APP, {});
      await pause(3);
    });
  }

  /**
   * The state both directions make, through `ops`, on `makeIdentities`'s:
   * the Ant wallet's identity beside the blog's app-scoped one, which is
   * made active again, a feed grant, a manifest's allow (its record, its
   * grants and its projection onto the feed store), a page's feed (its
   * record and its history row), and history rows, one completed and one
   * failed. Resolves the page's feed answer.
   */
  async function makeState(world, handlers, ops) {
    const call = (channel, ...args) => handlers.get(channel)({}, ...args);
    await call(IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY, BLOG, { activate: true });
    await pause(3);
    const before = await call(IPC.SWARM_GET_ORIGIN_IDENTITIES, BLOG);
    const appScoped = before.identities.find((one) => one.mode === 'app-scoped');
    await call(IPC.SWARM_ACTIVATE_FEED_IDENTITY, BLOG, appScoped.id);
    await ops.grantFeedAccess(BLOG);

    world.serving.spec = APP_MANIFEST;
    const consent = await ops.check({
      key: APP,
      url: `bzz://${APP}/`,
      guest: { isDestroyed: () => false },
      eager: true,
    });
    expect(consent).toMatchObject({ kind: 'consent', token: expect.any(String) });
    await ops.decide(APP, consent.token, 'allow', { recheck: async () => true, holds: () => true });
    await pause(3);
    const feed = await ops.feed(APP, 'notes');

    await pause(3);
    const done = await ops.addEntry({
      type: 'file',
      name: 'done.txt',
      origin: 'freedom://publish',
      status: 'uploading',
    });
    await pause(3);
    await ops.updateEntry(done.id, { status: 'completed', reference: 'ab'.repeat(32) });
    await pause(3);
    const failed = await ops.addEntry({ type: 'data', name: 'failed', origin: 'freedom://agent' });
    await ops.updateEntry(failed.id, { status: 'failed', errorMessage: 'stamp expired' });
    return feed;
  }

  /** A page's swarm_createFeed through main's dispatcher on the core, approved by the site's rule. */
  async function pageFeed(world, key, name) {
    const out = await world.execute('swarm_createFeed', { name }, key, undefined, {
      context: pageRequest(key),
      approval: 'auto',
    });
    expect(out).toEqual({ result: expect.any(Object) });
    return out.result;
  }

  /** Main's calls on the core, for `makeState`. */
  function coreOps(world) {
    const { feeds, manifests, history } = world.main;
    return {
      grantFeedAccess: (key) => feeds.coreOps.grantFeedAccess(key),
      check: (request) => manifests.checkPageManifest(request),
      decide: (...args) => manifests.decidePageManifest(...args),
      feed: (key, name) => pageFeed(world, key, name),
      addEntry: (entry) => history.coreOps.addEntry(entry),
      updateEntry: (id, updates) => history.coreOps.updateEntry(id, updates),
    };
  }

  /** The reference's calls, as the released build makes them, for `makeState`. */
  function referenceOps(world) {
    const { feeds, manifests, history } = world.reference;
    return {
      grantFeedAccess: async (key) => feeds.grantFeedAccess(key, { source: 'user' }),
      check: (request) => manifests.checkPageManifest(request),
      decide: (...args) => manifests.decidePageManifest(...args),
      // swarm-provider-ipc.js's handleCreateFeed: its history row, the
      // node's manifest, the feed's record, the row completed; then a feed
      // update's reference (handleUpdateFeed).
      feed: async (key, name) => {
        const entry = feeds.getOriginEntry(key);
        const identity = entry.identities[entry.activeIdentityId];
        const row = history.addEntry({
          type: 'feed-create',
          name,
          status: 'uploading',
          origin: key,
        });
        const result = {
          topic: topicOf(key, name),
          owner: addressOf(identity),
          manifestReference: FEED_MANIFEST,
          bzzUrl: `bzz://${FEED_MANIFEST}`,
        };
        feeds.setFeed(key, name, {
          topic: result.topic,
          owner: result.owner,
          manifestReference: result.manifestReference,
          identityId: identity.id,
        });
        await pause(3);
        history.updateEntry(row.id, { status: 'completed', ...result });
        feeds.updateFeedReference(key, name, 'ef'.repeat(32));
        return { feedId: name, ...result, identityMode: identity.mode };
      },
      addEntry: async (entry) => history.addEntry(entry),
      updateEntry: async (id, updates) => history.updateEntry(id, updates),
    };
  }

  describe.each([
    ['root', "the profile's root layout"],
    ['freedom', 'the Freedom root layout'],
  ])('rollback in %s (%s)', (layout) => {
    test('core → reference: the reference loads what the core wrote and gives its answers', async () => {
      const place = profileIn(layout, 'core-js', LEGACY_TEXT);

      // The released build's identities (makeIdentities), then one run on
      // the core, its swarm thread importing the legacy file at its start
      // (D10).
      await makeIdentities(place);
      const node = await startNode();
      const world = loadWorld({
        userDataDir: tempDir('unused'),
        owners: unlockedOwners(),
        nodeUrl: node.origin,
      });
      const core = await startOnProfile(place, world, { swarm: true });
      const mark = watch.mark();
      let answers;
      let feed;
      let grants;
      try {
        await importVault(core);
        feed = await makeState(world, world.mainHandlers, coreOps(world));
        answers = await answersOf(world.mainHandlers);
        grants = await grantsOf(core);
      } finally {
        await core.stop();
        await node.close();
      }
      expect(mainTouchesSince(mark)).toEqual([]);
      const held = heldStoreFiles();
      if (held) expect(held).toEqual([]);

      // What the core made, as its answers say. The page's feed: one
      // /stamps read and its manifest's POST, at its owner and topic.
      const [appIdentity] = storedOf(answers.identities[APP]);
      expect(feed).toEqual({
        feedId: 'notes',
        owner: addressOf(appIdentity),
        topic: topicOf(APP, 'notes'),
        manifestReference: FEED_MANIFEST,
        bzzUrl: `bzz://${FEED_MANIFEST}`,
        identityMode: 'app-scoped',
      });
      expect(node.calls).toEqual([
        'GET /stamps',
        `POST /feeds/${feed.owner.slice(2).toLowerCase()}/${feed.topic}`,
      ]);
      const blog = answers.identities[BLOG];
      expect(
        storedOf(blog)
          .map((one) => one.mode)
          .sort()
      ).toEqual(['app-scoped', 'bee-wallet']);
      expect(blog).toMatchObject({ identityMode: 'app-scoped', feedGranted: true });
      expect(storedOf(answers.identities[SHOP])).toEqual([
        expect.objectContaining({ mode: 'app-scoped', publisherKeyIndex: 1 }),
      ]);
      expect(answers.manifests[APP]).toMatchObject({ revision: 1 });
      expect(answers.manifests['none.eth']).toBeNull();
      expect(answers.origins.find((entry) => entry.origin === APP)).toMatchObject({
        feedGranted: true,
        feedCount: 1,
      });
      const rows = answers.history.entries;
      expect(rows.map(({ name, status, origin }) => [name, status, origin])).toEqual([
        ['failed', 'failed', 'freedom://agent'],
        ['done.txt', 'completed', 'freedom://publish'],
        ['notes', 'completed', APP],
        ['feed-x', 'failed', null],
        ['old-site', 'completed', null],
      ]);

      // D10's import: in the root layout the core renames the legacy file
      // as the reference does; in the Freedom root layout it imports a
      // copy it makes in freedom/, renamed there, and leaves the profile
      // root's file until its next start (0017's hand-over, step 4).
      if (layout === 'root') {
        expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: false, migrated: true });
      } else {
        expect(historyCases.legacyFiles(place.root)).toEqual({ legacy: false, migrated: true });
        expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: true, migrated: false });

        // The core's next start retires the profile root's original before
        // anything else reads it, and gives the same answers.
        const again = loadWorld({ userDataDir: tempDir('unused'), owners: unlockedOwners() });
        const restarted = await startOnProfile(place, again);
        const restartMark = watch.mark();
        try {
          await importVault(restarted);
          expect(await answersOf(again.mainHandlers)).toEqual(answers);
        } finally {
          await restarted.stop();
        }
        expect(mainTouchesSince(restartMark)).toEqual([]);
        expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: false, migrated: false });
        expect(historyCases.legacyFiles(place.root)).toEqual({ legacy: false, migrated: true });
      }

      // The reference gives the core's answers, each row once (the legacy
      // entries' too), and the feed's record the core answered.
      const back = await nextStartOnReference(place, (modules) => modules.feeds.getFeed(APP, 'notes'));
      expect(back.answers).toEqual(asReleased(answers));
      expectNoRowTwice(back.answers.history.entries);
      expect(legacyRows(back.answers.history.entries)).toEqual(ONCE);
      expect(back.read).toMatchObject({
        topic: feed.topic,
        owner: feed.owner,
        manifestReference: FEED_MANIFEST,
        identityId: appIdentity.id,
      });
      // The grants: the manifest's connection and its feeds and publish
      // rules, as the core's grant store held them, are the file it wrote
      // and what the next start reads (its grant store the core's).
      expect(grants).toEqual({
        [APP]: expect.objectContaining({
          origin: APP,
          autoApprove: { publish: true, feeds: true, signing: false, messaging: false, storage: false },
        }),
      });
      expect(grantsFileOf(place)).toEqual(grants);
      expect(await grantsAtNextStart(place)).toEqual(grants);
    });

    test('reference → core → reference: the core loads what the reference wrote, and no row comes back twice', async () => {
      const place = profileIn(layout, 'js-core', LEGACY_TEXT);

      // The reference makes the state, its legacy file imported at the
      // history's first open, and its Swarm grants on the core's grant
      // store (a simulated one here, whose file the core then loads).
      let feed;
      await makeIdentities(place);
      await watch.allowed(async () => {
        const js = referenceWorld(place.profile);
        const grantCore = await useSimulatedGrantCore();
        try {
          feed = await makeState(js, js.referenceHandlers, referenceOps(js));
        } finally {
          js.reference.history.closeDb();
        }
        fs.writeFileSync(path.join(place.root, GRANTS_FILE), grantCore.file('swarm'), {
          mode: 0o600,
        });
      });
      expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: false, migrated: true });
      // What the reference's next start reads.
      const written = await nextStartOnReference(place, (modules) =>
        modules.feeds.getFeed(APP, 'notes')
      );
      const before = written.answers;
      const record = written.read;
      expect(legacyRows(before.history.entries)).toEqual(ONCE);
      expect(record).toMatchObject({ lastReference: 'ef'.repeat(32) });
      // The grants the reference wrote: the manifest's connection with its
      // feeds and publish rules.
      const grantsBefore = grantsFileOf(place);
      expect(grantsBefore).toEqual({
        [APP]: expect.objectContaining({
          origin: APP,
          autoApprove: { publish: true, feeds: true, signing: false, messaging: false, storage: false },
        }),
      });

      // The core: the same answers, the page's feed answered from the
      // reference's record (no node call), then rows and an identity of
      // its own, the Ant wallet's: an app-scoped one it makes is a site's
      // own key, which the released build can't read (makeIdentities).
      const node = await startNode();
      const world = loadWorld({
        userDataDir: tempDir('unused'),
        owners: unlockedOwners(),
        nodeUrl: node.origin,
      });
      const core = await startOnProfile(place, world, { swarm: true });
      const mark = watch.mark();
      let after;
      let grantsAfter;
      try {
        await importVault(core);
        expect(asReleased(await answersOf(world.mainHandlers))).toEqual(before);
        expect(await grantsOf(core)).toEqual(grantsBefore);
        expect(await pageFeed(world, APP, 'notes')).toEqual(feed);
        expect(node.calls).toEqual([]);
        await pause(3);
        const row = await world.main.history.coreOps.addEntry({
          type: 'directory',
          name: 'core-site',
          status: 'uploading',
          origin: 'freedom://agent',
        });
        expect(row.id).toBe(before.history.entries.length + 1);
        await world.main.history.coreOps.updateEntry(row.id, {
          status: 'completed',
          reference: 'cd'.repeat(32),
        });
        await world.mainHandlers.get(IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY)({}, SHOP, {});
        // A grant the core changes: publish taken out of the manifest's
        // hands, its rule with it.
        await world.mainHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)(
          {},
          {
            origin: APP,
            capability: 'publish',
          }
        );
        after = await answersOf(world.mainHandlers);
        grantsAfter = await grantsOf(core);
      } finally {
        await core.stop();
        await node.close();
      }
      expect(mainTouchesSince(mark)).toEqual([]);
      expect(after.history.entries).toHaveLength(before.history.entries.length + 1);
      expect(storedOf(after.identities[SHOP])).toHaveLength(2);
      expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: false, migrated: true });
      if (layout === 'freedom') {
        expect(historyCases.legacyFiles(place.root)).toEqual({ legacy: false, migrated: false });
      }

      // The reference again: the core's answers, the feed's record as the
      // reference wrote it, each row once.
      const back = await nextStartOnReference(place, (modules) =>
        modules.feeds.getFeed(APP, 'notes')
      );
      expect(back.answers).toEqual(asReleased(after));
      expectNoRowTwice(back.answers.history.entries);
      expect(legacyRows(back.answers.history.entries)).toEqual(ONCE);
      expect(back.read).toEqual(record);
      // The grants the core left are the file and what the next start
      // reads.
      expect(grantsAfter).toEqual({
        [APP]: {
          ...grantsBefore[APP],
          autoApprove: { ...grantsBefore[APP].autoApprove, publish: false },
        },
      });
      expect(grantsFileOf(place)).toEqual(grantsAfter);
      expect(await grantsAtNextStart(place)).toEqual(grantsAfter);
    });
  });

  // ---- The differences the amendment names, each as that difference ----

  describe('what may differ, each as that difference (reference → core)', () => {
    /** The core's answers on `place`, its vault imported; its grants in `out.grants`. */
    async function coreAnswers(place, out = {}) {
      const world = loadWorld({ userDataDir: tempDir('unused'), owners: unlockedOwners() });
      const core = await startOnProfile(place, world);
      const mark = watch.mark();
      try {
        await importVault(core);
        const answers = await answersOf(world.mainHandlers);
        out.grants = await grantsOf(core);
        return answers;
      } finally {
        await core.stop();
        expect(mainTouchesSince(mark)).toEqual([]);
      }
    }

    /** The reference's answers on `place`. */
    async function referenceAnswers(place) {
      return (await nextStartOnReference(place)).answers;
    }

    test('history-bound: the core keeps 10,000 rows, the oldest finished ones trimmed at its open', async () => {
      const place = profileIn('root', 'bound');
      await watch.allowed(() => {
        const { history } = referenceWorld(place.profile).reference;
        try {
          history.getDb().transaction(() => {
            for (let n = 0; n < 10_003; n++) {
              history.addEntry({
                type: 'data',
                name: `row-${n}`,
                status: n % 2 ? 'completed' : 'failed',
                origin: 'freedom://publish',
              });
            }
          })();
        } finally {
          history.closeDb();
        }
      });
      const rows = (await referenceAnswers(place)).history.entries;
      expect(rows).toHaveLength(10_003);

      const answers = await coreAnswers(place);
      // Every row is finished, so the oldest three go: the first inserted,
      // which started first or, within a millisecond, have the lowest ids.
      const trimmed = [1, 2, 3];
      expect(answers.history).toEqual({
        success: true,
        entries: rows.filter((row) => !trimmed.includes(row.id)),
      });
      expect(readRows(place.root)).toHaveLength(10_000);
      // And the reference reads the core's 10,000.
      expect((await referenceAnswers(place)).history).toEqual(answers.history);
    });

    test('history-bound: a legacy publish-history.json past 16 MiB stays unimported by the core, and the reference imports it', async () => {
      const name = 'x'.repeat(16 * 1024 * 1024);
      const text = JSON.stringify({ version: 1, entries: [{ ...LEGACY_ENTRIES[0], name }] });
      expect(Buffer.byteLength(text)).toBeGreaterThan(16 * 1024 * 1024);
      const place = profileIn('root', 'bound-legacy', text);

      const answers = await coreAnswers(place);
      expect(answers.history).toEqual({ success: true, entries: [] });
      expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: true, migrated: false });

      // The reference imports it (the core's hand-over never read it): the
      // core's answers but for that row.
      const back = await nextStartOnReference(place);
      const { history, ...rest } = back.answers;
      const { history: _history, ...core } = asReleased(answers);
      expect(rest).toEqual(core);
      expect(history.entries.map((row) => [row.id, row.status, row.name.length])).toEqual([
        [1, 'completed', name.length],
      ]);
      expect(historyCases.legacyFiles(place.profile)).toEqual({ legacy: false, migrated: true });
    });

    test("store-shapes: a feed map that isn't one of objects is rebuilt, and an identity under another key left out", async () => {
      const place = profileIn('root', 'shapes-feeds');
      await watch.allowed(async () => {
        const js = referenceWorld(place.profile);
        try {
          await js.referenceHandlers.get(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY)({}, BLOG, {});
          js.reference.feeds.grantFeedAccess(BLOG, { source: 'user' });
          await referenceOps(js).feed(BLOG, 'notes');
          await js.referenceHandlers.get(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY)({}, SHOP, {});
        } finally {
          js.reference.history.closeDb();
        }
      });
      // Shapes no reference writer makes, which it loads as they are: a
      // feed that isn't an object beside a real one, and an identity kept
      // under another identity's key.
      const file = path.join(place.root, FEEDS_FILE);
      const store = JSON.parse(fs.readFileSync(file, 'utf8'));
      store.origins[BLOG].feeds.broken = 'not a feed';
      const shop = store.origins[SHOP];
      shop.identities['app-scoped:9'] = {
        ...shop.identities[shop.activeIdentityId],
        label: 'Kept under another key',
      };
      fs.writeFileSync(file, JSON.stringify(store, null, 2));

      const expected = await referenceAnswers(place);
      // The reference counts the broken feed and lists both identities.
      expect(expected.origins.find((entry) => entry.origin === BLOG)).toMatchObject({
        feedCount: 2,
      });
      expect(storedOf(expected.identities[SHOP])).toHaveLength(2);

      // The core's answers are the same but for the rebuilt feed map and
      // the identity left out.
      const repaired = structuredClone(expected);
      repaired.origins.find((entry) => entry.origin === BLOG).feedCount = 1;
      repaired.identities[BLOG].feedCount = 1;
      repaired.origins.find((entry) => entry.origin === SHOP).identityCount = 1;
      repaired.identities[SHOP].identities = repaired.identities[SHOP].identities.filter(
        (identity) => identity.label !== 'Kept under another key'
      );
      const seeded = fs.readFileSync(file, 'utf8');
      expect(asReleased(await coreAnswers(place))).toEqual(repaired);
      // The repairs are in memory only: the core's open and reads leave the
      // file exactly as it was (Codex round 2 on #1389).
      expect(fs.readFileSync(file, 'utf8')).toBe(seeded);

      // The next feed-store change writes the sanitized map: the bad feed and
      // the identity under another key gone, the valid state and the change kept.
      const world = loadWorld({ userDataDir: tempDir('unused'), owners: unlockedOwners() });
      const core = await startOnProfile(place, world);
      const mark = watch.mark();
      try {
        await importVault(core);
        // The site's next own key (#1164): the number its preview showed.
        const preview = await world.main.feeds.coreOps.previewAppScopedIdentity(APP);
        await world.main.feeds.coreOps.createAppScopedIdentityAt(APP, preview.siteKey.index, {
          activate: true,
        });
      } finally {
        await core.stop();
        expect(mainTouchesSince(mark)).toEqual([]);
      }
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(Object.keys(written.origins[BLOG].feeds)).toEqual(Object.keys(store.origins[BLOG].feeds).filter((name) => name !== 'broken'));
      expect(written.origins[BLOG].feeds.notes).toEqual(store.origins[BLOG].feeds.notes);
      expect(Object.keys(written.origins[SHOP].identities)).not.toContain('app-scoped:9');
      expect(written.origins[SHOP].identities[shop.activeIdentityId]).toEqual(shop.identities[shop.activeIdentityId]);
      expect(written.origins[SHOP].activeIdentityId).toBe(shop.activeIdentityId);
      expect(Object.values(written.origins[APP]?.identities ?? {})).toEqual([
        expect.objectContaining({ siteKey: { site: APP, index: 0 } }),
      ]);
    });

    // freedom-core #756: the identity a feed's writes sign with, as main's
    // shell read gives it, which a fixed feed's prompt names: a coherent
    // feed's own identity and its owner; for a record whose stored owner
    // names another key than its identity's (the reference's own
    // update-feed-ethereum-wallet-feed shape), that identity, with no owner
    // where it can't sign; null for no such feed. Each with the owner its
    // record names (cored 0.50.0, #744: `storedOwner`, checksummed), which
    // for another wallet's feed differs from the signer's.
    test("the feed-identity read: a coherent feed's identity and owner, an incoherent one's identity, another wallet's feed, and none", async () => {
      const place = profileIn('root', 'feed-signer');
      const bee = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
      const other = '0x' + 'ab'.repeat(20);
      const feed = (identityId, owner) => ({ topic: 'ab'.repeat(32), owner, manifestReference: 'cd'.repeat(32), identityId, createdAt: 1, lastUpdated: null, lastReference: null });
      fs.writeFileSync(
        path.join(place.root, FEEDS_FILE),
        JSON.stringify(
          {
            version: 2,
            nextPublisherKeyIndex: 0,
            origins: {
              [BLOG]: {
                activeIdentityId: 'bee-wallet',
                identities: {
                  'bee-wallet': { id: 'bee-wallet', mode: 'bee-wallet', publisherKeyIndex: null, walletIndex: null, label: 'Bee wallet identity', createdAt: 1, lastUsedAt: null },
                  'ethereum-wallet:0': { id: 'ethereum-wallet:0', mode: 'ethereum-wallet', publisherKeyIndex: null, walletIndex: 0, label: 'Ethereum wallet', createdAt: 1, lastUsedAt: null },
                },
                feedGranted: true,
                grantedAt: 1,
                feeds: {
                  coherent: feed('bee-wallet', bee),
                  incoherent: feed('ethereum-wallet:0', bee),
                  elsewhere: feed('bee-wallet', other),
                },
              },
            },
          },
          null,
          2
        )
      );
      const world = loadWorld({ userDataDir: tempDir('unused'), owners: unlockedOwners() });
      const core = await startOnProfile(place, world);
      const mark = watch.mark();
      try {
        await importVault(core);
        const read = (name) => world.main.feeds.coreOps.getFeedSigningIdentity(BLOG, name);
        expect(await read('coherent')).toEqual({ identityId: 'bee-wallet', owner: bee, storedOwner: bee });
        expect(await read('incoherent')).toEqual({ identityId: 'ethereum-wallet:0', owner: null, storedOwner: bee });
        expect(await read('elsewhere')).toEqual({ identityId: 'bee-wallet', owner: bee, storedOwner: getAddress(other) });
        expect(await read('missing')).toBeNull();
        // Locked, no owner can be read; the record's owner still is.
        await core.request('vault.lock', {}, shell);
        expect(await read('coherent')).toEqual({ identityId: 'bee-wallet', owner: null, storedOwner: bee });
        expect(await read('elsewhere')).toEqual({ identityId: 'bee-wallet', owner: null, storedOwner: getAddress(other) });
      } finally {
        await core.stop();
        expect(mainTouchesSince(mark)).toEqual([]);
      }
    });

    test("store-shapes: a manifest record with a string revision is read from the file's .bak", async () => {
      const place = profileIn('root', 'shapes-manifests');
      let first;
      let individual;
      await watch.allowed(async () => {
        const js = referenceWorld(place.profile);
        const jsGrants = await useSimulatedGrantCore();
        try {
          js.serving.spec = APP_MANIFEST;
          const ops = referenceOps(js);
          const consent = await ops.check({
            key: APP,
            url: `bzz://${APP}/`,
            guest: { isDestroyed: () => false },
            eager: true,
          });
          await ops.decide(APP, consent.token, 'allow', {
            recheck: async () => true,
            holds: () => true,
          });
          first = await js.referenceHandlers.get(IPC.SWARM_MANIFEST_GET)({}, APP);
          // A second change, journaled: its journal's file is the .bak.
          await js.referenceHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)(
            {},
            {
              origin: APP,
              capability: 'publish',
            }
          );
          individual = await js.referenceHandlers.get(IPC.SWARM_MANIFEST_GET)({}, APP);
        } finally {
          js.reference.history.closeDb();
        }
        fs.writeFileSync(path.join(place.root, GRANTS_FILE), jsGrants.file('swarm'), {
          mode: 0o600,
        });
      });
      const file = path.join(place.root, MANIFESTS_FILE);
      // The .bak: the first change's record, and the second pending in its
      // journal, as its write left the file just before its commit.
      const backup = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
      expect(backup.records[APP]).toEqual(first);
      expect(backup.pending).toMatchObject({ origin: APP, record: individual });
      expect(individual).toMatchObject({ revision: 2 });
      // A revision no reference writer makes, which the reference reads.
      const store = JSON.parse(fs.readFileSync(file, 'utf8'));
      store.records[APP].revision = '2';
      fs.writeFileSync(file, JSON.stringify(store, null, 2));

      const expected = await referenceAnswers(place);
      expect(expected.manifests[APP]).toEqual({ ...individual, revision: '2' });

      // The core reads the .bak instead and completes its journal: its
      // answers are the same but for that record, the journal's, whose
      // revision is the number.
      expect(asReleased(await coreAnswers(place))).toEqual({
        ...expected,
        manifests: { ...expected.manifests, [APP]: individual },
      });
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).records[APP]).toEqual(individual);

      // The .bak the recovery left: read from it, the store's write didn't
      // copy the unreadable primary over it (nor does the reference's
      // saveStore), so it is still the first change's record with the
      // second pending. The primary is past that journal, the .bak before
      // it.
      expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual(backup);
      // A torn primary, on the profile and on a copy of it: the core's
      // restart and the reference each recover from that .bak, replaying
      // its journal, to the same record, grants and files.
      const twin = { profile: tempDir('shapes-manifests-twin') };
      twin.root = twin.profile;
      for (const name of [MANIFESTS_FILE, `${MANIFESTS_FILE}.bak`, GRANTS_FILE, FEEDS_FILE]) {
        fs.copyFileSync(path.join(place.root, name), path.join(twin.root, name));
      }
      for (const dir of [place.root, twin.root]) {
        fs.writeFileSync(path.join(dir, MANIFESTS_FILE), '{"version":1,"records":');
      }
      const restarted = {};
      expect((await coreAnswers(place, restarted)).manifests[APP]).toEqual(individual);
      let recovered;
      let grantCore;
      await watch.allowed(async () => {
        const js = referenceWorld(twin.profile);
        grantCore = await useSimulatedGrantCore({ swarm: grantsFileOf(twin) });
        try {
          recovered = await js.referenceHandlers.get(IPC.SWARM_MANIFEST_GET)({}, APP);
        } finally {
          js.reference.history.closeDb();
        }
      });
      expect(recovered).toEqual(individual);
      expect(restarted.grants).toEqual(JSON.parse(grantCore.file('swarm')));
      const filesOf = (dir) =>
        [MANIFESTS_FILE, `${MANIFESTS_FILE}.bak`].map((name) =>
          JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
        );
      expect(filesOf(place.root)).toEqual(filesOf(twin.root));
      expect(filesOf(place.root)).toEqual([{ version: 1, records: { [APP]: individual } }, backup]);
    });
  });

  // ---- The whole run ----

  test("main touched none of the three stores' files over the whole run", () => {
    const touches = watch.touches();
    expect(
      touches.filter((touch) => touch.main).map(({ name, path: file }) => [name, file])
    ).toEqual([]);
    // The watch saw the reference's touches of each store's files, its
    // database's opens among them.
    for (const stem of STORE_STEMS) {
      expect(touches.some((touch) => touch.path.split(/[\\/]/).pop().startsWith(stem))).toBe(true);
    }
    expect(touches.some((touch) => touch.name === 'better-sqlite3')).toBe(true);
    // Main has no writer of its own: it touched none even while the
    // reference ran.
    expect(watch.allowedTouches()).toEqual([]);
  });
});

/** The rows of `dir`'s publish-history.sqlite, by id, each time a clock made `'now'`. */
function readRows(dir) {
  const file = path.join(dir, HISTORY_FILE);
  if (!fs.existsSync(file)) return null;
  const Real = jest.requireActual('better-sqlite3');
  const db = new Real(file, { readonly: true });
  try {
    const since = Date.now() - 600_000;
    const clock = (value) => (typeof value === 'number' && value >= since ? 'now' : value);
    return db
      .prepare('SELECT * FROM publishes ORDER BY id')
      .all()
      .map((row) => ({
        ...row,
        started_at: clock(row.started_at),
        completed_at: clock(row.completed_at),
      }));
  } finally {
    db.close();
  }
}

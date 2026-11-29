/**
 * publish-history.js on the real freedom-cored's history (freedom-core
 * design 0015, "Methods main calls": `swarm.history`, with core PR K1's
 * `add` and `update`, from cored 0.33.0; D3, D7 and D10; the SWM-6 to SWM-9
 * plan's PR 6.4 and row 9.3). Every build's hello names `swarm_stores`
 * (`STORE_MOVED`), and main has no writer of its own.
 *
 * - the history's cases (test/helpers/publish-history-cases.js),
 *   played through main's handlers and `coreOps` against the pinned core,
 *   each case on a core of its own: each answer equals the reference's
 *   (test/helpers/reference-publish-history.js, on a root of its own) for
 *   the same sequence, and the core's rows and legacy files end as the
 *   reference's do. Each side's times come from its own clock.
 * - A spy on `fs` and better-sqlite3 over main's run: main opens, reads and
 *   writes no publish-history file, and never the legacy
 *   publish-history.json (the core is another process; D10 is its own).
 * - The agent's publication controller writes its `freedom://agent` row
 *   into the core's history before the upload and updates it after.
 *
 * Skipped without the binary; FREEDOM_CORED_STORES_TEST=1 requires it (npm
 * run core:download, npm run core:download:previous).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');
const { coredBinaries, startCore, watchWrites } = require('../../../test/helpers/store-handover');
const {
  PUBLISH_HISTORY_CASES,
  HISTORY_FILE,
  legacyFiles,
  playPublishHistoryCase,
  seedLegacy,
} = require('../../../test/helpers/publish-history-cases');

// A core per case, and one case of 250 rows, each a round trip.
jest.setTimeout(120_000);

const { current } = coredBinaries();
const describeIfCurrent = current && fs.existsSync(current) ? describe : describe.skip;

const quietLog = () => ({ info() {}, warn() {}, error() {}, debug() {} });

/**
 * better-sqlite3, each open recorded in `opens` (`[file]`), for the
 * registry main and the reference load in.
 */
function spiedDatabase(opens) {
  const Real = jest.requireActual('better-sqlite3');
  function SpiedDatabase(file, options) {
    opens.push(String(file));
    return new Real(file, options);
  }
  return SpiedDatabase;
}

/**
 * Main's publish-history.js and the reference, in one fresh registry, its
 * profile `userDataDir`: main's handlers and `coreOps` reach `core` (its
 * hello names `swarm_stores`), and the reference keeps its database under
 * `userDataDir`'s Freedom root. `opens` records every better-sqlite3 open.
 */
function loadModules(core, userDataDir, opens = []) {
  const loaded = loadMainModule(require.resolve('./publish-history'), {
    userDataDir,
    extraMocks: {
      [require.resolve('../core/core-process')]: () => ({ getCoreClient: () => core }),
      [require.resolve('../logger')]: quietLog,
      'electron-log': quietLog,
      'better-sqlite3': () => spiedDatabase(opens),
    },
  });
  const { ipcMain } = loaded;
  loaded.mod.registerPublishHistoryIpc();
  const mainHandlers = new Map(ipcMain.handlers);
  ipcMain.handlers.clear();
  const reference = require('../../../test/helpers/reference-publish-history');
  reference.registerPublishHistoryIpc();
  const referenceHandlers = new Map(ipcMain.handlers);
  return { history: loaded.mod, reference, mainHandlers, referenceHandlers };
}

/** The rows of `dir`'s publish-history.sqlite, by id, each time a clock made `'now'`. */
function readRows(dir) {
  const file = path.join(dir, HISTORY_FILE);
  if (!fs.existsSync(file)) return null;
  const Real = jest.requireActual('better-sqlite3');
  const db = new Real(file, { readonly: true });
  try {
    const since = Date.now() - 60_000;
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


describeIfCurrent('publish-history.js on the pinned freedom-cored (a hello naming swarm_stores)', () => {
  const dirs = [];
  let chosen;

  beforeAll(() => {
    ({ STORE_MOVED: chosen } = jest.requireActual('../core/core-client'));
  });

  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  const tempDir = (name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pubhist-int-${name}-`));
    dirs.push(dir);
    return dir;
  };

  /** A core on `root` whose hello names `swarm_stores`, main's modules loaded on it. */
  async function startNamed(root, userDataDir, options = {}) {
    let modules;
    const opens = [];
    const core = await startCore({
      binary: current,
      root,
      storeMoved: chosen,
      ...options,
      beforeStart: (client) => {
        modules = loadModules(client, userDataDir, opens);
      },
    });
    expect(core.hello.store_moved).toEqual([...chosen]);
    return { core, modules, opens };
  }

  describe("the history's cases", () => {
    test.each(PUBLISH_HISTORY_CASES.map((kase) => [kase.name, kase]))(
      '%s',
      async (_name, kase) => {
        const root = tempDir('core');
        const referenceDir = tempDir('reference');
        // Before the core starts: its history opens, and imports, from then.
        seedLegacy(kase, root);
        seedLegacy(kase, referenceDir);
        const { core, modules, opens } = await startNamed(root, referenceDir);
        try {
          const mainSide = {
            chrome: (channel) => modules.mainHandlers.get(channel)({}),
            main: (fn, args) => modules.history.coreOps[fn](...args),
          };
          const referenceSide = {
            chrome: (channel) => modules.referenceHandlers.get(channel)({}),
            main: (fn, args) => modules.reference[fn](...args),
          };

          // Main's run, watched: the core is another process, so any touch
          // of a publish-history file in this one is main's.
          const watch = watchWrites(/publish-history/, { forbidReads: true });
          const exists = jest.spyOn(fs, 'existsSync');
          let mainTouches;
          let coreFiles;
          let played;
          try {
            played = await playPublishHistoryCase(kase, {
              main: mainSide,
              reference: referenceSide,
              between: () => {
                mainTouches = [
                  ...watch.offending().map(({ name, args }) => [name, String(args[0])]),
                  ...exists.mock.calls
                    .filter(([target]) => String(target).includes('publish-history'))
                    .map(([target]) => ['existsSync', String(target)]),
                  ...opens.map((file) => ['better-sqlite3', file]),
                ];
                watch.restore();
                exists.mockRestore();
                coreFiles = legacyFiles(root);
              },
            });
          } finally {
            watch.restore();
            exists.mockRestore();
            modules.reference.closeDb();
          }

          expect(mainTouches).toEqual([]);
          // Each answer is the reference's, step by step.
          expect(played.map(({ step, main }) => [step, main])).toEqual(
            played.map(({ step, reference }) => [step, reference])
          );
          // The legacy files and the rows end as the reference's.
          expect(coreFiles).toEqual(legacyFiles(referenceDir));
          await core.stop();
          expect(readRows(root)).toEqual(readRows(referenceDir));
        } finally {
          await core.stop();
        }
      }
    );
  });

  test("the agent's freedom://agent row is the core's before the upload, and updated after it", async () => {
    const root = tempDir('agent');
    const { core, modules } = await startNamed(root, tempDir('elsewhere'));
    try {
      const { SwarmPublicationController } = require('../agent/swarm-publication-controller');
      const reference = 'ef'.repeat(32);
      let rowsAtUpload = null;
      const controller = new SwarmPublicationController({
        attachmentStore: { resolvePublicationSource: jest.fn() },
        publishData: jest.fn(async () => {
          rowsAtUpload = await modules.history.coreOps.getEntries();
          return { reference, bzzUrl: `bzz://${reference}`, tagUid: null, bytesSize: 5 };
        }),
        publishFile: jest.fn(),
        publishDirectory: jest.fn(),
        publishCollection: jest.fn(),
        getUploadStatus: jest.fn(),
        verifyPublication: async () => true,
        publicationIdFactory: () => `swarm_pub_${'d'.repeat(24)}`,
      });
      const result = await controller.publish(
        { text: 'hello', contentType: 'text/plain' },
        { conversationId: 'conversation_test', requestApproval: async () => 'approved' }
      );
      expect(result.publication).toMatchObject({ state: 'completed', reference });
      expect(rowsAtUpload).toEqual([
        expect.objectContaining({
          id: 1,
          type: 'data',
          name: 'Text',
          status: 'uploading',
          origin: 'freedom://agent',
          bytesSize: 5,
          reference: null,
          completedAt: null,
        }),
      ]);
      expect(await modules.history.coreOps.getEntries()).toEqual([
        expect.objectContaining({
          id: 1,
          status: 'completed',
          origin: 'freedom://agent',
          reference,
          bzzUrl: `bzz://${reference}`,
          completedAt: expect.any(String),
        }),
      ]);
    } finally {
      await core.stop();
    }
  });
});

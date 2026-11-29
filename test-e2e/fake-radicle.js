// Main's real Radicle manager over the add-on's calls stubbed in main, for
// the harness suite's seeding tests (page-radicle-seed.spec.js,
// radicle-private-seed.spec.js). The harness runs no Radicle node: the
// stubbed add-on, development builds' rollback, runs under
// freedom-radicled's hold-lock, so these tests need its binary
// (`npm run radicled:download`). A clone waits until a test finishes it:
// `finishClone(electronApp)`. The harness registers no `radapi:` handler, so
// a test that opens the repository viewer registers main's real one on the
// sessions it uses: `serveRadapi(electronApp, partition)`.

const path = require('path');

const repoRoot = path.resolve(__dirname, '..');

/** Main's Radicle manager, started over the add-on's calls stubbed in main. */
const startFakeRadicle = (electronApp) =>
  electronApp.evaluate(async (_electron, root) => {
    const load = process.mainModule.require;
    const embedded = load(`${root}/src/main/radicle-embedded`);
    const state = { clones: [], unseeded: [], seeded: [], finish: [] };
    const saved = {};
    const patch = (name, fn) => {
      saved[name] = embedded[name];
      embedded[name] = fn;
    };
    let started = false;
    patch('isAvailable', () => true);
    patch('isStarted', () => started);
    patch('start', async () => {
      started = true;
      return { did: 'did:key:z6MkE2e' };
    });
    patch('shutdown', async () => {
      started = false;
      return { ok: true };
    });
    patch('connectSeeds', async () => ({ connected: 0, target: 0, targetReached: true }));
    // The clone writes the seeding policy as it starts, as the native one
    // does, and finishes when a test says so.
    patch(
      'cloneRepoWithProgress',
      (rid, _timeout, onProgress) =>
        new Promise((resolve) => {
          state.clones.push(rid);
          if (!state.seeded.includes(rid)) state.seeded.push(rid);
          onProgress({ phase: 'connecting', nid: 'z6MkPeer' });
          state.finish.push(() => resolve({ ok: true }));
        })
    );
    patch('cancelClone', async () => ({ cancelled: true }));
    patch('unseedRepo', async (rid) => {
      state.unseeded.push(rid);
      state.seeded = state.seeded.filter((r) => r !== rid);
      return { unseeded: true };
    });
    patch('listSeededRepos', async () => state.seeded.map((rid) => ({ rid })));
    patch('seeders', async () => ({ seeding: 2 }));
    patch('repoInfo', async () => {
      throw new Error('not found');
    });
    patch('status', async () => ({ connectedPeers: 1 }));
    patch('listRepos', async () => []);
    patch('identity', async () => ({ did: 'did:key:z6MkE2e', nid: 'z6MkE2e', alias: 'e2e' }));
    globalThis.__fakeRadicle = { state, saved, embedded };
    // The add-on, development builds' rollback (FREEDOM_RADICLE_BACKEND=addon),
    // runs the stubbed node: under freedom-radicled's hold-lock (the job
    // downloads it), on a home with the key file the core writes for a vault
    // (radicle/radicled-gate.js, addonHomeRefusal).
    process.env.FREEDOM_RADICLE_BACKEND = 'addon';
    const fs = load('fs');
    const path = load('path');
    const home = await load(`${root}/src/main/profile-paths`).prepareRadicleDataDir();
    const keys = path.join(home, 'keys');
    if (!fs.existsSync(path.join(keys, 'radicle'))) {
      fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(keys, 'radicle'), 'e2e key', { mode: 0o600 });
    }
    return load(`${root}/src/main/radicle-manager`).startRadicle();
  }, repoRoot);

const stopFakeRadicle = (electronApp) =>
  electronApp.evaluate(async (_electron, root) => {
    const fake = globalThis.__fakeRadicle;
    if (!fake) return;
    for (const finish of fake.state.finish) finish();
    await process.mainModule.require(`${root}/src/main/radicle-manager`).stopRadicle();
    Object.assign(fake.embedded, fake.saved);
    delete process.env.FREEDOM_RADICLE_BACKEND;
    globalThis.__fakeRadicle = null;
  }, repoRoot);

const radicleState = (electronApp) =>
  electronApp.evaluate(() => {
    const { clones, unseeded, seeded } = globalThis.__fakeRadicle.state;
    return { clones: clones.slice(), unseeded: unseeded.slice(), seeded: seeded.slice() };
  });

/** Finishes the oldest clone still running. */
const finishClone = (electronApp) =>
  electronApp.evaluate(() => globalThis.__fakeRadicle.state.finish.shift()());

/** Main's real `radapi:` handler, over the stubbed add-on, on the default
 * session or on a private window's (its `partition`). */
const serveRadapi = (electronApp, partition = null) =>
  electronApp.evaluate(
    ({ session }, args) => {
      const target = args.partition
        ? session.fromPartition(args.partition)
        : session.defaultSession;
      if (target.protocol.isProtocolHandled('radapi')) return;
      process.mainModule
        .require(`${args.root}/src/main/radicle-api-protocol`)
        .registerRadicleApiProtocol(target, { privatePartition: args.partition });
    },
    { root: repoRoot, partition }
  );

module.exports = { startFakeRadicle, stopFakeRadicle, radicleState, finishClone, serveRadapi };

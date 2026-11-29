/**
 * The last three features only the add-on served, on the real
 * freedom-radicled (freedom-core design 0008, "Identity changes", "JSON
 * results" and the parity table), through the production manager,
 * radicle-embedded.js, the provider's IPC and github-bridge.js under
 * `FREEDOM_RADICLE_BACKEND=service`: the contract suite's radicled backend
 * (test/helpers/radicle-contract-backends.js), its fixture's home, and its
 * key sealed to the process. Skipped unless FREEDOM_RADICLED_PATH names a
 * build, e.g.
 *   FREEDOM_RADICLED_PATH=freedom-radicled-bin/linux-x64/freedom-radicled \
 *     npx jest src/main/radicle/radicled-parity.integration
 *
 * - **`window.radicle.listSeededRepos()`:** a page gets the add-on's own
 *   listing, as the contract's vectors recorded it from v0.8.0;
 * - **the GitHub bridge's lookup by description:** a repository imported
 *   with a `github.com/<owner>/<repo>` description, and no bridge map entry,
 *   is found as bridged, and remembered;
 * - **the node alias:** the Nodes tab's change stops the process, rewrites
 *   config.json under the real `hold-lock`, and the process started again
 *   runs as the new alias (`rad.start`'s reply, and the identity a page
 *   reads), though main sends `rad.start` the default alias: it names only a
 *   home that has none.
 *
 * Off the network: the process runs under `--network socks5:` at a closed
 * loopback port, the home names no peer, and the manager's background
 * seeds and clone answer without dialling.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const binary = process.env.FREEDOM_RADICLED_PATH;
const describeIfBinary = binary ? describe : describe.skip;
const TEST_MS = 120_000;
const SRC = path.join(__dirname, '..');
const ORIGIN = `bzz://${'c'.repeat(64)}`;

const VECTORS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../test/fixtures/radicle-contract/vectors.json'), 'utf8')
);

const removeDir = (dir) =>
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** A working copy with one commit on `main`, built with git's plumbing and
 * nothing from the user's configuration. */
function buildWorkingCopy(dir) {
  const { execFileSync } = require('child_process');
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Parity Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Parity Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '1700000300 +0000',
    GIT_COMMITTER_DATE: '1700000300 +0000',
  };
  const git = (args, input) =>
    execFileSync('git', args, { cwd: dir, env, input }).toString().trim();
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const file = git(['hash-object', '-w', '--stdin'], `bridged at ${dir}\n`);
  const tree = git(['mktree'], `100644 blob ${file}\tREADME\n`);
  git(['update-ref', 'refs/heads/main', git(['commit-tree', tree, '-m', 'Mirrored'])]);
}

describeIfBinary('the add-on-only features on the real freedom-radicled', () => {
  let home;
  let backend;
  let manager;
  let provider;
  let ipcMain;

  beforeAll(async () => {
    const { BACKENDS } = require('../../../test/helpers/radicle-contract-backends');
    const { restoreSnapshot } = require('../../../test/helpers/radicle-fixture');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'radicled-parity-'));
    restoreSnapshot(home);
    backend = await BACKENDS.radicled.load({ home });
    // Loaded with the manager, in its module registry.
    manager = backend.manager;
    ipcMain = require('electron').ipcMain;
    provider = require(path.join(SRC, 'radicle', 'radicle-provider-ipc.js'));
    provider.registerRadicleProviderIpc();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    require(path.join(SRC, 'github-bridge.js')).registerGithubBridgeIpc();
    // ORIGIN is connected, in the identity core's store (design 0012, APB-3).
    await require('../../../test/helpers/simulated-grant-core').useSimulatedGrantCore({
      radicle: {
        [ORIGIN]: {
          origin: ORIGIN,
          connectedAt: 1,
          lastUsed: 1,
          signing: false,
          autoApprove: { node: false, signing: false },
        },
      },
    });
    await backend.start();
  }, TEST_MS);

  afterAll(async () => {
    await backend?.close();
    jest.restoreAllMocks();
    if (home) removeDir(home);
  }, TEST_MS);

  const ask = (method) => provider.executeRadicleForPage(method, {}, ORIGIN);

  test(
    "a page's listSeededRepos is the add-on's own listing",
    async () => {
      await expect(ask('radicle_listSeededRepos')).resolves.toEqual({
        result: JSON.parse(VECTORS.reads.list_seeded_repos.body),
      });
      expect(backend.embedded.collectionBudget().held).toBe(0);
    },
    TEST_MS
  );

  test(
    "the bridge finds a repository by its description, with no map entry, and remembers it",
    async () => {
      const mapPath = path.join(home, 'github-bridge-map.json');
      const check = (url) => ipcMain.invoke('github-bridge:check-existing', url);
      await expect(check('https://github.com/parity-owner/mirrored')).resolves.toEqual({
        success: true,
        bridged: false,
      });
      // Named by its real path, as the bridge names its clone.
      const workingCopy = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'radicled-parity-wc-'))
      );
      let rid;
      try {
        buildWorkingCopy(workingCopy);
        ({ rid } = await backend.embedded.importRepo(
          workingCopy,
          'mirrored',
          'Imported from github.com/Parity-Owner/Mirrored',
          'main'
        ));
      } finally {
        removeDir(workingCopy);
      }
      expect(manager.getCurrentStatus()).toEqual({ status: 'running', error: null });
      expect(fs.existsSync(mapPath)).toBe(false);

      await expect(check('https://github.com/parity-owner/mirrored')).resolves.toEqual({
        success: true,
        bridged: true,
        rid: rid.replace(/^rad:/, ''),
      });
      expect(JSON.parse(fs.readFileSync(mapPath, 'utf8'))).toEqual({
        'parity-owner/mirrored': rid.replace(/^rad:/, ''),
      });
    },
    TEST_MS
  );

  test(
    "the Nodes tab's alias: the node stopped, config.json rewritten under hold-lock, the node started again as the new alias",
    async () => {
      const configPath = path.join(home, 'config.json');
      const before = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      // The fixture's own alias, not the one main sends rad.start.
      expect(manager.activeRadicleIdentity().alias).toBe('FreedomContract');
      await expect(ipcMain.invoke('radicle:get-alias')).resolves.toBe('FreedomContract');
      const first = backend.manager.activeRadicleIdentity();

      await expect(ipcMain.invoke('radicle:set-alias', 'ParityRenamed')).resolves.toEqual({
        success: true,
        alias: 'ParityRenamed',
        restarted: true,
      });

      // Only the alias changed in the file.
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({
        ...before,
        node: { ...before.node, alias: 'ParityRenamed' },
      });
      await expect(ipcMain.invoke('radicle:get-alias')).resolves.toBe('ParityRenamed');
      // A new generation, with the same identity, named from the file.
      const second = manager.activeRadicleIdentity();
      expect(second).not.toBe(first);
      expect(second).toMatchObject({ did: first.did, nid: first.nid, alias: 'ParityRenamed' });
      expect(manager.getCurrentStatus()).toEqual({ status: 'running', error: null });
      // What a page reads of the running node.
      await expect(ask('radicle_getNodeStatus')).resolves.toMatchObject({
        result: { running: true, status: 'running', alias: 'ParityRenamed' },
      });
    },
    TEST_MS
  );
});

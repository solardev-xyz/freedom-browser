// Fixtures for the Radicle live E2E suite.
//
// Launches the app WITHOUT FREEDOM_TEST_MODE (real protocol handlers, the
// real freedom-cored and freedom-radicled) but with every data dir isolated.
// Radicle runs on freedom-radicled, its only backend (freedom-core design
// 0008); the node's key is the vault's, which the core seals to each process.
//
// Before launch the profile gets:
//  - a vault (test/legacy-identity's createVault, the file freedom-cored
//    reads), so the node's identity is the vault's and can write COBs: a
//    profile with no vault runs a throwaway key, which can't (`needs_vault`);
//  - an ISOLATED Radicle config.json (no preferred seeds, no peers, no
//    connects, no listen address), written before the service first runs:
//    the service keeps a home's existing config.json (libradicle writes its
//    public defaults only into a home with none), so nothing the suite
//    creates ever reaches the public network;
//  - a two-commit working copy for the fixture repo.
// Once the app is up, `radicleEnv` unlocks the vault, waits for the node to
// run on the vault's key, checks the config is still the isolated one, and
// puts the fixture repo and its issue into the home through main's own
// service paths: the import (radicle-manager's one-shot import process,
// reached through radicle-embedded's importRepo) and the COB write
// (radicle-embedded's createIssue, `rad.write`).
//
// Also serves the canopy production build (../canopy/dist) from a local
// static server — the dApp under test.

const { test: base, expect, _electron: electron } = require('@playwright/test');
const { execFileSync } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { freedomPath } = require('../test/helpers/freedom-path');
const { closeApp } = require('./close-app');
const { chromeWindow } = require('./chrome-window');

const repoRoot = path.resolve(__dirname, '..');
const platformDir = `${{ darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform] || process.platform}-${process.arch}`;
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

// The binaries main runs, as it finds them in a development build
// (src/main/radicle/radicled-binary.js, src/main/core/cored-binary.js).
const RADICLED_BINARY =
  process.env.FREEDOM_RADICLED_PATH ||
  path.join(repoRoot, 'freedom-radicled-bin', platformDir, exe('freedom-radicled'));
const HAS_RADICLED = fs.existsSync(RADICLED_BINARY);
const CORED_BINARY =
  process.env.FREEDOM_CORED_PATH ||
  path.join(repoRoot, 'freedom-cored-bin', platformDir, exe('freedom-cored'));
const HAS_CORED = fs.existsSync(CORED_BINARY);

const CANOPY_DIST = path.resolve(repoRoot, '..', 'canopy', 'dist');
const HAS_CANOPY_DIST = fs.existsSync(path.join(CANOPY_DIST, 'index.html'));

const VAULT_PASSWORD = 'Freedom-E2E-Radicle-2026!';
const NODE_ALIAS = 'radicle-e2e';
const NODE_RUNNING_MS = 90_000;

/** The isolated node config: no seeds, peers, connects or listen address. */
function isolatedConfig() {
  return {
    preferredSeeds: [],
    node: { alias: NODE_ALIAS, peers: { type: 'static' }, connect: [], listen: [] },
  };
}

/** Why `config` no longer isolates the node, or null. */
function isolationBreach(config) {
  const node = config?.node ?? {};
  if (!Array.isArray(config?.preferredSeeds) || config.preferredSeeds.length > 0) {
    return 'preferredSeeds is not empty';
  }
  if (node.peers?.type !== 'static') return 'node.peers is not static';
  if (!Array.isArray(node.connect) || node.connect.length > 0) return 'node.connect is not empty';
  if (Array.isArray(node.listen) && node.listen.length > 0) return 'node.listen is not empty';
  if (node.alias !== NODE_ALIAS) return `node.alias is ${JSON.stringify(node.alias)}`;
  return null;
}

/** A vault for the profile, as the other e2e fixtures seed one; resolves to
 * the Radicle DID the core derives from it. */
async function seedVault(identityDir) {
  const identity = require(path.join(repoRoot, 'test', 'legacy-identity'));
  const mnemonic = await identity.createVault(identityDir, VAULT_PASSWORD);
  const keys = identity.deriveAllKeys(mnemonic);
  fs.writeFileSync(
    path.join(identityDir, 'vault-meta.json'),
    JSON.stringify({
      addresses: { userWallet: keys.userWallet.address },
      activeWalletIndex: 0,
      derivedWallets: [{ index: 0, name: 'Main Wallet', address: keys.userWallet.address }],
    }),
    'utf-8'
  );
  return identity.didFromPublicKey(keys.radicleKey.publicKey);
}

/** The fixture repo's working copy: two commits on `main`. */
function buildWorkingCopy(workdir) {
  fs.mkdirSync(workdir, { recursive: true });
  fs.writeFileSync(path.join(workdir, 'README.md'), '# e2e-sample\n\nCanopy e2e fixture.\n');
  fs.writeFileSync(path.join(workdir, 'index.js'), "console.log('hello');\n");
  const git = (args) =>
    execFileSync('git', args, {
      cwd: workdir,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'e2e',
        GIT_AUTHOR_EMAIL: 'e2e@canopy.local',
        GIT_COMMITTER_NAME: 'e2e',
        GIT_COMMITTER_EMAIL: 'e2e@canopy.local',
      },
      encoding: 'utf8',
    });
  git(['init', '-q', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-q', '-m', 'initial commit']);
  const firstCommit = git(['rev-parse', 'HEAD']).trim();
  fs.appendFileSync(path.join(workdir, 'README.md'), '\nSecond revision.\n');
  fs.writeFileSync(path.join(workdir, 'new.txt'), 'added in the second commit\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'update fixture files']);
  const secondCommit = git(['rev-parse', 'HEAD']).trim();
  return { firstCommit, secondCommit };
}

/** Serve a directory over local http; resolves to the base URL. */
function serveStatic(dir) {
  const types = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
  };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
    if (!filePath.startsWith(dir) || !fs.existsSync(filePath)) {
      filePath = path.join(dir, 'index.html'); // SPA fallback
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(filePath)] ?? 'application/octet-stream',
    });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

// Main's Radicle state, read in its own modules.
const radicleState = (electronApp) =>
  electronApp.evaluate((_electron, root) => {
    const manager = process.mainModule.require(`${root}/src/main/radicle-manager`);
    const status = manager.getCurrentStatus();
    const identity = manager.activeRadicleIdentity();
    return {
      status: status?.status ?? null,
      error: status?.error ?? null,
      identity: identity
        ? { did: identity.did, alias: identity.alias, ephemeral: identity.ephemeral }
        : null,
    };
  }, repoRoot);

/** Waits until main's node runs a generation; resolves to its state. */
async function nodeRunning(electronApp, message) {
  let state = null;
  await expect
    .poll(
      async () => {
        state = await radicleState(electronApp);
        return state.status === 'running' && state.identity !== null;
      },
      { message, timeout: NODE_RUNNING_MS, intervals: [500, 1_000, 2_000] }
    )
    .toBe(true);
  return state;
}

// ---- the window's approvals panel (freedom-core design 0011, APS-2) ----

const APPROVALS_PAGE = /\/renderer\/approvals\/approvals\.html$/;
// Main refuses a decision sooner than 500 ms after the panel reported its
// prompt on screen; the panel's own delay ends just before main's does.
const PAST_MAIN_DELAY_MS = 300;

/** The first window's approvals document, as a Playwright page. */
async function approvalsPanel(electronApp) {
  let found = null;
  await expect
    .poll(() => {
      found = electronApp.windows().find((page) => APPROVALS_PAGE.test(page.url())) || null;
      return Boolean(found);
    })
    .toBe(true);
  return found;
}

/**
 * The prompt main shows the window's approvals panel now (its heading),
 * approved there as a user does, once its input delay has passed: what the
 * chrome's own consent modal took before the approvals document. A press
 * main still counts as too soon is made again.
 */
async function approveInPanel(electronApp, heading, { timeout = 10_000 } = {}) {
  const panel = await approvalsPanel(electronApp);
  const prompt = panel.locator('#panel:not([hidden])');
  await expect(prompt.locator('#heading')).toContainText(heading, { timeout });
  const shown = await prompt.locator('#heading').textContent();
  await expect(async () => {
    const still =
      (await prompt.count()) > 0 && (await prompt.locator('#heading').textContent()) === shown;
    if (!still) return;
    await expect(panel.locator('#panel:not([hidden]):not(.arming) #approve')).toBeEnabled({
      timeout: 5_000,
    });
    await panel.waitForTimeout(PAST_MAIN_DELAY_MS);
    await panel.click('#approve');
    // Decided: the panel closes, or shows main's next prompt.
    await expect
      .poll(
        async () =>
          (await prompt.count()) === 0 ||
          (await prompt.locator('#heading').textContent()) !== shown,
        {
          timeout: 2_000,
        }
      )
      .toBe(true);
  }).toPass({ timeout: 30_000 });
}

const test = base.extend({
  // The profile before launch: data dirs, the vault, the isolated Radicle
  // config and the fixture repo's working copy.
  // eslint-disable-next-line no-empty-pattern
  radicleProfile: async ({}, use) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-rad-e2e-'));
    const dirs = {
      FREEDOM_TEST_USER_DATA: path.join(tmpRoot, 'userData'),
      FREEDOM_RADICLE_DATA: path.join(tmpRoot, 'radicle'),
      FREEDOM_IDENTITY_DATA: path.join(tmpRoot, 'identity'),
      FREEDOM_ANT_DATA: path.join(tmpRoot, 'ant-data'),
      FREEDOM_IPFS_DATA: path.join(tmpRoot, 'ipfs-data'),
    };
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

    const radicleDid = await seedVault(dirs.FREEDOM_IDENTITY_DATA);
    const configPath = path.join(dirs.FREEDOM_RADICLE_DATA, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(isolatedConfig(), null, 2));
    const workdir = path.join(tmpRoot, 'fixture-repo');
    const commits = buildWorkingCopy(workdir);

    // Radicle auto-starts; Swarm and IPFS stay off, so the run needs no
    // network.
    fs.writeFileSync(
      freedomPath(dirs.FREEDOM_TEST_USER_DATA, 'settings.json'),
      JSON.stringify({
        startRadicleAtLaunch: true,
        startAntAtLaunch: false,
        startIpfsAtLaunch: false,
      })
    );

    await use({ tmpRoot, dirs, configPath, workdir, radicleDid, ...commits });

    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // best-effort
    }
  },

  electronApp: async ({ radicleProfile }, use) => {
    const app = await electron.launch({
      args: ['.'],
      cwd: repoRoot,
      env: {
        ...process.env,
        ...radicleProfile.dirs,
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
        LANG: 'en_US.UTF-8',
      },
      timeout: 60_000,
    });

    await use(app);

    // Real nodes stop on quit; same deadline as live-fixtures.js.
    await closeApp(app, { timeout: 100_000 });
  },

  window: async ({ electronApp }, use) => {
    const win = await chromeWindow(electronApp);
    await win.waitForLoadState('domcontentloaded');
    await win.waitForSelector('[data-test="address-input"]', { state: 'visible' });
    await use(win);
  },

  // The running node on the vault's key, the fixture repo and its issue in
  // its home, and canopy served.
  radicleEnv: async ({ radicleProfile, electronApp, window: win }, use) => {
    const { configPath, workdir, radicleDid } = radicleProfile;

    // The node's start waits for the vault's unlock: the core seals its key
    // to the process only then.
    const unlocked = await win.evaluate(
      (password) => window.identity.unlock(password),
      VAULT_PASSWORD
    );
    if (!unlocked?.success) throw new Error(`The vault did not unlock: ${unlocked?.error}`);

    const started = await nodeRunning(electronApp, 'radicle node should run on the vault profile');
    if (started.identity.ephemeral !== false || started.identity.did !== radicleDid) {
      throw new Error(
        `The node does not run on the vault's key: ${JSON.stringify(started.identity)}`
      );
    }
    // The service kept the config written before its first run; anything
    // else would let the fixture repo reach public seeds.
    const breach = isolationBreach(JSON.parse(fs.readFileSync(configPath, 'utf8')));
    if (breach) {
      throw new Error(`The Radicle config is no longer isolated (${breach}); not importing`);
    }

    // Main's import on the service: the node stops, the one-shot import
    // process imports the working copy under the vault's key, and the node
    // starts again. Then the fixture issue, a COB write on the running node.
    const fixture = await electronApp.evaluate(
      async (_electron, args) => {
        const embedded = process.mainModule.require(`${args.root}/src/main/radicle-embedded`);
        const { rid } = await embedded.importRepo(
          args.workdir,
          'e2e-sample',
          'Canopy e2e fixture repo',
          'main'
        );
        return { rid };
      },
      { root: repoRoot, workdir }
    );
    await nodeRunning(electronApp, 'radicle node should run again after the import');
    await electronApp.evaluate(
      (_electron, args) =>
        process.mainModule
          .require(`${args.root}/src/main/radicle-embedded`)
          .createIssue(args.rid, 'Fixture issue', 'Opened by the e2e fixture.', []),
      { root: repoRoot, rid: fixture.rid }
    );

    const canopy = await serveStatic(CANOPY_DIST);

    await use({
      ...radicleProfile,
      rid: fixture.rid,
      alias: NODE_ALIAS,
      canopyUrl: canopy.url,
    });

    canopy.server.close();
  },
});

module.exports = {
  test,
  expect,
  approveInPanel,
  approvalsPanel,
  radicleState,
  isolationBreach,
  HAS_RADICLED,
  HAS_CORED,
  HAS_CANOPY_DIST,
  RADICLED_BINARY,
  CORED_BINARY,
  CANOPY_DIST,
};

/**
 * The last three features only the add-on served, on freedom-radicled
 * (freedom-core design 0008, "Identity changes", "JSON results" and the
 * parity table):
 *
 * - **the node alias** (the sidebar's Nodes tab, `radicle:set-alias`): the
 *   node's process exits, `node.alias` is rewritten in the home's
 *   config.json under the home's gate alone, and the node started again
 *   names itself from the file, as the service does: `rad.start`'s alias
 *   names only a home that has none;
 * - **`window.radicle.listSeededRepos()`**: the collected
 *   `list_seeded_repos`, the add-on's own text, answered to the page in the
 *   add-on's shape, behind the connection grant as before;
 * - **the GitHub bridge's "already bridged" lookup by description**: the
 *   collected `list_repos`, matched in its scope; a listing that can't be
 *   read is a failure, not "not bridged".
 *
 * Main's own modules run here, under FREEDOM_RADICLE_BACKEND=service:
 * radicle-manager.js with a real RadicledNode on an in-process fake service
 * (fake-radicled.js), radicle-embedded.js and its service backend, the
 * provider's IPC and executeRadicleForPage with the real Radicle permission
 * store, and github-bridge.js's IPC. Only the core is faked (its vault,
 * unlocked, and the seal it answers each start with), and the home's gate,
 * which records whether any process of the service was alive when it was
 * taken: radicled-parity.integration.test.js runs all three on the real
 * binary, its gate the real hold-lock.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { useSimulatedGrantCore } = require('../../../test/helpers/simulated-grant-core');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');
const { fakeRadicled } = require('../../../test/helpers/fake-radicled');

const DID = 'did:key:z6MkderivedFromTheVaultMnemonic00000000000000';
const NID = 'z6MkderivedFromTheVaultMnemonic00000000000000';
const ORIGIN = `bzz://${'a'.repeat(64)}`;
const STRANGER = `bzz://${'b'.repeat(64)}`;
const SEALED = Object.freeze({
  enc: Buffer.alloc(32, 0xa5).toString('base64'),
  ciphertext: Buffer.alloc(48, 0x5a).toString('base64'),
});
/** The add-on's own `listSeededRepos` text, as the contract's vectors
 * recorded it from v0.8.0: the service's `list_seeded_repos` passes it
 * through. */
const ADDON_SEEDED = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../test/fixtures/radicle-contract/vectors.json'), 'utf8')
).reads.list_seeded_repos.body;
const MIB = 1024 * 1024;

/** The core's vault, unlocked, as the node uses it (core/vault-backend.js). */
function fakeVaultBackend() {
  return {
    status: jest.fn(async () => ({ exists: true, unlocked: true, epoch: null, fingerprint: null })),
    addresses: jest.fn(async () => ({
      user_wallets: [],
      bee_wallet: '0xbee',
      publishers: [],
      radicle: { public_key: '00', did: DID, node_id: NID },
    })),
    sealRadicleKey: jest.fn(async () => ({ ...SEALED })),
    writeNodeIdentity: jest.fn(async () => ({ status: 'installed' })),
    onVaultEvent: jest.fn(() => () => {}),
  };
}

let root;
let home;
let saved;
let service;
let manager;
let provider;
let embedded;
let ipcMain;
/** The home's gate: each take, with the service's processes alive then,
 * and whether a take still holds it when its write runs. */
let gate;
/** What the fake service lists: `rad.read`'s `list_seeded_repos` and
 * `list_repos` texts, or a function answering the read itself. */
let listings;

const configPath = () => path.join(home, 'config.json');
const configAlias = () => {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'))?.node?.alias || null;
  } catch {
    return null;
  }
};
/** The listings' `rad.read` requests every process received: the
 * manager's own `node_info`, read as the node comes up, aside. */
const reads = () =>
  service.children
    .flatMap((child) => child.sent('rad.read'))
    .map((message) => message.params)
    .filter((params) => params.op !== 'node_info');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'radicle-service-parity-'));
  home = path.join(root, 'R');
  fs.mkdirSync(home, { recursive: true });
  saved = {
    backend: process.env.FREEDOM_RADICLE_BACKEND,
    data: process.env.FREEDOM_RADICLE_DATA,
    identity: process.env.FREEDOM_IDENTITY_DATA,
    addon: process.env.FREEDOM_RADICLE_ADDON,
  };
  process.env.FREEDOM_RADICLE_BACKEND = 'service';
  process.env.FREEDOM_RADICLE_DATA = home;
  process.env.FREEDOM_IDENTITY_DATA = path.join(root, 'identity');
  // An add-on that must never load.
  process.env.FREEDOM_RADICLE_ADDON = path.join(root, 'no-such', 'libradicle.node');
  listings = { list_seeded_repos: '[]', list_repos: '[]' };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await load();
});

afterEach(async () => {
  await manager?.stopRadicle();
  manager = null;
  jest.restoreAllMocks();
  for (const [key, name] of [
    ['backend', 'FREEDOM_RADICLE_BACKEND'],
    ['data', 'FREEDOM_RADICLE_DATA'],
    ['identity', 'FREEDOM_IDENTITY_DATA'],
    ['addon', 'FREEDOM_RADICLE_ADDON'],
  ]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** Main's modules over the fake core, the fake service and the fake gate. */
function load() {
  const vault = fakeVaultBackend();
  gate = { takes: [], held: true };
  service = fakeRadicled({
    identity: (message, child) =>
      child.result(message.id, { did: DID, nid: NID, ephemeral: false }),
    // As the service: the alias it is sent names only a home that has none.
    start: (message, child) =>
      child.result(message.id, {
        did: DID,
        nid: NID,
        alias: configAlias() ?? message.params?.alias ?? null,
      }),
    read: (message, child) => {
      const listing = listings[message.params.op];
      if (typeof listing === 'function') return listing(message, child);
      if (typeof listing !== 'string') return child.error(message.id, 'not_found', 'not found');
      child.readReply(message.id, listing);
    },
  });
  const nodePath = require.resolve('./radicled-node');
  const gatePath = require.resolve('./radicled-gate');
  const userData = path.join(root, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  const loaded = loadMainModule(require.resolve('../radicle-manager'), {
    userDataDir: userData,
    extraMocks: {
      [require.resolve('../logger')]: () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
      [require.resolve('../core/vault-backend')]: () => ({ vaultBackend: vault }),
      [require.resolve('../service-grant')]: () => ({ radicleGrantRefusal: () => null }),
      [gatePath]: () => ({
        ...jest.requireActual(gatePath),
        withRadicleGate: jest.fn(async (dir, fn) => {
          gate.takes.push({ dir, alive: service.children.filter((c) => !c.exited).length });
          return fn({ gated: true, held: () => gate.held });
        }),
      }),
      [nodePath]: () => {
        const actual = jest.requireActual(nodePath);
        class TestRadicledNode extends actual.RadicledNode {
          static isAvailable() {
            return true;
          }
          constructor(options) {
            super({
              ...options,
              command: 'freedom-radicled',
              spawn: service.spawn,
              removeStaleSocket: async () => false,
              guard: { blockReason: () => null, block: () => {}, unblock: () => {} },
            });
          }
        }
        return { ...actual, RadicledNode: TestRadicledNode };
      },
    },
  });
  ipcMain = loaded.ipcMain;
  require('../core/node-identity-guard').setStartupRecovery(null);
  manager = require('../radicle-manager');
  provider = require('./radicle-provider-ipc');
  embedded = require('../radicle-embedded');
  provider.registerRadicleProviderIpc();
  require('../github-bridge').registerGithubBridgeIpc();
  // ORIGIN is connected, without the signing grant, in the identity core's
  // store (design 0012, APB-3); STRANGER isn't.
  return useSimulatedGrantCore({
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
}

async function startNode() {
  await expect(manager.startRadicle()).resolves.toEqual({ status: 'running', error: null });
}

describe("the node alias, from the sidebar's Nodes tab", () => {
  test("the process exits before the gate is taken, config.json is rewritten under it, and the node started again names itself from the file", async () => {
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ preferredSeeds: [], node: { alias: 'before', connect: [] } })
    );
    await startNode();
    expect(manager.activeRadicleIdentity().alias).toBe('before');
    await expect(ipcMain.invoke('radicle:get-alias')).resolves.toBe('before');
    const first = service.children.at(-1);

    await expect(ipcMain.invoke('radicle:set-alias', 'renamed')).resolves.toEqual({
      success: true,
      alias: 'renamed',
      restarted: true,
    });

    // One take, on the home, with no process of the service alive.
    expect(gate.takes).toEqual([{ dir: home, alive: 0 }]);
    expect(first.exited).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath(), 'utf8'))).toEqual({
      preferredSeeds: [],
      node: { alias: 'renamed', connect: [] },
    });
    // A new process, which named itself from the file: rad.start was sent
    // the default alias both times.
    expect(service.children).toHaveLength(2);
    expect(service.children.map((child) => child.sent('rad.start')[0].params.alias)).toEqual([
      'FreedomBrowser',
      'FreedomBrowser',
    ]);
    expect(manager.getCurrentStatus()).toEqual({ status: 'running', error: null });
    expect(manager.activeRadicleIdentity().alias).toBe('renamed');
    await expect(ipcMain.invoke('radicle:get-alias')).resolves.toBe('renamed');
  });

  test('a gate lost before the write: nothing is written, and the node runs again as it was', async () => {
    await startNode();
    gate.held = false;

    await expect(ipcMain.invoke('radicle:set-alias', 'renamed')).resolves.toEqual({
      success: false,
      error: {
        code: 'ALIAS_WRITE_FAILED',
        message: "The Radicle home's lock was lost; the alias was not written",
      },
    });
    expect(fs.existsSync(configPath())).toBe(false);
    expect(service.children).toHaveLength(2);
    expect(manager.getCurrentStatus()).toEqual({ status: 'running', error: null });
    expect(manager.activeRadicleIdentity().alias).toBe('FreedomBrowser');
  });

  test('a stopped node: the alias is written, and nothing is spawned', async () => {
    await expect(ipcMain.invoke('radicle:set-alias', 'renamed')).resolves.toEqual({
      success: true,
      alias: 'renamed',
      restarted: false,
    });
    expect(configAlias()).toBe('renamed');
    expect(service.children).toHaveLength(0);
  });
});

describe('window.radicle.listSeededRepos()', () => {
  const ask = (method, origin = ORIGIN) => provider.executeRadicleForPage(method, {}, origin);

  test("the service's list_seeded_repos, answered in the add-on's shape, with nothing left held", async () => {
    listings.list_seeded_repos = ADDON_SEEDED;
    await startNode();

    await expect(ask('radicle_listSeededRepos')).resolves.toEqual({
      result: JSON.parse(ADDON_SEEDED),
    });
    expect(reads()).toEqual([{ op: 'list_seeded_repos', args: {} }]);
    expect(embedded.collectionBudget()).toEqual({ held: 0, limit: 16 * MIB });
  });

  test('a read that fails: the fixed text, never the read\'s own', async () => {
    listings.list_seeded_repos = (message, child) =>
      child.error(message.id, 'failed', "failed to open '/home/alice/.radicle/storage': denied");
    await startNode();

    await expect(ask('radicle_listSeededRepos')).resolves.toEqual({
      error: { code: -32603, message: 'the read failed' },
    });
  });

  test('a site without the connection grant, and a stopped node, are refused as before, with nothing read', async () => {
    listings.list_seeded_repos = ADDON_SEEDED;
    await startNode();
    await expect(ask('radicle_listSeededRepos', STRANGER)).resolves.toEqual({
      error: { code: 4100, message: 'Origin not connected', data: { reason: 'not_connected' } },
    });
    await manager.stopRadicle();
    await expect(ask('radicle_listSeededRepos')).resolves.toEqual({
      error: { code: 4900, message: 'Radicle node is not running', data: { reason: 'node-stopped' } },
    });
    expect(reads()).toEqual([]);
  });
});

describe("the GitHub bridge's lookup by description", () => {
  const check = (url) => ipcMain.invoke('github-bridge:check-existing', url);
  const bridgeMap = () =>
    JSON.parse(fs.readFileSync(path.join(home, 'github-bridge-map.json'), 'utf8'));

  test("a repository whose map entry is missing is found in the service's list_repos, and remembered", async () => {
    listings.list_repos = JSON.stringify([
      { rid: 'rad:z4X9D2DK7ALpWF63qrnd1Nzh59WQE', name: 'other', description: 'Mine' },
      {
        rid: 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5',
        name: 'mirror',
        description: 'Imported from github.com/Owner/Mirror',
      },
    ]);
    await startNode();

    await expect(check('https://github.com/owner/mirror')).resolves.toEqual({
      success: true,
      bridged: true,
      rid: 'z3gqcJUoA1n9HaHKufZs5FCSGazv5',
    });
    expect(reads()).toEqual([{ op: 'list_repos', args: {} }]);
    expect(bridgeMap()).toEqual({ 'owner/mirror': 'z3gqcJUoA1n9HaHKufZs5FCSGazv5' });
    expect(embedded.collectionBudget().held).toBe(0);
    await expect(check('https://github.com/owner/absent')).resolves.toEqual({
      success: true,
      bridged: false,
    });
  });

  test('a listing that fails to read, or a stopped node, fails visibly instead of reading as not bridged', async () => {
    listings.list_repos = (message, child) =>
      child.error(message.id, 'failed', "failed to open '/home/alice/.radicle/storage': denied");
    const failed = {
      success: false,
      error: {
        code: 'BRIDGE_CHECK_FAILED',
        message: 'Could not read the Radicle repositories to check for an existing bridge',
      },
    };
    await startNode();
    await expect(check('https://github.com/owner/mirror')).resolves.toEqual(failed);
    await manager.stopRadicle();
    await expect(check('https://github.com/owner/mirror')).resolves.toEqual(failed);
    expect(fs.existsSync(path.join(home, 'github-bridge-map.json'))).toBe(false);
  });
});

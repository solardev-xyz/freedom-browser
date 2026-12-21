/**
 * vault-meta.json through the real freedom-cored (freedom-core design 0013,
 * PRF-6(a)): the core is the file's only writer, and this build's hello
 * names `vault_meta` in `store_moved`.
 *
 * - (T1) identity-manager.js's store-touching cases against the pinned core:
 *   a create and an import write the metadata with the vault, an unlock adds
 *   missing addresses, the list's default is written once, and every
 *   account change goes through `accounts.*`, the reference's refusals
 *   with their codes. A Safe's removal clears its pending SafeTx in the
 *   core too (`safe_pending` named, PRF-6(d)), and main only drops its copy.
 * - (T2) main writes none of the store's files (`vault-meta.json`,
 *   `vault-meta-journal.json`, the staged `*.freedom-new`), nor
 *   `safe-pending.json`: a spy on `fs`.
 * - (T3) the reference identity-manager.js (test/helpers/reference-vault-meta.js,
 *   9d4ea6251), with a client sending the hello of a build before PRF-6
 *   (no `store_moved`, no `requires`), on the pinned core: every account
 *   write answers `not_moved` (`vault_meta`), no core request changes the
 *   file, and the reads reflect the reference's own writes.
 * - (T4) this step's identity-manager.js on the previous core release
 *   (0.22.0), which echoes no store: a create, an import and every account
 *   operation fail `requirement_unmet` in main, and an unlock of a vault the
 *   reference made works and writes no metadata.
 * - Rollback: the reference reads the file the core wrote and sees the
 *   state the core answers.
 *
 * Skipped without the binaries; FREEDOM_CORED_STORES_TEST=1 requires both
 * (npm run core:download, npm run core:download:previous). The Quick Setup
 * case runs on macOS under the job's temporary keychain (FREEDOM_TEST_KEYCHAIN).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('../../test/helpers/main-process-test-utils');
const {
  coredBinaries,
  startCore,
  watchWrites,
  SET_A_WRITES,
} = require('../../test/helpers/store-handover');
const { referenceMeta } = require('../../test/helpers/simulated-store-core');

const { current, previous } = coredBinaries();
const describeIfCurrent = current && fs.existsSync(current) ? describe : describe.skip;
const describeIfPrevious =
  current && previous && fs.existsSync(previous) ? describe : describe.skip;
const keychain = process.platform === 'darwin' ? process.env.FREEDOM_TEST_KEYCHAIN : null;
if (current && process.env.FREEDOM_KEYSTORE_REQUIRE_KEYCHAIN === '1' && !keychain) {
  throw new Error('FREEDOM_KEYSTORE_REQUIRE_KEYCHAIN=1 needs FREEDOM_TEST_KEYCHAIN');
}
const describeIfKeychain = current && fs.existsSync(current) && keychain ? describe : describe.skip;
// Each describe starts and stops a real core on real timers; on a loaded
// Windows runner that took past Jest's default 5 s (2026-12-12, 2026-12-17).
jest.setTimeout(60_000);

// What an older build, or the test, writes: the spy on main's `fs` doesn't
// see it (writeFileSync opens through the exported openSync, which it spies).
const openAsOlderBuild = fs.openSync;
function writeAsOlderBuild(file, text) {
  const fd = openAsOlderBuild(file, 'w', 0o600);
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

// The store's files (design 0013, "The vault and its metadata, one write"),
// and safe-pending.json (PRF-6(d)), which a Safe's removal clears.
const STORE_FILES = /vault-meta\.json|vault-meta-journal\.json|\.freedom-new|safe-pending\.json/;
const PASSWORD = 'vault-meta-pass-1';
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const LEDGER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const LEDGER_PATH = "44'/60'/0'/0/0";
const OLD_LEDGER = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PHONE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SAFE = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
const SITE = 'https://app.example';
const HW = 1000000;
// The chrome window whose connect answer adds a phone account.
const WINDOW = 1;
const shell = { caller: 'shell' };

const errorOf = (promise) =>
  promise.then(
    (result) => ({ result }),
    (err) => ({ code: err.code, data: err.data, message: err.message, references: err.references })
  );

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(condition()).toBe(true);
}

/**
 * A profile root for one describe: the core's identity directory is
 * `<root>/identity`, which FREEDOM_IDENTITY_DATA names for main.
 */
function profile(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const identity = path.join(root, 'identity');
  const metaFile = path.join(identity, 'vault-meta.json');
  return {
    root,
    identity,
    metaFile,
    readMeta: () => JSON.parse(fs.readFileSync(metaFile, 'utf8')),
    text: () => (fs.existsSync(metaFile) ? fs.readFileSync(metaFile, 'utf8') : null),
    seed: (meta) => writeAsOlderBuild(metaFile, JSON.stringify(meta, null, 2)),
  };
}

/**
 * Main's modules on `core`: identity-manager.js (`mod`) and `ipcMain`, with
 * the phone proof answering as the phone holds the address, the phone's
 * connect answer in window `WINDOW` naming any address (the bridge's own
 * answer is identity-manager.test.js's and phone-panel-jobs.test.js's), and
 * main's feed store answering `swarm.references`.
 */
function loadMain(core, root, swarm) {
  const loaded = loadMainModule(require.resolve('./identity-manager'), {
    userDataDir: root,
    extraMocks: {
      [require.resolve('./core/core-process')]: () => ({ getCoreClient: () => core }),
      [require.resolve('./wallet/remote/account-proof')]: () => ({
        proveRemoteAccount: async () => true,
      }),
      [require.resolve('./wallet/remote/bridge')]: () => ({
        addFromConnectAnswer: async (windowId, address, add) => {
          if (windowId !== WINDOW) {
            const { REMOTE_ERROR_CODES, createRemoteError } = require('./wallet/remote/errors');
            throw createRemoteError(REMOTE_ERROR_CODES.ADDRESS_UNPROVEN);
          }
          return add(require('ethers').getAddress(address));
        },
      }),
      // The feed store is the core's (every hello names swarm_stores): its
      // shell op answers.
      [require.resolve('./swarm/feed-store')]: () => ({
        coreOps: {
          getEthereumWalletIdentityReferences: async (index) => swarm.references(index),
        },
      }),
    },
  });
  return loaded;
}

/**
 * A Ledger record written by the core itself (`accounts.add_ledger`, as
 * `ledger.add` writes one once the user confirmed the device's address;
 * design 0016): a fixture's request, not main's (main sends `ledger.add`
 * only, wallet/ledger/core-accounts.js).
 */
async function coreAddsLedger(client, name, address, path) {
  const { requiresStore } = require('./core/core-client');
  const params = { address, path, ...(name === undefined ? {} : { name }) };
  const reply = await client.request(
    'accounts.add_ledger',
    params,
    { caller: 'shell' },
    { requires: requiresStore('vault_meta') }
  );
  return reply.wallet;
}

/**
 * A Safe record written by the core itself (`accounts.add_safe`, as
 * `safe.create` writes one; design 0016): a fixture's request, not main's
 * (main sends `safe.create` only, wallet/safe/core-accounts.js); and the
 * verified mark `safe.deployed` writes (`accounts.mark_safe_deployed`).
 */
async function coreAddsSafe(client, { name, address, owners, threshold, saltNonce }) {
  const { requiresStore } = require('./core/core-client');
  const params = { address, owners, threshold, salt_nonce: saltNonce, ...(name ? { name } : {}) };
  try {
    const reply = await client.request(
      'accounts.add_safe',
      params,
      { caller: 'shell' },
      { requires: requiresStore('vault_meta') }
    );
    return reply.wallet;
  } catch (err) {
    // A refusal's `data.code` is its code, as main's `accounts.*` read them.
    if (typeof err?.data?.code === 'string') throw Object.assign(new Error(err.message), { code: err.data.code });
    throw err;
  }
}

async function coreMarksSafeDeployed(client, index, chainId) {
  const { requiresStore } = require('./core/core-client');
  await client.request(
    'accounts.mark_safe_deployed',
    { index, chain_id: chainId },
    { caller: 'shell' },
    { requires: requiresStore('vault_meta') }
  );
}

/**
 * Records every request main sends `core`: `{ method, params, context,
 * options }`, those sent to a named process (`requestTo`, as the pending
 * Safe store sends its own) included.
 */
function recordCalls(core) {
  const calls = [];
  const request = core.request.bind(core);
  core.request = (method, params, context, options) => {
    calls.push({ method, params, context, options });
    return request(method, params, context, options);
  };
  const requestTo = core.requestTo.bind(core);
  core.requestTo = (gen, method, params, context, options) => {
    calls.push({ method, params, context, options });
    return requestTo(gen, method, params, context, options);
  };
  return calls;
}

describeIfCurrent('vault-meta.json through the pinned freedom-cored (T1, T2, rollback)', () => {
  let p;
  const swarm = { references: () => [] };
  let core;
  let client;
  let calls;
  let mod;
  let ipcMain;
  let vaultBackend;
  let permissions;
  let watch;
  const envBefore = process.env.FREEDOM_IDENTITY_DATA;

  const addressOf = async (index) =>
    (await vaultBackend.addresses({ accounts: [index] })).user_wallets[0].address;

  beforeAll(async () => {
    p = profile('vault-meta-core-');
    process.env.FREEDOM_IDENTITY_DATA = p.identity;
    // A dApp grant for account 1, which a test removes.
    writeAsOlderBuild(
      path.join(p.root, 'dapp-permissions.json'),
      JSON.stringify(
        {
          [SITE]: {
            origin: SITE,
            connectedAt: 1700000000000,
            lastUsed: 1700000000000,
            walletIndex: 1,
            chainId: 1,
            autoApprove: { signing: false, transactions: [] },
          },
        },
        null,
        2
      )
    );
    core = await startCore({
      binary: current,
      root: p.root,
      beforeStart: (started) => {
        client = started;
        calls = recordCalls(client);
        ({ mod, ipcMain } = loadMain(client, p.root, swarm));
        ({ vaultBackend } = require('./core/vault-backend'));
        // Main's dApp copy follows the core (core-process.js attaches it).
        permissions = require('./wallet/dapp-permissions');
        permissions.attachCore(client);
      },
    });
    await permissions.whenLoaded();
    mod.registerIdentityIpc();
  });

  afterAll(async () => {
    await core?.stop();
    if (p) fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    if (envBefore === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
    else process.env.FREEDOM_IDENTITY_DATA = envBefore;
  });

  beforeEach(() => {
    calls.length = 0;
    watch = watchWrites(STORE_FILES);
  });

  afterEach(() => {
    // (T2) Main writes none of the store's files: the core is their only writer.
    try {
      expect(watch.offending()).toEqual([]);
    } finally {
      watch.restore();
    }
  });

  test("the build's hello names vault_meta (and safe_pending), and the core echoes them", () => {
    // The build's stores, vault-meta.json's and safe-pending.json's among them, all echoed.
    const { STORE_MOVED } = require('./core/core-client');
    expect(STORE_MOVED).toEqual(expect.arrayContaining(['vault_meta', 'safe_pending']));
    expect(core.service.helloParams(core).store_moved).toEqual([...STORE_MOVED]);
    expect(core.hello.store_moved).toEqual([...STORE_MOVED]);
  });

  test('a create (userKnowsPassword false, then true) and an import write the metadata with the vault', async () => {
    expect(fs.existsSync(p.metaFile)).toBe(false);
    await mod.createNewVault(PASSWORD, 128, false);
    const first = p.readMeta();
    expect(first).toEqual({
      userKnowsPassword: false,
      createdAt: expect.any(String),
      addresses: {
        userWallet: await addressOf(0),
        beeWallet: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
      },
    });
    expect(p.text()).toBe(JSON.stringify(first, null, 2));
    // The create and its metadata went as one request, under `requires`.
    const create = calls.find((call) => call.method === 'vault.create');
    expect(create.params.user_knows_password).toBe(false);
    expect(create.options.requires(core.hello)).toBe(true);

    // vault.delete leaves the metadata; the next create replaces it.
    await mod.deleteVaultData(PASSWORD);
    expect(p.readMeta()).toEqual(first);
    await mod.createNewVault(PASSWORD, 128);
    expect(p.readMeta()).toMatchObject({ userKnowsPassword: true });

    await mod.deleteVaultData(PASSWORD);
    await mod.importExistingMnemonic(PASSWORD, ABANDON, false);
    const imported = p.readMeta();
    expect(imported).toMatchObject({
      userKnowsPassword: false,
      addresses: { userWallet: await addressOf(0) },
    });
    expect(
      calls
        .filter((call) => call.method === 'vault.import')
        .map((call) => call.params.user_knows_password)
    ).toEqual([false]);
    // The journal finished: nothing staged is left.
    expect(fs.readdirSync(p.identity).filter((name) => /journal|freedom-new/.test(name))).toEqual(
      []
    );
  }, 180_000);

  test('an unlock adds the addresses an older file lacks', async () => {
    const { addresses, ...older } = p.readMeta();
    p.seed(older);
    await mod.lockVault();
    await mod.unlockVault(PASSWORD);
    expect(p.readMeta()).toEqual({ ...older, addresses });
  }, 60_000);

  test("the list's first-list default is written once, by the core", async () => {
    expect(p.readMeta()).not.toHaveProperty('derivedWallets');
    const main = { index: 0, name: 'Main Wallet', address: await addressOf(0), type: 'mnemonic' };
    await expect(mod.getDerivedWallets()).resolves.toEqual([main]);
    expect(p.readMeta()).toMatchObject({
      activeWalletIndex: 0,
      derivedWallets: [{ index: 0, name: 'Main Wallet' }],
    });
    const once = p.text();
    const { mtimeMs } = fs.statSync(p.metaFile);
    await expect(mod.getDerivedWallets()).resolves.toEqual([main]);
    expect(p.text()).toBe(once);
    expect(fs.statSync(p.metaFile).mtimeMs).toBe(mtimeMs);
  });

  test("add_mnemonic: refused while locked with the reference's message; unlocked, the core's index and address", async () => {
    await mod.lockVault();
    await expect(mod.createDerivedWallet('Spare')).rejects.toThrow(
      'Vault must be unlocked to create a new wallet'
    );
    await mod.unlockVault(PASSWORD);
    await expect(mod.createDerivedWallet('Spare')).resolves.toEqual({
      index: 1,
      name: 'Spare',
      address: await addressOf(1),
    });
    expect(p.readMeta().derivedWallets.at(-1)).toEqual({
      index: 1,
      name: 'Spare',
      address: await addressOf(1),
    });
  }, 60_000);

  test('a Ledger the core wrote is matched; a phone from its connect answer is unchecked, and no Safe owner, until checked; a matched record stays matched', async () => {
    // Main adds no Ledger record itself (LDG-3's PR 14): the core writes it
    // in `ledger.add`, through `accounts.add_ledger`'s store write.
    expect(mod.addLedgerWallet).toBeUndefined();
    await expect(coreAddsLedger(client, undefined, LEDGER, LEDGER_PATH)).resolves.toEqual({
      index: HW,
      name: 'Ledger 1',
      address: LEDGER,
      type: 'ledger',
      path: LEDGER_PATH,
      addressCheck: 'matched',
    });
    // One scan (freedom-core design 0012): the core writes the phone record
    // with no addressCheck, which reads unchecked.
    await expect(mod.addRemoteWallet('', PHONE, WINDOW)).resolves.toEqual({
      index: HW + 1,
      name: 'Phone 1',
      address: PHONE,
      type: 'remote',
    });
    expect(p.readMeta().derivedWallets.find((w) => w.index === HW + 1)).not.toHaveProperty('addressCheck');
    expect(mod.getWalletRecord(HW + 1)).toMatchObject({ addressCheck: 'unchecked' });
    expect(p.readMeta().nextHardwareWalletIndex).toBe(HW + 2);
    // Not yet a Safe owner: the core refuses it, and writes nothing.
    const before = p.text();
    const owner = await errorOf(
      coreAddsSafe(client, { address: SAFE, owners: [0, HW + 1], threshold: 1, saltNonce: '20260710' })
    );
    expect(owner.code).toBe('REMOTE_ACCOUNT_UNCHECKED');
    expect(owner.message).toMatch(/^"Phone 1" can't own a Safe until it has been checked on your phone/);
    expect(p.text()).toBe(before);
    await expect(mod.recordLedgerAddressCheck(HW, false)).resolves.toBe('matched');
    // Check on Phone matches it, and a matched record stays matched (the
    // next test's Safe takes it as an owner).
    await expect(mod.checkRemoteWallet(HW + 1)).resolves.toMatchObject({ addressCheck: 'matched' });
    await expect(mod.recordRemoteAddressCheck(HW + 1, false)).resolves.toBe('matched');
    await expect(mod.recordLedgerAddressCheck(HW + 1, true)).resolves.toBeNull();
    // A duplicate is refused by the core.
    await expect(coreAddsLedger(client, undefined, LEDGER, LEDGER_PATH)).rejects.toThrow(
      'This account is already in your wallet list as "Ledger 1"'
    );
    await expect(require('./wallet/account-resolve').resolveAddress(PHONE.toLowerCase())).resolves.toMatchObject({ index: HW + 1, kind: 'phone' });
    for (const method of ['accounts.add_remote', 'accounts.record_address_check']) {
      expect(
        calls
          .filter((call) => call.method === method)
          .every((call) => call.context.caller === 'shell')
      ).toBe(true);
    }
  });

  test("add_safe (the core's own, as safe.create writes it): the reference's refusals, the unchecked owner's code; mark_safe_deployed writes the verified mark", async () => {
    const safe = (owners, threshold = 1) =>
      errorOf(coreAddsSafe(client, { address: SAFE, owners, threshold, saltNonce: '20260710' }));
    expect((await safe([0])).message).toBe('A Safe needs 1 of 2 or 2 of 3 owners');
    expect((await safe([0, 0])).message).toBe('Duplicate owner accounts');
    expect((await safe([0, 42])).message).toBe('Owner wallet index 42 does not exist');
    // A Ledger record an older build added before the device check.
    const meta = p.readMeta();
    p.seed({
      ...meta,
      derivedWallets: [
        ...meta.derivedWallets,
        { index: HW + 2, name: 'Old', address: OLD_LEDGER, type: 'ledger', path: "44'/60'/1'/0/0" },
      ],
      nextHardwareWalletIndex: HW + 3,
    });
    const unchecked = await safe([0, HW + 2]);
    expect(unchecked.code).toBe('LEDGER_ACCOUNT_UNCHECKED');
    expect(unchecked.message).toMatch(
      /^"Old" can't own a Safe until it has been checked on its Ledger/
    );

    // The phone the previous test checked is an owner now.
    const added = (await safe([0, HW, HW + 1], 2)).result;
    expect(added).toEqual({
      index: HW + 3,
      name: 'Safe 1',
      address: SAFE,
      type: 'safe',
      owners: [0, HW, HW + 1],
      threshold: 2,
      saltNonce: '20260710',
      deployed: {},
    });
    expect((await safe([0, HW + 3])).message).toBe('A Safe cannot own another Safe');
    await coreMarksSafeDeployed(client, HW + 3, 100);
    expect(p.readMeta().derivedWallets.find((w) => w.index === HW + 3).deployed).toEqual({
      100: { verified: true },
    });
    expect(mod.getWalletRecord(HW + 3)).toMatchObject({ type: 'safe', deployed: { 100: true } });
  });

  test("set_active and rename: the chrome's through IPC, as the chrome's; main's lookups read the core's writes", async () => {
    const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
    await expect(invoke('wallet:set-active-wallet', 1)).resolves.toEqual({ success: true });
    await expect(invoke('wallet:rename-wallet', 1, 'Spare 2')).resolves.toEqual({ success: true });
    await expect(invoke('wallet:get-active-index')).resolves.toEqual({ success: true, index: 1 });
    await expect(invoke('identity:get-vault-meta')).resolves.toEqual(p.readMeta());
    await expect(invoke('wallet:set-active-wallet', 77)).resolves.toEqual({
      success: false,
      error: 'Wallet with index 77 does not exist',
    });
    const { wallets } = await invoke('wallet:get-derived-wallets');
    expect(wallets.map((w) => w.index)).toEqual([0, 1, HW, HW + 1, HW + 2, HW + 3]);
    expect(
      calls
        .filter((call) => call.method.startsWith('accounts.'))
        .map((call) => [call.method, call.context.caller])
    ).toEqual([
      ['accounts.set_active', 'chrome'],
      ['accounts.rename', 'chrome'],
      ['accounts.active', 'chrome'],
      ['accounts.meta', 'chrome'],
      ['accounts.set_active', 'chrome'],
      ['accounts.list', 'chrome'],
    ]);
    expect(mod.getActiveWalletIndex()).toBe(1);
    expect(mod.getWalletRecord(1)).toMatchObject({ name: 'Spare 2' });
    await mod.setActiveWalletIndex(HW + 3);
    await mod.renameDerivedWallet(HW + 3, 'Joint');
    expect(mod.getActiveWalletIndex()).toBe(HW + 3);
    expect(mod.getWalletRecord(HW + 3)).toMatchObject({ name: 'Joint' });
  });

  test("remove: the refusals, a Safe's state dropped, and the account's dApp grants forgotten, which main's copy and pages hear", async () => {
    const remove = (index) => errorOf(mod.deleteDerivedWallet(index));
    expect((await remove(0)).message).toBe('Cannot delete the main wallet (index 0)');
    expect((await remove(HW)).message).toBe(
      'This account is an owner of "Joint" — delete that Safe account first'
    );
    const references = [
      {
        origin: 'myapp.eth',
        identityId: 'ethereum-wallet:1',
        active: true,
        feedNames: [],
        feedCount: 0,
      },
    ];
    swarm.references = (index) => (index === 1 ? references : []);
    const swarmRefusal = await remove(1);
    expect(swarmRefusal).toMatchObject({
      code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE',
      references,
    });
    expect(swarmRefusal.message).toMatch(
      /^Cannot delete wallet with index 1; it is active or pinned to Swarm feeds for myapp\.eth\./
    );
    swarm.references = () => [];

    // A Safe with a pending SafeTx is not removed: main reads the core's
    // store under the deletion's lock and refuses (Codex round 3 on #1563).
    // Discarded on its board (the core's clear), the Safe is removed, and
    // main sends no clear of its own.
    const pendingStore = require('./wallet/safe/pending-store');
    const hash = `0x${'11'.repeat(32)}`;
    const pendingFile = path.join(p.root, 'safe-pending.json');
    const entry = { safeTxHash: hash, threshold: 1, signatures: [], createdAt: 1700000000000 };
    // The core's write, as its Safe steps make one (main writes none).
    await client.request(
      'safe_pending.set',
      { index: HW + 3, entry },
      { caller: 'shell' },
      { requires: require('./core/core-client').requiresStore('safe_pending') }
    );
    await pendingStore.refreshPending(HW + 3);
    expect(JSON.parse(fs.readFileSync(pendingFile, 'utf8'))).toEqual({ [HW + 3]: entry });
    await expect(mod.deleteDerivedWallet(HW + 3)).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message: 'This account has a multi-owner transaction waiting for signatures. Finish or discard it first.',
    });
    expect(mod.getWalletRecord(HW + 3)).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(pendingFile, 'utf8'))).toEqual({ [HW + 3]: entry });
    // Discarded on its board: the core's own clear.
    await client.request(
      'safe_pending.clear',
      { index: HW + 3 },
      { caller: 'shell' },
      { requires: require('./core/core-client').requiresStore('safe_pending') }
    );
    const sentBefore = calls.length;
    await expect(mod.deleteDerivedWallet(HW + 3)).resolves.toBeUndefined();
    expect(pendingStore.getPending(HW + 3)).toBeNull();
    await expect(vaultBackend.safePending.get(HW + 3)).resolves.toBeNull();
    expect(fs.readFileSync(pendingFile, 'utf8')).toBe('{}');
    expect(calls.slice(sentBefore).map((call) => call.method)).not.toContain('safe_pending.clear');
    expect(mod.getWalletRecord(HW + 3)).toBeNull();
    expect(mod.getActiveWalletIndex()).toBe(0);

    // Account 1's grant: forgotten by the core in the removal.
    const heard = [];
    const stop = permissions.onGrantChanged((change) => heard.push(change));
    try {
      expect(permissions.getPermission(SITE)).toMatchObject({ walletIndex: 1 });
      await mod.deleteDerivedWallet(1);
      expect((await vaultBackend.approval.grants({ store: 'dapp' })).records).toEqual([]);
      await until(() => permissions.getPermission(SITE) === null);
      expect(heard).toContainEqual({ key: SITE, walletIndex: null });
    } finally {
      stop();
    }
    expect(mod.getWalletRecord(1)).toBeNull();
    // Main asked for no end and no separate forget: the core did both.
    expect(calls.map((call) => call.method)).not.toContain('approval.end');
    expect(calls.map((call) => call.method)).not.toContain('approval.forget_account');
    expect(
      calls
        .filter((call) => call.method === 'accounts.remove')
        .map((call) => call.params.swarm_references)
      // In order: the main wallet (index 0, refused), account 1's Swarm
      // refusal, the Safe's successful removal, then account 1's. A Safe's
      // owner is refused by main and never sent (Codex round 5 on #1563).
    ).toEqual([[], references, [], []]);
  });

  test("rollback: the reference reads the core's file and sees what the core answers", async () => {
    const reference = require('../../test/helpers/reference-vault-meta');
    const records = async () => {
      const listed = await vaultBackend.accounts.list();
      expect(await reference.getDerivedWallets()).toEqual(listed);
      for (const { index } of listed)
        expect(reference.getWalletRecord(index)).toEqual(mod.getWalletRecord(index));
      return listed;
    };
    expect((await records()).length).toBeGreaterThan(1);
    expect(reference.getActiveWalletIndex()).toBe(await vaultBackend.accounts.active());
    expect(referenceMeta()).toEqual(await vaultBackend.accounts.meta());
    await mod.lockVault();
    await records();
    const text = p.text();
    expect(JSON.stringify(JSON.parse(text), null, 2)).toBe(text);
    await mod.unlockVault(PASSWORD);
  }, 60_000);
});

describeIfKeychain('Quick Setup with vault_meta moved (macOS, the temporary keychain)', () => {
  let p;
  let core;
  let mod;
  let vaultBackend;
  const envBefore = process.env.FREEDOM_IDENTITY_DATA;

  beforeAll(async () => {
    p = profile('vault-meta-quick-');
    process.env.FREEDOM_IDENTITY_DATA = p.identity;
    core = await startCore({
      binary: current,
      root: p.root,
      beforeStart: (client) => {
        // Main's `shell.keystore` executor, as the app registers it: the
        // core seals Quick Setup's credential through it. Required here,
        // before loadMain resets the modules: startCore made `client` from
        // the registry an earlier describe's loadMain left, and the
        // executor's JsonText must be that registry's, or the client sends
        // it as a plain object and the core refuses the answer
        // (`backend`, `answer_form`).
        const { createHelperRunner, registerKeystoreShell } = require('./core/keystore-shell');
        registerKeystoreShell(client, { runner: createHelperRunner({ command: current }) });
        ({ mod } = loadMain(client, p.root, { references: () => [] }));
        ({ vaultBackend } = require('./core/vault-backend'));
      },
    });
  });

  afterAll(async () => {
    try {
      await vaultBackend?.quickUnlockDisable();
    } catch {
      // Nothing enrolled.
    }
    await core?.stop();
    if (p) fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    if (envBefore === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
    else process.env.FREEDOM_IDENTITY_DATA = envBefore;
  });

  test('the vault, its credential and its metadata (userKnowsPassword false) in one import', async () => {
    const watch = watchWrites(STORE_FILES);
    try {
      await mod.importExistingMnemonic(PASSWORD, ABANDON, false, { quickUnlock: true });
      expect(watch.offending()).toEqual([]);
    } finally {
      watch.restore();
    }
    expect(p.readMeta()).toMatchObject({
      userKnowsPassword: false,
      addresses: { userWallet: expect.any(String) },
    });
    await expect(vaultBackend.quickUnlockStatus()).resolves.toMatchObject({ enabled: true });
    expect(fs.existsSync(path.join(p.identity, 'quick-unlock.dat'))).toBe(false);
  }, 120_000);
});

describeIfCurrent(
  'the reference with the hello of a build before PRF-6, on the pinned freedom-cored (T3)',
  () => {
    let p;
    let core;
    let reference;
    let changed;
    const envBefore = process.env.FREEDOM_IDENTITY_DATA;
    const digest = () => p.text();

    beforeAll(async () => {
      p = profile('vault-meta-prestep-');
      process.env.FREEDOM_IDENTITY_DATA = p.identity;
      core = await startCore({
        binary: current,
        root: p.root,
        storeMoved: [],
        beforeStart: (client) => {
          // The build before PRF-6 sends no `requires`. No core request
          // changes vault-meta.json: each is checked before and after.
          changed = [];
          const request = client.request.bind(client);
          client.request = async (method, params, context, options = {}) => {
            const before = digest();
            try {
              return await request(method, params, context, { ...options, requires: null });
            } finally {
              if (digest() !== before) changed.push(method);
            }
          };
          loadMainModule(require.resolve('./identity-manager'), {
            userDataDir: p.root,
            extraMocks: {
              [require.resolve('./core/core-process')]: () => ({ getCoreClient: () => client }),
            },
          });
          reference = require('../../test/helpers/reference-vault-meta');
        },
      });
    });

    afterAll(async () => {
      await core?.stop();
      if (p) fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      if (envBefore === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
      else process.env.FREEDOM_IDENTITY_DATA = envBefore;
    });

    afterEach(() => {
      expect(changed).toEqual([]);
    });

    test('the echo lacks vault_meta', () => {
      expect(core.service.helloParams(core).store_moved).toEqual([]);
      expect(core.hello.store_moved).toEqual([]);
    });

    test('vault.create, vault.unlock and vault.import leave the file to the reference, which writes it itself', async () => {
      expect(fs.existsSync(p.metaFile)).toBe(false);
      await reference.createNewVault(PASSWORD, 128, false);
      expect(p.readMeta()).toMatchObject({ userKnowsPassword: false });
      // An older file without addresses: the core's unlock adds none, the
      // reference's own migration does.
      const { addresses, ...older } = p.readMeta();
      p.seed(older);
      await reference.lockVault();
      await reference.unlockVault(PASSWORD);
      expect(p.readMeta()).toEqual({ ...older, addresses });
      await reference.deleteVaultData(PASSWORD);
      expect(p.readMeta()).toEqual({ ...older, addresses });
      await reference.importExistingMnemonic(PASSWORD, ABANDON);
      expect(p.readMeta()).toMatchObject({ userKnowsPassword: true });
    }, 180_000);

    test('every accounts.* write answers not_moved (vault_meta)', async () => {
      const writes = SET_A_WRITES.filter(({ store }) => store === 'vault_meta');
      expect(writes).toHaveLength(9);
      for (const { method, params } of writes) {
        const answer = await errorOf(core.request(method, params, shell));
        expect([method, answer.code, answer.data?.store]).toEqual([
          method,
          'not_moved',
          'vault_meta',
        ]);
      }
    });

    test("accounts.list answers the first-list default without writing it; list, meta and active follow the reference's writes", async () => {
      expect(p.readMeta()).not.toHaveProperty('derivedWallets');
      const { wallets } = await core.request('accounts.list', {}, shell);
      expect(wallets).toEqual([
        expect.objectContaining({ index: 0, name: 'Main Wallet', type: 'mnemonic' }),
      ]);
      expect(p.readMeta()).not.toHaveProperty('derivedWallets');

      await reference.createDerivedWallet('Two');
      await reference.setActiveWalletIndex(1);
      await reference.renameDerivedWallet(1, 'Deux');
      expect((await core.request('accounts.list', {}, shell)).wallets).toEqual(
        await reference.getDerivedWallets()
      );
      expect((await core.request('accounts.meta', {}, shell)).meta).toEqual(referenceMeta());
      expect((await core.request('accounts.active', {}, shell)).index).toBe(1);
    }, 60_000);
  }
);

describeIfPrevious(
  "this step's identity-manager on the previous freedom-cored release (T4)",
  () => {
    let p;
    const swarm = { references: () => [] };
    let core;
    let mod;
    let ipcMain;
    let reference;
    let request;
    const envBefore = process.env.FREEDOM_IDENTITY_DATA;

    /** `task` as the build before PRF-6 runs it: no `requires`. */
    async function asOlderBuild(task) {
      const strict = core.request;
      core.request = (method, params, context, options = {}) =>
        request(method, params, context, { ...options, requires: null });
      try {
        return await task();
      } finally {
        core.request = strict;
      }
    }

    beforeAll(async () => {
      p = profile('vault-meta-previous-');
      process.env.FREEDOM_IDENTITY_DATA = p.identity;
      core = await startCore({
        binary: previous,
        root: p.root,
        // 0.22.0 doesn't know serve's grant arguments (design 0017, C1).
        grantArgs: false,
        beforeStart: (client) => {
          request = client.request.bind(client);
          ({ mod, ipcMain } = loadMain(client, p.root, swarm));
          reference = require('../../test/helpers/reference-vault-meta');
        },
      });
      mod.registerIdentityIpc();
    });

    afterAll(async () => {
      await core?.stop();
      if (p) fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      if (envBefore === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
      else process.env.FREEDOM_IDENTITY_DATA = envBefore;
    });

    test('the hello names vault_meta, and the previous release echoes none', () => {
      expect(core.service.helloParams(core).store_moved).toContain('vault_meta');
      expect(core.hello.store_moved).toEqual([]);
    });

    test('a create and an import fail requirement_unmet in main, and no vault is made', async () => {
      const watch = watchWrites(STORE_FILES);
      try {
        expect((await errorOf(mod.createNewVault(PASSWORD, 128))).code).toBe('requirement_unmet');
        expect((await errorOf(mod.importExistingMnemonic(PASSWORD, ABANDON))).code).toBe(
          'requirement_unmet'
        );
        expect(watch.offending()).toEqual([]);
      } finally {
        watch.restore();
      }
      expect(fs.existsSync(path.join(p.identity, 'identity-vault.json'))).toBe(false);
      expect(fs.existsSync(p.metaFile)).toBe(false);
    });

    test('a vault the reference made unlocks, and nothing writes its metadata', async () => {
      await asOlderBuild(() => reference.importExistingMnemonic(PASSWORD, ABANDON));
      const { addresses, ...older } = p.readMeta();
      expect(addresses).toBeTruthy();
      p.seed(older);
      await mod.lockVault();
      const before = p.text();
      const watch = watchWrites(STORE_FILES);
      try {
        await mod.unlockVault(PASSWORD);
        await expect(mod.isVaultUnlocked()).resolves.toBe(true);
        expect(watch.offending()).toEqual([]);
      } finally {
        watch.restore();
      }
      // Neither main nor 0.22.0 migrated it: that waits for a core that echoes vault_meta.
      expect(p.text()).toBe(before);
    }, 120_000);

    test('every account operation fails requirement_unmet, and nothing writes the store', async () => {
      const before = p.text();
      const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
      const watch = watchWrites(STORE_FILES);
      try {
        const operations = [
          mod.getDerivedWallets(),
          mod.createDerivedWallet('Spare'),
          mod.setActiveWalletIndex(0),
          mod.renameDerivedWallet(0, 'Main'),
          mod.deleteDerivedWallet(1),
          mod.addRemoteWallet('', PHONE, WINDOW),
          mod.recordLedgerAddressCheck(HW, true),
          mod.recordRemoteAddressCheck(HW, true),
        ];
        for (const answer of await Promise.all(operations.map(errorOf))) {
          expect(answer.code).toBe('requirement_unmet');
        }
        await expect(invoke('identity:get-vault-meta')).resolves.toBeNull();
        await expect(invoke('wallet:get-active-index')).resolves.toEqual({
          success: false,
          error: "The core can't take this request",
        });
        expect(watch.offending()).toEqual([]);
      } finally {
        watch.restore();
      }
      expect(p.text()).toBe(before);
      // Main's synchronous lookups still read the file.
      expect(mod.getWalletRecord(0)).toMatchObject({ index: 0, type: 'mnemonic' });
    });
  }
);

/**
 * `accounts.resolve` on the pinned core (freedom-core design 0013,
 * "`accounts.resolve`"; freedom-browser #1566, option B): main asks the
 * core which account signs, sends, mints, removes or labels, and reads no
 * vault-meta.json of its own to decide. Each of the core's answers, as
 * main maps it (wallet/account-resolve.js), over files the core reads as
 * they stand; and the unit tests' fake core (accounts-resolve-core.js)
 * answers each question here as the real one does.
 */
describeIfCurrent('accounts.resolve on the pinned freedom-cored (freedom-browser #1566)', () => {
  let p;
  const swarm = { references: () => [] };
  let core;
  let client;
  let mod;
  let vaultBackend;
  let resolve;
  const envBefore = process.env.FREEDOM_IDENTITY_DATA;
  const SENDER = '0x5555555555555555555555555555555555555555';
  const BOB = '0x4444444444444444444444444444444444444444';
  let derived;

  const addressOf = async (index) =>
    (await vaultBackend.addresses({ accounts: [index] })).user_wallets[0].address;
  const errorOf = (promise) => promise.then(() => null, (err) => err);

  beforeAll(async () => {
    p = profile('accounts-resolve-core-');
    process.env.FREEDOM_IDENTITY_DATA = p.identity;
    core = await startCore({
      binary: current,
      root: p.root,
      beforeStart: (started) => {
        client = started;
        ({ mod } = loadMain(client, p.root, swarm));
        ({ vaultBackend } = require('./core/vault-backend'));
        resolve = require('./wallet/account-resolve');
      },
    });
    await mod.importExistingMnemonic(PASSWORD, ABANDON, false);
    derived = new Map();
    for (const index of [0, 1, 2, 3]) derived.set(index, await addressOf(index));
  });

  afterAll(async () => {
    await core?.stop();
    if (p) fs.rmSync(p.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    if (envBefore === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
    else process.env.FREEDOM_IDENTITY_DATA = envBefore;
  });

  afterEach(async () => {
    if (!(await vaultBackend.status()).unlocked) await mod.unlockVault(PASSWORD);
  });

  const seed = (records, extra = {}) => p.seed({ userKnowsPassword: false, derivedWallets: records, activeWalletIndex: 0, ...extra });

  test('by index: the vault account it signs as, a device gone, two records, a Safe, a Ledger record no Ledger signs with', async () => {
    seed([
      { index: 0, name: 'Main Wallet', address: derived.get(0) },
      { index: 1, name: 'One', address: derived.get(1) },
      { index: 2, name: 'Two', address: BOB },
      { index: 2, name: 'Also two', address: SENDER },
      { index: HW, name: 'Safe', type: 'safe', address: SAFE, owners: [0], threshold: 1 },
      { index: HW + 1, name: 'Stax', type: 'ledger', address: LEDGER, path: 'nope' },
    ]);
    await expect(resolve.resolveIndex(1)).resolves.toEqual({
      unlocked: true,
      account: expect.objectContaining({ index: 1, kind: 'vault', address: derived.get(1), recorded_address: derived.get(1), can_sign: true, reason: null }),
    });
    expect(await errorOf(resolve.resolveIndex(2))).toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
    expect(await errorOf(resolve.resolveIndex(HW + 9))).toMatchObject({ code: 'ACCOUNT_ABSENT' });
    const { account: safe } = await resolve.resolveIndex(HW);
    expect(resolve.signingRefusal(safe)?.message).toMatch(/Safe accounts cannot sign directly/);
    const { account: ledger } = await resolve.resolveIndex(HW + 1);
    expect(ledger).toMatchObject({ kind: 'ledger', can_sign: false, reason: 'ledger_record' });
    // The signing gates refuse each before anything is asked.
    const { getSigner } = require('./wallet/signers');
    expect(await errorOf(getSigner(2))).toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
    expect(await errorOf(getSigner(HW))).toMatchObject({ message: expect.stringMatching(/Safe accounts cannot sign/) });
    expect(await errorOf(mod.assertPrivateKeyExportable(HW + 1))).toMatchObject({ message: expect.stringMatching(/no exportable private key/) });
    // Locked: a vault account goes on, the lock its only reason.
    await mod.lockVault();
    const { account: locked } = await resolve.resolveIndex(1);
    expect(locked).toMatchObject({ kind: 'vault', can_sign: false, reason: 'locked' });
    expect(resolve.signingRefusal(locked)).toBeNull();
  });

  test('by address: the recorded index preferred, two that may sign ambiguous, a legacy row while locked unavailable, none absent', async () => {
    seed([
      { index: 0, name: 'Main Wallet', address: derived.get(0) },
      { index: 1, name: 'One', address: derived.get(1) },
      { index: 2, name: 'Legacy' },
      { index: HW, name: 'Phone', type: 'remote', address: SENDER },
      { index: HW + 1, name: 'Phone again', type: 'remote', address: SENDER },
    ]);
    expect(await resolve.resolveAddress(derived.get(1))).toMatchObject({ index: 1, kind: 'vault' });
    expect(await resolve.resolveAddress(SENDER, { preferIndex: HW + 1 })).toMatchObject({ index: HW + 1, kind: 'phone' });
    expect(await errorOf(resolve.resolveAddress(SENDER))).toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
    // Unlocked, the legacy row's address is its key's.
    expect(await resolve.resolveAddress(derived.get(2))).toMatchObject({ index: 2, recorded_address: null });
    expect(await resolve.resolveAddress(BOB)).toBeNull();
    // Locked, it may be any address: unlock first.
    await mod.lockVault();
    expect(await errorOf(resolve.resolveAddress(BOB))).toMatchObject({ code: 'ACCOUNTS_LOCKED' });
  });

  test("every record: shadowed and duplicate, each record's own address; a torn file the core sets aside is unreadable", async () => {
    seed([
      { index: 0, name: 'Main Wallet', address: derived.get(0) },
      { index: 1, name: 'Phone', type: 'remote', address: SENDER },
      { index: 1, name: 'Spare' },
    ]);
    const { accounts } = await resolve.resolveAll();
    expect(accounts).toEqual([
      expect.objectContaining({ index: 0, shadowed: false, duplicate: false, recorded_address: derived.get(0) }),
      expect.objectContaining({ index: 1, kind: 'phone', shadowed: false, duplicate: true, recorded_address: SENDER }),
      expect.objectContaining({ index: 1, kind: 'vault', shadowed: true, duplicate: true, reason: 'shadowed' }),
    ]);
    // The removal refuses two records at the index, nothing sent to remove.
    const removes = [];
    const request = client.request.bind(client);
    client.request = (method, ...rest) => {
      if (method === 'accounts.remove') removes.push(method);
      return request(method, ...rest);
    };
    try {
      expect(await errorOf(mod.deleteDerivedWallet(1, null))).toMatchObject({ code: 'ACCOUNT_UNKNOWN', message: expect.stringMatching(/^Two accounts/) });
      expect(removes).toEqual([]);
    } finally {
      client.request = request;
    }
    writeAsOlderBuild(p.metaFile, '{ torn');
    expect(await errorOf(resolve.resolveIndex(0))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(fs.existsSync(`${p.metaFile}.unreadable`)).toBe(true);
    fs.rmSync(`${p.metaFile}.unreadable`);
  });

  // The unit tests' fake core answers as this one does, over the shapes
  // Codex raised on #1566 and the cases above, locked and unlocked.
  test('the fake core of the unit tests answers each question as the core does', async () => {
    const { resolveAnswer } = require('../../test/helpers/accounts-resolve-core');
    const { malformedShapes } = require('../../test/helpers/malformed-vault-meta');
    const shapes = [
      ...malformedShapes(SENDER).map(([label, text]) => [label, JSON.parse(text)]),
      ['a legacy row', { derivedWallets: [{ index: 0, name: 'Main Wallet', address: derived.get(0) }, { index: 2, name: 'Legacy' }] }],
      ['phones sharing an address', { derivedWallets: [{ index: HW, type: 'remote', address: SENDER }, { index: HW + 1, type: 'remote', address: SENDER }] }],
      ['a bare-hex phone', { derivedWallets: [{ index: HW, type: 'remote', address: SENDER.slice(2) }] }],
      ['an ICAP phone', { derivedWallets: [{ index: HW, type: 'remote', address: require('ethers').getIcapAddress(SENDER) }] }],
      ['a phone written with 0X', { derivedWallets: [{ index: HW, type: 'remote', address: `0X${SENDER.slice(2)}` }] }],
      ['a Safe and a device gone', { derivedWallets: [{ index: HW, type: 'safe', name: 'Safe', address: SAFE, owners: [0], threshold: 1 }] }],
      // Codex's eighth look at #1566: paths the vault signs at and ones it
      // refuses, Ledger paths at and past the element limit, and a vault
      // record whose stored address is stale (its key is another).
      [
        'paths the vault takes and refuses',
        {
          derivedWallets: [
            { index: 0, name: 'Main Wallet', address: derived.get(0) },
            { index: 1, name: 'Short path', path: 'm/44/60' },
            { index: 2, name: 'Not a path', path: 7 },
            { index: HW, name: 'Swarm node', path: "m/44'/60'/0'/0/1" },
            { index: HW + 1, name: 'Reserved', path: "m/44'/73404'/0'" },
            { index: HW + 2, name: 'Past the limit', path: 'm/2147483648' },
            { index: HW + 3, name: 'At a custom path', path: "m/44'/60'/7'/0/3" },
          ],
        },
      ],
      [
        'Ledger paths at and past the limit',
        {
          derivedWallets: [
            { index: HW, type: 'ledger', address: LEDGER, path: "44'/60'/2147483647'/0/0" },
            { index: HW + 1, type: 'ledger', address: SENDER, path: "44'/60'/2147483648'/0/0" },
            { index: HW + 2, type: 'ledger', address: BOB, path: "44'/60'/0'/2147483647" },
          ],
        },
      ],
      ['a stale stored address', { derivedWallets: [{ index: 0, name: 'Main Wallet', address: derived.get(0) }, { index: 1, name: 'Stale', address: BOB }] }],
      // Codex's ninth look at #1566: a falsy path is no path (the index's
      // own key below the hardware range, none above), and one key path
      // written two ways is one key, so its address is held twice.
      [
        'falsy paths',
        {
          derivedWallets: [
            { index: 0, name: 'Main Wallet', address: derived.get(0) },
            { index: 1, name: 'Empty', path: '' },
            { index: 2, name: 'False', path: false },
            { index: 3, name: 'Zero', path: 0 },
            { index: HW, name: 'Empty above', path: '' },
            { index: HW + 1, name: 'Zero above', path: 0 },
          ],
        },
      ],
      [
        'one key path written two ways',
        {
          derivedWallets: [
            { index: 0, name: 'Main Wallet', address: derived.get(0) },
            { index: HW, name: 'Short', path: 'm/44/60' },
            { index: HW + 1, name: 'Leading zero', path: '44/060' },
          ],
        },
      ],
    ];
    // Each valid path's key, as the core derives it: the fake gets it
    // independently of what the record stores.
    const VALID_PATHS = ['m/44/60', '44/060', "m/44'/60'/7'/0/3"];
    const atPath = new Map();
    seed([{ index: 0, name: 'Main Wallet', address: derived.get(0) }]);
    for (const path of VALID_PATHS) atPath.set(path, (await vaultBackend.accounts.previewPath(path)).address);
    const queries = [
      {},
      { index: 0 },
      { index: 1 },
      { index: 2 },
      { index: HW },
      { index: HW + 1 },
      { index: HW + 2 },
      { index: HW + 3 },
      { address: SENDER },
      { address: SENDER, prefer_index: HW + 1 },
      { address: derived.get(1) },
      { address: derived.get(2) },
      { address: derived.get(3) },
      { address: atPath.get('m/44/60') },
      { address: BOB },
      { address: LEDGER },
    ];
    for (const unlocked of [true, false]) {
      if (!unlocked) await mod.lockVault();
      for (const [label, meta] of shapes) {
        p.seed({ userKnowsPassword: false, ...meta });
        for (const query of queries) {
          const real = await vaultBackend.accounts.resolve(query);
          const fake = resolveAnswer({ userKnowsPassword: false, ...meta }, query, {
            unlocked,
            derive: (index, path) => (path ? atPath.get(path) : derived.get(index)) ?? null,
          });
          expect({ label, query, unlocked, answer: fake }).toEqual({ label, query, unlocked, answer: real });
        }
      }
    }
  });
});

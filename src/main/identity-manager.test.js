const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createTempUserDataDir,
  loadMainModule,
  removeTempUserDataDir,
} = require('../../test/helpers/main-process-test-utils');
const {
  simulatedAccounts,
  simulatedSafePending,
} = require('../../test/helpers/simulated-store-core');

// The fake core's own writes, which a spy on main's `fs` doesn't see.
const writeAsCore = fs.writeFileSync;
const mkdirAsCore = fs.mkdirSync;

/** Spies on main's writes; `metaWrites()` lists those that named vault-meta. */
function watchMetaWrites() {
  const names = [
    'writeFileSync',
    'appendFileSync',
    'renameSync',
    'copyFileSync',
    'unlinkSync',
    'rmSync',
    'openSync',
    'mkdirSync',
  ];
  const spies = names.map((name) => [name, jest.spyOn(fs, name)]);
  return {
    metaWrites: () =>
      spies.flatMap(([name, spy]) =>
        spy.mock.calls
          .filter(([, flags]) => !(name === 'openSync' && (flags === undefined || flags === 'r')))
          .filter(([target]) => /vault-meta/.test(String(target)))
          .map(([target]) => [name, String(target)])
      ),
    restore: () => spies.forEach(([, spy]) => spy.mockRestore()),
  };
}

// The Radicle home's gate (radicle/radicled-gate.js), faked for every load
// (a registration outlives resetModules): held at once. `events` records
// each take and release.
const mockRadicleGate = { events: [] };
jest.mock('./radicle/radicled-gate', () => ({
  withRadicleGate: async (home, fn) => {
    mockRadicleGate.events.push({ take: home });
    try {
      return await fn({ gated: true, held: () => true });
    } finally {
      mockRadicleGate.events.push({ release: home });
    }
  },
}));

const ENV_KEYS = [
  'FREEDOM_ANT_DATA',
  'FREEDOM_BEE_DATA',
  'FREEDOM_IPFS_DATA',
  'FREEDOM_RADICLE_DATA',
  'FREEDOM_IDENTITY_DATA',
];

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

// A derived account's address as the test core gives it: well-formed, by index.
const derivedAddress = (account) => `0x${'de'.repeat(19)}${String(account).padStart(2, '0')}`;

/**
 * A fake of core/vault-backend: the identity core's vault, as main sees it.
 * Addresses are derived as `derivedAddress(index)` (well-formed, `0xdede…<index>`); the Bee wallet is `0xbee`.
 * vault-meta.json is the core's (design 0013, PRF-6(a)): `accounts` is the
 * simulated core's (test/helpers/simulated-store-core.js), run by the
 * reference identity-manager.js on the suite's identity directory, and
 * `sim` its record. A create or an import writes the file as the core
 * does, with the vault (`createdAt` from the clock). safe-pending.json is
 * the core's too (PRF-6(d)): `safePending` is the simulated core's, on the
 * suite's Freedom root, and `pendingSim` its record; `accounts.remove`
 * clears a Safe's entry there.
 */
function makeVaultBackendMock({ exists = true, unlocked = true, accounts = {} } = {}) {
  const state = { exists, unlocked };
  const pendingSim = simulatedSafePending();
  const sim = simulatedAccounts({ pending: pendingSim, ...accounts });
  const writeNewMeta = (userKnowsPassword) => {
    const dir = process.env.FREEDOM_IDENTITY_DATA;
    if (!dir || !sim.moved) return;
    mkdirAsCore(dir, { recursive: true });
    writeAsCore(
      path.join(dir, 'vault-meta.json'),
      JSON.stringify(
        {
          userKnowsPassword,
          createdAt: new Date().toISOString(),
          addresses: { userWallet: addresses.user_wallet, beeWallet: addresses.bee_wallet },
        },
        null,
        2
      )
    );
  };
  const locked = () => Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
  const addresses = { user_wallet: '0xuser', bee_wallet: '0xbee' };
  return {
    state,
    sim,
    pendingSim,
    accounts: sim.accounts,
    safePending: pendingSim.safePending,
    status: jest.fn(async () => ({
      exists: state.exists,
      unlocked: state.unlocked,
      epoch: null,
      fingerprint: null,
    })),
    createVault: jest.fn(async (_password, _strength, { userKnowsPassword = true } = {}) => {
      if (!sim.moved)
        throw Object.assign(new Error("The core can't take this request"), {
          code: 'requirement_unmet',
        });
      Object.assign(state, { exists: true, unlocked: true });
      writeNewMeta(userKnowsPassword);
      return { mnemonic: 'test mnemonic', addresses };
    }),
    importVault: jest.fn(async (_password, _mnemonic, { userKnowsPassword = true } = {}) => {
      if (!sim.moved)
        throw Object.assign(new Error("The core can't take this request"), {
          code: 'requirement_unmet',
        });
      Object.assign(state, { exists: true, unlocked: true });
      writeNewMeta(userKnowsPassword);
      return { addresses };
    }),
    unlock: jest.fn(async () => {
      state.unlocked = true;
      return { addresses };
    }),
    // Quick unlock through the core's credential (design 0013).
    quickUnlock: jest.fn(async () => {
      state.unlocked = true;
      return { addresses };
    }),
    quickExportRecoveryPhrase: jest.fn(async () => {
      state.unlocked = true;
      return { mnemonic: 'test mnemonic', passphrase: 'TREZOR' };
    }),
    quickExportPrivateKey: jest.fn(async () => {
      state.unlocked = true;
      return '0xkey';
    }),
    lock: jest.fn(async () => {
      state.unlocked = false;
    }),
    touch: jest.fn(),
    addresses: jest.fn(async ({ accounts = [], publishers = [] } = {}) => {
      if (!state.unlocked) throw locked();
      return {
        user_wallets: accounts.map((account) => ({ account, address: derivedAddress(account) })),
        bee_wallet: '0xbee',
        publishers: publishers.map((index) => ({ origin_index: index, address: `0xpub${index}` })),
        radicle: { public_key: '00', did: 'did:key:zTest', node_id: 'zTest' },
      };
    }),
    writeNodeIdentity: jest.fn(async (spec) =>
      spec.node === 'bee'
        ? { status: 'installed', address: '0xbee' }
        : { status: 'installed', did: 'did:key:zTest', node_id: 'zTest' }
    ),
  };
}

function vaultBackendMocks(backend) {
  return { [require.resolve('./core/vault-backend')]: () => ({ vaultBackend: backend }) };
}

/**
 * A Ledger record as the identity core writes it once the user confirmed
 * the device's address (`ledger.add`, design 0016; main writes no record
 * itself): the simulated core's `accounts.add_ledger`, `matched`.
 */
function addLedgerRecord(backend, name, address, path) {
  return backend.accounts.addLedger({ name, address, path });
}

// Anvil/Hardhat-default test keys — well-known, never funded on mainnet.
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const STRANGER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

/**
 * A fake phone for main's account check (#1078, Check on Phone):
 * `phone.wallet` is the key it signs with; a test swaps `phone.answer` to
 * answer otherwise. Adding a phone account asks it nothing (freedom-core
 * design 0012, "One scan").
 */
function makePhone() {
  const { Wallet, getBytes } = require('ethers');
  const phone = {
    wallet: new Wallet(PHONE_KEY),
    answer: ({ params }) => phone.wallet.signMessage(getBytes(params[0])),
    requestAccountCheck: jest.fn(async (job) => phone.answer(job)),
  };
  return phone;
}

describe('identity-manager profile paths', () => {
  let tempDirs = [];
  let envSnapshot;

  beforeEach(() => {
    tempDirs = [];
    envSnapshot = snapshotEnv();
    restoreEnv(envSnapshot);
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    for (const dir of tempDirs) {
      removeTempUserDataDir(dir);
    }
    jest.restoreAllMocks();
  });

  function tempDir(prefix) {
    const dir = createTempUserDataDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  test('injects node identities into env-resolved profile data dirs', async () => {
    const userDataDir = tempDir('identity-manager-user-data-');
    const identityDir = tempDir('identity-manager-identity-');
    const antDir = tempDir('identity-manager-ant-');
    const ipfsDir = tempDir('identity-manager-ipfs-');
    const radicleDir = tempDir('identity-manager-radicle-');
    process.env.FREEDOM_IDENTITY_DATA = identityDir;
    process.env.FREEDOM_ANT_DATA = antDir;
    process.env.FREEDOM_IPFS_DATA = ipfsDir;
    process.env.FREEDOM_RADICLE_DATA = radicleDir;

    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const activeProfile = {
      id: 'profiled',
      source: 'catalog',
      metadata: {
        nodes: {
          bee: { apiPort: 11644, p2pPort: 12644 },
        },
      },
    };
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./profile-resolver')]: () => ({
          getActiveProfile: jest.fn(() => activeProfile),
        }),
      },
    });

    await mod.createNewVault('password123');
    await mod.injectBeeIdentity();
    await mod.injectIpfsIdentity();
    await mod.injectRadicleIdentity('ProfileAlias');

    expect(mod.getIdentityDataDir()).toBe(identityDir);
    expect(mod.getAntDataDir()).toBe(antDir);
    expect(mod.getIpfsDataDir()).toBe(ipfsDir);
    expect(mod.getRadicleDataDir()).toBe(radicleDir);

    // The core writes the node identities, into the profile's directories,
    // with the profile's Bee ports and main's run (the intent journal's,
    // freedom-core design 0013, 5.4c); Radicle's is the service's identity
    // change, which writes no key file.
    expect(backend.writeNodeIdentity).toHaveBeenCalledWith(
      {
        node: 'bee',
        data_dir: antDir,
        api_port: 11644,
        p2p_port: 12644,
        run: require('./wallet/intent-store').RUN_ID,
      },
      expect.any(String)
    );
    expect(backend.writeNodeIdentity).toHaveBeenCalledWith(
      { node: 'radicle', home: radicleDir, alias: 'ProfileAlias', custody: 'sealed', wipe: true },
      expect.any(String)
    );
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(2);
  });
});

describe('identity-manager and the core (freedom-browser#651 review)', () => {
  let tempDirs = [];
  let envSnapshot;

  beforeEach(() => {
    tempDirs = [];
    envSnapshot = snapshotEnv();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    for (const dir of tempDirs) removeTempUserDataDir(dir);
    jest.restoreAllMocks();
  });

  function setup(backend, extraMocks = {}) {
    const dirs = {};
    for (const name of ['userData', 'identity', 'ant', 'radicle']) {
      dirs[name] = createTempUserDataDir(`identity-manager-${name}-`);
      tempDirs.push(dirs[name]);
    }
    process.env.FREEDOM_IDENTITY_DATA = dirs.identity;
    process.env.FREEDOM_ANT_DATA = dirs.ant;
    process.env.FREEDOM_RADICLE_DATA = dirs.radicle;
    const activeProfile = {
      id: 'profiled',
      source: 'catalog',
      metadata: { nodes: { bee: { apiPort: 11644, p2pPort: 12644 } } },
    };
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: dirs.userData,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./profile-resolver')]: () => ({
          getActiveProfile: jest.fn(() => activeProfile),
        }),
        ...extraMocks,
      },
    });
    const guard = require('./core/node-identity-guard');
    guard.setStartupRecovery(null);
    return { mod, guard, dirs };
  }

  const unavailable = () =>
    Object.assign(new Error('The core exited'), { code: 'core_unavailable' });

  test('a node is blocked from before its wipe until a write installs it', async () => {
    const backend = makeVaultBackendMock({ exists: true, unlocked: true });
    const { mod, guard } = setup(backend);
    let duringWrite;
    backend.writeNodeIdentity.mockImplementationOnce(async () => {
      duringWrite = guard.nodeBlockReason('bee');
      throw unavailable();
    });
    await expect(mod.injectBeeIdentity()).rejects.toThrow('The core exited');
    expect(duringWrite).toMatch(/being updated/);
    // Outcome unknown: Bee stays blocked, even after the core reports again.
    expect(guard.nodeBlockReason('bee')).toMatch(/did not finish/);
    guard.setStartupRecovery(null);
    expect(guard.nodeBlockReason('bee')).toMatch(/did not finish/);
    // A reconciled install reports only its status; the address comes from
    // the vault, read before the write.
    backend.writeNodeIdentity.mockResolvedValueOnce({ status: 'installed', reconciled: true });
    await expect(mod.injectBeeIdentity()).resolves.toEqual({ address: '0xbee' });
    expect(guard.nodeBlockReason('bee')).toBeNull();

    backend.writeNodeIdentity.mockResolvedValueOnce({ status: 'corrupt', reconciled: true });
    await expect(mod.injectRadicleIdentity()).rejects.toThrow('(corrupt)');
    expect(guard.nodeBlockReason('radicle')).toMatch(/set up node identities again/);
    backend.writeNodeIdentity.mockResolvedValueOnce({ status: 'installed', reconciled: true });
    await expect(mod.injectRadicleIdentity()).resolves.toEqual({ did: 'did:key:zTest' });
    expect(guard.nodeBlockReason('radicle')).toBeNull();
  });

  test('injections of one node run one at a time', async () => {
    const backend = makeVaultBackendMock({ exists: true, unlocked: true });
    const { mod, guard } = setup(backend);
    const writes = [];
    backend.writeNodeIdentity.mockImplementation(
      () =>
        new Promise((resolve) => {
          writes.push(() => resolve({ status: 'installed', address: '0xbee' }));
        })
    );
    const waitForWrites = async (count) => {
      for (let i = 0; i < 200 && writes.length < count; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const first = mod.injectBeeIdentity();
    const second = mod.injectBeeIdentity();
    await waitForWrites(1);
    // Give the second attempt every chance to start too early.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toHaveLength(1);
    writes[0]();
    await first;
    // The second attempt starts only now, and blocks Bee until it installs.
    await waitForWrites(2);
    expect(writes).toHaveLength(2);
    expect(guard.nodeBlockReason('bee')).toMatch(/being updated/);
    writes[1]();
    await second;
    expect(guard.nodeBlockReason('bee')).toBeNull();
  });

  test('hasVault reads the vault file while the core is down', async () => {
    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const { mod, dirs } = setup(backend);
    backend.status.mockRejectedValue(unavailable());
    await expect(mod.hasVault()).resolves.toBe(false);
    fs.writeFileSync(path.join(dirs.identity, 'identity-vault.json'), '{}');
    await expect(mod.hasVault()).resolves.toBe(true);
    backend.status.mockRejectedValueOnce(Object.assign(new Error('bad'), { code: 'internal' }));
    await expect(mod.hasVault()).rejects.toThrow('bad');
  });

  // Design 0013, "The vault and its metadata, one write" (PRF-6(a)): the
  // core writes vault-meta.json with the vault, so a create or an import,
  // a lost one's reconcile included, leaves main nothing to write or finish.
  // PRF-2d: the core wrote a Quick Setup vault's credential with it too, and
  // no quick-unlock.dat is written.
  test("a create or an import is the core's write: main writes no metadata and finishes nothing", async () => {
    const quickUnlock = jest.fn(() => ({}));
    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const { mod, dirs } = setup(backend, {
      [require.resolve('./quick-unlock')]: quickUnlock,
    });
    const watch = watchMetaWrites();
    try {
      await mod.importExistingMnemonic('random-pass', 'abandon about', false, {
        quickUnlock: true,
      });
      backend.state.exists = false;
      await mod.createNewVault('password123', 128);
      expect(watch.metaWrites()).toEqual([]);
    } finally {
      watch.restore();
    }
    expect(backend.importVault.mock.calls[0][2]).toEqual({
      overwrite: false,
      quickUnlock: true,
      userKnowsPassword: false,
      passphrase: '',
    });
    expect(backend.createVault.mock.calls[0][2]).toEqual({ userKnowsPassword: true });
    const meta = JSON.parse(fs.readFileSync(path.join(dirs.identity, 'vault-meta.json'), 'utf-8'));
    expect(meta).toMatchObject({ userKnowsPassword: true, addresses: { userWallet: '0xuser' } });
    expect(quickUnlock).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dirs.identity, 'quick-unlock.dat'))).toBe(false);
  });

  test("a core that didn't take vault_meta: a create or an import fails requirement_unmet, and nothing is written", async () => {
    const backend = makeVaultBackendMock({
      exists: false,
      unlocked: false,
      accounts: { moved: false },
    });
    const { mod, dirs } = setup(backend);
    await expect(mod.createNewVault('password123', 128)).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    await expect(mod.importExistingMnemonic('password123', 'abandon about')).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    await expect(mod.getDerivedWallets()).rejects.toMatchObject({ code: 'requirement_unmet' });
    expect(fs.existsSync(path.join(dirs.identity, 'vault-meta.json'))).toBe(false);
  });

  // G14: the renderer's choice; absent means it knows it.
  test('the create and import IPC pass userKnowsPassword, absent as true, and refuse a non-boolean', async () => {
    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const { mod } = setup(backend);
    const { ipcMain } = require('electron');
    mod.registerIdentityIpc();
    const IPC = require('../shared/ipc-channels');
    const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
    await expect(invoke(IPC.IDENTITY_CREATE_VAULT, 'password123', 128, 'yes')).resolves.toEqual({
      success: false,
      error: 'Invalid parameters',
    });
    await expect(
      invoke(IPC.IDENTITY_IMPORT_MNEMONIC, 'password123', 'abandon about', 1)
    ).resolves.toEqual({
      success: false,
      error: 'Invalid parameters',
    });
    expect(backend.createVault).not.toHaveBeenCalled();
    expect(backend.importVault).not.toHaveBeenCalled();
    await expect(
      invoke(IPC.IDENTITY_IMPORT_MNEMONIC, 'password123', 'abandon about')
    ).resolves.toEqual({
      success: true,
      wallet: null,
    });
    backend.state.exists = false;
    await expect(
      invoke(IPC.IDENTITY_CREATE_VAULT, 'password123', 128, false)
    ).resolves.toMatchObject({
      success: true,
    });
    expect(backend.importVault.mock.calls[0][2].userKnowsPassword).toBe(true);
    expect(backend.createVault.mock.calls[0][2].userKnowsPassword).toBe(false);
  });

  // #1038: an import under a BIP-39 passphrase, and at a path.
  describe('an import with a passphrase or a path', () => {
    const PATH = "m/44'/60'/0'/0/2";
    const WALLET = { index: 1000000, name: 'Wallet 2', address: '0xpath', type: 'mnemonic', path: PATH };

    function load({ preview = { address: '0xpath', path: PATH, isMainWallet: false } } = {}) {
      const backend = makeVaultBackendMock({ exists: false, unlocked: false });
      backend.previewImport = jest.fn(async () => preview);
      backend.accounts.addAtPath = jest.fn(async () => WALLET);
      backend.accounts.setActive = jest.fn(async () => {});
      const { mod } = setup(backend);
      const { ipcMain } = require('electron');
      mod.registerIdentityIpc();
      const IPC = require('../shared/ipc-channels');
      const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
      const importing = (options) =>
        invoke(IPC.IDENTITY_IMPORT_MNEMONIC, 'password123', 'abandon about', true, options);
      const previewing = (options) =>
        invoke(IPC.IDENTITY_PREVIEW_IMPORT, 'abandon about', options);
      return { backend, importing, previewing };
    }

    test('the passphrase goes to the core as typed, and nothing else of the chrome\'s does', async () => {
      const { backend, importing } = load();
      await expect(
        importing({ passphrase: ' Secret ', quickUnlock: true, overwrite: true })
      ).resolves.toEqual({ success: true, wallet: null });
      expect(backend.importVault).toHaveBeenCalledWith('password123', 'abandon about', {
        overwrite: false,
        quickUnlock: false,
        userKnowsPassword: true,
        passphrase: ' Secret ',
      });
      expect(backend.previewImport).not.toHaveBeenCalled();
    });

    test('the account at the path is added and made active', async () => {
      const { backend, importing } = load();
      await expect(importing({ passphrase: 'x', path: PATH })).resolves.toEqual({
        success: true,
        wallet: WALLET,
      });
      expect(backend.previewImport).toHaveBeenCalledWith('abandon about', {
        passphrase: 'x',
        path: PATH,
      });
      expect(backend.accounts.addAtPath).toHaveBeenCalledWith('', PATH, null);
      expect(backend.accounts.setActive).toHaveBeenCalledWith(1000000, null);
    });

    test("the main wallet's own path adds nothing", async () => {
      const { backend, importing } = load({
        preview: { address: '0xuser', path: "m/44'/60'/0'/0/0", isMainWallet: true },
      });
      await expect(importing({ path: "m/44'/60'/0'/0/0" })).resolves.toEqual({
        success: true,
        wallet: null,
      });
      expect(backend.accounts.addAtPath).not.toHaveBeenCalled();
    });

    test('a path the core refuses stops the import before anything is written', async () => {
      const { backend, importing, previewing } = load();
      backend.previewImport.mockRejectedValue(new Error("Enter a path like m/44'/60'/0'/0/0"));
      const refused = { success: false, error: "Enter a path like m/44'/60'/0'/0/0" };
      await expect(importing({ path: 'm/44' })).resolves.toEqual(refused);
      await expect(previewing({ path: 'm/44' })).resolves.toEqual(refused);
      expect(backend.importVault).not.toHaveBeenCalled();
    });

    test('once the vault is written, a failure of the path account is reported beside it', async () => {
      const { backend, importing } = load();
      jest.spyOn(console, 'error').mockImplementation(() => {});
      backend.accounts.setActive.mockRejectedValueOnce(new Error('disk full'));
      await expect(importing({ path: PATH })).resolves.toEqual({
        success: true,
        wallet: WALLET,
        pathAccountError: { path: PATH, added: true, message: 'disk full' },
      });
      backend.accounts.addAtPath.mockRejectedValueOnce(new Error('disk full'));
      await expect(importing({ path: PATH })).resolves.toEqual({
        success: true,
        wallet: null,
        pathAccountError: { path: PATH, added: false, message: 'disk full' },
      });
    });

    test('the preview answers the address, with no vault', async () => {
      const { backend, previewing } = load();
      await expect(previewing({ passphrase: 'x', path: PATH })).resolves.toEqual({
        success: true,
        address: '0xpath',
        path: PATH,
        isMainWallet: false,
      });
      await previewing();
      expect(backend.previewImport).toHaveBeenLastCalledWith('abandon about', {
        passphrase: '',
        path: null,
      });
      expect(backend.importVault).not.toHaveBeenCalled();
    });
  });

  // Design 0013, PRF-2b: Quick Setup's vault comes with quick unlock's
  // credential in the core.
  test("Quick Setup's import asks the core for quick unlock; others don't", async () => {
    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const { mod, dirs } = setup(backend);
    await mod.importExistingMnemonic('random-pass', 'abandon about', false, { quickUnlock: true });
    expect(backend.importVault.mock.calls[0][2]).toMatchObject({
      overwrite: false,
      quickUnlock: true,
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(dirs.identity, 'vault-meta.json'), 'utf-8'))
    ).toMatchObject({ userKnowsPassword: false });
    await mod.importExistingMnemonic('password123', 'abandon about');
    expect(backend.importVault.mock.calls[1][2]).toMatchObject({ quickUnlock: false });
  });

  // Design 0013, "The unlock's migration": an older file without addresses
  // gains them in the core, at either unlock; main writes nothing.
  test('an unlock, by password or quick unlock, leaves the metadata to the core', async () => {
    const backend = makeVaultBackendMock({ exists: true, unlocked: false });
    const { mod, dirs } = setup(backend);
    const metaPath = path.join(dirs.identity, 'vault-meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ userKnowsPassword: false }));
    const watch = watchMetaWrites();
    try {
      await mod.quickUnlockVault();
      await mod.unlockVault('password123');
      expect(watch.metaWrites()).toEqual([]);
    } finally {
      watch.restore();
    }
    expect(backend.quickUnlock).toHaveBeenCalledTimes(1);
    expect(backend.unlock).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(metaPath, 'utf-8')).toBe(JSON.stringify({ userKnowsPassword: false }));
  });

  test("the quick exports: the core's, and a device account refused before it", async () => {
    const backend = makeVaultBackendMock({ exists: true, unlocked: false });
    const { mod } = setup(backend);
    await expect(mod.quickExportRecoveryPhrase()).resolves.toEqual({
      mnemonic: 'test mnemonic',
      passphrase: 'TREZOR',
    });
    await expect(mod.quickExportPrivateKeyForAccount(2)).resolves.toBe('0xkey');
    expect(backend.quickExportPrivateKey).toHaveBeenCalledWith(2);
    // No metadata file beside the vault: whether a device account was there
    // can't be said (Codex's eighth look at #1566), so nothing is exported.
    await expect(mod.quickExportPrivateKeyForAccount(1_000_000)).rejects.toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    // With the file, a device account gone is no key here.
    fs.writeFileSync(
      path.join(process.env.FREEDOM_IDENTITY_DATA, 'vault-meta.json'),
      JSON.stringify({ derivedWallets: [{ index: 0, name: 'Main Wallet' }] })
    );
    await expect(mod.quickExportPrivateKeyForAccount(1_000_000)).rejects.toThrow(
      /no exportable private key/
    );
    expect(backend.quickExportPrivateKey).toHaveBeenCalledTimes(1);
  });

  test('a password change goes through quick unlock, which keeps it on', async () => {
    const changePasswordKeepingQuickUnlock = jest.fn(async () => {});
    const backend = makeVaultBackendMock();
    const { mod } = setup(backend, {
      [require.resolve('./quick-unlock')]: () => ({ changePasswordKeepingQuickUnlock }),
    });
    await mod.changeVaultPassword('old-pw', 'new-pw');
    expect(changePasswordKeepingQuickUnlock).toHaveBeenCalledWith('old-pw', 'new-pw');
  });
});

describe('identity-manager wallet deletion', () => {
  let tmpDir;
  let envSnapshot;
  let deletionPanel;
  let mockGetEthereumWalletIdentityReferences;
  let identityManager;
  let backend;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-test-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    mockGetEthereumWalletIdentityReferences = jest.fn(() => []);
    backend = makeVaultBackendMock();
    deletionPanel = { asked: [], answer: { approved: true }, held: [] };
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        ...vaultBackendMocks(backend),
        // The panel's answers to a removal, and the journal's held intents.
        [require.resolve('./approvals/wallet-approvals')]: () => ({
          getWalletApprovals: () => ({
            confirmAccountRemoval: async (request) => {
              deletionPanel.asked.push(request);
              return deletionPanel.answer;
            },
          }),
        }),
        [require.resolve('./wallet/intent-store')]: () => ({
          ...jest.requireActual('./wallet/intent-store'),
          getIntentStore: () => ({ ready: Promise.resolve(), held: async () => deletionPanel.held }),
        }),
        // Payments waiting's rule: a payment a receipt shows mined is left out.
        [require.resolve('./wallet/intent-ipc')]: () => ({
          waitingIntents: async () => deletionPanel.held.filter((intent) => !intent.receipt),
        }),
        // The feed store is the core's (every hello names swarm_stores):
        // its shell op answers.
        [require.resolve('./swarm/feed-store')]: () => ({
          coreOps: {
            getEthereumWalletIdentityReferences: async (...args) =>
              mockGetEthereumWalletIdentityReferences(...args),
          },
        }),
      },
    }).mod;
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeVaultMeta(meta) {
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  test('blocks deleting wallets referenced by Swarm publisher identities', async () => {
    const references = [
      {
        origin: 'myapp.eth',
        identityId: 'ethereum-wallet:2',
        active: true,
        feedNames: ['blog'],
        feedCount: 1,
      },
    ];
    mockGetEthereumWalletIdentityReferences.mockReturnValue(references);
    writeVaultMeta({
      activeWalletIndex: 2,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
        { index: 2, name: 'Trading Wallet', address: '0x2222222222222222222222222222222222222222' },
      ],
    });

    await expect(identityManager.deleteDerivedWallet(2)).rejects.toMatchObject({
      code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE',
      references,
    });

    expect(mockGetEthereumWalletIdentityReferences).toHaveBeenCalledWith(2);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0, 2]);
    expect(readVaultMeta().activeWalletIndex).toBe(2);
  });

  // freedom-core design 0015, D3 and D8 (the SWM-6 to SWM-9 plan's PR 6.2):
  // once the feed store is the core's, the references are its shell op's,
  // awaited and kept in its order (ICU root collation), and main's own
  // store is never read.
  test("on the core's feed store, the references are the core's, in its order", async () => {
    // The core-client mock is this test's alone.
    try {
      const references = [
        { origin: 'a_b.eth', identityId: 'ethereum-wallet:2', active: true, feedNames: [], feedCount: 0 },
        { origin: 'a-b.eth', identityId: 'ethereum-wallet:2', active: true, feedNames: [], feedCount: 0 },
        { origin: 'ab.eth', identityId: 'ethereum-wallet:2', active: false, feedNames: ['blog'], feedCount: 1 },
      ];
      const coreReferences = jest.fn(async () => references);
      identityManager = loadMainModule(require.resolve('./identity-manager'), {
        userDataDir: tmpDir,
        extraMocks: {
          ...vaultBackendMocks(backend),
          [require.resolve('./swarm/feed-store')]: () => ({
            coreOps: { getEthereumWalletIdentityReferences: coreReferences },
          }),
        },
      }).mod;
      writeVaultMeta({
        activeWalletIndex: 0,
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
          { index: 2, name: 'Trading Wallet', address: '0x2222222222222222222222222222222222222222' },
        ],
      });

      await expect(identityManager.deleteDerivedWallet(2)).rejects.toMatchObject({
        code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE',
        references,
      });
      expect(coreReferences).toHaveBeenCalledWith(2);

      // Unreferenced, the removal goes ahead.
      coreReferences.mockResolvedValueOnce([]);
      await identityManager.deleteDerivedWallet(2);
      expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0]);
      expect(mockGetEthereumWalletIdentityReferences).not.toHaveBeenCalled();

      // A failed op refuses the removal before the core is asked to remove.
      coreReferences.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'busy' }));
      const removals = backend.sim.calls.filter(([method]) => method === 'accounts.remove').length;
      await expect(identityManager.deleteDerivedWallet(0)).rejects.toMatchObject({ code: 'busy' });
      expect(backend.sim.calls.filter(([method]) => method === 'accounts.remove')).toHaveLength(removals);
    } finally {
      jest.dontMock(require.resolve('./core/core-client'));
    }
  });

  test('deletes unreferenced derived wallet and resets active wallet', async () => {
    writeVaultMeta({
      activeWalletIndex: 2,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
        { index: 2, name: 'Trading Wallet', address: '0x2222222222222222222222222222222222222222' },
      ],
    });

    await identityManager.deleteDerivedWallet(2);

    expect(mockGetEthereumWalletIdentityReferences).toHaveBeenCalledWith(2);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0]);
    expect(readVaultMeta().activeWalletIndex).toBe(0);
  });

  // Design 0013, `accounts-remove-forget-first`: the core forgets the
  // account's dApp grants in the removal's request, before the record, and
  // main's copy follows `approval.changed`; main asks for no separate forget.
  test("the core forgets the deleted wallet's dApp grants; main revokes nothing itself", async () => {
    const revokePermissionsForWalletIndex = jest.fn();
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./swarm/feed-store')]: () => ({
          coreOps: {
            getEthereumWalletIdentityReferences: async (...args) =>
              mockGetEthereumWalletIdentityReferences(...args),
          },
        }),
        [require.resolve('./wallet/dapp-permissions')]: () => ({ revokePermissionsForWalletIndex }),
      },
    }).mod;
    writeVaultMeta({
      activeWalletIndex: 0,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
        { index: 2, name: 'Trading Wallet', address: '0x2222222222222222222222222222222222222222' },
        { index: 3, name: 'Spare', address: '0x3333333333333333333333333333333333333333' },
      ],
    });

    await identityManager.deleteDerivedWallet(2);
    expect(backend.sim.forgotten).toEqual([2]);
    expect(revokePermissionsForWalletIndex).not.toHaveBeenCalled();
    expect(backend.sim.calls.at(-1)).toEqual(['accounts.remove', 'shell']);

    // A forget that fails refuses the removal: the account stays.
    backend.sim.forget = () => {
      throw Object.assign(new Error('Storage error'), { code: 'storage' });
    };
    await expect(identityManager.deleteDerivedWallet(3)).rejects.toMatchObject({ code: 'storage' });
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0, 3]);
  });

  // G23: the chrome's requests go to the core as the chrome's.
  test("the chrome's vault-meta reads and changes go to the core as the chrome's", async () => {
    const { ipcMain } = require('electron');
    identityManager.registerIdentityIpc();
    writeVaultMeta({
      userKnowsPassword: false,
      addresses: { userWallet: '0xuser', beeWallet: '0xbee' },
    });
    const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
    await expect(invoke('identity:get-vault-meta')).resolves.toMatchObject({
      userKnowsPassword: false,
    });
    await expect(invoke('wallet:get-derived-wallets')).resolves.toEqual({
      success: true,
      wallets: [{ index: 0, name: 'Main Wallet', address: '0xuser', type: 'mnemonic' }],
    });
    // The first list's default, written once (by the core).
    expect(readVaultMeta()).toMatchObject({ activeWalletIndex: 0, derivedWallets: [{ index: 0 }] });
    await expect(invoke('wallet:create-derived-wallet', 'Spare')).resolves.toEqual({
      success: true,
      wallet: { index: 1, name: 'Spare', address: derivedAddress(1) },
    });
    await expect(invoke('wallet:rename-wallet', 1, 'Spare 2')).resolves.toEqual({ success: true });
    await expect(invoke('wallet:set-active-wallet', 1)).resolves.toEqual({ success: true });
    await expect(invoke('wallet:get-active-index')).resolves.toEqual({ success: true, index: 1 });
    await expect(invoke('wallet:set-active-wallet', 9)).resolves.toEqual({
      success: false,
      error: 'Wallet with index 9 does not exist',
    });
    expect(backend.sim.calls).toEqual([
      ['accounts.meta', 'chrome'],
      ['accounts.list', 'chrome'],
      ['accounts.add_mnemonic', 'chrome'],
      ['accounts.rename', 'chrome'],
      ['accounts.set_active', 'chrome'],
      ['accounts.active', 'chrome'],
      ['accounts.set_active', 'chrome'],
    ]);
    // Main's synchronous lookups read the core's file.
    expect(identityManager.getActiveWalletIndex()).toBe(1);
    expect(identityManager.getWalletRecord(1)).toMatchObject({
      name: 'Spare 2',
      address: derivedAddress(1),
    });
    // No core: the meta reads as none, as an unreadable file did.
    backend.sim.moved = false;
    await expect(invoke('identity:get-vault-meta')).resolves.toBeNull();
  });

  // #1039: the path and the address are the core's to refuse.
  test("a wallet at a path: previewed and added as the chrome's, the core's refusal answered", async () => {
    const { ipcMain } = require('electron');
    identityManager.registerIdentityIpc();
    const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({}, ...args);
    const path = "m/44'/60'/0'/0/2";
    const wallet = { index: 1000000, name: 'MetaMask 3', address: '0xpath', type: 'mnemonic', path };
    backend.accounts.previewPath = jest.fn(async () => ({ path, address: '0xpath', existingName: null }));
    backend.accounts.addAtPath = jest.fn(async () => wallet);
    await expect(invoke('wallet:preview-wallet-at-path', path)).resolves.toEqual({
      success: true,
      path,
      address: '0xpath',
      existingName: null,
    });
    await expect(invoke('wallet:add-wallet-at-path', 'MetaMask 3', path)).resolves.toEqual({
      success: true,
      wallet,
    });
    expect(backend.accounts.previewPath).toHaveBeenCalledWith(path, 'chrome');
    expect(backend.accounts.addAtPath).toHaveBeenCalledWith('MetaMask 3', path, 'chrome');

    const refusal = new Error("This path is reserved for Freedom's node, publishing and encryption keys");
    backend.accounts.previewPath.mockRejectedValue(refusal);
    backend.accounts.addAtPath.mockRejectedValue(refusal);
    const refused = { success: false, error: refusal.message };
    await expect(invoke('wallet:preview-wallet-at-path', 'm/44')).resolves.toEqual(refused);
    await expect(invoke('wallet:add-wallet-at-path', 'x', 'm/44')).resolves.toEqual(refused);
  });

  test('the vault holds the key of a high-range account only where its record names a path', async () => {
    const path = "m/44'/60'/0'/0/2";
    writeVaultMeta({
      userKnowsPassword: false,
      addresses: { userWallet: '0xuser' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet' },
        { index: 1000000, name: 'Stax', type: 'ledger', address: '0xledger' },
        { index: 1000001, name: 'MetaMask 3', type: 'mnemonic', path, address: '0xstored' },
        { index: 1000002, name: 'No path', type: 'mnemonic', address: '0xnone' },
      ],
      activeWalletIndex: 1000001,
    });
    // As the core answers which account signs at each (`accounts.resolve`):
    // the key export asks it, and main reads no record to decide.
    const holds = async (index) => {
      try {
        await identityManager.assertPrivateKeyExportable(index);
        return true;
      } catch {
        return false;
      }
    };
    const answers = [];
    for (const index of [0, 7, 1000000, 1000001, 1000002, 1000003]) answers.push(await holds(index));
    expect(answers).toEqual([true, true, false, true, false, false]);
    // The active one's address is the core's list's, derived at its path.
    backend.accounts.list = jest.fn(async () => [{ index: 1000001, address: '0xat-path' }]);
    await expect(identityManager.getActiveWalletAddress()).resolves.toBe('0xat-path');
  });

  test("the delete IPC goes as the chrome's, and answers the core's refusal", async () => {
    const { ipcMain } = require('electron');
    identityManager.registerIdentityIpc();
    writeVaultMeta({
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
        { index: 2, name: 'Trading Wallet', address: '0x2222222222222222222222222222222222222222' },
      ],
    });
    await expect(ipcMain.handlers.get('wallet:delete-wallet')({}, 0)).resolves.toEqual({
      success: false,
      error: 'Cannot delete the main wallet (index 0)',
    });
    // The main wallet is the core's to refuse: nothing asked.
    expect(deletionPanel.asked).toEqual([]);
    // Any other account is the panel's to decide, from main's record of it.
    deletionPanel.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    await expect(ipcMain.handlers.get('wallet:delete-wallet')({ sender: 'chrome' }, 2)).resolves.toEqual({
      success: false,
      error: 'User rejected the request',
      code: 'USER_REJECTED',
    });
    expect(deletionPanel.asked).toEqual([
      // The address the vault's key at 2 signs as, not the one its record stores.
      { sender: 'chrome', index: 2, account: { type: 'mnemonic', address: require('ethers').getAddress(derivedAddress(2)), path: null }, held: { payments: 0, activation: false, executions: 0 } },
    ]);
    deletionPanel.answer = { approved: true };
    await expect(ipcMain.handlers.get('wallet:delete-wallet')({}, 2)).resolves.toEqual({
      success: true,
    });
    // Each removal asks the core which account it is, then removes it: every
    // request the chrome's.
    expect(backend.sim.calls.filter(([method]) => method === 'accounts.remove')).toEqual([
      ['accounts.remove', 'chrome'],
      ['accounts.remove', 'chrome'],
    ]);
    expect(backend.sim.calls.filter(([, caller]) => caller !== 'chrome')).toEqual([]);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0]);
  });

  // Codex round 4 on #1563: the payments an account signed that haven't
  // gone through are said in the panel; they don't block the removal.
  // Codex's eighth look at #1566: they are the payments of the address that
  // signs as the account, the one the panel shows: here the key the vault
  // derives at the record's path, not the stale address the record stores.
  test("an account's held payments are counted for the panel, by the address that signs", async () => {
    const STALE = '0xabc0000000000000000000000000000000000002';
    const PATH = "m/44'/60'/0'/0/9";
    const signer = require('ethers').getAddress(require('../../test/helpers/accounts-resolve-core').derivedAddress(2, PATH));
    writeVaultMeta({
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000000' },
        { index: 2, name: 'Trading Wallet', address: STALE, path: PATH },
      ],
    });
    // One mined (a receipt): no longer in Payments waiting, so not counted
    // (Codex round 5 on #1563); one from the stale stored address, which
    // isn't this account's.
    deletionPanel.held = [
      { intentId: 'a', sender: signer.toLowerCase(), context: { kind: 'wallet-send' } },
      { intentId: 'b', sender: signer.toLowerCase(), context: { kind: 'dapp-send' } },
      { intentId: 'c', sender: signer.toLowerCase(), context: { kind: 'wallet-send' }, receipt: 'mined' },
      { intentId: 'd', sender: STALE, context: { kind: 'wallet-send' } },
      { intentId: 'e', sender: '0x0000000000000000000000000000000000000009', context: { kind: 'wallet-send' } },
    ];
    await identityManager.deleteDerivedWallet(2, 'chrome', { sender: 'chrome' });
    expect(deletionPanel.asked[0]).toMatchObject({
      account: { type: 'mnemonic', address: signer, path: PATH },
      held: { payments: 2, activation: false, executions: 0 },
    });
  });

  // freedom-browser #1566, option B: the removal asks the core which
  // account it is (`accounts.resolve`), and reads no metadata of its own.
  const removes = () => backend.sim.calls.filter(([method]) => method === 'accounts.remove').length;
  const MAIN_ROW = { index: 0, name: 'Main Wallet', address: `0x${'1'.repeat(40)}` };
  const SPARE = `0x${'2'.repeat(40)}`;
  const UNREADABLE = "Freedom couldn't read this account's details, so nothing was removed. Try again.";

  // Codex rounds 4, 6 and 7 on #1563: accounts the core can't read now are
  // no answer: never "no such account", never a removal.
  test.each([
    ['a read the OS failed (storage)', () => {
      backend.accounts.resolve = jest.fn(async () => {
        throw Object.assign(new Error('storage'), { code: 'storage' });
      });
    }],
    ['a reply too large to say (state unknown)', () => {
      backend.accounts.resolve = jest.fn(async () => {
        throw Object.assign(new Error('state unknown'), { code: 'state_unknown' });
      });
    }],
    ['a torn file, which the core sets aside', () => fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), '{ torn')],
    ['a top level that is no object', () => fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), '[]')],
    ['a file already set aside', () => {
      const metaPath = path.join(tmpDir, 'vault-meta.json');
      fs.renameSync(metaPath, `${metaPath}.unreadable`);
    }],
  ])("%s: the removal is refused, nothing asked or removed", async (_label, arrange) => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Spare', address: SPARE }] });
    arrange();
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN', message: UNREADABLE });
    expect(removes()).toBe(0);
    expect(deletionPanel.asked).toEqual([]);
  });

  test("before the metadata handoff the core's refusal stands, nothing removed", async () => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Spare', address: SPARE }] });
    backend.sim.moved = false;
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'requirement_unmet' });
    expect(deletionPanel.asked).toEqual([]);
  });

  // Codex rounds 6 and 7 on #1563, and its eighth look at #1566: no file
  // beside the vault is metadata missing, never the account removed; with
  // no vault and no file, there is no such account.
  test('no file beside the vault: unreadable, nothing removed; no vault and no file: not in the wallet', async () => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Spare', address: SPARE }] });
    fs.rmSync(path.join(tmpDir, 'vault-meta.json'));
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN', message: UNREADABLE });
    backend.status.mockResolvedValue({ exists: false, unlocked: false });
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: "This account isn't in your wallet.",
    });
    expect(removes()).toBe(0);
    expect(deletionPanel.asked).toEqual([]);
  });

  // Codex's eighth look at #1566: main's own reading of the active index
  // (a hint for its synchronous reads) never turns a failed read into
  // account 0; the account that acts is the core's.
  test('the active index main reads: none without a file, a throw for one it can\'t read, never 0 for it', async () => {
    const metaPath = path.join(tmpDir, 'vault-meta.json');
    expect(identityManager.getActiveWalletIndex()).toBe(0);
    writeVaultMeta({ activeWalletIndex: 2, derivedWallets: [MAIN_ROW, { index: 2, name: 'Spare', address: SPARE }] });
    expect(identityManager.getActiveWalletIndex()).toBe(2);
    await expect(identityManager.resolveActiveWalletIndex()).resolves.toBe(2);
    fs.writeFileSync(metaPath, '{ torn');
    expect(() => identityManager.getActiveWalletIndex()).toThrow(expect.objectContaining({ code: 'ACCOUNTS_UNAVAILABLE' }));
    await expect(identityManager.resolveActiveWalletIndex()).rejects.toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    fs.writeFileSync(metaPath, JSON.stringify({ activeWalletIndex: 'two' }));
    expect(() => identityManager.getActiveWalletIndex()).toThrow(expect.objectContaining({ code: 'ACCOUNTS_UNAVAILABLE' }));
  });

  // Codex's eighth and ninth looks at #1566: main's display lookup gives no
  // record for a list that isn't one, never a throw before the core's own
  // refusal can be said.
  test('the display lookup: a list that is no list has no record', () => {
    writeVaultMeta({ derivedWallets: { 0: { index: 0, name: 'Main Wallet' } } });
    expect(identityManager.getWalletRecord(0)).toBeNull();
  });

  test("an account not in the wallet is refused, nothing removed", async () => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Spare', address: SPARE }] });
    await expect(identityManager.deleteDerivedWallet(7, 'chrome')).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: "This account isn't in your wallet.",
    });
    expect(removes()).toBe(0);
    expect(deletionPanel.asked).toEqual([]);
  });

  // Codex's fifth look at #1566: two records at one index, in either order,
  // usable or not (the core's `duplicate`): the core would remove both, so
  // nothing is asked or removed.
  test.each([
    ['phone first', [{ index: 1, name: 'Phone', type: 'remote', address: SPARE }, { index: 1, name: 'Spare' }]],
    ['addressless first', [{ index: 1, name: 'Spare' }, { index: 1, name: 'Phone', type: 'remote', address: SPARE }]],
    ['two legacy rows', [{ index: 1, name: 'Spare' }, { index: 1, name: 'Other' }]],
  ])('two records at one index (%s): refused, nothing asked or removed', async (_label, rows) => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, ...rows] });
    await expect(identityManager.deleteDerivedWallet(1, 'chrome')).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: expect.stringMatching(/^Two accounts in your wallet have this account's number/),
    });
    expect(removes()).toBe(0);
    expect(deletionPanel.asked).toEqual([]);
  });

  // The shapes Codex raised on #1566, each as the core reads it: main
  // follows the core's answer, never a reading of its own. A shape the core
  // doesn't read it sets aside: nothing can be said of any account. Account
  // 1 is in none of the others but `duplicate indexes`, where two records
  // claim it.
  const { malformedShapes } = require('../../test/helpers/malformed-vault-meta');
  test.each(malformedShapes(SPARE))('%s: the removal and the key export follow the core', async (_label, text, duplicate, setAside) => {
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), text);
    await expect(identityManager.deleteDerivedWallet(1, 'chrome')).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: setAside ? UNREADABLE : duplicate ? expect.stringMatching(/^Two accounts/) : "This account isn't in your wallet.",
    });
    expect(removes()).toBe(0);
    expect(deletionPanel.asked).toEqual([]);
    // The main wallet is the vault's key at index 0, as the core signs it:
    // its export goes on, unless the file is set aside. Account 1's is
    // refused while two records claim it.
    if (setAside) {
      await expect(identityManager.assertPrivateKeyExportable(0)).rejects.toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    } else {
      await expect(identityManager.assertPrivateKeyExportable(0)).resolves.toBeUndefined();
    }
    if (duplicate) await expect(identityManager.assertPrivateKeyExportable(1)).rejects.toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
  });

  // Codex's fifth look at #1566: an older phone row's address without `0x`
  // is the core's to normalize: the panel shows it checksummed. One with a
  // bad checksum holds no address.
  test('a bare 40-digit hex phone address is shown as the core reads it; a bad checksum is none', async () => {
    const bare = '8ba1f109551bd432803012645ac136ddd64dba72';
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 1000000, name: 'Phone', type: 'remote', address: bare }] });
    deletionPanel.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    await expect(identityManager.deleteDerivedWallet(1000000, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[0]).toMatchObject({ index: 1000000, account: { type: 'remote', address: require('ethers').getAddress(`0x${bare}`) } });
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 1000000, name: 'Phone', type: 'remote', address: '8Ba1f109551bd432803012645ac136ddd64dba72' }] });
    await expect(identityManager.deleteDerivedWallet(1000000, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[1]).toMatchObject({ index: 1000000, account: { type: 'remote', address: null } });
  });

  // Codex's sixth look at #1566: a legacy mnemonic row, before addresses
  // were stored ({ index, name }), is a real account the core still reads.
  // It is removed by its index; its address is the one the core derives
  // while unlocked. Locked, its payments can't be told apart: the panel
  // says their count is unknown (Codex's ninth look at #1566).
  test('a legacy mnemonic row: removed by its index, its address the core derives; locked, its payments unknown', async () => {
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Third' }] });
    deletionPanel.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[0]).toMatchObject({ index: 2, account: { type: 'mnemonic', address: require('ethers').getAddress(derivedAddress(2)) } });
    expect(deletionPanel.asked[0].held).toEqual({ payments: 0, activation: false, executions: 0 });
    await backend.lock();
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[1]).toMatchObject({ index: 2, account: { type: 'mnemonic', address: null }, held: { payments: null } });
    expect(removes()).toBe(0);
  });

  // Codex's ninth look at #1566: the count is the signing key's payments
  // when the core knows that key, and unknown when it doesn't, whatever the
  // reason: a path the vault refuses (no unlock helps, so nothing blocks
  // the removal on it), or a locked vault whose record stores a stale
  // address (a count of the stale address's payments would hide the key's).
  test("payments unknown for a path the vault refuses, unlocked, and for a locked stale address", async () => {
    const STALE = `0x${'a'.repeat(40)}`;
    const signer = require('ethers').getAddress(derivedAddress(3));
    deletionPanel.held = [
      { intentId: 'a', sender: signer.toLowerCase(), context: { kind: 'wallet-send' } },
      { intentId: 'b', sender: STALE, context: { kind: 'wallet-send' } },
    ];
    deletionPanel.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    writeVaultMeta({ derivedWallets: [MAIN_ROW, { index: 2, name: 'Bad path', path: 7 }, { index: 3, name: 'Stale', address: STALE }] });
    await expect(identityManager.deleteDerivedWallet(2, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[0]).toMatchObject({ index: 2, held: { payments: null } });
    // Unlocked, the stale record's key is known: its own payment counted.
    await expect(identityManager.deleteDerivedWallet(3, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[1]).toMatchObject({ index: 3, account: { address: signer }, held: { payments: 1 } });
    // Locked: the stored address is shown, its payments unknown.
    await backend.lock();
    await expect(identityManager.deleteDerivedWallet(3, 'chrome')).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(deletionPanel.asked[2]).toMatchObject({ index: 3, account: { address: require('ethers').getAddress(STALE) }, held: { payments: null } });
    expect(removes()).toBe(0);
  });

  // A key export asks the core which account signs at the index: a device
  // account, one gone, a Safe, a path the vault refuses and two records at
  // the index export nothing; accounts it can't read now neither.
  test('a key export asks the core: only a vault account it signs as exports', async () => {
    writeVaultMeta({
      derivedWallets: [
        MAIN_ROW,
        { index: 2, name: 'Spare', address: SPARE },
        { index: 3, name: 'Bad path', path: 7, address: `0x${'3'.repeat(40)}` },
        { index: 4, name: 'One', address: `0x${'4'.repeat(40)}` },
        { index: 4, name: 'Two', address: `0x${'5'.repeat(40)}` },
        { index: 1000000, name: 'Phone', type: 'remote', address: `0x${'6'.repeat(40)}` },
        { index: 1000001, name: 'Safe', type: 'safe', address: `0x${'7'.repeat(40)}`, owners: [0], threshold: 1 },
      ],
    });
    await expect(identityManager.assertPrivateKeyExportable(2)).resolves.toBeUndefined();
    await expect(identityManager.assertPrivateKeyExportable(3)).rejects.toThrow(/derivation path/);
    await expect(identityManager.assertPrivateKeyExportable(4)).rejects.toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
    for (const index of [1000000, 1000001, 1000002]) {
      await expect(identityManager.assertPrivateKeyExportable(index)).rejects.toThrow(/no exportable private key/);
    }
    backend.accounts.resolve = jest.fn(async () => {
      throw Object.assign(new Error('storage'), { code: 'storage' });
    });
    await expect(identityManager.assertPrivateKeyExportable(2)).rejects.toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
  });
});

describe('identity-manager ledger accounts', () => {
  let tmpDir;
  let envSnapshot;
  let identityManager;
  let backend;
  let phone;

  const LEDGER_ADDRESS = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const LEDGER_PATH = "44'/60'/0'/0/0";
  const HARDWARE_INDEX_BASE = 1000000;

  // Main's bridge is the real one, over fake phone panels, for the connect
  // answer it keeps (design 0012, "One scan"); only main's account check
  // goes to the fake phone.
  let bridge;
  let panels;
  let ipc;
  const chromes = new Map();
  const loadIdentityManager = () => {
    // Vault locked — ledger ops must not need it.
    backend = makeVaultBackendMock({ unlocked: false });
    const loaded = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      BrowserWindow: {
        getAllWindows: jest.fn(() => [...chromes.values()]),
        fromWebContents: (contents) => [...chromes.values()].find((win) => win.webContents === contents) ?? null,
      },
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./wallet/remote/bridge')]: () => ({
          ...jest.requireActual('./wallet/remote/bridge'),
          requestAccountCheck: phone.requestAccountCheck,
        }),
      },
    });
    panels = require('../../test/helpers/fake-phone-panels').installFakePhonePanels();
    bridge = require('./wallet/remote/bridge');
    bridge.registerRemoteSignerIpc();
    ipc = loaded.ipcMain;
    return loaded;
  };

  /** Chrome window `id`: its BrowserWindow, its chrome's webContents. */
  function chrome(id) {
    if (!chromes.has(id)) {
      chromes.set(id, { id, isDestroyed: () => false, webContents: { id: 500 + id, isDestroyed: () => false } });
    }
    return chromes.get(id);
  }

  /**
   * The phone answers window `id`'s connect job with `accounts`, in the
   * window's phone panel: the chrome's `remote-signer:connect` and the
   * panel's `phone:response`, through main's bridge.
   */
  async function connectPhone(id, accounts = [phone.wallet.address]) {
    const win = chrome(id);
    const answer = ipc.handlers.get('remote-signer:connect')({ sender: win.webContents });
    const record = panels.recordOf(win);
    const [job] = panels.of(record, 'phone:job').slice(-1);
    ipc.listeners.get('phone:response')({ sender: { id: record.contentsId } }, { jobId: job.jobId, result: accounts });
    return answer;
  }

  /** The add as the chrome of window `id` asks for it (`wallet:add-remote-wallet`). */
  const addFrom = (id, name, address) =>
    ipc.handlers.get('wallet:add-remote-wallet')({ sender: chrome(id).webContents }, name, address);

  // The phone jobs that went to window `id`'s panel, by kind.
  const jobsSentTo = (id) => panels.of(panels.recordOf(chrome(id)), 'phone:job').map((job) => job.kind);

  const WINDOW = 1;
  const OTHER_WINDOW = 2;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-ledger-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    phone = makePhone();
    chromes.clear();
    identityManager = loadIdentityManager().mod;
  });

  afterEach(() => {
    jest.useRealTimers();
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeVaultMeta(meta) {
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  function seedMainWallet() {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
      ],
    });
  }

  describe('the add (design 0016 `ledger.add`; the only add since LDG-3’s PR 14)', () => {
    const coreRecord = (name, index) => ({
      index: HARDWARE_INDEX_BASE,
      name,
      address: LEDGER_ADDRESS,
      type: 'ledger',
      path: `44'/60'/${index}'/0/0`,
      addressCheck: 'matched',
    });

    function loadOnCore(addAccount) {
      const core = makeVaultBackendMock({ unlocked: false });
      const addLedger = jest.spyOn(core.accounts, 'addLedger');
      const { mod, ipcMain } = loadMainModule(require.resolve('./identity-manager'), {
        userDataDir: tmpDir,
        extraMocks: {
          ...vaultBackendMocks(core),
          [require.resolve('./wallet/ledger/core-accounts')]: () => ({ addAccount }),
        },
      });
      mod.registerIdentityIpc();
      return { mod, ipcMain, addLedger };
    }

    test('the add takes (name, scheme, index) and answers the core’s record; main writes nothing', async () => {
      seedMainWallet();
      const addAccount = jest.fn(async ({ name, index }) => coreRecord(name, index));
      const { ipcMain, addLedger } = loadOnCore(addAccount);

      await expect(ipcMain.invoke('wallet:add-ledger-wallet', 'My Stax', 'live', 2)).resolves.toEqual({
        success: true,
        wallet: coreRecord('My Stax', 2),
      });
      expect(addAccount).toHaveBeenCalledWith({ name: 'My Stax', scheme: 'live', index: 2 });
      // No address taken from the chrome, and no accounts.add_ledger.
      expect(addLedger).not.toHaveBeenCalled();
      expect(readVaultMeta().derivedWallets).toHaveLength(1);
    });

    test('an address and a path from the chrome are no add: (name, address, path) goes to the core as a scheme and an index, which it refuses', async () => {
      seedMainWallet();
      const addAccount = jest.fn(async () =>
        Promise.reject(Object.assign(new Error('Unknown derivation scheme'), { code: 'invalid_argument' }))
      );
      const { mod, ipcMain, addLedger } = loadOnCore(addAccount);
      await expect(
        ipcMain.invoke('wallet:add-ledger-wallet', 'Planted', LEDGER_ADDRESS, LEDGER_PATH)
      ).resolves.toMatchObject({ success: false });
      expect(addAccount).toHaveBeenCalledWith({ name: 'Planted', scheme: LEDGER_ADDRESS, index: LEDGER_PATH });
      expect(addLedger).not.toHaveBeenCalled();
      // The JS add, which took the chrome's address and checked it on the
      // device itself, is gone.
      expect(mod.addLedgerWallet).toBeUndefined();
      expect(readVaultMeta().derivedWallets).toHaveLength(1);
    });

    test('a refusal carries its code', async () => {
      seedMainWallet();
      const rejected = Object.assign(new Error('Request rejected on the Ledger device.'), {
        code: 'LEDGER_USER_REJECTED',
      });
      const { ipcMain, addLedger } = loadOnCore(jest.fn(async () => Promise.reject(rejected)));

      await expect(ipcMain.invoke('wallet:add-ledger-wallet', 'No', 'legacy', 0)).resolves.toEqual({
        success: false,
        error: 'Request rejected on the Ledger device.',
        code: 'LEDGER_USER_REJECTED',
      });
      expect(addLedger).not.toHaveBeenCalled();
    });
  });

  test('a record added before the device check starts unchecked and is never deleted (#1065)', async () => {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        {
          index: HARDWARE_INDEX_BASE,
          name: 'Old',
          address: LEDGER_ADDRESS,
          type: 'ledger',
          path: LEDGER_PATH,
        },
        {
          index: HARDWARE_INDEX_BASE + 1,
          name: 'Checked',
          address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          type: 'ledger',
          path: "44'/60'/1'/0/0",
          addressCheck: 'matched',
        },
      ],
    });

    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      addressCheck: 'unchecked',
    });
    expect(identityManager.getLedgerRecordsToCheck().map((record) => record.index)).toEqual([
      HARDWARE_INDEX_BASE,
    ]);

    // A device that doesn't hold it marks it mismatched, and keeps it.
    expect(await identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE, false)).toBe(
      'mismatched'
    );
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      address: LEDGER_ADDRESS,
      addressCheck: 'mismatched',
    });
    expect(identityManager.getLedgerRecordsToCheck().map((record) => record.index)).toEqual([
      HARDWARE_INDEX_BASE,
    ]);

    // One that does makes it matched.
    expect(await identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE, true)).toBe(
      'matched'
    );
    expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });
    expect(identityManager.getLedgerRecordsToCheck()).toEqual([]);

    // A matched record stays matched: a later device that doesn't hold it
    // is another Ledger.
    expect(await identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE + 1, false)).toBe(
      'matched'
    );
    expect(readVaultMeta().derivedWallets[2]).toMatchObject({ addressCheck: 'matched' });

    // Only Ledger records carry the state.
    expect(await identityManager.recordLedgerAddressCheck(0, true)).toBeNull();
    expect(readVaultMeta().derivedWallets[0]).not.toHaveProperty('addressCheck');
  });

  test("a Ledger check and a phone check each keep only their own kind's records (#1065, #1078)", async () => {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        {
          index: HARDWARE_INDEX_BASE,
          name: 'Old Ledger',
          address: LEDGER_ADDRESS,
          type: 'ledger',
          path: LEDGER_PATH,
        },
        {
          index: HARDWARE_INDEX_BASE + 1,
          name: 'Old Phone',
          address: phone.wallet.address,
          type: 'remote',
        },
      ],
      nextHardwareWalletIndex: HARDWARE_INDEX_BASE + 2,
    });

    // Both kinds read the same states.
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      addressCheck: 'unchecked',
    });
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE + 1)).toMatchObject({
      addressCheck: 'unchecked',
    });

    // A Ledger's answer can't mark a phone record, nor a phone's a Ledger one.
    expect(
      await identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE + 1, true)
    ).toBeNull();
    expect(await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, true)).toBeNull();
    expect(readVaultMeta().derivedWallets[1]).not.toHaveProperty('addressCheck');
    expect(readVaultMeta().derivedWallets[2]).not.toHaveProperty('addressCheck');

    // Each kind's own check marks its own record, and only that one. The
    // chrome's windows hear each change, so their wallet lists are read again.
    const send = jest.fn();
    require('electron').BrowserWindow.getAllWindows = jest.fn(() => [
      { isDestroyed: () => false, webContents: { send } },
      { isDestroyed: () => true },
    ]);
    expect(await identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE, false)).toBe(
      'mismatched'
    );
    expect(await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE + 1, true)).toBe(
      'matched'
    );
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      addressCheck: 'mismatched',
    });
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE + 1)).toMatchObject({
      addressCheck: 'matched',
    });
    expect(identityManager.getLedgerRecordsToCheck().map((record) => record.index)).toEqual([
      HARDWARE_INDEX_BASE,
    ]);
    expect(send.mock.calls).toEqual([['wallet:records-changed'], ['wallet:records-changed']]);
    // The same answer again changes nothing, and says nothing.
    await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE + 1, true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('getDerivedWallets returns the stored device address without derivation', async () => {
    seedMainWallet();
    await addLedgerRecord(backend, 'My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    const wallets = await identityManager.getDerivedWallets();

    expect(wallets).toEqual([
      expect.objectContaining({ index: 0, type: 'mnemonic' }),
      expect.objectContaining({
        index: HARDWARE_INDEX_BASE,
        type: 'ledger',
        address: LEDGER_ADDRESS,
        path: LEDGER_PATH,
      }),
    ]);
  });

  test('getWalletRecord normalizes type and exposes the ledger path', async () => {
    seedMainWallet();
    await addLedgerRecord(backend, 'My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    expect(identityManager.getWalletRecord(0)).toMatchObject({ type: 'mnemonic' });
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      type: 'ledger',
      address: LEDGER_ADDRESS,
      path: LEDGER_PATH,
    });
    expect(identityManager.getWalletRecord(99)).toBeNull();
  });

  test('getActiveWalletAddress returns the device address for an active ledger account', async () => {
    seedMainWallet();
    const wallet = await addLedgerRecord(backend, 'My Stax', LEDGER_ADDRESS, LEDGER_PATH);
    await identityManager.setActiveWalletIndex(wallet.index);

    await expect(identityManager.getActiveWalletAddress()).resolves.toBe(LEDGER_ADDRESS);
  });

  describe('adding a phone account: one scan (freedom-core design 0012, "One scan")', () => {
    test("an address of the window's connect answer is added unchecked, with no phone job", async () => {
      seedMainWallet();
      await expect(connectPhone(WINDOW)).resolves.toEqual({ accounts: [phone.wallet.address] });

      const wallet = await identityManager.addRemoteWallet('', phone.wallet.address, WINDOW);

      // The record as the core writes it: no addressCheck, which reads unchecked.
      expect(wallet).toEqual({
        index: HARDWARE_INDEX_BASE,
        name: 'Phone 1',
        address: phone.wallet.address,
        type: 'remote',
      });
      expect(readVaultMeta().derivedWallets[1]).toEqual(wallet);
      expect(identityManager.getWalletRecord(wallet.index)).toMatchObject({ addressCheck: 'unchecked' });
      // The connect job was the only phone job: no account check, no second code.
      expect(jobsSentTo(WINDOW)).toEqual(['connect']);
      expect(phone.requestAccountCheck).not.toHaveBeenCalled();
    });

    test("the address goes to the core as the phone answered it, whatever the chrome's case", async () => {
      seedMainWallet();
      await connectPhone(WINDOW);

      await identityManager.addRemoteWallet('Mine', phone.wallet.address.toLowerCase(), WINDOW);

      expect(backend.sim.calls.filter(([method]) => method === 'accounts.add_remote')).toHaveLength(1);
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({ name: 'Mine', address: phone.wallet.address });
    });

    test("an address that isn't in the window's connect answer is refused, and nothing is written", async () => {
      seedMainWallet();
      const before = readVaultMeta();
      const { Wallet } = require('ethers');
      const stranger = new Wallet(STRANGER_KEY).address;
      await connectPhone(WINDOW);

      await expect(identityManager.addRemoteWallet('Planted', stranger, WINDOW)).rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_UNPROVEN',
        message:
          "This account wasn't added: your phone hasn't shared it in this window in the last 10 minutes. Connect your phone again, then pick the account.",
      });
      expect(readVaultMeta()).toEqual(before);
      expect(backend.sim.calls.some(([method]) => method === 'accounts.add_remote')).toBe(false);
      // The phone's own account still adds.
      await expect(identityManager.addRemoteWallet('', phone.wallet.address, WINDOW)).resolves.toMatchObject({
        address: phone.wallet.address,
      });
    });

    test('with no connect answer, nothing is added', async () => {
      seedMainWallet();
      const before = readVaultMeta();

      for (const windowId of [WINDOW, null, undefined]) {
        await expect(
          identityManager.addRemoteWallet('Planted', phone.wallet.address, windowId)
        ).rejects.toMatchObject({ code: 'REMOTE_ADDRESS_UNPROVEN' });
      }
      expect(readVaultMeta()).toEqual(before);
    });

    test("another window's connect answer doesn't count", async () => {
      seedMainWallet();
      const before = readVaultMeta();
      await connectPhone(OTHER_WINDOW);

      await expect(
        identityManager.addRemoteWallet('Planted', phone.wallet.address, WINDOW)
      ).rejects.toMatchObject({ code: 'REMOTE_ADDRESS_UNPROVEN' });
      expect(readVaultMeta()).toEqual(before);
      // In its own window it adds.
      await expect(
        identityManager.addRemoteWallet('', phone.wallet.address, OTHER_WINDOW)
      ).resolves.toMatchObject({ address: phone.wallet.address });
    });

    test('a connect answer adds for 10 minutes, and no longer', async () => {
      jest.useFakeTimers({ now: Date.UTC(2026, 11, 7, 12), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      seedMainWallet();
      const { Wallet } = require('ethers');
      const second = new Wallet(STRANGER_KEY).address;
      await connectPhone(WINDOW);
      jest.advanceTimersByTime(10 * 60 * 1000 - 1);
      await expect(identityManager.addRemoteWallet('', phone.wallet.address, WINDOW)).resolves.toMatchObject({
        address: phone.wallet.address,
      });

      await connectPhone(WINDOW, [second]);
      jest.advanceTimersByTime(10 * 60 * 1000);
      const before = readVaultMeta();
      await expect(identityManager.addRemoteWallet('', second, WINDOW)).rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });
      expect(readVaultMeta()).toEqual(before);
    });

    test('an answer adds one account, and goes with a new connect job and with its window', async () => {
      seedMainWallet();
      const { Wallet } = require('ethers');
      const second = new Wallet(STRANGER_KEY).address;
      // Used up once it has added an account.
      await connectPhone(WINDOW, [phone.wallet.address, second]);
      await identityManager.addRemoteWallet('', phone.wallet.address, WINDOW);
      await expect(identityManager.addRemoteWallet('', second, WINDOW)).rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });

      // A new connect job drops it as it starts, before the phone answers.
      await connectPhone(WINDOW, [second]);
      const pending = ipc.handlers.get('remote-signer:connect')({ sender: chrome(WINDOW).webContents });
      await expect(identityManager.addRemoteWallet('', second, WINDOW)).rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });
      ipc.listeners.get('remote-signer:connect-cancel')({ sender: chrome(WINDOW).webContents });
      await expect(pending).resolves.toMatchObject({ error: { code: 'REMOTE_USER_CANCELLED' } });

      // The window closing (its panel goes) drops it.
      await connectPhone(WINDOW, [second]);
      await panels.gone(panels.recordOf(chrome(WINDOW)));
      await expect(identityManager.addRemoteWallet('', second, WINDOW)).rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });
      expect(readVaultMeta().derivedWallets).toHaveLength(2);
    });

    test("a failed core write keeps the answer: the retry adds with it, with no new scan, and not once it's 10 minutes old", async () => {
      jest.useFakeTimers({ now: Date.UTC(2026, 11, 10, 12), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      seedMainWallet();
      identityManager.registerIdentityIpc();
      const unavailable = () => Object.assign(new Error('The identity core is restarting'), { code: 'core_unavailable' });
      const addRemote = jest.spyOn(backend.accounts, 'addRemote');
      await connectPhone(WINDOW);
      const before = readVaultMeta();

      // The core's write fails: the chrome hears it, nothing is written.
      addRemote.mockRejectedValueOnce(unavailable());
      await expect(addFrom(WINDOW, 'My Phone', phone.wallet.address.toLowerCase())).resolves.toEqual({
        success: false,
        error: 'The identity core is restarting',
        code: 'core_unavailable',
      });
      expect(readVaultMeta()).toEqual(before);
      // The chrome's retry adds it from the same answer, as the phone answered it.
      jest.advanceTimersByTime(60 * 1000);
      await expect(addFrom(WINDOW, 'My Phone', phone.wallet.address.toLowerCase())).resolves.toEqual({
        success: true,
        wallet: { index: HARDWARE_INDEX_BASE, name: 'My Phone', address: phone.wallet.address, type: 'remote' },
      });
      expect(addRemote.mock.calls.map(([params]) => params)).toEqual([
        { name: 'My Phone', address: phone.wallet.address },
        { name: 'My Phone', address: phone.wallet.address },
      ]);
      expect(jobsSentTo(WINDOW)).toEqual(['connect']);
      // Used up by the write that succeeded.
      const { Wallet } = require('ethers');
      const second = new Wallet(STRANGER_KEY).address;
      await connectPhone(WINDOW, [second, phone.wallet.address]);
      addRemote.mockRejectedValueOnce(unavailable());
      await expect(addFrom(WINDOW, '', second)).resolves.toMatchObject({ success: false, code: 'core_unavailable' });
      // A failed write doesn't extend the answer's 10 minutes.
      jest.advanceTimersByTime(10 * 60 * 1000);
      const unchanged = readVaultMeta();
      await expect(addFrom(WINDOW, '', second)).resolves.toMatchObject({
        success: false,
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });
      expect(readVaultMeta()).toEqual(unchanged);
      expect(addRemote).toHaveBeenCalledTimes(3);
      expect(jobsSentTo(WINDOW)).toEqual(['connect', 'connect']);
    });

    test('the add IPC takes the window from its sender, and answers a refusal with its code', async () => {
      seedMainWallet();
      identityManager.registerIdentityIpc();
      await connectPhone(WINDOW);

      await expect(addFrom(OTHER_WINDOW, 'Planted', phone.wallet.address)).resolves.toMatchObject({
        success: false,
        code: 'REMOTE_ADDRESS_UNPROVEN',
      });
      // A sender that is no window's chrome names no window.
      await expect(
        ipc.handlers.get('wallet:add-remote-wallet')({ sender: { id: 31 } }, 'Planted', phone.wallet.address)
      ).resolves.toMatchObject({ success: false, code: 'REMOTE_ADDRESS_UNPROVEN' });
      await expect(addFrom(WINDOW, 'My Phone', phone.wallet.address)).resolves.toEqual({
        success: true,
        wallet: { index: HARDWARE_INDEX_BASE, name: 'My Phone', address: phone.wallet.address, type: 'remote' },
      });
    });

    test('bad addresses and duplicates across account types are refused first, the answer kept', async () => {
      seedMainWallet();
      await addLedgerRecord(backend, 'My Stax', LEDGER_ADDRESS, LEDGER_PATH);
      await connectPhone(WINDOW, [LEDGER_ADDRESS, phone.wallet.address]);

      await expect(identityManager.addRemoteWallet('Bad', '0x123', WINDOW)).rejects.toThrow(
        'Invalid Phone account address'
      );
      // The same address already added as a Ledger account is still a duplicate.
      await expect(
        identityManager.addRemoteWallet('Again', LEDGER_ADDRESS.toLowerCase(), WINDOW)
      ).rejects.toThrow(/already in your wallet list/);
      // Neither used the answer up.
      await expect(identityManager.addRemoteWallet('', phone.wallet.address, WINDOW)).resolves.toMatchObject({
        address: phone.wallet.address,
      });
      expect(phone.requestAccountCheck).not.toHaveBeenCalled();
    });

    test('remote accounts behave like device accounts across the record seams', async () => {
      seedMainWallet();
      const address = phone.wallet.address;
      await connectPhone(WINDOW);
      const wallet = await identityManager.addRemoteWallet('My Phone', address, WINDOW);

      expect(identityManager.getWalletRecord(wallet.index)).toMatchObject({
        type: 'remote',
        address,
        addressCheck: 'unchecked',
      });

      await identityManager.setActiveWalletIndex(wallet.index);
      await expect(identityManager.getActiveWalletAddress()).resolves.toBe(address);

      const wallets = await identityManager.getDerivedWallets();
      expect(wallets[1]).toMatchObject({ type: 'remote', address, addressCheck: 'unchecked' });
    });

    test('Check on Phone then matches the new account', async () => {
      seedMainWallet();
      await connectPhone(WINDOW);
      const wallet = await identityManager.addRemoteWallet('My Phone', phone.wallet.address, WINDOW);

      await expect(identityManager.checkRemoteWallet(wallet.index)).resolves.toMatchObject({
        addressCheck: 'matched',
      });
      expect(phone.requestAccountCheck).toHaveBeenCalledWith(
        expect.objectContaining({ walletIndex: wallet.index, address: phone.wallet.address, purpose: 'account-check' })
      );
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });
    });
  });

  describe('a phone record added before the check (#1078)', () => {
    const seedOldPhone = (extra = {}) =>
      writeVaultMeta({
        activeWalletIndex: 0,
        addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
          {
            index: HARDWARE_INDEX_BASE,
            name: 'Old Phone',
            address: phone.wallet.address,
            type: 'remote',
            ...extra,
          },
        ],
        nextHardwareWalletIndex: HARDWARE_INDEX_BASE + 1,
      });

    test('starts unchecked, becomes mismatched and then matched, and is never deleted', async () => {
      seedOldPhone();

      expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
        addressCheck: 'unchecked',
      });

      expect(await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, false)).toBe(
        'mismatched'
      );
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({
        address: phone.wallet.address,
        addressCheck: 'mismatched',
      });

      expect(await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, true)).toBe(
        'matched'
      );
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });

      // A matched record stays matched: a later answer from another account
      // is the phone on another account.
      expect(await identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, false)).toBe(
        'matched'
      );
      expect(readVaultMeta().derivedWallets).toHaveLength(2);

      // Only phone records carry the state.
      expect(await identityManager.recordRemoteAddressCheck(0, true)).toBeNull();
      expect(readVaultMeta().derivedWallets[0]).not.toHaveProperty('addressCheck');
    });

    test('checkRemoteWallet keeps a match', async () => {
      seedOldPhone();

      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE)).resolves.toMatchObject({
        index: HARDWARE_INDEX_BASE,
        addressCheck: 'matched',
      });
      expect(phone.requestAccountCheck).toHaveBeenCalledWith(
        expect.objectContaining({ walletIndex: HARDWARE_INDEX_BASE, purpose: 'account-check' })
      );
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });
    });

    test('checkRemoteWallet marks a phone on another account mismatched, and keeps the record', async () => {
      seedOldPhone();
      const { Wallet } = require('ethers');
      phone.wallet = new Wallet(STRANGER_KEY);
      const oldAddress = new Wallet(PHONE_KEY).address;

      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE)).resolves.toMatchObject({
        addressCheck: 'mismatched',
      });
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({
        name: 'Old Phone',
        address: oldAddress,
        addressCheck: 'mismatched',
      });
    });

    test('checkRemoteWallet leaves the record as it was when no answer comes', async () => {
      seedOldPhone();
      const before = readVaultMeta();
      phone.answer = async () => {
        throw Object.assign(new Error('timeout'), { code: 'REMOTE_TIMEOUT' });
      };

      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE)).rejects.toMatchObject({
        code: 'REMOTE_TIMEOUT',
      });
      expect(readVaultMeta()).toEqual(before);
    });

    test('checkRemoteWallet only checks phone records', async () => {
      seedOldPhone();
      await expect(identityManager.checkRemoteWallet(0)).rejects.toThrow(/not a phone account/);
      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE + 5)).rejects.toThrow(
        /not a phone account/
      );
      expect(phone.requestAccountCheck).not.toHaveBeenCalled();
    });

    test('the check IPC answers with the state, or the failure and its code', async () => {
      seedOldPhone();
      const { mod, ipcMain } = loadIdentityManager();
      mod.registerIdentityIpc();

      await expect(
        ipcMain.invoke('wallet:check-remote-wallet', HARDWARE_INDEX_BASE)
      ).resolves.toMatchObject({
        success: true,
        wallet: { index: HARDWARE_INDEX_BASE, addressCheck: 'matched' },
      });

      phone.answer = async () => {
        throw Object.assign(new Error('Request cancelled.'), { code: 'REMOTE_USER_CANCELLED' });
      };
      await expect(
        ipcMain.invoke('wallet:check-remote-wallet', HARDWARE_INDEX_BASE)
      ).resolves.toEqual({
        success: false,
        error: 'Request cancelled.',
        code: 'REMOTE_USER_CANCELLED',
      });
    });
  });
});

describe('identity-manager safe accounts', () => {
  let tmpDir;
  let envSnapshot;
  let identityManager;
  let ownerIndexes;
  let backend;
  let phone;

  const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const LEDGER_ADDRESS = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const SALT = '20260710';
  const PHONE_WINDOW = 1;
  // The intent journal's held intents, by key (transaction-service.js), and
  // the panel's answers to a Safe's removal (wallet-approvals.js).
  let journal;
  let removals;
  // The journal's held entries, as intent-store.js views (a recovered one may
  // have no handoff at all).
  const heldViews = () =>
    [...journal.held].map((key) => ({
      intentId: key,
      context: { key },
      sender: '0x0000000000000000000000000000000000000001',
      fields: { to: journal.to?.[key] ?? null },
      handoffCount: 0,
      handoffs: [],
    }));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-safe-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    phone = makePhone();
    journal = { held: new Set(), fails: false };
    removals = { asked: [], answer: { approved: true } };
    // Vault locked — safe ops must not need it.
    backend = makeVaultBackendMock({ unlocked: false });
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./wallet/transaction-service')]: () => ({
          heldIntentFor: async (key) => {
            if (journal.fails) throw new Error('the journal is not ready');
            return journal.held.has(key) ? { intentId: 'held-deploy', key } : null;
          },
        }),
        [require.resolve('./approvals/wallet-approvals')]: () => ({
          getWalletApprovals: () => ({
            confirmAccountRemoval: async (request) => {
              removals.asked.push(request);
              return removals.answer;
            },
          }),
        }),
        [require.resolve('./wallet/intent-store')]: () => ({
          ...jest.requireActual('./wallet/intent-store'),
          getIntentStore: () => ({
            ready: Promise.resolve(),
            held: async () => {
              if (journal.fails) throw new Error('the journal is not ready');
              return heldViews();
            },
          }),
        }),
        [require.resolve('./wallet/intent-ipc')]: () => ({ waitingIntents: async () => heldViews() }),
        // The Safe suite's own feed store: no account is a Swarm publisher.
        [require.resolve('./swarm/feed-store')]: () => ({
          coreOps: { getEthereumWalletIdentityReferences: async () => [] },
        }),
        [require.resolve('./wallet/remote/bridge')]: () => ({
          requestAccountCheck: phone.requestAccountCheck,
          // The phone answered every address to window 1's connect job (the
          // ledger accounts' suite runs the bridge's own connect answer).
          addFromConnectAnswer: async (windowId, address, add) => {
            if (windowId !== PHONE_WINDOW) throw Object.assign(new Error('unproven'), { code: 'REMOTE_ADDRESS_UNPROVEN' });
            return add(require('ethers').getAddress(address));
          },
        }),
      },
    }).mod;
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeVaultMeta(meta) {
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  async function seedOwners() {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
      ],
    });
    const ledger = await addLedgerRecord(backend, 'My Stax', LEDGER_ADDRESS, "44'/60'/0'/0/0");
    ownerIndexes = [0, ledger.index];
  }

  // A Safe record as the identity core writes it (`safe.create`, design
  // 0016; main writes no record itself): the simulated core's
  // `accounts.add_safe`.
  const addSafe = (name = 'Joint', overrides = {}) =>
    backend.accounts.addSafe({
      name,
      address: SAFE_ADDRESS,
      owners: ownerIndexes,
      threshold: 1,
      saltNonce: SALT,
      ...overrides,
    });

  // A pending SafeTx as the core keeps it (its Safe steps write
  // safe-pending.json; main writes nothing), loaded into main's copy.
  async function seedPending(index, entry) {
    fs.writeFileSync(path.join(tmpDir, 'safe-pending.json'), JSON.stringify({ [index]: entry }, null, 2), 'utf-8');
    await require('./wallet/safe/pending-store').ready;
  }
  // The pending SafeTx finished or discarded on its board: the core's store empty.
  function clearPending() {
    fs.writeFileSync(path.join(tmpDir, 'safe-pending.json'), JSON.stringify({}, null, 2), 'utf-8');
  }

  test('a new phone owner is refused until its phone answers for it: Check on Phone, or a verified signature', async () => {
    await seedOwners();
    const { Wallet } = require('ethers');
    // Both added in one scan (design 0012, "One scan"): unchecked.
    const checked = await identityManager.addRemoteWallet('Checked Phone', phone.wallet.address, PHONE_WINDOW);
    const signed = await identityManager.addRemoteWallet('Signing Phone', new Wallet(STRANGER_KEY).address, PHONE_WINDOW);
    for (const owner of [checked, signed]) {
      expect(identityManager.getWalletRecord(owner.index)).toMatchObject({ addressCheck: 'unchecked' });
      await expect(addSafe('Joint', { owners: [0, owner.index] })).rejects.toMatchObject({
        code: 'REMOTE_ACCOUNT_UNCHECKED',
        message: `"${owner.name}" can't own a Safe until it has been checked on your phone. Select it, open Wallet Settings and choose Check on Phone, then try again.`,
      });
    }
    expect(readVaultMeta().derivedWallets.some((wallet) => wallet.type === 'safe')).toBe(false);

    // Check on Phone: the phone signs main's challenge as the account.
    await expect(identityManager.checkRemoteWallet(checked.index)).resolves.toMatchObject({
      addressCheck: 'matched',
    });
    await expect(addSafe('Joint', { owners: [0, checked.index] })).resolves.toMatchObject({
      type: 'safe',
      owners: [0, checked.index],
    });

    // A phone signature main verified for the account: wallet/signers.js
    // keeps its outcome (recordRemoteAddressCheck; signers.test.js).
    await identityManager.recordRemoteAddressCheck(signed.index, true);
    await expect(
      addSafe('Second', { address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', owners: [0, signed.index] })
    ).resolves.toMatchObject({ type: 'safe', owners: [0, signed.index] });
  });

  test('record seams expose the safe fields', async () => {
    await seedOwners();
    const wallet = await addSafe();

    expect(identityManager.getWalletRecord(wallet.index)).toMatchObject({
      type: 'safe',
      address: SAFE_ADDRESS,
      owners: ownerIndexes,
      threshold: 1,
      saltNonce: SALT,
      deployed: {},
    });

    const wallets = await identityManager.getDerivedWallets();
    expect(wallets[2]).toMatchObject({ type: 'safe', owners: ownerIndexes, threshold: 1 });
  });

  test('a deployed mark from a release before #1066 reads as not deployed until marked again', async () => {
    await seedOwners();
    const wallet = await addSafe();
    // Before #1066, one endpoint's eth_getCode answer stored a bare `true`.
    const meta = readVaultMeta();
    meta.derivedWallets[2].deployed = { 100: true, 8453: true };
    writeVaultMeta(meta);

    expect(identityManager.getWalletRecord(wallet.index).deployed).toEqual({});
    const listed = (await identityManager.getDerivedWallets()).find(
      (w) => w.index === wallet.index
    );
    expect(listed.deployed).toEqual({});
    // Nothing is deleted: the record and its old mark stay on disk.
    expect(readVaultMeta().derivedWallets[2]).toMatchObject({
      type: 'safe',
      address: SAFE_ADDRESS,
      deployed: { 100: true, 8453: true },
    });

    // A verified check marks it again (the core's, at safe.deployed), on
    // that chain only.
    await backend.accounts.markSafeDeployed(wallet.index, 100);
    expect(identityManager.getWalletRecord(wallet.index).deployed).toEqual({ 100: true });
    expect(readVaultMeta().derivedWallets[2].deployed).toEqual({
      100: { verified: true },
      8453: true,
    });
  });

  test('an owner of a safe cannot be deleted while the safe exists', async () => {
    await seedOwners();
    const safe = await addSafe();

    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1])).rejects.toThrow(
      /owner of "Joint"/
    );

    // deleting the safe frees its owners
    await identityManager.deleteDerivedWallet(safe.index);
    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1])).resolves.toBeUndefined();
  });

  // Codex round 2 on #1563: a deletion never discards a Safe's parked work.
  // Main refuses it while the Safe, or a Safe the account owns, has a
  // half-signed SafeTx or a SafeMessage session; that work is its board's
  // to finish or discard.
  test('a Safe with a half-signed SafeTx or a SafeMessage session waiting is not deleted, nor its owner; once they end, it is', async () => {
    await seedOwners();
    const safe = await addSafe();
    const { getPending } = require('./wallet/safe/pending-store');
    const coreMessages = require('./wallet/safe/core-messages');
    const { vaultBackend } = require('./core/vault-backend');
    const remove = jest.spyOn(vaultBackend.accounts, 'remove');
    await seedPending(safe.index, { safeTxHash: '0xdead', threshold: 1, signatures: [] });

    for (const index of [safe.index, ownerIndexes[1]]) {
      await expect(identityManager.deleteDerivedWallet(index)).rejects.toMatchObject({
        code: 'SAFE_PENDING_WORK',
        message: 'This account has a multi-owner transaction waiting for signatures. Finish or discard it first.',
      });
    }
    expect(remove).not.toHaveBeenCalled();
    expect(getPending(safe.index)).not.toBeNull();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(safe.index);

    // The chrome's delete hears the reason and the code.
    const { ipcMain } = require('electron');
    identityManager.registerIdentityIpc();
    await expect(ipcMain.handlers.get('wallet:delete-wallet')({}, safe.index)).resolves.toEqual({
      success: false,
      code: 'SAFE_PENDING_WORK',
      error: 'This account has a multi-owner transaction waiting for signatures. Finish or discard it first.',
    });

    // The SafeTx discarded on its board; a page's SafeMessage session waits.
    clearPending();
    const detach = jest.fn();
    coreMessages._setSession(safe.index, { token: 'session-token', detach });
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message: 'This account has a multi-owner signature request waiting. Finish or reject it first.',
    });
    expect(remove).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();

    // Both ended: the deletion goes, and nothing of the Safe stays in main.
    coreMessages.discardSession(safe.index);
    await identityManager.deleteDerivedWallet(safe.index);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(getPending(safe.index)).toBeNull();
    expect(coreMessages.getSession(safe.index)).toBeNull();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).not.toContain(safe.index);
  });

  // Codex round 3 on #1563: a SafeMessage session main ended whose cancel
  // the core didn't acknowledge is no live request. The removal ends it
  // again: once that goes through, the Safe is removed; while it fails, the
  // removal says so, not that a request waits.
  test('an ended SafeMessage session whose cancel failed is ended again by the removal, and blocks it only while that fails', async () => {
    await seedOwners();
    const safe = await addSafe();
    await require('./wallet/safe/pending-store').ready;
    const coreMessages = require('./wallet/safe/core-messages');
    const { vaultBackend } = require('./core/vault-backend');
    const remove = jest.spyOn(vaultBackend.accounts, 'remove');
    // The core's safe.message_cancel: unacknowledged once, then through.
    const cancel = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('The identity core is restarting'), { code: 'core_unavailable' }))
      .mockResolvedValue({});
    const savedSafe = vaultBackend.safe;
    const savedEnded = vaultBackend.coreProcessEnded;
    vaultBackend.safe = { ...(savedSafe || {}), messageCancel: cancel };
    // The session's core process still runs.
    vaultBackend.coreProcessEnded = () => false;
    const detach = jest.fn();
    coreMessages._setSession(safe.index, { token: 'session-token', session: 'core-session', dead: true, detach });

    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message:
        "Freedom couldn't finish ending an earlier multi-owner signature request for this account, so nothing was removed. Try again.",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(coreMessages.getSession(safe.index)).not.toBeNull();

    // Its cancel goes through this time: the session goes, and so does the Safe.
    await identityManager.deleteDerivedWallet(safe.index);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenLastCalledWith({ safe: safe.index, session: 'core-session' });
    expect(coreMessages.getSession(safe.index)).toBeNull();
    expect(detach).toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(1);
    vaultBackend.safe = savedSafe;
    vaultBackend.coreProcessEnded = savedEnded;
  });

  // Codex round 3 on #1563: an unreadable pending store is no empty one.
  // The removal reads the core's store now and refuses unless it answers:
  // a copy that never loaded still finds the entry, and a read that fails
  // refuses, with nothing removed.
  test('the pending store read now: found though main\'s copy never loaded, and a failed read refuses, nothing removed', async () => {
    await seedOwners();
    const safe = await addSafe();
    const { vaultBackend } = require('./core/vault-backend');
    const remove = jest.spyOn(vaultBackend.accounts, 'remove');
    // The entry written, main's copy not loaded (as after a load that failed).
    await seedPending(safe.index, { safeTxHash: '0xdead', threshold: 1, signatures: [] });
    const pendingStore = require('./wallet/safe/pending-store');
    pendingStore._reset();
    expect(pendingStore.getPending(safe.index)).toBeNull();
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message: 'This account has a multi-owner transaction waiting for signatures. Finish or discard it first.',
    });
    // The store can't be read at all: refused as unknown, nothing removed.
    vaultBackend.pendingSim.fail = async () => {
      throw new Error('the store could not be read');
    };
    clearPending();
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message: "Freedom couldn't check this account's waiting multi-owner transactions, so nothing was removed. Try again.",
    });
    expect(remove).not.toHaveBeenCalled();
    // Readable and empty: removed.
    vaultBackend.pendingSim.fail = null;
    await identityManager.deleteDerivedWallet(safe.index);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  // SAFE-3's PR 6: main's approval record of a Safe's SafeTx (in memory, by
  // wallet index) goes with the Safe, and with a removal that failed after
  // the core's cleanup.
  test("a Safe's approval record goes with its deletion, and with a removal that failed after the core's cleanup", async () => {
    await seedOwners();
    const safe = await addSafe();
    const records = require('./wallet/safe/approval-records');
    const zero = '0x0000000000000000000000000000000000000000';
    const safeTx = {
      to: LEDGER_ADDRESS,
      value: '1',
      data: '0x',
      operation: 0,
      safeTxGas: '0',
      baseGas: '0',
      gasPrice: '0',
      gasToken: zero,
      refundReceiver: zero,
      nonce: 0,
    };
    const safeTxHash = records.safeTxHashOf(safe.address, 100, safeTx);
    const approve = () => records.record(safe.index, { address: safe.address, chainId: 100, safeTx, safeTxHash });
    const { vaultBackend } = require('./core/vault-backend');

    approve();
    vaultBackend.sim.forget = () => {
      throw Object.assign(new Error('Storage error'), { code: 'storage' });
    };
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'storage',
    });
    expect(records.recordFor(safe.index)).toBeNull();

    approve();
    vaultBackend.sim.forget = null;
    await identityManager.deleteDerivedWallet(safe.index);
    expect(records.recordFor(safe.index)).toBeNull();
  });

  // Design 0013, "`accounts.remove`" (G12): the core ends a Safe's open
  // approvals, clears its pending entry (PRF-6(d)) and removes its record in
  // one request; main then drops its copy of the pending entry. A removal
  // that fails after the core's cleanup (a forget that failed) keeps the
  // account, and main reads the pending entry again, which the core cleared
  // before the forget. A request never sent (requirement_unmet) keeps it.
  test("a failed removal reads the Safe's pending entry again, one never sent keeps everything; then it goes", async () => {
    await seedOwners();
    const safe = await addSafe();
    const { getPending } = require('./wallet/safe/pending-store');
    const { vaultBackend } = require('./core/vault-backend');
    await require('./wallet/safe/pending-store').ready;

    vaultBackend.sim.forget = () => {
      throw Object.assign(new Error('Storage error'), { code: 'storage' });
    };
    // Never sent: the core ended nothing, and the account stays.
    vaultBackend.sim.moved = false;
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    vaultBackend.sim.moved = true;
    expect(vaultBackend.sim.endedSafes ?? []).toEqual([]);
    const reads = () => vaultBackend.pendingSim.calls.filter(([method]) => method === 'safe_pending.get').length;
    const readsBefore = reads();

    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'storage',
    });
    expect(vaultBackend.sim.endedSafes).toEqual([safe.index]);
    // Read before the removal (nothing waiting), and again after its
    // forget failed, which may have reached the core's cleanup.
    expect(reads()).toBe(readsBefore + 2);
    expect(getPending(safe.index)).toBeNull();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(safe.index);

    vaultBackend.sim.forget = null;
    await identityManager.deleteDerivedWallet(safe.index);
    expect(vaultBackend.sim.endedSafes).toEqual([safe.index, safe.index]);
    expect(getPending(safe.index)).toBeNull();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).not.toContain(safe.index);
  });

  // Review of #1245, round 2: a Safe's deletion takes the Safe's exclusion:
  // refused while a step of it runs or a send has reserved it; while it
  // runs, nothing of the Safe starts; released when it fails or ends.
  test("a Safe's deletion is refused while a step of it runs, and nothing of it starts while it runs", async () => {
    await seedOwners();
    const safe = await addSafe();
    const { getPending } = require('./wallet/safe/pending-store');
    const safeApprovals = require('./wallet/safe/safe-approvals');
    const { vaultBackend } = require('./core/vault-backend');
    safeApprovals._reset();
    await require('./wallet/safe/pending-store').ready;
    const remove = vaultBackend.accounts.remove;
    let answer;
    vaultBackend.accounts.remove = jest.fn(async (...args) => {
      await new Promise((resolve) => (answer = resolve));
      return remove(...args);
    });

    // An execution (or a signature) of the Safe's is running: refused, nothing deleted.
    safeApprovals.beginStep(safe.index);
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_BUSY',
    });
    safeApprovals.endStep(safe.index);
    const reservation = safeApprovals.reserveSend(safe.index);
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'SAFE_BUSY',
    });
    reservation.release();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(safe.index);
    expect(vaultBackend.accounts.remove).not.toHaveBeenCalled();

    // Deleting (the core's answer awaited): no step or send of the Safe starts.
    const deleting = identityManager.deleteDerivedWallet(safe.index);
    await new Promise((resolve) => setImmediate(resolve));
    expect(() => safeApprovals.beginStep(safe.index)).toThrow(/being deleted/);
    expect(() => safeApprovals.reserveSend(safe.index)).toThrow(/being deleted/);
    answer();
    await deleting;
    expect(getPending(safe.index)).toBeNull();
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).not.toContain(safe.index);
    // Released once done: an account that reuses the index isn't blocked.
    safeApprovals.beginStep(safe.index);
    safeApprovals.endStep(safe.index);
  });

  // Codex rounds 3 and 4 on #1563: an activation in flight, from its
  // prompt to its broadcast, holds the deletion off. One held in the journal
  // doesn't block it (waiting can't always resolve it): the panel says it
  // may still go through, and Held payments keeps it. A journal that can't
  // answer refuses the chrome's removal.
  test("a Safe's in-flight activation holds its removal off; a held one is said in the panel, not a block", async () => {
    await seedOwners();
    const safe = await addSafe();
    const safeApprovals = require('./wallet/safe/safe-approvals');
    safeApprovals._reset();
    const deploy = `safe-deploy:100:${SAFE_ADDRESS.toLowerCase()}`;
    const exec = `safe-exec:100:0x${'ee'.repeat(32)}`;

    const activation = safeApprovals.beginActivation(safe.index);
    await expect(identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender: {} })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    activation.release();
    activation.release();
    expect(removals.asked).toEqual([]);

    journal.fails = true;
    await expect(identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender: {} })).rejects.toMatchObject({
      code: 'SAFE_PENDING_WORK',
      message: expect.stringContaining("couldn't check"),
    });
    journal.fails = false;
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(safe.index);

    journal.held.add(deploy);
    journal.held.add(exec);
    journal.to = { [exec]: SAFE_ADDRESS };
    await identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender: {} });
    expect(removals.asked[0].held).toEqual({ payments: 0, activation: true, executions: 1 });
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).not.toContain(safe.index);
  });

  // Codex round 5 on #1563: two windows, one removing a Safe, the other its
  // Ledger owner. Removals run one at a time, and a Safe's owner is refused
  // by main itself: the owner's removal is asked in the panel only once the
  // Safe is gone, never sent to the core on a check it no longer holds.
  test("two windows: the Safe's removal, then its owner's: the owner is asked for in its own turn", async () => {
    await seedOwners();
    const safe = await addSafe();
    require('./wallet/safe/safe-approvals')._reset();
    let approveSafe;
    removals.answer = undefined;
    const answers = [];
    const realAsked = removals.asked;
    removals.asked = new Proxy(realAsked, {
      get(target, prop) {
        if (prop === 'push') {
          return (request) => {
            target.push(request);
            answers.push(request.index);
            return target.length;
          };
        }
        return target[prop];
      },
    });
    removals.answer = new Promise((resolve) => {
      approveSafe = () => resolve({ approved: true });
    });
    const first = identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender: {} });
    const second = identityManager.deleteDerivedWallet(ownerIndexes[1], 'chrome', { sender: {} });
    await new Promise((resolve) => setImmediate(resolve));
    // Only the Safe is asked so far; the owner's removal waits its turn.
    expect(answers).toEqual([safe.index]);
    approveSafe();
    await first;
    removals.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    await expect(second).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(answers).toEqual([safe.index, ownerIndexes[1]]);
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(ownerIndexes[1]);
  });

  test("a Safe's owner is refused by main, nothing sent to the core", async () => {
    await seedOwners();
    await addSafe();
    const removes = () => backend.sim.calls.filter(([method]) => method === 'accounts.remove').length;
    const before = removes();
    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1], 'chrome', { sender: {} })).rejects.toMatchObject({
      code: 'SAFE_OWNER',
      message: 'This account is an owner of "Joint" — delete that Safe account first',
    });
    expect(removes()).toBe(before);
    expect(removals.asked).toEqual([]);
  });

  // Codex round 5 on #1563: a deployment recovered with no handoff at all
  // is still recorded: the panel says so (never "was sent").
  test('a recovered activation with no handoff is said as recorded in the panel', async () => {
    await seedOwners();
    const safe = await addSafe();
    require('./wallet/safe/safe-approvals')._reset();
    journal.held.add(`safe-deploy:100:${SAFE_ADDRESS.toLowerCase()}`);
    await identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender: {} });
    expect(removals.asked[0].held).toEqual({ payments: 0, activation: true, executions: 0 });
  });

  test('no activation begins while a Safe is being deleted', async () => {
    await seedOwners();
    const safe = await addSafe();
    const safeApprovals = require('./wallet/safe/safe-approvals');
    safeApprovals._reset();
    const deletion = safeApprovals.beginDeletion(safe.index);
    expect(() => safeApprovals.beginActivation(safe.index)).toThrow(/being deleted/);
    deletion.release();
    safeApprovals.beginActivation(safe.index).release();
  });

  // An account the chrome asks to remove is asked in the window's approvals
  // panel, from main's record of it (a Safe's says the recovery phrase alone
  // doesn't bring it back). Rejected there, nothing is removed. A Safe's
  // owner is refused by main before anything is asked; main's own removal
  // asks nothing.
  test("the chrome's removal of a Safe asks the panel with main's record; rejected, nothing goes", async () => {
    await seedOwners();
    const safe = await addSafe();
    require('./wallet/safe/safe-approvals')._reset();
    const sender = { id: 'chrome' };

    removals.answer = { approved: false, error: 'User rejected the request', code: 'USER_REJECTED' };
    await expect(identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender })).rejects.toMatchObject({
      code: 'USER_REJECTED',
    });
    expect(removals.asked).toEqual([
      {
        sender,
        index: safe.index,
        account: { type: 'safe', address: SAFE_ADDRESS, path: null },
        chainId: 100,
        safe: { address: SAFE_ADDRESS, owners: ownerIndexes, threshold: 1 },
        held: { payments: 0, activation: false, executions: 0 },
      },
    ]);
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).toContain(safe.index);

    // A Safe's owner is refused by main itself: nothing asked, nothing sent.
    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1], 'chrome', { sender })).rejects.toThrow(/owner of "Joint"/);
    expect(removals.asked).toHaveLength(1);

    removals.answer = { approved: true };
    await identityManager.deleteDerivedWallet(safe.index, 'chrome', { sender });
    expect(removals.asked).toHaveLength(2);
    expect(readVaultMeta().derivedWallets.map((w) => w.index)).not.toContain(safe.index);

    // An owner no longer: its removal is asked too, as a Ledger's.
    await identityManager.deleteDerivedWallet(ownerIndexes[1], 'chrome', { sender });
    expect(removals.asked).toHaveLength(3);
    expect(removals.asked[2].account).toEqual({ type: 'ledger', address: LEDGER_ADDRESS, path: "44'/60'/0'/0/0" });
  });

  test("a Safe's failed deletion releases its exclusion", async () => {
    await seedOwners();
    const safe = await addSafe();
    const safeApprovals = require('./wallet/safe/safe-approvals');
    const { vaultBackend } = require('./core/vault-backend');
    safeApprovals._reset();
    vaultBackend.sim.moved = false;
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
      code: 'requirement_unmet',
    });
    safeApprovals.beginStep(safe.index);
    safeApprovals.endStep(safe.index);
    safeApprovals.reserveSend(safe.index).release();
  });

  test('an account created after deleting the highest-index Safe starts with a clean slate', async () => {
    await seedOwners();
    const safe = await addSafe(); // highest index in the vault

    const { getPending } = require('./wallet/safe/pending-store');
    await seedPending(safe.index, { safeTxHash: '0xdead', threshold: 1, signatures: [] });
    // Refused while it waits; discarded on its board, then deleted.
    await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({ code: 'SAFE_PENDING_WORK' });
    clearPending();
    await identityManager.deleteDerivedWallet(safe.index);

    // Device-account indexes are monotonic and never reused, even after a
    // highest-index Safe is deleted.
    const successor = await identityManager.addRemoteWallet(
      'New Phone',
      '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      PHONE_WINDOW
    );
    expect(successor.index).toBe(safe.index + 1);
    expect(getPending(successor.index)).toBeNull();
    expect(require('./wallet/safe/core-messages').getSession(successor.index)).toBeNull();
  });
});

/**
 * A wallet's `index` is both the account id every persisted reference
 * stores (dApp permissions, Swarm publisher identities, activeWalletIndex)
 * and — for mnemonic accounts — the BIP-44 account index the key is
 * derived at. Hardware accounts must therefore never take an index out of
 * the mnemonic range, and a freed hardware index must never be handed to
 * another device account: either would silently rebind persisted
 * references to a different address and signing backend, and squatting a
 * derivation index strands whatever the mnemonic account there holds.
 */
describe('identity-manager wallet index allocation', () => {
  let tmpDir;
  let envSnapshot;
  let identityManager;
  let backend;

  const LEDGER_A = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const LEDGER_B = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const LEDGER_PATH = "44'/60'/0'/0/0";
  const HARDWARE_INDEX_BASE = 1000000;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-index-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    // Unlocked: the core derives `derivedAddress(index)`.
    backend = makeVaultBackendMock();
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./swarm/feed-store')]: () => ({
          coreOps: { getEthereumWalletIdentityReferences: jest.fn(async () => []) },
        }),
      },
    }).mod;
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** A Ledger record the core writes once the user confirmed its address. */
  function addLedger(name, address, ledgerPath) {
    return addLedgerRecord(backend, name, address, ledgerPath);
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  function seedMainWallet() {
    fs.writeFileSync(
      path.join(tmpDir, 'vault-meta.json'),
      JSON.stringify(
        {
          activeWalletIndex: 0,
          addresses: { userWallet: derivedAddress(0) },
          derivedWallets: [{ index: 0, name: 'Main Wallet', address: derivedAddress(0) }],
        },
        null,
        2
      ),
      'utf-8'
    );
  }

  test('a ledger never takes a freed mnemonic derivation index', async () => {
    seedMainWallet();
    const second = await identityManager.createDerivedWallet('Wallet 2');
    expect(second.index).toBe(1);

    await identityManager.deleteDerivedWallet(1);
    const ledger = await addLedger('', LEDGER_A, LEDGER_PATH);

    expect(ledger.index).toBe(HARDWARE_INDEX_BASE);

    // Derivation index 1 is still mintable, so funds sent to it before the
    // delete stay reachable.
    const recreated = await identityManager.createDerivedWallet('Wallet 2 again');
    expect(recreated.index).toBe(1);
    expect(recreated.address).toBe(second.address);
    expect(identityManager.getWalletRecord(1)).toMatchObject({ type: 'mnemonic' });
  });

  test('mnemonic accounts keep allocating from the low range once a ledger exists', async () => {
    seedMainWallet();
    await addLedger('', LEDGER_A, LEDGER_PATH);

    const next = await identityManager.createDerivedWallet('Wallet 2');

    expect(next.index).toBe(1);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([
      0,
      HARDWARE_INDEX_BASE,
      1,
    ]);
  });

  test('a deleted ledger does not hand its index to the next device account', async () => {
    seedMainWallet();
    const first = await addLedger('', LEDGER_A, LEDGER_PATH);
    await identityManager.deleteDerivedWallet(first.index);

    const second = await addLedger('', LEDGER_B, LEDGER_PATH);

    expect(second.index).toBe(HARDWARE_INDEX_BASE + 1);
    expect(readVaultMeta().nextHardwareWalletIndex).toBe(HARDWARE_INDEX_BASE + 2);
  });

  test('stays above ledger indexes already on disk when the counter is missing', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vault-meta.json'),
      JSON.stringify(
        {
          activeWalletIndex: 0,
          addresses: { userWallet: derivedAddress(0) },
          derivedWallets: [
            { index: 0, name: 'Main Wallet', address: derivedAddress(0) },
            {
              index: HARDWARE_INDEX_BASE + 4,
              name: 'Ledger 1',
              address: LEDGER_A,
              type: 'ledger',
              path: LEDGER_PATH,
            },
          ],
        },
        null,
        2
      ),
      'utf-8'
    );

    const added = await addLedger('', LEDGER_B, LEDGER_PATH);

    expect(added.index).toBe(HARDWARE_INDEX_BASE + 5);
  });

  test('skips a legacy low-index ledger when minting a mnemonic wallet', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vault-meta.json'),
      JSON.stringify(
        {
          activeWalletIndex: 0,
          addresses: { userWallet: derivedAddress(0) },
          derivedWallets: [
            { index: 0, name: 'Main Wallet', address: derivedAddress(0) },
            { index: 1, name: 'Ledger 1', address: LEDGER_A, type: 'ledger', path: LEDGER_PATH },
          ],
        },
        null,
        2
      ),
      'utf-8'
    );

    const next = await identityManager.createDerivedWallet('Wallet 2');

    expect(next.index).toBe(2);
    expect(identityManager.getWalletRecord(1)).toMatchObject({ type: 'ledger' });
  });
});

/**
 * Regression guard for issue #90: Bee's restart after (re)injection is owned by
 * injectBeeIdentity via the lifecycle hook (stop → wipe → start), so Bee must
 * NOT also be reported in `needsRestart` — otherwise the renderer restarts it a
 * second time. Radicle has no lifecycle hook and must still be reported. Native
 * IPFS uses ephemeral identities for retrieval today, so it must not report a
 * restart or a durable injected identity.
 *
 * The lazily-loaded `./identity` module is mocked so the test exercises the
 * orchestration/branch logic without real key derivation or node binaries.
 */
describe('injectAllIdentities restart reporting (issue #90)', () => {
  let root;
  let dataDirs;
  let envSnapshot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-mgr-'));
    dataDirs = {
      identity: path.join(root, 'identity'),
      bee: path.join(root, 'bee'),
      ipfs: path.join(root, 'ipfs'),
      radicle: path.join(root, 'radicle'),
    };
    for (const dir of Object.values(dataDirs)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = dataDirs.identity;
    process.env.FREEDOM_ANT_DATA = dataDirs.bee;
    process.env.FREEDOM_IPFS_DATA = dataDirs.ipfs;
    process.env.FREEDOM_RADICLE_DATA = dataDirs.radicle;
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function loadIdentityManager(
    dataDirsForLoad,
    fsOffloadOverrides = null,
    backend = makeVaultBackendMock()
  ) {
    return loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        ...vaultBackendMocks(backend),
        ...(fsOffloadOverrides
          ? {
              [require.resolve('./fs-offload')]: () => ({
                ...jest.requireActual('./fs-offload'),
                ...fsOffloadOverrides,
              }),
            }
          : {}),
      },
      userDataDir: dataDirsForLoad.identity,
    }).mod;
  }

  function seedBeeInjected() {
    fs.mkdirSync(path.join(dataDirs.bee, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(dataDirs.bee, 'keys', 'swarm.key'), '{}');
  }

  function seedIpfsIdentityMetadata() {
    fs.writeFileSync(
      path.join(dataDirs.identity, 'ipfs-identity.json'),
      JSON.stringify({ peerId: 'QmExisting', activeWithNativeNode: false }, null, 2)
    );
  }

  test('force reinjection reports no node for restart: both restart themselves (R-8)', async () => {
    // Bee is injected; Radicle's identity arrives sealed at each start, so
    // its forced re-injection is an identity change. A stale IPFS identity
    // metadata file from older builds must be ignored because native
    // freedom-ipfs now reports ephemeral identity mode instead of a prepared
    // durable PeerID.
    seedBeeInjected();
    seedIpfsIdentityMetadata();

    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');
    const withStopped = jest.fn((work) => work());
    mgr.setRadicleLifecycle({ withStopped });

    const results = await mgr.injectAllIdentities('FreedomBrowser', true);

    expect(results.needsRestart).toEqual([]);
    expect(results.bee.reinjected).toBe(true);
    expect(results.radicle.reinjected).toBe(true);
    // Radicle's restart is the section's (withRadicleStopped restarts it).
    expect(withStopped).toHaveBeenCalledTimes(1);
    expect(results.ipfs).toMatchObject({
      mode: 'ephemeral',
      active: false,
      peerId: null,
      stableIdentitySupported: false,
    });
  });

  // Ant used to be re-keyed first, so a Radicle stop that failed left Ant on
  // the new identity and Radicle on the old one.
  describe('a forced re-key of both nodes (R-8)', () => {
    const setup = async ({ withStopped, onWrite = () => {} }) => {
      seedBeeInjected();
      const steps = [];
      const backend = makeVaultBackendMock();
      const write = backend.writeNodeIdentity.getMockImplementation();
      backend.writeNodeIdentity.mockImplementation(async (spec) => {
        steps.push(`${spec.node} written`);
        onWrite(spec);
        return write(spec);
      });
      const mgr = loadIdentityManager(dataDirs, null, backend);
      await mgr.createNewVault('password-123');
      mgr.setBeeLifecycle({
        stop: async () => {
          steps.push('ant stopped');
          return false;
        },
      });
      mgr.setRadicleLifecycle({ withStopped: (work) => withStopped(work, steps) });
      return { mgr, steps };
    };
    const stopped = (work, steps) => {
      steps.push('radicle stopped');
      return work();
    };

    test('changes Ant only once Radicle is proved stopped', async () => {
      const { mgr, steps } = await setup({ withStopped: stopped });
      const results = await mgr.injectAllIdentities('FreedomBrowser', true);
      expect(steps).toEqual(['radicle stopped', 'ant stopped', 'bee written', 'radicle written']);
      expect(results.bee.reinjected).toBe(true);
      expect(results.radicle.reinjected).toBe(true);
    });

    test('a Radicle stop that fails re-keys no node, and says so', async () => {
      const { mgr, steps } = await setup({
        withStopped: async () => {
          throw Object.assign(new Error('freedom-radicled did not exit'), {
            code: 'RADICLE_NOT_STOPPED',
          });
        },
      });
      const err = await mgr.injectAllIdentities('FreedomBrowser', true).catch((e) => e);
      expect(err.code).toBe('RADICLE_NOT_STOPPED');
      expect(err.message).toMatch(/no node was given the new identity: freedom-radicled did not exit/);
      expect(err.message).toMatch(/Ant and Radicle keep their current identities/);
      expect(steps).toEqual([]);
    });

    test('a Radicle failure after Ant was re-keyed names which node has which identity', async () => {
      const { mgr, steps } = await setup({
        withStopped: stopped,
        onWrite: ({ node }) => {
          if (node === 'radicle') throw new Error('disk full');
        },
      });
      await expect(mgr.injectAllIdentities('FreedomBrowser', true)).rejects.toThrow(
        'Radicle was not given the new identity: disk full. Ant already uses the new identity.'
      );
      expect(steps).toContain('bee written');
    });

    test("an Ant failure inside Radicle's section is reported as it is, and Radicle is left alone", async () => {
      const { mgr, steps } = await setup({
        withStopped: stopped,
        onWrite: ({ node }) => {
          if (node === 'bee') throw new Error('permission denied');
        },
      });
      const err = await mgr.injectAllIdentities('FreedomBrowser', true).catch((e) => e);
      expect(err.message).toBe('permission denied');
      expect(steps).not.toContain('radicle written');
    });
  });

  test('a wipe that fails after stopping the node ends its planned restart (#988)', async () => {
    seedBeeInjected();
    const mgr = loadIdentityManager(dataDirs, {
      removePath: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await mgr.createNewVault('password-123');
    const start = jest.fn();
    const abandonRestart = jest.fn();
    // The node was running: its stop begins a planned restart.
    mgr.setBeeLifecycle({ stop: async () => true, start, abandonRestart });
    fs.mkdirSync(path.join(dataDirs.bee, 'statestore'), { recursive: true });

    let err;
    try {
      err = await mgr.injectBeeIdentity().catch((e) => e);
    } finally {
      jest.dontMock(require.resolve('./fs-offload'));
    }
    expect(err.message).toBe('permission denied');
    // No start follows, so page calls stop waiting for one.
    expect(start).not.toHaveBeenCalled();
    expect(abandonRestart).toHaveBeenCalledTimes(1);
  });

  test('first-time injection reports nothing for restart', async () => {
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');

    const results = await mgr.injectAllIdentities('FreedomBrowser', false);

    expect(results.needsRestart).toEqual([]);
    expect(results.ipfs).toMatchObject({
      mode: 'ephemeral',
      active: false,
      peerId: null,
      stableIdentitySupported: false,
    });
  });

  // #513: an older profile's Radicle home is carried into the short home
  // asynchronously. Injection waits for that to land, and a non-forced one
  // changes no identity: the node/cobs/storage on their way in are kept.
  test('waits for a pending Radicle home migration, and a non-forced injection writes nothing over it', async () => {
    const backend = makeVaultBackendMock();
    let landed = false;
    const mgr = loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./profile-paths')]: () => ({
          ...jest.requireActual('./profile-paths'),
          prepareRadicleDataDir: async () => {
            await new Promise((r) => setTimeout(r, 10));
            // The migration lands: the seeded storage arrives.
            fs.mkdirSync(path.join(dataDirs.radicle, 'storage', 'repo'), { recursive: true });
            landed = true;
            return dataDirs.radicle;
          },
        }),
      },
      userDataDir: dataDirs.identity,
    }).mod;
    await mgr.createNewVault('password-123');
    const withStopped = jest.fn((work) => work());
    mgr.setRadicleLifecycle({ withStopped });

    const results = await mgr.injectAllIdentities('FreedomBrowser', false);

    expect(landed).toBe(true);
    expect(results.radicle).toEqual({ did: 'did:key:zTest' });
    expect(withStopped).not.toHaveBeenCalled();
    expect(
      backend.writeNodeIdentity.mock.calls.filter(([spec]) => spec.node === 'radicle')
    ).toEqual([]);
    expect(fs.existsSync(path.join(dataDirs.radicle, 'storage', 'repo'))).toBe(true);
  });

  // #1571: the one wallet Freedom asks the user to pay, read without a node's report.
  test("the profile's public Bee wallet: derived while unlocked, the vault metadata's while locked, and locked with none kept", async () => {
    const backend = makeVaultBackendMock({ exists: false, unlocked: false });
    const mgr = loadIdentityManager(dataDirs, null, backend);
    // No vault yet: no address, and not a locked vault, from one status read.
    backend.status.mockClear?.();
    await expect(mgr.getPublicBeeWallet()).resolves.toEqual({ address: null, locked: false });
    if (backend.status.mock) expect(backend.status).toHaveBeenCalledTimes(1);
    await mgr.createNewVault('password-123');
    // Unlocked: the derived key, whatever the metadata says.
    const STORED = '0x' + 'be'.repeat(20);
    const metaPath = path.join(dataDirs.identity, 'vault-meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    meta.addresses.beeWallet = STORED;
    writeAsCore(metaPath, JSON.stringify(meta));
    await expect(mgr.getPublicBeeWallet()).resolves.toEqual({ address: '0xbee', locked: false });
    // Locked: the public address the core keeps, with no derivation.
    backend.state.unlocked = false;
    backend.addresses.mockClear();
    await expect(mgr.getPublicBeeWallet()).resolves.toEqual({ address: STORED, locked: false });
    expect(backend.addresses).not.toHaveBeenCalled();
    // Locked, and the metadata keeps none, or one that isn't an address: an unlock is needed.
    for (const kept of [undefined, 'not-an-address']) {
      if (kept === undefined) delete meta.addresses.beeWallet;
      else meta.addresses.beeWallet = kept;
      writeAsCore(metaPath, JSON.stringify(meta));
      await expect(mgr.getPublicBeeWallet()).resolves.toEqual({ address: null, locked: true });
    }
  });

  test('status reports native IPFS ephemeral identity mode', async () => {
    seedIpfsIdentityMetadata();

    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');

    await expect(mgr.getIdentityStatus()).resolves.toMatchObject({
      ipfsInjected: false,
      ipfsIdentityPrepared: false,
      ipfsIdentityMode: 'ephemeral',
      ipfsStableIdentitySupported: false,
      ipfsNativeIdentityActive: false,
      addresses: {
        ipfsPeerId: null,
      },
    });
  });

  // A node home Freedom refuses (its data folder is a symbolic link, K-3)
  // costs only that node: the vault and the other node are still set up.
  describe('a data folder that is a link (K-3)', () => {
    const posixTest = process.platform === 'win32' ? test.skip : test;
    const REFUSED = { refused: true, error: expect.stringContaining('because it is a symbolic link') };

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    // Nothing is followed: what the link points at stays empty.
    function link(name) {
      const moved = path.join(root, `moved-${name}`);
      fs.mkdirSync(moved);
      fs.rmSync(dataDirs[name], { recursive: true });
      fs.symlinkSync(moved, dataDirs[name]);
      return () => expect(fs.readdirSync(moved)).toEqual([]);
    }
    const written = (backend) => backend.writeNodeIdentity.mock.calls.map(([spec]) => spec.node);
    // The #513 suite's profile-paths stub stays registered.
    const load = (backend) =>
      loadMainModule(require.resolve('./identity-manager'), {
        extraMocks: {
          ...vaultBackendMocks(backend),
          [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
        },
        userDataDir: dataDirs.identity,
      }).mod;

    posixTest("Ant's: it is refused, Radicle isn't, and the status still has the vault", async () => {
      const backend = makeVaultBackendMock();
      const untouched = link('bee');
      const mgr = load(backend);

      const results = await mgr.injectAllIdentities('FreedomBrowser', false);
      expect(results.bee).toEqual(REFUSED);
      expect(results.radicle).toEqual({ did: 'did:key:zTest' });
      expect(written(backend)).toEqual([]);

      const status = await mgr.getIdentityStatus();
      expect(status).toMatchObject({ hasVault: true, beeInjected: false });
      expect(status.addresses.userWallet).toBe(derivedAddress(0));
      untouched();
    });

    posixTest("Radicle's: it is refused, and Ant is set up", async () => {
      const backend = makeVaultBackendMock();
      const untouched = link('radicle');

      const results = await load(backend).injectAllIdentities('FreedomBrowser', true);
      expect(results.radicle).toEqual(REFUSED);
      expect(results.bee).toMatchObject({ address: '0xbee' });
      expect(written(backend)).toEqual(['bee']);
      untouched();
    });

    posixTest("Ant's keys/ alone: refused before Ant is stopped or wiped", async () => {
      const backend = makeVaultBackendMock();
      const outside = path.join(root, 'outside-keys');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(dataDirs.bee, 'keys'));
      fs.mkdirSync(path.join(dataDirs.bee, 'statestore'));
      const mgr = load(backend);
      const stop = jest.fn(async () => true);
      mgr.setBeeLifecycle({ stop, start: jest.fn(async () => {}) });

      const results = await mgr.injectAllIdentities('FreedomBrowser', true);
      expect(results.bee).toEqual({ refused: true, error: expect.stringContaining('symbolic link') });
      expect(stop).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(dataDirs.bee, 'statestore'))).toBe(true);
      expect(written(backend)).toEqual(['radicle']);
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    test('any other failure still fails the injection', async () => {
      const backend = makeVaultBackendMock();
      backend.writeNodeIdentity.mockRejectedValue(new Error('disk full'));
      await expect(load(backend).injectAllIdentities('FreedomBrowser', false)).rejects.toThrow('disk full');
    });
  });

  // antd self-generates identity.json + signing.key when it starts on a data
  // dir without an injected keystore (e.g. auto-started at launch before the
  // vault was unlocked). If the wipe leaves those behind, antd keeps the
  // throwaway identity instead of the swarm.key we inject — running under the
  // wrong wallet (no stamps/chequebook). The wipe must remove them while
  // preserving the keystore that injection is about to (re)write.
  test('wipeStaleBeeState removes antd self-generated identity but keeps swarm.key', async () => {
    const beeDir = dataDirs.bee;
    fs.mkdirSync(path.join(beeDir, 'keys'), { recursive: true });
    fs.mkdirSync(path.join(beeDir, 'statestore'), { recursive: true });
    fs.writeFileSync(path.join(beeDir, 'statestore', 'CURRENT'), 'x');
    fs.writeFileSync(path.join(beeDir, 'identity.json'), '{"eth":"0xthrowaway"}');
    fs.writeFileSync(path.join(beeDir, 'signing.key'), 'throwaway');
    fs.writeFileSync(path.join(beeDir, 'keys', 'swarm.key'), '{}');
    fs.writeFileSync(path.join(beeDir, 'keys', 'libp2p_v2.key'), 'old');

    const mgr = loadIdentityManager(dataDirs);
    const beeWasRunning = await mgr.wipeStaleBeeState(beeDir);

    expect(beeWasRunning).toBe(false);
    expect(fs.existsSync(path.join(beeDir, 'identity.json'))).toBe(false);
    expect(fs.existsSync(path.join(beeDir, 'signing.key'))).toBe(false);
    expect(fs.existsSync(path.join(beeDir, 'statestore'))).toBe(false);
    expect(fs.existsSync(path.join(beeDir, 'keys', 'libp2p_v2.key'))).toBe(false);
    // The keystore is preserved — injection rewrites it immediately after.
    expect(fs.existsSync(path.join(beeDir, 'keys', 'swarm.key'))).toBe(true);
  });

  // #513: the Windows EPERM/EBUSY retry loop (issue #90) used to Atomics.wait
  // between attempts, freezing the main thread for up to ~4.5 s. The back-off
  // is now an async delay, and the deletes themselves run in a worker.
  test('wipeStaleBeeState retries a locked dir with an async back-off', async () => {
    const beeDir = dataDirs.bee;
    fs.mkdirSync(path.join(beeDir, 'statestore'), { recursive: true });
    fs.writeFileSync(path.join(beeDir, 'statestore', 'LOCK'), 'x');

    const realOffload = jest.requireActual('./fs-offload');
    let lockedAttempts = 0;
    const removePath = jest.fn((target, opts) => {
      if (target.endsWith('statestore') && lockedAttempts < 2) {
        lockedAttempts += 1;
        return Promise.reject(Object.assign(new Error('locked'), { code: 'EPERM' }));
      }
      return realOffload.removePath(target, opts);
    });
    const rmSyncSpy = jest.spyOn(fs, 'rmSync');
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);

    try {
      const mgr = loadIdentityManager(dataDirs, { removePath });
      await mgr.wipeStaleBeeState(beeDir);
    } finally {
      clearInterval(ticker);
      rmSyncSpy.mockRestore();
    }

    expect(lockedAttempts).toBe(2);
    expect(fs.existsSync(path.join(beeDir, 'statestore'))).toBe(false);
    expect(rmSyncSpy).not.toHaveBeenCalled();
    // Back-off was 100 ms + 200 ms; the event loop kept running through it.
    expect(ticks).toBeGreaterThan(10);
  });

  test('wipeStaleBeeState surfaces a still-locked dir after the retry budget', async () => {
    const beeDir = dataDirs.bee;
    fs.mkdirSync(path.join(beeDir, 'statestore'), { recursive: true });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const rmSpy = jest.fn(() =>
      Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }))
    );

    try {
      const mgr = loadIdentityManager(dataDirs, { removePath: rmSpy });
      const wiping = mgr.wipeStaleBeeState(beeDir);
      let done = false;
      const settled = expect(wiping)
        .rejects.toThrow(/still in use/)
        .finally(() => {
          done = true;
        });
      // The back-off timers are scheduled after real (un-faked) fs I/O, so keep
      // advancing until the wipe gives up rather than flushing once.
      for (let i = 0; i < 200 && !done; i += 1) {
        await jest.advanceTimersByTimeAsync(100);
        await new Promise((r) => setImmediate(r));
      }
      await settled;
      expect(rmSpy).toHaveBeenCalledTimes(10);
    } finally {
      jest.useRealTimers();
    }
    expect(fs.existsSync(path.join(beeDir, 'statestore'))).toBe(true);
  });
});

// freedom-core design 0008, "Identity changes" (the radicled step-5 plan's
// B12): on the service, an identity change is the core's journaled write
// with `custody: 'sealed'` and `wipe: true`, between the service's stop and
// its start. Main removes nothing and writes no key;
// the core's mock does what the core does (the wipe, the key files'
// removal, the config) and answers as scripted.
describe('Radicle identity changes on the service (0008, Identity changes)', () => {
  let root;
  let dataDirs;
  let envSnapshot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-change-'));
    dataDirs = {
      identity: path.join(root, 'identity'),
      bee: path.join(root, 'bee'),
      ipfs: path.join(root, 'ipfs'),
      radicle: path.join(root, 'radicle'),
    };
    for (const dir of Object.values(dataDirs)) fs.mkdirSync(dir, { recursive: true });
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = dataDirs.identity;
    process.env.FREEDOM_ANT_DATA = dataDirs.bee;
    process.env.FREEDOM_IPFS_DATA = dataDirs.ipfs;
    process.env.FREEDOM_RADICLE_DATA = dataDirs.radicle;
    mockRadicleGate.events = [];
  });

  afterEach(() => {
    jest.useRealTimers();
    restoreEnv(envSnapshot);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const home = (...parts) => path.join(dataDirs.radicle, ...parts);
  const STATE = ['node', 'cobs', 'storage'];
  const KEY_FILES = [path.join('keys', 'radicle'), path.join('keys', 'radicle.pub')];
  const lockHeld = () =>
    Object.assign(new Error('The Radicle home is in use'), { code: 'lock_held' });

  /** A home the node ran on: its state, and an old key pair in keys/. */
  function seedHome() {
    for (const dir of STATE) {
      fs.mkdirSync(home(dir), { recursive: true });
      fs.writeFileSync(home(dir, 'data'), dir);
    }
    fs.mkdirSync(home('keys'), { recursive: true });
    for (const file of KEY_FILES) fs.writeFileSync(home(file), 'old');
    fs.writeFileSync(home('config.json'), JSON.stringify({ node: { alias: 'Old' } }));
  }

  /** What the core's sealed form with `wipe` does to the home, once installed. */
  function coreInstalls(spec) {
    for (const dir of STATE) fs.rmSync(path.join(spec.home, dir), { recursive: true, force: true });
    for (const file of KEY_FILES) fs.rmSync(path.join(spec.home, file), { force: true });
    fs.writeFileSync(
      path.join(spec.home, 'config.json'),
      JSON.stringify({ node: { alias: spec.alias } })
    );
    return { status: 'installed' };
  }

  /**
   * identity-manager over the core's mock, its vault unlocked, the core's
   * startup recovery reported clean, and a lifecycle hook that records the
   * stop, each write (the home's state as the core finds it), and the
   * restart with the guard's answer at that point. `answers` script the
   * core's replies to the Radicle writes in turn (a function is called with
   * the spec; an Error is thrown); past them, the core installs.
   */
  async function load(answers = []) {
    seedHome();
    const backend = makeVaultBackendMock();
    const realOffload = jest.requireActual('./fs-offload');
    const removePath = jest.fn((target, opts) => realOffload.removePath(target, opts));
    const mgr = loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./fs-offload')]: () => ({ ...realOffload, removePath }),
        // The real one: an earlier test's registration outlives resetModules.
        [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
      },
      userDataDir: dataDirs.identity,
    }).mod;
    mgr._internal.radicleChangeRetry.delaysMs = [0, 0, 0, 0];
    const guard = require('./core/node-identity-guard');
    guard.setStartupRecovery(null);
    await mgr.createNewVault('password-123');
    backend.writeNodeIdentity.mockClear();
    const steps = [];
    const queue = [...answers];
    backend.writeNodeIdentity.mockImplementation(async (spec) => {
      if (spec.node !== 'radicle') return { status: 'installed', address: '0xbee' };
      steps.push({
        write: STATE.filter((dir) => fs.existsSync(home(dir))).join(','),
        blocked: guard.nodeBlockReason('radicle'),
      });
      const answer = queue.length > 0 ? queue.shift() : coreInstalls;
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(spec) : answer;
    });
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        steps.push('stopped');
        try {
          return await work();
        } finally {
          steps.push({ restart: guard.nodeBlockReason('radicle') });
        }
      },
    });
    return { mgr, backend, guard, steps, removePath };
  }

  const SEALED = { node: 'radicle', alias: 'Alias', custody: 'sealed', wipe: true };
  const writes = (backend) =>
    backend.writeNodeIdentity.mock.calls.filter(([spec]) => spec.node === 'radicle');
  const keysLeft = () => (fs.existsSync(home('keys')) ? fs.readdirSync(home('keys')) : []);

  test('stop, then the core wipes node/, cobs/ and storage/ and removes the key files, then start: main removes nothing and writes no key', async () => {
    const { mgr, backend, steps, removePath } = await load();

    await expect(mgr.injectRadicleIdentity('Alias')).resolves.toEqual({ did: 'did:key:zTest' });
    expect(steps).toEqual([
      'stopped',
      // The core finds the state whole: the wipe is its own.
      { write: 'node,cobs,storage', blocked: 'Node identity is being updated' },
      { restart: null },
    ]);
    expect(writes(backend)).toEqual([[{ ...SEALED, home: dataDirs.radicle }, expect.any(String)]]);
    for (const dir of STATE) expect(fs.existsSync(home(dir))).toBe(false);
    expect(keysLeft()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(home('config.json'), 'utf8')).node.alias).toBe('Alias');
    // Main took no gate of its own (the core's write takes it) and removed
    // nothing: its removals go through fs-offload.
    expect(mockRadicleGate.events).toEqual([]);
    expect(removePath).not.toHaveBeenCalled();
  });

  // R-8: the core's write, and so its wipe, runs only once the stop has
  // completed.
  test('nothing is written before the stop completes (R-8)', async () => {
    const { mgr, backend } = await load();
    let finishStop;
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        await new Promise((resolve) => {
          finishStop = resolve;
        });
        return work();
      },
    });

    const changing = mgr.injectRadicleIdentity('Alias');
    // The home's preparation runs on the thread pool (prepareRadicleDataDir's
    // asynchronous probes): turns until the stop begins, not a fixed few.
    for (let i = 0; i < 5000 && !finishStop; i += 1) await new Promise((r) => setImmediate(r));
    expect(finishStop).toEqual(expect.any(Function));
    // Anything that ran outside the section has had its turn by now.
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    expect(writes(backend)).toEqual([]);
    for (const dir of STATE) expect(fs.existsSync(home(dir, 'data'))).toBe(true);

    finishStop();
    await expect(changing).resolves.toEqual({ did: 'did:key:zTest' });
    expect(writes(backend)).toHaveLength(1);
    for (const dir of STATE) expect(fs.existsSync(home(dir))).toBe(false);
  });

  test('a node that will not stop: nothing is written or wiped, and nothing blocks the node (R-8)', async () => {
    const { mgr, backend, guard } = await load();
    mgr.setRadicleLifecycle({
      withStopped: async () => {
        throw new Error('freedom-radicled did not exit');
      },
    });

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toThrow('freedom-radicled did not exit');
    expect(writes(backend)).toEqual([]);
    for (const dir of STATE) expect(fs.existsSync(home(dir, 'data'))).toBe(true);
    expect(keysLeft().sort()).toEqual(['radicle', 'radicle.pub']);
    expect(guard.nodeBlockReason('radicle')).toBeNull();
  });

  test('a write that failed partway (pending_recovery) keeps the node stopped and blocked; the retry finishes it, and the node starts', async () => {
    // The core committed and wiped part of the home, then couldn't finish.
    const partway = (spec) => {
      fs.rmSync(path.join(spec.home, 'node'), { recursive: true, force: true });
      return { status: 'pending_recovery' };
    };
    const { mgr, backend, guard, steps } = await load([partway]);

    await expect(mgr.injectRadicleIdentity('Alias')).resolves.toEqual({ did: 'did:key:zTest' });
    expect(steps).toEqual([
      'stopped',
      { write: 'node,cobs,storage', blocked: 'Node identity is being updated' },
      // Still stopped and still blocked when the write is tried again.
      { write: 'cobs,storage', blocked: 'Node identity is being updated' },
      { restart: null },
    ]);
    expect(writes(backend)).toHaveLength(2);
    expect(new Set(writes(backend).map(([, opId]) => opId)).size).toBe(2);
    expect(guard.nodeBlockReason('radicle')).toBeNull();
    expect(keysLeft()).toEqual([]);
  });

  test('pending_recovery on every try keeps the node blocked for the restart', async () => {
    const pending = { status: 'pending_recovery' };
    const { mgr, backend, steps } = await load([pending, pending, pending, pending, pending]);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toThrow(
      'The Radicle identity write did not finish (pending_recovery); restart Freedom to complete it, or try the change again'
    );
    expect(writes(backend)).toHaveLength(5);
    expect(steps.at(-1)).toEqual({
      restart: 'Node identity update did not finish; restart Freedom to complete it',
    });
  });

  test('lock_held (a service main did not stop holds the gate): the node stays stopped, the write is tried again, and completes once the gate is free', async () => {
    const { mgr, backend, guard, steps } = await load([lockHeld(), lockHeld()]);

    await expect(mgr.injectRadicleIdentity('Alias')).resolves.toEqual({ did: 'did:key:zTest' });
    expect(steps).toEqual([
      'stopped',
      { write: 'node,cobs,storage', blocked: 'Node identity is being updated' },
      { write: 'node,cobs,storage', blocked: 'Node identity is being updated' },
      { write: 'node,cobs,storage', blocked: 'Node identity is being updated' },
      { restart: null },
    ]);
    expect(writes(backend)).toHaveLength(3);
    expect(guard.nodeBlockReason('radicle')).toBeNull();
  });

  test('lock_held on every try touches nothing and blocks nothing: the node restarts as it was', async () => {
    const answers = Array.from({ length: 5 }, lockHeld);
    const { mgr, backend, guard, steps } = await load(answers);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toMatchObject({
      code: 'lock_held',
      message: 'The Radicle data is in use by another process. Close it and try again.',
    });
    expect(writes(backend)).toHaveLength(5);
    expect(steps.at(-1)).toEqual({ restart: null });
    expect(guard.nodeBlockReason('radicle')).toBeNull();
    for (const dir of STATE) expect(fs.existsSync(home(dir, 'data'))).toBe(true);
    expect(keysLeft().sort()).toEqual(['radicle', 'radicle.pub']);
  });

  test("lock_held on every try puts back an earlier write's block, which it does not lift", async () => {
    const answers = Array.from({ length: 5 }, lockHeld);
    const { mgr, guard } = await load(answers);
    guard.blockNode('radicle', 'pending_recovery');

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toMatchObject({ code: 'lock_held' });
    expect(guard.nodeWriteStatus('radicle')).toBe('pending_recovery');
  });

  test('lock_held after a write that failed partway keeps the block', async () => {
    const pending = { status: 'pending_recovery' };
    const { mgr, guard } = await load([pending, lockHeld(), lockHeld(), lockHeld(), lockHeld()]);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toMatchObject({ code: 'lock_held' });
    expect(guard.nodeBlockReason('radicle')).toBe(
      'Node identity update did not finish; restart Freedom to complete it'
    );
  });

  test('a lost reply keeps the node blocked, and is not tried again', async () => {
    const lost = Object.assign(new Error('The identity core is not running'), {
      code: 'core_unavailable',
    });
    const { mgr, backend, steps } = await load([lost]);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toBe(lost);
    expect(writes(backend)).toHaveLength(1);
    expect(steps.at(-1)).toEqual({
      restart: 'Node identity update did not finish; restart Freedom to complete it',
    });
  });

  test('an error reply wrote nothing: not tried again, and no block', async () => {
    const refused = Object.assign(new Error('storage'), { code: 'storage' });
    const { mgr, backend, steps } = await load([refused]);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toBe(refused);
    expect(writes(backend)).toHaveLength(1);
    expect(steps.at(-1)).toEqual({ restart: null });
  });

  test('corrupt is not tried again, and keeps the node blocked', async () => {
    const { mgr, backend, steps } = await load([{ status: 'corrupt', reconciled: true }]);

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toThrow('(corrupt)');
    expect(writes(backend)).toHaveLength(1);
    expect(steps.at(-1).restart).toMatch(/set up node identities again/);
  });

  test('the retries wait 1 s, 2 s, 4 s and 8 s, the node stopped throughout', async () => {
    const answers = Array.from({ length: 5 }, lockHeld);
    const { mgr, backend, steps } = await load(answers);
    expect(mgr.RADICLE_CHANGE_RETRY_MS).toEqual([1_000, 2_000, 4_000, 8_000]);
    mgr._internal.radicleChangeRetry.delaysMs = mgr.RADICLE_CHANGE_RETRY_MS;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const settle = async () => {
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    };

    const changing = mgr.injectRadicleIdentity('Alias');
    const settled = changing.catch((err) => err);
    // The home's preparation runs on the thread pool (prepareRadicleDataDir's
    // asynchronous probes): turns until the first write, not a fixed few.
    for (let i = 0; i < 5000 && writes(backend).length === 0; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    await settle();
    expect(writes(backend)).toHaveLength(1);
    for (const [wait, count] of [
      [1_000, 2],
      [2_000, 3],
      [4_000, 4],
      [8_000, 5],
    ]) {
      await jest.advanceTimersByTimeAsync(wait - 1);
      await settle();
      expect(writes(backend)).toHaveLength(count - 1);
      expect(steps.some((step) => step?.restart !== undefined)).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await settle();
      expect(writes(backend)).toHaveLength(count);
    }
    await expect(settled).resolves.toMatchObject({ code: 'lock_held' });
    expect(steps.at(-1)).toEqual({ restart: null });
  });

  test('onboarding writes no Radicle identity under the service, and reads no keys/', async () => {
    const { mgr, backend } = await load();
    const exists = jest.spyOn(fs, 'existsSync');
    let results;
    try {
      results = await mgr.injectAllIdentities('FreedomBrowser', false);
    } finally {
      exists.mockRestore();
    }

    expect(results.radicle).toEqual({ did: 'did:key:zTest' });
    expect(writes(backend)).toEqual([]);
    expect(exists.mock.calls.some(([file]) => String(file).startsWith(home('keys')))).toBe(false);
    for (const dir of STATE) expect(fs.existsSync(home(dir, 'data'))).toBe(true);
  });

  test("onboarding's forced re-injection is an identity change under the service", async () => {
    const { mgr, backend, steps } = await load();

    const results = await mgr.injectAllIdentities('FreedomBrowser', true);

    expect(results.radicle).toEqual({ did: 'did:key:zTest', reinjected: true });
    expect(results.needsRestart).toEqual([]);
    expect(writes(backend)).toEqual([
      [{ ...SEALED, alias: 'FreedomBrowser', home: dataDirs.radicle }, expect.any(String)],
    ]);
    expect(steps.at(-1)).toEqual({ restart: null });
    expect(keysLeft()).toEqual([]);
  });
});

// #946's cases on integration: the core writes the keystore and config.yaml
// (vaultBackend.writeNodeIdentity), so these script the core's mock instead
// of the JS identity module, over a real data directory and the real
// keystore module.
describe('Swarm keystore password (K-3)', () => {
  let root;
  let envSnapshot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-keystore-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = path.join(root, 'identity');
    process.env.FREEDOM_ANT_DATA = path.join(root, 'ant');
    process.env.FREEDOM_IPFS_DATA = path.join(root, 'ipfs');
    process.env.FREEDOM_RADICLE_DATA = path.join(root, 'radicle');
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv(envSnapshot);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The vault's derived Swarm account, and another identity's.
  const VAULT_BEE = '0x' + 'b2'.repeat(20);
  const OTHER_BEE = '0x' + 'a1'.repeat(20);
  const antDir = () => path.join(root, 'ant');
  const swarmKeyPath = () => path.join(antDir(), 'keys', 'swarm.key');
  const sealPath = () => path.join(antDir(), 'keys', 'keystore-password.sealed');
  const configPath = () => path.join(antDir(), 'config.yaml');
  const statestore = () => path.join(antDir(), 'statestore');
  const pssKey = () => path.join(antDir(), 'keys', 'pss.key');
  // A Web3 v3 keystore's unencrypted `address` (no 0x, lowercase); the
  // password it was "encrypted" with is recorded so a test can check the
  // pair on disk.
  const writeKeystore = (address, password = 'lost-password') => {
    fs.mkdirSync(path.dirname(swarmKeyPath()), { recursive: true });
    fs.writeFileSync(
      swarmKeyPath(),
      JSON.stringify({ address: address.slice(2).toLowerCase(), version: 3, password })
    );
  };
  const keystoreOnDisk = () => JSON.parse(fs.readFileSync(swarmKeyPath(), 'utf8'));
  const configPassword = () =>
    fs.readFileSync(configPath(), 'utf8').match(/^password: (.+)$/m)?.[1] ?? null;
  // A seal of the current keystore's password, as a main release with #946
  // left it (keys/keystore-password.sealed, record version 2).
  const writeSeal = (password) => {
    const keystoreSha256 = require('crypto')
      .createHash('sha256')
      .update(fs.readFileSync(swarmKeyPath()))
      .digest('hex');
    fs.writeFileSync(
      sealPath(),
      JSON.stringify({
        version: 2,
        ciphertext: Buffer.from(`v11${password}`).toString('base64'),
        keystoreSha256,
      }),
      { mode: 0o600 }
    );
  };
  // Stale node state a re-key with a new key wipes, and a recovery (same
  // key) keeps.
  const writeNodeState = () => {
    fs.mkdirSync(statestore(), { recursive: true });
    fs.mkdirSync(path.dirname(pssKey()), { recursive: true });
    fs.writeFileSync(pssKey(), 'pss');
  };

  /**
   * identity-manager on the core's mock. Its Bee write is the core's
   * nodes.write_identity where no key store answers, as main sees it
   * (cored 0.38.0, freedom-core design 0013, "The identity write"):
   * keys/swarm.key under a fresh random password, config.yaml holding that
   * password, and #946's seal of the previous keystore removed, all in one
   * journal. `hold(n)` is awaited before the n-th write lands.
   */
  function load(safeStorage, { hold = null } = {}) {
    const backend = makeVaultBackendMock();
    const addresses = backend.addresses.getMockImplementation();
    backend.addresses.mockImplementation(async (request) => ({
      ...(await addresses(request)),
      bee_wallet: VAULT_BEE,
    }));
    const written = [];
    backend.writeNodeIdentity.mockImplementation(async (spec) => {
      if (spec.node !== 'bee')
        return { status: 'installed', did: 'did:key:zTest', node_id: 'zTest' };
      const password = require('crypto').randomBytes(32).toString('hex');
      written.push(password);
      if (hold) await hold(written.length);
      writeKeystore(VAULT_BEE, password);
      fs.writeFileSync(
        configPath(),
        `# Bee Configuration (generated by identity injection)\napi-addr: 127.0.0.1:${spec.api_port}\n` +
          `p2p-addr: :${spec.p2p_port}\ndata-dir: ${spec.data_dir}\npassword: ${password}\n`,
        { mode: 0o600 }
      );
      fs.rmSync(sealPath(), { force: true });
      return { status: 'installed', address: VAULT_BEE };
    });
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: path.join(root, 'identity'),
      electronOverrides: { safeStorage },
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./profile-resolver')]: () => ({ getActiveProfile: jest.fn(() => null) }),
        // The real modules: mocks an earlier describe registered stay registered.
        [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
        [require.resolve('./fs-offload')]: () => jest.requireActual('./fs-offload'),
      },
    });
    const guard = require('./core/node-identity-guard');
    guard.setStartupRecovery(null);
    return { mod, backend, written, guard, keystore: require('./swarm/ant-keystore-password') };
  }

  const keychain = () => ({
    isAsyncEncryptionAvailable: jest.fn(async () => true),
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: jest.fn(async (text) => Buffer.from(`v11${text}`)),
    decryptStringAsync: jest.fn(async (buffer) => ({
      result: buffer.toString().slice(3),
      shouldReEncrypt: false,
    })),
  });
  const noKeyring = () => ({
    ...keychain(),
    isAsyncEncryptionAvailable: jest.fn(async () => false),
  });

  test('a recovery is a planned restart for the node manager until the node is started (#988)', async () => {
    const { mod } = load(keychain());
    writeKeystore(VAULT_BEE);
    let needed = true;
    const order = [];
    const start = jest.fn(async () => {
      order.push('start');
      needed = false;
    });
    const restartingUntil = jest.fn((promise) => {
      promise.then(() => order.push('recovery settled'));
    });
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => needed, restartingUntil });

    await mod.unlockVault('password123');
    await settle();

    // Page calls wait from the unlock until the node has been started.
    expect(restartingUntil).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['start', 'recovery settled']);
  });

  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  // Main's run with each Bee write (the intent journal's, design 0013, 5.4c).
  const beeWrite = () => ({
    node: 'bee',
    data_dir: antDir(),
    api_port: 1633,
    p2p_port: 1634,
    run: require('./wallet/intent-store').RUN_ID,
  });
  const gate = () => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    return { held, release: () => release() };
  };

  // Step 2 of the audit: where no key store answers, the core's password
  // goes into config.yaml, and its journal drops the old seal (main no
  // longer does: PRF-7k removed forgetPreviousSeal); the next node start
  // seals it on the no-key-store branch (ant-manager ensureConfig).
  test.each([
    ['with a keyring', keychain],
    ['without one', noKeyring],
  ])(
    'injection (%s) seals nothing, keeps the core password in config.yaml and drops the old seal',
    async (_label, storage) => {
      writeKeystore(VAULT_BEE, 'old-password');
      writeSeal('old-password');
      const safeStorage = storage();
      const { mod, backend, written } = load(safeStorage);
      await mod.createNewVault('password123');
      await mod.injectBeeIdentity();

      expect(backend.writeNodeIdentity).toHaveBeenCalledWith(beeWrite(), expect.any(String));
      expect(keystoreOnDisk().password).toBe(written[0]);
      expect(configPassword()).toBe(written[0]);
      // The old keystore's seal is gone, and nothing new is sealed.
      expect(fs.existsSync(sealPath())).toBe(false);
      expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled();
    }
  );

  // PRF-7k: the core's Bee write removes #946's seal in its own journal
  // (cored 0.38.0), so main never touches it: whatever the write answered,
  // the seal stays as the core left it.
  test.each([
    ['installed', { status: 'installed', address: VAULT_BEE }],
    ['not installed', { status: 'pending_recovery' }],
  ])('main removes no seal after a Bee write the core answered %s', async (_label, answer) => {
    writeKeystore(VAULT_BEE, 'old-password');
    writeSeal('old-password');
    const before = fs.readFileSync(sealPath());
    const { mod, backend } = load(keychain());
    backend.writeNodeIdentity.mockImplementation(async (spec) =>
      spec.node === 'bee' ? answer : { status: 'installed' }
    );
    await mod.createNewVault('password123');
    await mod.injectBeeIdentity().catch(() => {});

    expect(backend.writeNodeIdentity).toHaveBeenCalledWith(beeWrite(), expect.any(String));
    expect(fs.readFileSync(sealPath())).toEqual(before);
  });

  // Round 1 on #1425: a hand-off of main's own whose removal failed is a
  // lease of this run, which the core spares: the write removes it first.
  test.each([
    ['an injection', (mod) => mod.injectBeeIdentity()],
    ['a recovery', (mod) => mod.reencryptBeeKeystore()],
  ])('%s removes a stranded hand-off of main before the write', async (_label, write) => {
    writeKeystore(VAULT_BEE, 'old-password');
    const { mod, backend, keystore } = load(keychain());
    mod.setBeeLifecycle({ start: jest.fn(async () => {}), needsKeyReinjection: () => true });
    await mod.createNewVault('password123');
    const { RUN_ID } = require('./main-run');
    const file = keystore.writePasswordFile('pw-stranded', root, RUN_ID);
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    expect(file.remove()).toBe(false);
    unlink.mockRestore();
    let leftAtWrite = null;
    const written = backend.writeNodeIdentity.getMockImplementation();
    backend.writeNodeIdentity.mockImplementation(async (...args) => {
      leftAtWrite = fs.existsSync(file.path);
      return written(...args);
    });

    await write(mod);
    expect(leftAtWrite).toBe(false);
  });

  // Step 1: the wipe and the write run under the keystore lock, so a node
  // start's config step that holds it (ant-manager ensureConfig, awaiting
  // the keychain) finishes first.
  test('an injection waits for a keystore operation in progress before it wipes or writes', async () => {
    writeKeystore(VAULT_BEE, 'old-password');
    writeNodeState();
    const { mod, backend, keystore, guard } = load(keychain());
    const stop = jest.fn(async () => true);
    mod.setBeeLifecycle({ stop, start: jest.fn(async () => {}) });
    await mod.createNewVault('password123');

    const lock = gate();
    const startConfig = keystore.withKeystoreLock(antDir(), () => lock.held);
    const injection = mod.injectBeeIdentity();
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 5));

    // Blocked, but nothing stopped, wiped or written while the lock is held.
    expect(guard.nodeBlockReason('bee')).not.toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
    expect(fs.existsSync(statestore())).toBe(true);
    expect(fs.existsSync(pssKey())).toBe(true);

    lock.release();
    await startConfig;
    await injection;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(statestore())).toBe(false);
    expect(guard.nodeBlockReason('bee')).toBeNull();
  });

  test("a node start's config step waits for the injection's write and its seal removal", async () => {
    writeKeystore(VAULT_BEE, 'old-password');
    writeSeal('old-password');
    const write = gate();
    const { mod, keystore, written } = load(keychain(), { hold: () => write.held });
    await mod.createNewVault('password123');

    const injection = mod.injectBeeIdentity();
    await settle();
    const seen = [];
    const startConfig = keystore.withKeystoreLock(antDir(), () => {
      seen.push({ password: keystoreOnDisk().password, sealed: fs.existsSync(sealPath()) });
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(seen).toEqual([]);

    write.release();
    await injection;
    await startConfig;
    // It saw the new keystore, with no seal of the old one beside it.
    expect(seen).toEqual([{ password: written[0], sealed: false }]);
  });

  test.each([
    ['a password unlock', (mod) => mod.unlockVault('password123')],
    ['a quick unlock', (mod) => mod.quickUnlockVault()],
  ])(
    '%s re-encrypts the keystore the node could not open, then starts it',
    async (_kind, unlock) => {
      writeKeystore(VAULT_BEE);
      writeSeal('lost-password');
      writeNodeState();
      const { mod, backend, written, guard } = load(keychain());
      let needed = true;
      const stop = jest.fn(async () => true);
      const start = jest.fn(async () => {
        needed = false;
      });
      mod.setBeeLifecycle({ stop, start, needsKeyReinjection: () => needed });

      await unlock(mod);
      await settle();

      // The core writes the same derived key with a new password; nothing is
      // wiped, the seal that would not open is gone, the node starts again.
      expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
      expect(backend.writeNodeIdentity).toHaveBeenCalledWith(beeWrite(), expect.any(String));
      expect(keystoreOnDisk()).toMatchObject({ address: VAULT_BEE.slice(2), password: written[0] });
      expect(configPassword()).toBe(written[0]);
      expect(fs.existsSync(sealPath())).toBe(false);
      expect(fs.existsSync(statestore())).toBe(true);
      expect(fs.existsSync(pssKey())).toBe(true);
      expect(stop).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(1);
      expect(guard.nodeBlockReason('bee')).toBeNull();
      expect(mod.isBeeIdentityInjected()).toBe(true);

      // Nothing to do on an unlock when the node opened its keystore.
      await unlock(mod);
      await settle();
      expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    }
  );

  test('a recovery waits for a keystore operation in progress before it checks or writes', async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend, keystore } = load(keychain());
    const start = jest.fn(async () => {});
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => true });

    const lock = gate();
    const startConfig = keystore.withKeystoreLock(antDir(), () => lock.held);
    const recovery = mod.reencryptBeeKeystore();
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();

    lock.release();
    await startConfig;
    await expect(recovery).resolves.toBe(true);
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  test('recovery needs the unlocked vault and writes nothing without it', async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend } = load(keychain());
    backend.state.unlocked = false;
    mod.setBeeLifecycle({ start: jest.fn(), needsKeyReinjection: () => true });

    await expect(mod.reencryptBeeKeystore()).rejects.toThrow('Vault is locked');
    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
  });

  test('a recovery write the core did not install keeps the node blocked, and not started', async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend, guard } = load(keychain());
    backend.writeNodeIdentity.mockImplementation(async () => ({ status: 'corrupt' }));
    const start = jest.fn();
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => true });

    await expect(mod.reencryptBeeKeystore()).rejects.toThrow('did not finish (corrupt)');
    expect(guard.nodeBlockReason('bee')).not.toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  // The Ant side of the pairing (ant-manager createAntLifecycle): a start
  // that stops for re-injection sets the flag and tells the subscriber.
  function antSide({ startFails = () => false } = {}) {
    const side = { needed: false, listener: null };
    side.stopForReinjection = () => {
      side.needed = true;
      side.listener?.();
    };
    side.hooks = {
      start: jest.fn(async () => {
        if (startFails()) side.stopForReinjection();
        else side.needed = false;
      }),
      needsKeyReinjection: () => side.needed,
      refuseKeyReinjection: jest.fn(() => {
        side.needed = false;
      }),
      onKeyReinjectionNeeded: (listener) => {
        side.listener = listener;
      },
    };
    return side;
  }

  test('a start that fails while the vault is unlocked recovers without a lock and unlock', async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend, written } = load(keychain());
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();
    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();

    // The sealed password stops decrypting at a later start (a reset keychain).
    ant.stopForReinjection();
    await settle();

    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(keystoreOnDisk().password).toBe(written[0]);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
    expect(ant.needed).toBe(false);
  });

  test('a start that fails while the vault is locked waits for the unlock, and logs nothing', async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend } = load(keychain());
    backend.state.unlocked = false;
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);

    ant.stopForReinjection();
    await settle();
    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();

    await mod.unlockVault('password123');
    await settle();
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
  });

  test("a recovery's own start that fails again is not recovered in a loop", async () => {
    writeKeystore(VAULT_BEE);
    const { mod, backend } = load(keychain());
    const ant = antSide({ startFails: () => true });
    mod.setBeeLifecycle(ant.hooks);

    ant.stopForReinjection();
    await settle();
    await settle();

    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
    // Still asked for: the next unlock tries again.
    expect(ant.needed).toBe(true);
  });

  (process.platform === 'win32' ? test.skip : test)(
    'an Ant data directory Freedom refuses fails the recovery, not the unlock',
    async () => {
      const outside = path.join(root, 'outside');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, antDir());
      const { mod, backend } = load(keychain());
      const ant = antSide();
      ant.needed = true;
      mod.setBeeLifecycle(ant.hooks);

      await mod.unlockVault('password123');
      await settle();
      expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
      await expect(mod.reencryptBeeKeystore()).rejects.toThrow(/symbolic link/);
    }
  );

  // The K-3 review's reproduction: a keystore for account A, its sealed
  // password lost, and a vault that derives account B. Recovery must keep
  // A's keystore, the only encrypted copy of A's key, not write B's over it.
  test("recovery never overwrites another identity's keystore", async () => {
    writeKeystore(OTHER_BEE);
    const before = fs.readFileSync(swarmKeyPath(), 'utf8');
    const { mod, backend, keystore, guard } = load(keychain());
    const start = jest.fn(async () => {});
    const refuseKeyReinjection = jest.fn();
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => true, refuseKeyReinjection });

    await mod.unlockVault('password123');
    await settle();

    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
    expect(fs.readFileSync(swarmKeyPath(), 'utf8')).toBe(before);
    expect(keystore.hasSealedPassword(antDir())).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(guard.nodeBlockReason('bee')).toBeNull();
    expect(refuseKeyReinjection).toHaveBeenCalledWith(
      'Swarm keystore belongs to a different identity: re-inject manually'
    );
    await expect(mod.reencryptBeeKeystore()).rejects.toThrow(keystore.IDENTITY_MISMATCH_MESSAGE);
  });

  test('recovery refuses a keystore whose identity it cannot read', async () => {
    fs.mkdirSync(path.dirname(swarmKeyPath()), { recursive: true });
    fs.writeFileSync(swarmKeyPath(), JSON.stringify({ version: 3, crypto: {} }));
    const { mod, backend } = load(keychain());
    const refuseKeyReinjection = jest.fn();
    mod.setBeeLifecycle({
      start: jest.fn(),
      needsKeyReinjection: () => true,
      refuseKeyReinjection,
    });

    await mod.unlockVault('password123');
    await settle();

    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
    expect(refuseKeyReinjection).toHaveBeenCalledTimes(1);
  });

  // The K-3 review's reordering: recovery A held in the core's write, a
  // second unlock meanwhile, then A released. One recovery runs, and the
  // keystore on disk opens with the password config.yaml holds.
  test('overlapping unlocks run one recovery, ending with a matching pair', async () => {
    writeKeystore(VAULT_BEE);
    const write = gate();
    const { mod, backend } = load(keychain(), { hold: (n) => n === 1 && write.held });
    let needed = true;
    const start = jest.fn(async () => {
      needed = false;
    });
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => needed });

    await mod.unlockVault('password123');
    await settle();
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    const second = mod.reencryptBeeKeystore();
    await mod.unlockVault('password123');
    await settle();
    write.release();
    await second;
    await settle();

    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(configPassword()).toBe(keystoreOnDisk().password);
  });

  test('an injection during a recovery waits, and the last pair written matches', async () => {
    writeKeystore(VAULT_BEE);
    const write = gate();
    const { mod, backend, written } = load(keychain(), { hold: (n) => n === 1 && write.held });
    mod.setBeeLifecycle({ start: jest.fn(async () => {}), needsKeyReinjection: () => true });

    await mod.unlockVault('password123');
    await settle();
    const injection = mod.injectBeeIdentity();
    // Long enough for an unserialized injection to reach its own write.
    for (let i = 0; i < 20 && backend.writeNodeIdentity.mock.calls.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The injection has not written while the recovery holds the write.
    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(1);
    write.release();
    await injection;
    await settle();

    expect(backend.writeNodeIdentity).toHaveBeenCalledTimes(2);
    expect(keystoreOnDisk().password).toBe(written[1]);
    expect(configPassword()).toBe(written[1]);
  });
});

describe('identity file repair at startup (K-3)', () => {
  const posixTest = process.platform === 'win32' ? test.skip : test;
  let root;
  let envSnapshot;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-repair-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = path.join(root, 'identity');
    fs.mkdirSync(process.env.FREEDOM_IDENTITY_DATA);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv(envSnapshot);
    fs.rmSync(root, { recursive: true, force: true });
  });

  posixTest('narrows an older 0644 vault and credential, and leaves a planted link alone', () => {
    const dir = process.env.FREEDOM_IDENTITY_DATA;
    const vaultPath = path.join(dir, 'identity-vault.json');
    fs.writeFileSync(vaultPath, '{"version":1}');
    fs.chmodSync(vaultPath, 0o644);
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(outside, 'x');
    fs.chmodSync(outside, 0o644);
    fs.symlinkSync(outside, path.join(dir, 'quick-unlock.dat'));

    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: root,
    });
    mod.repairIdentityFiles();

    expect(fs.statSync(vaultPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(outside).mode & 0o777).toBe(0o644);
  });

  posixTest('narrows an older 0644 credential that is a regular file, its bytes kept', () => {
    const dir = process.env.FREEDOM_IDENTITY_DATA;
    fs.chmodSync(dir, 0o755);
    const credentialPath = path.join(dir, 'quick-unlock.dat');
    fs.writeFileSync(credentialPath, 'encrypted:legacy');
    fs.chmodSync(credentialPath, 0o644);

    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: root,
    });
    mod.repairIdentityFiles();

    expect(fs.statSync(credentialPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(credentialPath, 'utf8')).toBe('encrypted:legacy');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });
});

// K-3 on integration: the core writes node keys and configs (nodes.write_identity)
// below the data directory main hands it, through handles anchored there, but
// leaves that directory itself alone. Main makes it owner-only first.
describe('node identities are written into owner-only roots (K-3)', () => {
  const posixTest = process.platform === 'win32' ? test.skip : test;
  let root;
  let envSnapshot;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-roots-'));
    envSnapshot = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv(envSnapshot);
    fs.rmSync(root, { recursive: true, force: true });
  });

  posixTest(
    "an older build's 0755 Ant data dir and Radicle home are 0700 when the core writes",
    async () => {
      const antDir = path.join(root, 'ant-data');
      const radicleDir = path.join(root, 'radicle-data');
      for (const dir of [antDir, radicleDir]) {
        fs.mkdirSync(dir, { mode: 0o755 });
        fs.chmodSync(dir, 0o755);
      }
      const backend = makeVaultBackendMock();
      const modeAtWrite = {};
      const write = backend.writeNodeIdentity.getMockImplementation();
      backend.writeNodeIdentity.mockImplementation(async (spec) => {
        modeAtWrite[spec.node] = fs.statSync(spec.data_dir || spec.home).mode & 0o777;
        return write(spec);
      });
      const { mod } = loadMainModule(require.resolve('./identity-manager'), {
        userDataDir: root,
        extraMocks: {
          ...vaultBackendMocks(backend),
          [require.resolve('./profile-resolver')]: () => ({
            getActiveProfile: jest.fn(() => null),
          }),
          // The real modules: mocks an earlier describe registered stay registered.
          [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
          [require.resolve('./fs-offload')]: () => jest.requireActual('./fs-offload'),
        },
      });

      await mod.injectBeeIdentity();
      await mod.injectRadicleIdentity('Alias');

      expect(backend.writeNodeIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ node: 'bee', data_dir: antDir }),
        expect.any(String)
      );
      expect(backend.writeNodeIdentity).toHaveBeenCalledWith(
        { node: 'radicle', home: radicleDir, alias: 'Alias', custody: 'sealed', wipe: true },
        expect.any(String)
      );
      expect(modeAtWrite).toEqual({ bee: 0o700, radicle: 0o700 });
    }
  );

  // Review #1029 R1-2: a root that cannot be made owner-only is never handed
  // to the core.
  posixTest('a 0755 root whose fchmod fails is refused, and the core writes nothing', async () => {
    const antDir = path.join(root, 'ant-data');
    const radicleDir = path.join(root, 'radicle-data');
    for (const dir of [antDir, radicleDir]) {
      fs.mkdirSync(dir, { mode: 0o755 });
      fs.chmodSync(dir, 0o755);
    }
    const backend = makeVaultBackendMock();
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: root,
      extraMocks: {
        ...vaultBackendMocks(backend),
        [require.resolve('./profile-resolver')]: () => ({ getActiveProfile: jest.fn(() => null) }),
        // The real modules: mocks an earlier describe registered stay registered.
        [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
        [require.resolve('./fs-offload')]: () => jest.requireActual('./fs-offload'),
      },
    });
    const eperm = () => {
      throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
    };
    jest.spyOn(fs, 'fchmodSync').mockImplementation(eperm);
    // The Radicle home's narrowing is prepareRadicleDataDir's asynchronous
    // one (ensurePrivateDirAsync), through a FileHandle.
    const probe = await fs.promises.open(root, 'r');
    const fileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    jest.spyOn(fileHandle, 'chmod').mockImplementation(async () => eperm());

    await expect(mod.injectBeeIdentity()).rejects.toThrow('could not make it owner-only');
    await expect(mod.injectRadicleIdentity('Alias')).rejects.toThrow(
      'could not make it owner-only'
    );

    expect(backend.writeNodeIdentity).not.toHaveBeenCalled();
    expect(fs.statSync(antDir).mode & 0o777).toBe(0o755);
    expect(fs.statSync(radicleDir).mode & 0o777).toBe(0o755);
  });
});

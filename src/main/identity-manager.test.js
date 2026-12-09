const fs = require('fs');
const os = require('os');
const path = require('path');
const IPC = require('../shared/ipc-channels');
const {
  createTempUserDataDir,
  loadMainModule,
  removeTempUserDataDir,
} = require('../../test/helpers/main-process-test-utils');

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

function makeProfileIdentityMock() {
  return {
    createVault: jest.fn().mockResolvedValue('test mnemonic'),
    unlockVault: jest.fn().mockResolvedValue(undefined),
    isUnlocked: jest.fn(() => true),
    deriveAllKeys: jest.fn(() => ({
      userWallet: { address: '0xuser', privateKey: '0xuser-private' },
      beeWallet: { address: '0xbee', privateKey: '0xbee-private' },
      ipfsKey: { privateKey: Buffer.from('ipfs-private'), publicKey: Buffer.from('ipfs-public') },
      radicleKey: {
        privateKey: Buffer.from('radicle-private'),
        publicKey: Buffer.from('radicle-public'),
      },
    })),
    injectBeeKey: jest.fn().mockResolvedValue(undefined),
    createBeeConfig: jest.fn(),
    injectIpfsKey: jest.fn(() => '12D3KooProfilePeer'),
    injectRadicleKey: jest.fn(() => 'did:key:zProfileRadicle'),
  };
}

function makeRestartIdentityMock() {
  return {
    createVault: jest.fn(async () => 'test test test test test test test test test test test about'),
    unlockVault: jest.fn(async () => {}),
    vaultExists: jest.fn(async () => true),
    isUnlocked: jest.fn(() => true),
    deriveAllKeys: jest.fn(() => ({
      userWallet: { address: '0xuser', privateKey: '0x01' },
      beeWallet: { address: '0xbee', privateKey: '0x02' },
      ipfsKey: { privateKey: '0x03', publicKey: '0x04' },
      radicleKey: { privateKey: '0x05', publicKey: '0x06' },
    })),
    injectBeeKey: jest.fn(async () => {}),
    createBeeConfig: jest.fn(() => {}),
    injectIpfsKey: jest.fn(() => 'QmTestPeerId'),
    injectRadicleKey: jest.fn(() => 'did:key:zTest'),
    createRadicleIdentity: jest.fn(() => ({ did: 'did:key:zTest' })),
  };
}

/**
 * A fake Ledger: addLedgerWallet reads the address at the path back from
 * the device (#1065). `device.address` is what it holds there.
 */
function makeLedgerDevice(address) {
  const device = {
    address,
    readAddresses: jest.fn(async (paths) => paths.map(() => device.address)),
  };
  return device;
}

// Anvil/Hardhat-default test keys — well-known, never funded on mainnet.
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const STRANGER_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

/**
 * A fake phone: adding a phone account has the phone sign a check as the
 * account (#1078). `phone.wallet` is the key it signs with; a test swaps
 * `phone.answer` to answer otherwise.
 */
function makePhone() {
  const { Wallet, getBytes } = require('ethers');
  const phone = {
    wallet: new Wallet(PHONE_KEY),
    answer: ({ params }) => phone.wallet.signMessage(getBytes(params[0])),
    requestRemoteSignature: jest.fn(async (job) => phone.answer(job)),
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

    const identityMock = makeProfileIdentityMock();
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
        [require.resolve('./identity')]: () => identityMock,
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

    expect(identityMock.injectBeeKey).toHaveBeenCalledWith(
      antDir,
      '0xbee-private',
      expect.any(String),
      { beforeWrite: expect.any(Function) }
    );
    expect(identityMock.createBeeConfig).toHaveBeenCalledWith(
      antDir,
      expect.any(String),
      11644,
      12644
    );
    expect(identityMock.injectIpfsKey).not.toHaveBeenCalled();
    expect(identityMock.injectRadicleKey).toHaveBeenCalledWith(
      radicleDir,
      Buffer.from('radicle-private'),
      Buffer.from('radicle-public'),
      'ProfileAlias'
    );
  });
});

describe('identity-manager wallet deletion', () => {
  let tmpDir;
  let envSnapshot;
  let mockGetEthereumWalletIdentityReferences;
  let identityManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-test-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    mockGetEthereumWalletIdentityReferences = jest.fn(() => []);
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./swarm/feed-store')]: () => ({
          getEthereumWalletIdentityReferences: (...args) =>
            mockGetEthereumWalletIdentityReferences(...args),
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
    const references = [{
      origin: 'myapp.eth',
      identityId: 'ethereum-wallet:2',
      active: true,
      feedNames: ['blog'],
      feedCount: 1,
    }];
    mockGetEthereumWalletIdentityReferences.mockReturnValue(references);
    writeVaultMeta({
      activeWalletIndex: 2,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0' },
        { index: 2, name: 'Trading Wallet', address: '0x2' },
      ],
    });

    await expect(identityManager.deleteDerivedWallet(2))
      .rejects.toMatchObject({
        code: 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE',
        references,
      });

    expect(mockGetEthereumWalletIdentityReferences).toHaveBeenCalledWith(2);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0, 2]);
    expect(readVaultMeta().activeWalletIndex).toBe(2);
  });

  test('deletes unreferenced derived wallet and resets active wallet', async () => {
    writeVaultMeta({
      activeWalletIndex: 2,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0' },
        { index: 2, name: 'Trading Wallet', address: '0x2' },
      ],
    });

    await identityManager.deleteDerivedWallet(2);

    expect(mockGetEthereumWalletIdentityReferences).toHaveBeenCalledWith(2);
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index)).toEqual([0]);
    expect(readVaultMeta().activeWalletIndex).toBe(0);
  });

  test('revokes dApp permissions bound to the deleted wallet', async () => {
    // A permission is a standing authorisation to sign with one account
    // (plus its auto-approve rules). Left behind, its walletIndex dangles
    // — for a deleted hardware account, at an index with no signer at all.
    fs.writeFileSync(
      path.join(tmpDir, 'dapp-permissions.json'),
      JSON.stringify({
        'https://swap.example': {
          origin: 'https://swap.example',
          walletIndex: 2,
          chainId: 1,
          autoApprove: { signing: true, transactions: [] },
        },
        'https://keep.example': {
          origin: 'https://keep.example',
          walletIndex: 0,
          chainId: 1,
          autoApprove: { signing: false, transactions: [] },
        },
      }, null, 2),
      'utf-8'
    );

    writeVaultMeta({
      activeWalletIndex: 0,
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0' },
        { index: 2, name: 'Trading Wallet', address: '0x2' },
      ],
    });

    await identityManager.deleteDerivedWallet(2);

    const stored = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'dapp-permissions.json'), 'utf-8')
    );
    expect(Object.keys(stored)).toEqual(['https://keep.example']);
  });
});

describe('identity-manager ledger accounts', () => {
  let tmpDir;
  let envSnapshot;
  let identityManager;
  let device;
  let phone;

  let vaultPresent = false;
  const LEDGER_ADDRESS = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const LEDGER_PATH = "44'/60'/0'/0/0";
  const HARDWARE_INDEX_BASE = 1000000;

  const loadIdentityManager = () =>
    loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => ({
          getSeedSecret: jest.fn(() => null), // vault locked — ledger ops must not need it
          isUnlocked: jest.fn(() => false),
          vaultExists: jest.fn(async () => vaultPresent),
        }),
        [require.resolve('./wallet/ledger/transport')]: () => ({ readAddresses: device.readAddresses }),
        [require.resolve('./wallet/remote/bridge')]: () => ({
          requestRemoteSignature: phone.requestRemoteSignature,
        }),
      },
    });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-ledger-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    vaultPresent = false;
    device = makeLedgerDevice(LEDGER_ADDRESS);
    phone = makePhone();
    identityManager = loadIdentityManager().mod;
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

  function seedMainWallet() {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
      ],
    });
  }

  test('addLedgerWallet appends a typed record with device address and path', async () => {
    seedMainWallet();

    const wallet = await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    expect(wallet).toEqual({
      index: HARDWARE_INDEX_BASE,
      name: 'My Stax',
      address: LEDGER_ADDRESS,
      type: 'ledger',
      path: LEDGER_PATH,
      addressCheck: 'matched',
    });
    expect(readVaultMeta().derivedWallets).toHaveLength(2);
    expect(readVaultMeta().derivedWallets[1]).toMatchObject({
      type: 'ledger',
      path: LEDGER_PATH,
      addressCheck: 'matched',
    });
    // The address was read back from the device at that path.
    expect(device.readAddresses).toHaveBeenCalledWith([LEDGER_PATH]);
  });

  test('addLedgerWallet refuses an address the device does not hold at that path (#1065)', async () => {
    seedMainWallet();
    const before = readVaultMeta();
    device.address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

    await expect(identityManager.addLedgerWallet('Planted', LEDGER_ADDRESS, LEDGER_PATH))
      .rejects.toMatchObject({
        code: 'LEDGER_ADDRESS_MISMATCH',
        message: expect.stringMatching(/different address at that path/),
      });
    expect(readVaultMeta()).toEqual(before);
  });

  test('addLedgerWallet adds nothing when the device cannot be read', async () => {
    seedMainWallet();
    const before = readVaultMeta();
    device.readAddresses.mockRejectedValueOnce(
      Object.assign(new Error('No Ledger device found.'), { code: 'LEDGER_DEVICE_NOT_FOUND' })
    );

    await expect(identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH))
      .rejects.toMatchObject({ code: 'LEDGER_DEVICE_NOT_FOUND' });
    expect(readVaultMeta()).toEqual(before);
  });

  test('the add IPC answers a mismatch with its code', async () => {
    seedMainWallet();
    const { mod, ipcMain } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => ({
          getSeedSecret: jest.fn(() => null),
          isUnlocked: jest.fn(() => false),
        }),
        [require.resolve('./wallet/ledger/transport')]: () => ({ readAddresses: device.readAddresses }),
      },
    });
    mod.registerIdentityIpc();
    device.address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

    await expect(ipcMain.invoke('wallet:add-ledger-wallet', 'Planted', LEDGER_ADDRESS, LEDGER_PATH))
      .resolves.toMatchObject({ success: false, code: 'LEDGER_ADDRESS_MISMATCH' });
  });

  test('a record added before the device check starts unchecked and is never deleted (#1065)', async () => {
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        { index: HARDWARE_INDEX_BASE, name: 'Old', address: LEDGER_ADDRESS, type: 'ledger', path: LEDGER_PATH },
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

    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({ addressCheck: 'unchecked' });
    expect(identityManager.getLedgerRecordsToCheck().map((record) => record.index))
      .toEqual([HARDWARE_INDEX_BASE]);

    // A device that doesn't hold it marks it mismatched, and keeps it.
    expect(identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE, false)).toBe('mismatched');
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      address: LEDGER_ADDRESS,
      addressCheck: 'mismatched',
    });
    expect(identityManager.getLedgerRecordsToCheck().map((record) => record.index))
      .toEqual([HARDWARE_INDEX_BASE]);

    // One that does makes it matched.
    expect(identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE, true)).toBe('matched');
    expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });
    expect(identityManager.getLedgerRecordsToCheck()).toEqual([]);

    // A matched record stays matched: a later device that doesn't hold it
    // is another Ledger.
    expect(identityManager.recordLedgerAddressCheck(HARDWARE_INDEX_BASE + 1, false)).toBe('matched');
    expect(readVaultMeta().derivedWallets[2]).toMatchObject({ addressCheck: 'matched' });

    // Only Ledger records carry the state.
    expect(identityManager.recordLedgerAddressCheck(0, true)).toBeNull();
    expect(readVaultMeta().derivedWallets[0]).not.toHaveProperty('addressCheck');
  });

  test('addLedgerWallet auto-names and works with the vault locked', async () => {
    seedMainWallet();
    const wallet = await identityManager.addLedgerWallet('', LEDGER_ADDRESS, LEDGER_PATH);
    expect(wallet.name).toBe('Ledger 1');
  });

  test('addLedgerWallet rejects duplicates and bad input', async () => {
    seedMainWallet();
    await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    await expect(identityManager.addLedgerWallet('Again', LEDGER_ADDRESS.toLowerCase(), LEDGER_PATH))
      .rejects.toThrow(/already in your wallet list/);
    await expect(identityManager.addLedgerWallet('Bad', '0x123', LEDGER_PATH))
      .rejects.toThrow('Invalid Ledger account address');
    // Mixed-case address with a broken EIP-55 checksum must be rejected too
    await expect(identityManager.addLedgerWallet('Bad', LEDGER_ADDRESS.replace('9', 'a'), LEDGER_PATH))
      .rejects.toThrow('Invalid Ledger account address');
    await expect(identityManager.addLedgerWallet('Bad', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', ''))
      .rejects.toThrow('Missing derivation path');
  });

  test('getFreedomSigningAddresses lists the Ant key and every account with the vault locked (#647)', async () => {
    vaultPresent = false;
    expect(await identityManager.getFreedomSigningAddresses())
      .toEqual({ addresses: new Set(), complete: true });
    // A vault whose meta is missing or unreadable cannot vouch for its
    // accounts: the owner check fails closed rather than passing.
    vaultPresent = true;
    expect((await identityManager.getFreedomSigningAddresses()).complete).toBe(false);
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), '{ not json', 'utf-8');
    expect((await identityManager.getFreedomSigningAddresses()).complete).toBe(false);

    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: {
        userWallet: '0x0000000000000000000000000000000000000001',
        beeWallet: '0x00000000000000000000000000000000000000Bb',
      },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        { index: HARDWARE_INDEX_BASE, name: 'Stax', address: LEDGER_ADDRESS, type: 'ledger', path: LEDGER_PATH },
      ],
    });
    expect(await identityManager.getFreedomSigningAddresses()).toEqual({
      addresses: new Set([
        '0000000000000000000000000000000000000001',
        '00000000000000000000000000000000000000bb',
        LEDGER_ADDRESS.slice(2).toLowerCase(),
      ]),
      complete: true,
    });

    // A mnemonic account whose address is only known once unlocked.
    const meta = readVaultMeta();
    meta.derivedWallets.push({ index: 1, name: 'Second' });
    writeVaultMeta(meta);
    expect((await identityManager.getFreedomSigningAddresses()).complete).toBe(false);
  });

  test('getDerivedWallets returns the stored device address without derivation', async () => {
    seedMainWallet();
    await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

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
    await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    expect(identityManager.getWalletRecord(0)).toMatchObject({ type: 'mnemonic' });
    expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({
      type: 'ledger',
      address: LEDGER_ADDRESS,
      path: LEDGER_PATH,
    });
    expect(identityManager.getWalletRecord(99)).toBeNull();
  });

  test('getUserWalletKey refuses to derive for a ledger account', async () => {
    seedMainWallet();
    await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    await expect(identityManager.getUserWalletKey(HARDWARE_INDEX_BASE))
      .rejects.toThrow('This account has no derivable private key');
  });

  test('getActiveWalletAddress returns the device address for an active ledger account', async () => {
    seedMainWallet();
    const wallet = await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);
    await identityManager.setActiveWalletIndex(wallet.index);

    await expect(identityManager.getActiveWalletAddress()).resolves.toBe(LEDGER_ADDRESS);
  });

  test('addRemoteWallet appends a pathless typed record and auto-names', async () => {
    seedMainWallet();

    const wallet = await identityManager.addRemoteWallet('', phone.wallet.address);

    expect(wallet).toEqual({
      index: HARDWARE_INDEX_BASE,
      name: 'Phone 1',
      address: phone.wallet.address,
      type: 'remote',
      addressCheck: 'matched',
    });
    expect(readVaultMeta().derivedWallets[1]).toEqual(wallet);
  });

  test('addRemoteWallet has the phone sign a fresh check as the account first (#1078)', async () => {
    seedMainWallet();

    await identityManager.addRemoteWallet('My Phone', phone.wallet.address);

    expect(phone.requestRemoteSignature).toHaveBeenCalledTimes(1);
    const [job] = phone.requestRemoteSignature.mock.calls[0];
    expect(job).toMatchObject({
      method: 'personal_sign',
      address: phone.wallet.address,
      purpose: 'account-check',
    });
    expect(job.params[1]).toBe(phone.wallet.address);
    const challenge = Buffer.from(job.params[0].slice(2), 'hex').toString('utf8');
    expect(challenge).toContain(phone.wallet.address);
    expect(challenge).toMatch(/Nonce: [0-9a-f]{64}$/);
  });

  test('addRemoteWallet refuses an address the phone does not sign as (#1078)', async () => {
    seedMainWallet();
    const before = readVaultMeta();
    // The chrome names an address; the phone behind the session holds another.
    const { Wallet } = require('ethers');
    phone.wallet = new Wallet(STRANGER_KEY);

    await expect(identityManager.addRemoteWallet('Planted', new Wallet(PHONE_KEY).address))
      .rejects.toMatchObject({
        code: 'REMOTE_ADDRESS_MISMATCH',
        message: "Your phone answered from a different account than the one you picked. The account wasn't added.",
      });
    expect(readVaultMeta()).toEqual(before);
  });

  test('addRemoteWallet refuses a phone that says the account is not its own (EIP-1193 4100)', async () => {
    seedMainWallet();
    const before = readVaultMeta();
    phone.answer = async () => {
      throw Object.assign(new Error('Unauthorized'), { code: 'REMOTE_WRONG_ACCOUNT' });
    };

    await expect(identityManager.addRemoteWallet('Planted', phone.wallet.address))
      .rejects.toMatchObject({ code: 'REMOTE_ADDRESS_MISMATCH' });
    expect(readVaultMeta()).toEqual(before);
  });

  test.each([
    ['no answer in time', () => Object.assign(new Error('timeout'), { code: 'REMOTE_TIMEOUT' })],
    ['the user cancels', () => Object.assign(new Error('cancelled'), { code: 'REMOTE_USER_CANCELLED' })],
    ['a rejection on the phone', () => Object.assign(new Error('rejected'), { code: 'REMOTE_USER_REJECTED' })],
  ])('addRemoteWallet adds nothing on %s (#1078)', async (_label, makeError) => {
    seedMainWallet();
    const before = readVaultMeta();
    phone.answer = async () => {
      throw makeError();
    };

    const refusal = identityManager.addRemoteWallet('My Phone', phone.wallet.address);
    await expect(refusal).rejects.toMatchObject({
      code: 'REMOTE_ADDRESS_UNPROVEN',
      message: expect.stringMatching(/didn't confirm that it holds this account, so it wasn't added/),
    });
    await expect(refusal).rejects.toHaveProperty('cause.code', makeError().code);
    expect(readVaultMeta()).toEqual(before);
  });

  test('addRemoteWallet adds nothing for a malformed answer', async () => {
    seedMainWallet();
    const before = readVaultMeta();
    phone.answer = async () => 'not-a-signature';

    await expect(identityManager.addRemoteWallet('My Phone', phone.wallet.address))
      .rejects.toMatchObject({ code: 'REMOTE_ADDRESS_UNPROVEN' });
    expect(readVaultMeta()).toEqual(before);
  });

  test('the add IPC answers a refusal with its code', async () => {
    seedMainWallet();
    const { mod, ipcMain } = loadIdentityManager();
    mod.registerIdentityIpc();
    const { Wallet } = require('ethers');
    phone.wallet = new Wallet(STRANGER_KEY);

    await expect(ipcMain.invoke('wallet:add-remote-wallet', 'Planted', new Wallet(PHONE_KEY).address))
      .resolves.toMatchObject({ success: false, code: 'REMOTE_ADDRESS_MISMATCH' });
  });

  test('addRemoteWallet rejects bad addresses and duplicates across account types', async () => {
    seedMainWallet();
    await identityManager.addLedgerWallet('My Stax', LEDGER_ADDRESS, LEDGER_PATH);

    await expect(identityManager.addRemoteWallet('Bad', '0x123'))
      .rejects.toThrow('Invalid Phone account address');
    // The same address already added as a Ledger account is still a duplicate.
    await expect(identityManager.addRemoteWallet('Again', LEDGER_ADDRESS.toLowerCase()))
      .rejects.toThrow(/already in your wallet list/);
    // Neither asks the phone.
    expect(phone.requestRemoteSignature).not.toHaveBeenCalled();
  });

  test('remote accounts behave like device accounts across the record seams', async () => {
    seedMainWallet();
    const address = phone.wallet.address;
    const wallet = await identityManager.addRemoteWallet('My Phone', address);

    expect(identityManager.getWalletRecord(wallet.index)).toMatchObject({
      type: 'remote',
      address,
      addressCheck: 'matched',
    });
    await expect(identityManager.getUserWalletKey(wallet.index))
      .rejects.toThrow('This account has no derivable private key');

    await identityManager.setActiveWalletIndex(wallet.index);
    await expect(identityManager.getActiveWalletAddress()).resolves.toBe(address);

    const wallets = await identityManager.getDerivedWallets();
    expect(wallets[1]).toMatchObject({ type: 'remote', address, addressCheck: 'matched' });
  });

  describe('a phone record added before the check (#1078)', () => {
    const seedOldPhone = (extra = {}) =>
      writeVaultMeta({
        activeWalletIndex: 0,
        addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
          { index: HARDWARE_INDEX_BASE, name: 'Old Phone', address: phone.wallet.address, type: 'remote', ...extra },
        ],
        nextHardwareWalletIndex: HARDWARE_INDEX_BASE + 1,
      });

    test('starts unchecked, becomes mismatched and then matched, and is never deleted', () => {
      seedOldPhone();

      expect(identityManager.getWalletRecord(HARDWARE_INDEX_BASE)).toMatchObject({ addressCheck: 'unchecked' });

      expect(identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, false)).toBe('mismatched');
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({
        address: phone.wallet.address,
        addressCheck: 'mismatched',
      });

      expect(identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, true)).toBe('matched');
      expect(readVaultMeta().derivedWallets[1]).toMatchObject({ addressCheck: 'matched' });

      // A matched record stays matched: a later answer from another account
      // is the phone on another account.
      expect(identityManager.recordRemoteAddressCheck(HARDWARE_INDEX_BASE, false)).toBe('matched');
      expect(readVaultMeta().derivedWallets).toHaveLength(2);

      // Only phone records carry the state.
      expect(identityManager.recordRemoteAddressCheck(0, true)).toBeNull();
      expect(readVaultMeta().derivedWallets[0]).not.toHaveProperty('addressCheck');
    });

    test('checkRemoteWallet keeps a match', async () => {
      seedOldPhone();

      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE)).resolves.toMatchObject({
        index: HARDWARE_INDEX_BASE,
        addressCheck: 'matched',
      });
      expect(phone.requestRemoteSignature).toHaveBeenCalledWith(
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

      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE))
        .rejects.toMatchObject({ code: 'REMOTE_TIMEOUT' });
      expect(readVaultMeta()).toEqual(before);
    });

    test('checkRemoteWallet only checks phone records', async () => {
      seedOldPhone();
      await expect(identityManager.checkRemoteWallet(0)).rejects.toThrow(/not a phone account/);
      await expect(identityManager.checkRemoteWallet(HARDWARE_INDEX_BASE + 5)).rejects.toThrow(/not a phone account/);
      expect(phone.requestRemoteSignature).not.toHaveBeenCalled();
    });

    test('the check IPC answers with the state, or the failure and its code', async () => {
      seedOldPhone();
      const { mod, ipcMain } = loadIdentityManager();
      mod.registerIdentityIpc();

      await expect(ipcMain.invoke('wallet:check-remote-wallet', HARDWARE_INDEX_BASE)).resolves.toMatchObject({
        success: true,
        wallet: { index: HARDWARE_INDEX_BASE, addressCheck: 'matched' },
      });

      phone.answer = async () => {
        throw Object.assign(new Error('Request cancelled.'), { code: 'REMOTE_USER_CANCELLED' });
      };
      await expect(ipcMain.invoke('wallet:check-remote-wallet', HARDWARE_INDEX_BASE)).resolves.toEqual({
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
  let device;
  let phone;

  const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const LEDGER_ADDRESS = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const SALT = '20260710';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-safe-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    device = makeLedgerDevice(LEDGER_ADDRESS);
    phone = makePhone();
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => ({
          getSeedSecret: jest.fn(() => null), // vault locked — safe ops must not need it
          isUnlocked: jest.fn(() => false),
        }),
        [require.resolve('./wallet/ledger/transport')]: () => ({ readAddresses: device.readAddresses }),
        [require.resolve('./wallet/remote/bridge')]: () => ({
          requestRemoteSignature: phone.requestRemoteSignature,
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
    const ledger = await identityManager.addLedgerWallet(
      'My Stax',
      LEDGER_ADDRESS,
      "44'/60'/0'/0/0"
    );
    ownerIndexes = [0, ledger.index];
  }

  const addSafe = (name = 'Joint', overrides = {}) =>
    identityManager.addSafeWallet(name, {
      address: SAFE_ADDRESS,
      owners: ownerIndexes,
      threshold: 1,
      saltNonce: SALT,
      ...overrides,
    });

  test('addSafeWallet appends a typed record with init params frozen in vault-meta', async () => {
    await seedOwners();

    const wallet = await addSafe();

    expect(wallet).toEqual({
      index: 1000001,
      name: 'Joint',
      address: SAFE_ADDRESS,
      type: 'safe',
      owners: ownerIndexes,
      threshold: 1,
      saltNonce: SALT,
      deployed: {},
    });
    expect(readVaultMeta().derivedWallets[2]).toMatchObject({
      type: 'safe',
      owners: ownerIndexes,
      threshold: 1,
      saltNonce: SALT,
    });
  });

  test('addSafeWallet refuses a Ledger owner no device has matched, until one does (#1065)', async () => {
    // A Ledger record from before the device check: the chrome's word.
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        { index: 1000000, name: 'Old Ledger', address: LEDGER_ADDRESS, type: 'ledger', path: "44'/60'/0'/0/0" },
      ],
      nextHardwareWalletIndex: 1000001,
    });
    ownerIndexes = [0, 1000000];

    await expect(addSafe()).rejects.toMatchObject({
      code: 'LEDGER_ACCOUNT_UNCHECKED',
      message: expect.stringMatching(/"Old Ledger" can't own a Safe until it has been checked/),
    });
    expect(readVaultMeta().derivedWallets).toHaveLength(2);

    identityManager.recordLedgerAddressCheck(1000000, false);
    await expect(addSafe()).rejects.toMatchObject({
      code: 'LEDGER_ACCOUNT_UNCHECKED',
      message: expect.stringMatching(/the Ledger last connected doesn't hold it/),
    });
    expect(readVaultMeta().derivedWallets).toHaveLength(2);

    identityManager.recordLedgerAddressCheck(1000000, true);
    await expect(addSafe()).resolves.toMatchObject({ type: 'safe', owners: [0, 1000000] });
  });

  test('addSafeWallet refuses a phone owner its phone has not shown it holds, until it has (#1078)', async () => {
    // A phone record from before the phone check: the chrome's word.
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: '0x0000000000000000000000000000000000000001' },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
        { index: 1000000, name: 'Old Phone', address: phone.wallet.address, type: 'remote' },
      ],
      nextHardwareWalletIndex: 1000001,
    });
    ownerIndexes = [0, 1000000];

    await expect(addSafe()).rejects.toMatchObject({
      code: 'REMOTE_ACCOUNT_UNCHECKED',
      message: expect.stringMatching(/"Old Phone" can't own a Safe until it has been checked on your phone/),
    });
    expect(readVaultMeta().derivedWallets).toHaveLength(2);

    identityManager.recordRemoteAddressCheck(1000000, false);
    await expect(addSafe()).rejects.toMatchObject({
      code: 'REMOTE_ACCOUNT_UNCHECKED',
      message: expect.stringMatching(/your phone last answered from a different account/),
    });
    expect(readVaultMeta().derivedWallets).toHaveLength(2);

    // Checked on the phone: it can own the Safe now.
    await identityManager.checkRemoteWallet(1000000);
    await expect(addSafe()).resolves.toMatchObject({ type: 'safe', owners: [0, 1000000] });
  });

  test('addSafeWallet takes a phone owner added through the phone check', async () => {
    await seedOwners();
    const added = await identityManager.addRemoteWallet('My Phone', phone.wallet.address);

    await expect(addSafe('Joint', { owners: [0, added.index] })).resolves.toMatchObject({
      owners: [0, added.index],
    });
  });

  test('addSafeWallet auto-names and works with the vault locked', async () => {
    await seedOwners();
    const wallet = await addSafe('');
    expect(wallet.name).toBe('Safe 1');
  });

  test('addSafeWallet enforces the 1/2 and 2/3 presets only', async () => {
    await seedOwners();
    const phone = await identityManager.addRemoteWallet(
      'My Phone',
      '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
    );
    const threeOwners = [...ownerIndexes, phone.index];

    // 2/2 is deliberately not offered (lose either device → bricked)
    await expect(addSafe('Bad', { threshold: 2 })).rejects.toThrow(/1 of 2 or 2 of 3/);
    await expect(addSafe('Bad', { owners: threeOwners, threshold: 3 })).rejects.toThrow(/1 of 2 or 2 of 3/);
    await expect(addSafe('Bad', { owners: [0], threshold: 1 })).rejects.toThrow(/1 of 2 or 2 of 3/);
    // valid 2/3
    await expect(addSafe('Resilient', { owners: threeOwners, threshold: 2 })).resolves.toMatchObject({
      threshold: 2,
    });
  });

  test('addSafeWallet rejects unknown, duplicate, and safe owners', async () => {
    await seedOwners();

    await expect(addSafe('Bad', { owners: [0, 99] })).rejects.toThrow(/99/);
    await expect(addSafe('Bad', { owners: [0, 0] })).rejects.toThrow(/duplicate/i);

    const safe = await addSafe();
    await expect(
      addSafe('Nested', {
        address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
        owners: [0, safe.index],
      })
    ).rejects.toThrow(/cannot own/i);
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

    await expect(identityManager.getUserWalletKey(wallet.index))
      .rejects.toThrow('This account has no derivable private key');
  });

  test('markSafeDeployed persists per-chain deployment state', async () => {
    await seedOwners();
    const wallet = await addSafe();

    await identityManager.markSafeDeployed(wallet.index, 100);

    expect(identityManager.getWalletRecord(wallet.index).deployed).toEqual({ 100: true });
    // The stored mark says a verified check wrote it (#1066).
    expect(readVaultMeta().derivedWallets[2].deployed).toEqual({ 100: { verified: true } });

    await expect(identityManager.markSafeDeployed(0, 100)).rejects.toThrow(/not a Safe/i);
  });

  test('a deployed mark from a release before #1066 reads as not deployed until marked again', async () => {
    await seedOwners();
    const wallet = await addSafe();
    // Before #1066, one endpoint's eth_getCode answer stored a bare `true`.
    const meta = readVaultMeta();
    meta.derivedWallets[2].deployed = { 100: true, 8453: true };
    writeVaultMeta(meta);

    expect(identityManager.getWalletRecord(wallet.index).deployed).toEqual({});
    const listed = (await identityManager.getDerivedWallets()).find((w) => w.index === wallet.index);
    expect(listed.deployed).toEqual({});
    // Nothing is deleted: the record and its old mark stay on disk.
    expect(readVaultMeta().derivedWallets[2]).toMatchObject({
      type: 'safe',
      address: SAFE_ADDRESS,
      deployed: { 100: true, 8453: true },
    });

    // A verified check marks it again, on that chain only.
    await identityManager.markSafeDeployed(wallet.index, 100);
    expect(identityManager.getWalletRecord(wallet.index).deployed).toEqual({ 100: true });
    expect(readVaultMeta().derivedWallets[2].deployed).toEqual({
      100: { verified: true },
      8453: true,
    });
  });

  test('an owner of a safe cannot be deleted while the safe exists', async () => {
    await seedOwners();
    const safe = await addSafe();

    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1])).rejects.toThrow(/owner of "Joint"/);

    // deleting the safe frees its owners
    await identityManager.deleteDerivedWallet(safe.index);
    await expect(identityManager.deleteDerivedWallet(ownerIndexes[1])).resolves.toBeUndefined();
  });

  test('deleting a Safe discards its pending SafeTx and live message session', async () => {
    await seedOwners();
    const safe = await addSafe();

    // Half-signed leftovers are keyed by the Safe's WALLET INDEX — they
    // must go with the record, or a later account reusing the index
    // would inherit (or be blocked by) them.
    const { setPending, getPending } = require('./wallet/safe/pending-store');
    const messageSessions = require('./wallet/safe/message-sessions');
    setPending(safe.index, { safeTxHash: '0xdead', threshold: 1, signatures: [] });
    const detach = jest.fn();
    messageSessions.setSession(safe.index, { token: 'session-token', detach });

    await identityManager.deleteDerivedWallet(safe.index);

    expect(getPending(safe.index)).toBeNull();
    expect(messageSessions.getSession(safe.index)).toBeNull();
    expect(detach).toHaveBeenCalled(); // webContents lifecycle listeners unhooked
    // the on-disk store no longer carries the entry either
    const pendingFile = path.join(tmpDir, 'safe-pending.json');
    expect(JSON.parse(fs.readFileSync(pendingFile, 'utf-8'))).toEqual({});
  });

  test('a Safe delete refused by an unreadable pending store keeps the live message session', async () => {
    await seedOwners();
    const safe = await addSafe();

    const pendingStore = require('./wallet/safe/pending-store');
    const messageSessions = require('./wallet/safe/message-sessions');
    const detach = jest.fn();
    const session = { token: 'session-token', detach, signatures: ['0xsig'] };
    messageSessions.setSession(safe.index, session);

    // A directory where the store file should be: readFileSync fails with
    // EISDIR, an I/O error the store refuses on (never treated as empty).
    pendingStore._resetForTests();
    const pendingFile = path.join(tmpDir, 'safe-pending.json');
    fs.rmSync(pendingFile, { force: true });
    fs.mkdirSync(pendingFile);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(identityManager.deleteDerivedWallet(safe.index)).rejects.toMatchObject({
        code: 'SAFE_PENDING_UNREADABLE',
      });
    } finally {
      consoleError.mockRestore();
      fs.rmSync(pendingFile, { recursive: true, force: true });
      pendingStore._resetForTests();
    }

    // The refused delete left the Safe whole: record, session, signatures.
    expect(identityManager.getWalletRecord(safe.index)).toMatchObject({ type: 'safe' });
    expect(messageSessions.getSession(safe.index)).toBe(session);
    expect(detach).not.toHaveBeenCalled();

    // With the store readable again, the delete goes through and cleans up.
    await identityManager.deleteDerivedWallet(safe.index);
    expect(messageSessions.getSession(safe.index)).toBeNull();
    expect(detach).toHaveBeenCalled();
  });

  test('an account created after deleting the highest-index Safe starts with a clean slate', async () => {
    await seedOwners();
    const safe = await addSafe(); // highest index in the vault

    const { setPending, getPending } = require('./wallet/safe/pending-store');
    setPending(safe.index, { safeTxHash: '0xdead', threshold: 1, signatures: [] });

    await identityManager.deleteDerivedWallet(safe.index);

    // Device-account indexes are monotonic and never reused, even after a
    // highest-index Safe is deleted.
    const successor = await identityManager.addRemoteWallet(
      'New Phone',
      '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
    );
    expect(successor.index).toBe(safe.index + 1);
    expect(getPending(successor.index)).toBeNull();
    expect(require('./wallet/safe/message-sessions').getSession(successor.index)).toBeNull();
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
  let device;

  const LEDGER_A = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const LEDGER_B = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const LEDGER_PATH = "44'/60'/0'/0/0";
  const HARDWARE_INDEX_BASE = 1000000;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-index-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    device = makeLedgerDevice(null);
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./wallet/ledger/transport')]: () => ({ readAddresses: device.readAddresses }),
        [require.resolve('./identity')]: () => ({
          getSeedSecret: jest.fn(() => 'test mnemonic'),
          isUnlocked: jest.fn(() => true),
          deriveUserWallet: jest.fn((_mnemonic, index) => ({
            address: `0xderived${index}`,
          })),
        }),
        [require.resolve('./swarm/feed-store')]: () => ({
          getEthereumWalletIdentityReferences: jest.fn(() => []),
        }),
      },
    }).mod;
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** The Ledger the user connects holds the address being added. */
  function addLedger(name, address, ledgerPath) {
    device.address = address;
    return identityManager.addLedgerWallet(name, address, ledgerPath);
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  function seedMainWallet() {
    fs.writeFileSync(
      path.join(tmpDir, 'vault-meta.json'),
      JSON.stringify({
        activeWalletIndex: 0,
        addresses: { userWallet: '0xderived0' },
        derivedWallets: [{ index: 0, name: 'Main Wallet', address: '0xderived0' }],
      }, null, 2),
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
    expect(readVaultMeta().derivedWallets.map((wallet) => wallet.index))
      .toEqual([0, HARDWARE_INDEX_BASE, 1]);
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
      JSON.stringify({
        activeWalletIndex: 0,
        addresses: { userWallet: '0xderived0' },
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: '0xderived0' },
          {
            index: HARDWARE_INDEX_BASE + 4,
            name: 'Ledger 1',
            address: LEDGER_A,
            type: 'ledger',
            path: LEDGER_PATH,
          },
        ],
      }, null, 2),
      'utf-8'
    );

    const added = await addLedger('', LEDGER_B, LEDGER_PATH);

    expect(added.index).toBe(HARDWARE_INDEX_BASE + 5);
  });

  test('skips a legacy low-index ledger when minting a mnemonic wallet', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'vault-meta.json'),
      JSON.stringify({
        activeWalletIndex: 0,
        addresses: { userWallet: '0xderived0' },
        derivedWallets: [
          { index: 0, name: 'Main Wallet', address: '0xderived0' },
          { index: 1, name: 'Ledger 1', address: LEDGER_A, type: 'ledger', path: LEDGER_PATH },
        ],
      }, null, 2),
      'utf-8'
    );

    const next = await identityManager.createDerivedWallet('Wallet 2');

    expect(next.index).toBe(2);
    expect(identityManager.getWalletRecord(1)).toMatchObject({ type: 'ledger' });
  });
});

describe('identity-manager wallets at an explicit path', () => {
  // Hardhat's default seed, whose published accounts are MetaMask's scheme.
  const MNEMONIC = 'test test test test test test test test test test test junk';
  const MAIN_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const METAMASK_2_PATH = "m/44'/60'/0'/0/2";
  const METAMASK_2_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
  const HARDWARE_INDEX_BASE = 1000000;

  let tmpDir;
  let envSnapshot;
  let identityManager;
  let mnemonic;
  let derivation;
  const ledgerDevice = makeLedgerDevice('0x209693Bc6afc0C5328bA36FaF03C514EF312287C');

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-path-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    mnemonic = MNEMONIC;
    derivation = jest.requireActual('./identity/derivation');
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => ({
          ...derivation,
          getSeedSecret: jest.fn(() => mnemonic),
          isUnlocked: jest.fn(() => mnemonic !== null),
          exportPrivateKey: jest.fn((index, walletPath) =>
            walletPath
              ? derivation.deriveWalletAtPath(mnemonic, walletPath).privateKey
              : derivation.deriveUserWallet(mnemonic, index).privateKey
          ),
        }),
        [require.resolve('./swarm/feed-store')]: () => ({
          getEthereumWalletIdentityReferences: jest.fn(() => []),
        }),
        [require.resolve('./wallet/ledger/transport')]: () => ({
          readAddresses: ledgerDevice.readAddresses,
        }),
      },
    }).mod;
    writeVaultMeta({
      activeWalletIndex: 0,
      addresses: { userWallet: MAIN_ADDRESS },
      derivedWallets: [{ index: 0, name: 'Main Wallet', address: MAIN_ADDRESS }],
    });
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

  test('stores a mnemonic record with the canonical path, in the never-reused range', async () => {
    const wallet = await identityManager.addWalletAtPath(' Imported ', "44'/60'/0'/0/2");

    expect(wallet).toEqual({
      index: HARDWARE_INDEX_BASE,
      name: 'Imported',
      address: METAMASK_2_ADDRESS,
      type: 'mnemonic',
      path: METAMASK_2_PATH,
    });
    expect(readVaultMeta().derivedWallets[1]).toEqual(wallet);
    expect(readVaultMeta().nextHardwareWalletIndex).toBe(HARDWARE_INDEX_BASE + 1);
  });

  test('every way of reading the account uses its path, not its index', async () => {
    const { index } = await identityManager.addWalletAtPath('Imported', METAMASK_2_PATH);
    const expected = derivation.deriveWalletAtPath(MNEMONIC, METAMASK_2_PATH);

    const wallets = await identityManager.getDerivedWallets();
    expect(wallets[1]).toMatchObject({ index, address: METAMASK_2_ADDRESS, path: METAMASK_2_PATH });

    expect((await identityManager.getUserWalletKey(index)).privateKey).toBe(expected.privateKey);
    expect(await identityManager.exportPrivateKeyForAccount(index)).toBe(expected.privateKey);

    await identityManager.setActiveWalletIndex(index);
    expect(await identityManager.getActiveWalletAddress()).toBe(METAMASK_2_ADDRESS);
  });

  test('export is refused for device accounts and for a deleted account', async () => {
    const ledger = await identityManager.addLedgerWallet(
      'Stax',
      '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      "44'/60'/0'/0/0"
    );
    const byPath = await identityManager.addWalletAtPath('Imported', METAMASK_2_PATH);
    await identityManager.deleteDerivedWallet(byPath.index);

    for (const index of [ledger.index, byPath.index]) {
      expect(() => identityManager.assertPrivateKeyExportable(index)).toThrow(
        'no exportable private key'
      );
      await expect(identityManager.exportPrivateKeyForAccount(index)).rejects.toThrow(
        'no exportable private key'
      );
    }
  });

  test('shows the stored address while the vault is locked', async () => {
    const { index } = await identityManager.addWalletAtPath('Imported', METAMASK_2_PATH);
    mnemonic = null;

    const wallets = await identityManager.getDerivedWallets();
    expect(wallets.find((wallet) => wallet.index === index).address).toBe(METAMASK_2_ADDRESS);
    await expect(identityManager.addWalletAtPath('Another', "m/44'/60'/0'/0/3")).rejects.toThrow(
      'unlocked'
    );
    await expect(identityManager.previewWalletAtPath("m/44'/60'/0'/0/3")).rejects.toThrow(
      'unlocked'
    );
  });

  test('refuses a path whose address is already listed', async () => {
    await expect(identityManager.addWalletAtPath('Again', "m/44'/60'/0'/0/0")).rejects.toThrow(
      'already in your wallet list as "Main Wallet"'
    );
    expect(readVaultMeta().derivedWallets).toHaveLength(1);
  });

  test.each([
    ['the Swarm node wallet', "m/44'/60'/0'/0/1", 'Swarm node'],
    ['a publisher key', "m/44'/73406'/0'/0/0", 'reserved'],
    ['a malformed path', 'not a path', 'Enter a path like'],
  ])('writes nothing for %s', async (_label, walletPath, message) => {
    await expect(identityManager.addWalletAtPath('Nope', walletPath)).rejects.toThrow(message);
    await expect(identityManager.previewWalletAtPath(walletPath)).rejects.toThrow(message);
    expect(readVaultMeta().derivedWallets).toHaveLength(1);
    expect(readVaultMeta().nextHardwareWalletIndex).toBeUndefined();
  });

  test('previews an address without a key, and names a listed account', async () => {
    expect(await identityManager.previewWalletAtPath("44'/60'/0'/0/2")).toEqual({
      path: METAMASK_2_PATH,
      address: METAMASK_2_ADDRESS,
      existingName: null,
    });
    expect((await identityManager.previewWalletAtPath("m/44'/60'/0'/0/0")).existingName).toBe(
      'Main Wallet'
    );
  });

  test('the default next account skips a key already added by path', async () => {
    const byPath = await identityManager.addWalletAtPath('Imported', "m/44'/60'/1'/0/0");

    const next = await identityManager.createDerivedWallet('Next');

    expect(next.index).toBe(2);
    expect(next.address).toBe(derivation.deriveUserWallet(MNEMONIC, 2).address);
    expect(next.address).not.toBe(byPath.address);
  });

  test('does not hand a deleted account index to the next one', async () => {
    const first = await identityManager.addWalletAtPath('First', METAMASK_2_PATH);
    await identityManager.deleteDerivedWallet(first.index);

    const second = await identityManager.addWalletAtPath('Second', "m/44'/60'/0'/0/3");

    expect(second.index).toBe(HARDWARE_INDEX_BASE + 1);
  });

  describe('hasVaultKey', () => {
    test.each([
      ['a low index with no record', 3, null, true],
      ['a default mnemonic account', 3, { type: 'mnemonic' }, true],
      ['a low-index ledger', 3, { type: 'ledger' }, false],
      ['a deleted high-range account', HARDWARE_INDEX_BASE, null, false],
      ['a high-range mnemonic record with no path', HARDWARE_INDEX_BASE, { type: 'mnemonic' }, false],
      ['a high-range ledger with a path', HARDWARE_INDEX_BASE, { type: 'ledger', path: 'x' }, false],
      ['a phone account', HARDWARE_INDEX_BASE, { type: 'remote' }, false],
      ['an account at a path', HARDWARE_INDEX_BASE, { type: 'mnemonic', path: 'x' }, true],
    ])('%s', (_label, index, record, expected) => {
      expect(identityManager.hasVaultKey(index, record)).toBe(expected);
    });
  });

  describe('a reserved path written straight into vault-meta', () => {
    const BEE_PATH = "m/44'/60'/0'/0/1";
    const tampered = {
      index: HARDWARE_INDEX_BASE,
      name: 'Tampered',
      address: METAMASK_2_ADDRESS,
      type: 'mnemonic',
      path: BEE_PATH,
    };

    beforeEach(() => {
      writeVaultMeta({ ...readVaultMeta(), derivedWallets: [
        { index: 0, name: 'Main Wallet', address: MAIN_ADDRESS },
        tampered,
      ] });
      jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('never yields the key', async () => {
      await expect(identityManager.getUserWalletKey(tampered.index)).rejects.toThrow('Swarm node');
      await expect(identityManager.exportPrivateKeyForAccount(tampered.index)).rejects.toThrow(
        'Swarm node'
      );
    });

    test('leaves the rest of the wallet list readable', async () => {
      const wallets = await identityManager.getDerivedWallets();
      expect(wallets.map((wallet) => wallet.address)).toEqual([MAIN_ADDRESS, METAMASK_2_ADDRESS]);
    });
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
describe('identity-manager seeds with a passphrase', () => {
  // The real vault and derivation, so this fails if any key misses the passphrase.
  const MNEMONIC =
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  const PASSPHRASE = 'TREZOR';
  const SECRET = { mnemonic: MNEMONIC, passphrase: PASSPHRASE };
  const PASSWORD = 'password-for-tests';
  const MAIN_ADDRESS = '0x9c32F71D4DB8Fb9e1A58B0a80dF79935e7256FA6';
  const METAMASK_2_PATH = "m/44'/60'/0'/0/2";

  let tmpDir;
  let envSnapshot;
  let identityManager;
  let identity;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-passphrase-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    identity = jest.requireActual('./identity');
    identity.lockVault();
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => identity,
        [require.resolve('./swarm/feed-store')]: () => ({
          getEthereumWalletIdentityReferences: jest.fn(() => []),
        }),
      },
    }).mod;
  });

  afterEach(() => {
    identity.lockVault();
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  function vaultFileExists() {
    return fs.existsSync(path.join(tmpDir, 'identity-vault.json'));
  }

  function importWithPassphrase(options = {}) {
    return identityManager.importExistingMnemonic(PASSWORD, MNEMONIC, true, {
      passphrase: PASSPHRASE,
      ...options,
    });
  }

  async function expectEveryKeyFromThePassphrase() {
    const expected = identity.deriveAllKeys(SECRET);
    const words = identity.deriveAllKeys(MNEMONIC);

    expect(expected.userWallet.address).toBe(MAIN_ADDRESS);
    expect(words.userWallet.address).not.toBe(MAIN_ADDRESS);

    // What the nodes are given: the Swarm wallet, Radicle and IPFS keys.
    const hex = (bytes) => Buffer.from(bytes).toString('hex');
    const nodeKeys = identityManager.getDerivedKeys();
    expect(nodeKeys.userWallet.address).toBe(MAIN_ADDRESS);
    expect(nodeKeys.beeWallet.privateKey).toBe(expected.beeWallet.privateKey);
    expect(hex(nodeKeys.radicleKey.privateKey)).toBe(hex(expected.radicleKey.privateKey));
    expect(hex(nodeKeys.ipfsKey.privateKey)).toBe(hex(expected.ipfsKey.privateKey));

    expect((await identityManager.getUserWalletKey(0)).address).toBe(MAIN_ADDRESS);
    expect(await identityManager.exportPrivateKeyForAccount(0)).toBe(
      expected.userWallet.privateKey
    );
    const publisherKey = await identityManager.getPublisherKey(0);
    expect(publisherKey.address).toBe(identity.derivePublisherKey(SECRET, 0).address);
    expect(publisherKey.address).not.toBe(identity.derivePublisherKey(MNEMONIC, 0).address);
    // Site publisher keys follow the active wallet: the whole seed, passphrase
    // included, never the words alone (#1155).
    const sitePublisherKey = await identityManager.getSitePublisherKey('myapp.eth', 1);
    expect(sitePublisherKey.address).toBe(
      identity.deriveSitePublisherKey(SECRET, 'myapp.eth', 1).address
    );
    expect(sitePublisherKey.address).not.toBe(
      identity.deriveSitePublisherKey(MNEMONIC, 'myapp.eth', 1).address
    );
    // Page encryption keys come from the whole seed too, never the words alone.
    const siteKey = await identityManager.getSiteEncryptionKey('myapp.eth');
    expect(siteKey.privateKey).toBe(
      identity.deriveSiteEncryptionKey(SECRET, 'myapp.eth').privateKey
    );
    expect(siteKey.privateKey).not.toBe(
      identity.deriveSiteEncryptionKey(MNEMONIC, 'myapp.eth').privateKey
    );
    expect(await identityManager.exportRecoveryPhrase()).toEqual(SECRET);
    expect(readVaultMeta().addresses).toEqual({
      userWallet: MAIN_ADDRESS,
      beeWallet: expected.beeWallet.address,
    });
  }

  test('import derives every key from the words and the passphrase', async () => {
    await expect(importWithPassphrase()).resolves.toEqual({ wallet: null });

    await expectEveryKeyFromThePassphrase();
  });

  test('the same keys come back after a lock and unlock', async () => {
    await importWithPassphrase();
    await identityManager.lockVault();

    await identityManager.unlockVault(PASSWORD);

    await expectEveryKeyFromThePassphrase();
  });

  test('the same keys come back after changing the vault password', async () => {
    await importWithPassphrase();
    await identityManager.changeVaultPassword(PASSWORD, 'another-password');
    await identityManager.lockVault();

    await identityManager.unlockVault('another-password');

    await expectEveryKeyFromThePassphrase();
  });

  test('accounts added later use the passphrase too', async () => {
    await importWithPassphrase();

    const next = await identityManager.createDerivedWallet('Next');
    expect(next.address).toBe(identity.deriveUserWallet(SECRET, next.index).address);

    const byPath = await identityManager.addWalletAtPath('By path', METAMASK_2_PATH);
    const expected = identity.deriveWalletAtPath(SECRET, METAMASK_2_PATH);
    expect(byPath.address).toBe(expected.address);
    expect((await identityManager.getUserWalletKey(byPath.index)).privateKey).toBe(
      expected.privateKey
    );

    const wallets = await identityManager.getDerivedWallets();
    expect(wallets.map((wallet) => wallet.address)).toEqual([
      MAIN_ADDRESS,
      next.address,
      byPath.address,
    ]);
  });

  test('an import with no passphrase opens the words-only wallet at vault version 1', async () => {
    await identityManager.importExistingMnemonic(PASSWORD, MNEMONIC);

    const words = identity.deriveAllKeys(MNEMONIC);
    expect((await identityManager.getUserWalletKey(0)).address).toBe(words.userWallet.address);
    expect(await identityManager.exportRecoveryPhrase()).toEqual({
      mnemonic: MNEMONIC,
      passphrase: '',
    });
    const file = JSON.parse(fs.readFileSync(path.join(tmpDir, 'identity-vault.json'), 'utf-8'));
    expect(file.version).toBe(1);
  });

  describe('importing at a chosen path', () => {
    test('adds the account next to the main wallet and makes it active', async () => {
      const { wallet, pathAccountError } = await importWithPassphrase({ path: METAMASK_2_PATH });
      expect(pathAccountError).toBeUndefined();
      const expected = identity.deriveWalletAtPath(SECRET, METAMASK_2_PATH);

      expect(wallet).toMatchObject({
        type: 'mnemonic',
        path: METAMASK_2_PATH,
        address: expected.address,
      });
      expect(readVaultMeta().activeWalletIndex).toBe(wallet.index);
      expect(await identityManager.getActiveWalletAddress()).toBe(expected.address);

      const wallets = await identityManager.getDerivedWallets();
      expect(wallets.map((entry) => entry.address)).toEqual([MAIN_ADDRESS, expected.address]);
    });

    test('adds nothing when the path is the main wallet', async () => {
      await expect(importWithPassphrase({ path: "m/44'/60'/0'/0/0" })).resolves.toEqual({
        wallet: null,
      });

      expect(readVaultMeta().activeWalletIndex ?? 0).toBe(0);
      expect(await identityManager.getDerivedWallets()).toHaveLength(1);
    });

    // The vault exists by the time the path account is added, and an import
    // can't be repeated then: a failure there must not read as a failed import.
    test.each([
      ['adding the account', 2, false],
      ['making it active', 3, true],
    ])(
      'a failure %s after the vault is saved still reports the import as done',
      async (_label, failingWrite, added) => {
        const realWrite = fs.writeFileSync;
        let metaWrites = 0;
        const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
          if (String(file).endsWith('vault-meta.json')) {
            metaWrites += 1;
            if (metaWrites === failingWrite) throw new Error('disk full');
          }
          return realWrite(file, ...rest);
        });
        let result;
        try {
          result = await importWithPassphrase({ path: METAMASK_2_PATH });
        } finally {
          write.mockRestore();
        }

        expect(result.pathAccountError).toEqual({
          path: METAMASK_2_PATH,
          added,
          message: 'disk full',
        });
        expect(result.wallet === null).toBe(!added);
        expect(vaultFileExists()).toBe(true);
        expect(identity.isUnlocked()).toBe(true);
        expect((await identityManager.getUserWalletKey(0)).address).toBe(MAIN_ADDRESS);
      }
    );

    test.each([
      ['the Swarm node wallet', "m/44'/60'/0'/0/1", 'Swarm node'],
      ['a publishing key', "m/44'/73406'/0'/0/0", 'reserved'],
      ['an unfinished path', '', 'Enter a path like'],
    ])('refuses %s before anything is written', async (_label, walletPath, message) => {
      await expect(importWithPassphrase({ path: walletPath })).rejects.toThrow(message);

      expect(vaultFileExists()).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'vault-meta.json'))).toBe(false);
    });
  });

  describe('previewImport', () => {
    test('refuses a passphrase the vault could not open (a lone surrogate)', async () => {
      await expect(
        identityManager.previewImport(MNEMONIC, { passphrase: '\udc00x' })
      ).rejects.toThrow('Passphrase contains a character that cannot be used');
      await expect(
        identityManager.importExistingMnemonic(PASSWORD, MNEMONIC, true, { passphrase: '\udc00x' })
      ).rejects.toThrow('Passphrase contains a character that cannot be used');
      expect(vaultFileExists()).toBe(false);
    });

    test('shows the main wallet with no path, and writes nothing', async () => {
      await expect(
        identityManager.previewImport(MNEMONIC, { passphrase: PASSPHRASE })
      ).resolves.toEqual({
        address: MAIN_ADDRESS,
        path: "m/44'/60'/0'/0/0",
        isMainWallet: true,
      });
      expect(vaultFileExists()).toBe(false);
    });

    test('shows the address at a path, in canonical form', async () => {
      await expect(
        identityManager.previewImport(MNEMONIC, {
          passphrase: PASSPHRASE,
          path: "44'/60'/0'/0/02",
        })
      ).resolves.toEqual({
        address: identity.deriveWalletAtPath(SECRET, METAMASK_2_PATH).address,
        path: METAMASK_2_PATH,
        isMainWallet: false,
      });
    });

    test('recognises the main wallet at an explicit path', async () => {
      const preview = await identityManager.previewImport(MNEMONIC, {
        passphrase: PASSPHRASE,
        path: "m/44'/60'/0'/0/0",
      });
      expect(preview.isMainWallet).toBe(true);
    });

    test('refuses a reserved path or invalid words', async () => {
      await expect(
        identityManager.previewImport(MNEMONIC, { path: "m/44'/60'/0'/0/1" })
      ).rejects.toThrow('Swarm node');
      await expect(identityManager.previewImport('not valid words')).rejects.toThrow(
        'Invalid mnemonic'
      );
    });
  });
});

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

  function loadIdentityManager(dataDirsForLoad, fsOffloadOverrides = null) {
    return loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        [require.resolve('./identity')]: () => makeRestartIdentityMock(),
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

  function seedRadicleInjected() {
    fs.mkdirSync(path.join(dataDirs.radicle, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(dataDirs.radicle, 'keys', 'radicle'), 'key');
  }

  test('force reinjection reports no node for restart: both restart themselves (R-8)', async () => {
    // Bee/Radicle are injected. A stale IPFS identity metadata file from older
    // builds must be ignored because native freedom-ipfs now reports ephemeral
    // identity mode instead of a prepared durable PeerID.
    seedBeeInjected();
    seedIpfsIdentityMetadata();
    seedRadicleInjected();

    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');

    const results = await mgr.injectAllIdentities('FreedomBrowser', true);

    expect(results.needsRestart).toEqual([]);
    expect(results.bee.reinjected).toBe(true);
    expect(results.radicle.reinjected).toBe(true);
    expect(results.ipfs).toMatchObject({
      mode: 'ephemeral',
      active: false,
      peerId: null,
      stableIdentitySupported: false,
    });
  });

  test('a Radicle re-key wipes and writes the key inside the stopped-node section (R-8)', async () => {
    seedRadicleInjected();
    const storage = path.join(dataDirs.radicle, 'storage');
    fs.mkdirSync(storage, { recursive: true });
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');

    const steps = [];
    let finishStop;
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        steps.push('stop requested');
        await new Promise((resolve) => {
          finishStop = resolve;
        });
        steps.push('stopped');
        try {
          return await work();
        } finally {
          steps.push(`restarted (storage ${fs.existsSync(storage) ? 'kept' : 'wiped'})`);
        }
      },
    });

    const injecting = mgr.injectRadicleIdentity('Alias');
    for (let i = 0; i < 50 && !finishStop; i += 1) await new Promise((r) => setImmediate(r));
    // The node has not stopped yet: nothing is wiped.
    expect(fs.existsSync(storage)).toBe(true);
    finishStop();
    const { did } = await injecting;
    expect(did).toMatch(/^did:key:/);
    expect(steps).toEqual(['stop requested', 'stopped', 'restarted (storage wiped)']);
  });

  test('a Radicle re-key whose node will not stop wipes nothing (R-8)', async () => {
    seedRadicleInjected();
    const storage = path.join(dataDirs.radicle, 'storage');
    fs.mkdirSync(storage, { recursive: true });
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');
    const keyPath = path.join(dataDirs.radicle, 'keys', 'radicle');
    const keyBefore = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null;
    mgr.setRadicleLifecycle({
      withStopped: async () => {
        throw new Error('shutdown failed');
      },
    });

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toThrow('shutdown failed');
    expect(fs.existsSync(storage)).toBe(true);
    expect(fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null).toBe(keyBefore);
  });

  test('a revocation inside the stopped-node section refuses the new key (R-8)', async () => {
    seedRadicleInjected();
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');
    const keyPath = path.join(dataDirs.radicle, 'keys', 'radicle');
    const keyBefore = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null;
    let sawError = null;
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        // The vault's authority ends (as on quit) once the node is stopped.
        mgr.closeVaultAuthority();
        try {
          return await work();
        } catch (err) {
          sawError = err;
          throw err;
        }
      },
    });

    await expect(mgr.injectRadicleIdentity('Alias')).rejects.toThrow();
    expect(sawError).not.toBeNull();
    expect(fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null).toBe(keyBefore);
  });

  // Review note 2b: Ant was re-keyed before Radicle, so a Radicle stop that
  // failed left Ant on the new identity and Radicle on the old one, and the
  // user saw only "Setup failed".
  function notStopped(message) {
    return Object.assign(new Error(message), { code: 'RADICLE_NOT_STOPPED' });
  }

  test('a forced re-key changes Ant only once Radicle is proved stopped (R-8)', async () => {
    seedBeeInjected();
    seedRadicleInjected();
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');
    const steps = [];
    mgr.setBeeLifecycle({
      stop: async () => {
        steps.push('ant stopped for its re-key');
        return false;
      },
    });
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        steps.push('radicle stopped');
        const did = await work();
        steps.push('radicle re-keyed');
        return did;
      },
    });

    const results = await mgr.injectAllIdentities('FreedomBrowser', true);
    expect(steps).toEqual(['radicle stopped', 'ant stopped for its re-key', 'radicle re-keyed']);
    expect(results.bee.reinjected).toBe(true);
    expect(results.radicle.reinjected).toBe(true);
  });

  test('a Radicle stop that fails re-keys no node and says so (R-8)', async () => {
    seedBeeInjected();
    seedRadicleInjected();
    const mgr = loadIdentityManager(dataDirs);
    await mgr.createNewVault('password-123');
    const beeStop = jest.fn(async () => false);
    mgr.setBeeLifecycle({ stop: beeStop });
    mgr.setRadicleLifecycle({
      withStopped: async () => {
        throw notStopped('The Radicle node did not answer its shutdown within 30s');
      },
    });
    const swarmKey = path.join(dataDirs.bee, 'keys', 'swarm.key');

    const err = await mgr.injectAllIdentities('FreedomBrowser', true).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('RADICLE_NOT_STOPPED');
    expect(err.message).toMatch(/Radicle node could not be stopped, so no node was given the new identity/);
    expect(err.message).toMatch(/within 30s/);
    expect(err.message).toMatch(/Ant and Radicle keep their current identities/);
    expect(err.message).toMatch(/run identity setup again/);
    // Ant was never touched.
    expect(beeStop).not.toHaveBeenCalled();
    expect(fs.readFileSync(swarmKey, 'utf8')).toBe('{}');
  });

  test('a Radicle failure after Ant was re-keyed names which node has which identity (R-8)', async () => {
    seedBeeInjected();
    seedRadicleInjected();
    const radicleStorage = path.join(dataDirs.radicle, 'storage');
    fs.mkdirSync(radicleStorage, { recursive: true });
    fs.mkdirSync(path.join(dataDirs.bee, 'statestore'), { recursive: true });
    const keyPath = path.join(dataDirs.radicle, 'keys', 'radicle');
    // Ant's wipe works; Radicle's own wipe, inside its section, fails.
    const actual = jest.requireActual('./fs-offload');
    let err;
    try {
      const mgr = loadIdentityManager(dataDirs, {
        removePath: async (target, opts) => {
          if (target.startsWith(dataDirs.radicle)) {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          }
          return actual.removePath(target, opts);
        },
      });
      await mgr.createNewVault('password-123');
      const beeStop = jest.fn(async () => false);
      mgr.setBeeLifecycle({ stop: beeStop });
      mgr.setRadicleLifecycle({ withStopped: async (work) => work() });
      err = await mgr.injectAllIdentities('FreedomBrowser', true).catch((e) => e);
      expect(beeStop).toHaveBeenCalledTimes(1);
    } finally {
      jest.dontMock(require.resolve('./fs-offload'));
    }
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/Radicle was not given the new identity: permission denied/);
    expect(err.message).toMatch(/Ant already uses the new identity; Radicle keeps its old one/);
    expect(err.message).toMatch(/Run identity setup again/);
    // Ant's state was reset for its new key; Radicle's key and data were not.
    expect(fs.existsSync(path.join(dataDirs.bee, 'statestore'))).toBe(false);
    expect(fs.readFileSync(keyPath, 'utf8')).toBe('key');
    expect(fs.existsSync(radicleStorage)).toBe(true);
  });

  test('an Ant failure inside Radicle\'s section is reported as it is (R-8)', async () => {
    seedBeeInjected();
    seedRadicleInjected();
    // Ant's wipe fails (its first stale directory cannot be removed).
    const mgr = loadIdentityManager(dataDirs, {
      removePath: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await mgr.createNewVault('password-123');
    mgr.setBeeLifecycle({ stop: async () => false });
    fs.mkdirSync(path.join(dataDirs.bee, 'statestore'), { recursive: true });
    const radicleStorage = path.join(dataDirs.radicle, 'storage');
    fs.mkdirSync(radicleStorage, { recursive: true });
    const sections = [];
    mgr.setRadicleLifecycle({
      withStopped: async (work) => {
        sections.push('radicle stopped');
        return work();
      },
    });
    let err;
    try {
      err = await mgr.injectAllIdentities('FreedomBrowser', true).catch((e) => e);
    } finally {
      jest.dontMock(require.resolve('./fs-offload'));
    }
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('permission denied');
    // Radicle's own wipe never ran.
    expect(fs.existsSync(radicleStorage)).toBe(true);
    expect(sections).toEqual(['radicle stopped']);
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
  // asynchronously. Injection must wait for that to land before judging
  // whether Radicle already has an identity — otherwise it reads "missing",
  // re-injects, and wipes the node/cobs/storage that were on their way in.
  test('waits for a pending Radicle home migration before judging injection', async () => {
    const mgr = loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        [require.resolve('./identity')]: () => makeRestartIdentityMock(),
        [require.resolve('./profile-paths')]: () => ({
          ...jest.requireActual('./profile-paths'),
          prepareRadicleDataDir: async () => {
            await new Promise((r) => setTimeout(r, 10));
            // The migration lands: identity and seeded storage arrive.
            seedRadicleInjected();
            fs.mkdirSync(path.join(dataDirs.radicle, 'storage', 'repo'), { recursive: true });
            return dataDirs.radicle;
          },
        }),
      },
      userDataDir: dataDirs.identity,
    }).mod;
    await mgr.createNewVault('password-123');

    const results = await mgr.injectAllIdentities('FreedomBrowser', false);

    expect(results.radicle).toMatchObject({ alreadyInjected: true });
    expect(fs.existsSync(path.join(dataDirs.radicle, 'storage', 'repo'))).toBe(true);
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
      const settled = expect(wiping).rejects.toThrow(/still in use/).finally(() => {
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

describe('identity-manager account list import (#1037)', () => {
  // Hardhat's default seed; the real derivation, so a wrong path or seed shows.
  const MNEMONIC = 'test test test test test test test test test test test junk';
  const LEDGER_ADDRESS = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
  const PHONE_ADDRESS = '0xBcd4042DE499D14e55001CcbB24a551F3b954096';
  const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
  const OTHER_SAFE_ADDRESS = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
  const STRANGER = '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f';
  const HARDWARE_INDEX_BASE = 1000000;

  let tmpDir;
  let envSnapshot;
  let identityManager;
  let derivation;
  let secret;

  const at = (index) => derivation.deriveUserWallet(MNEMONIC, index).address;
  const atPath = (walletPath) => derivation.deriveWalletAtPath(MNEMONIC, walletPath).address;
  const defaultPath = (index) => `m/44'/60'/${index}'/0/0`;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-manager-account-list-'));
    envSnapshot = snapshotEnv();
    process.env.FREEDOM_IDENTITY_DATA = tmpDir;
    secret = MNEMONIC;
    derivation = jest.requireActual('./identity/derivation');
    identityManager = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: tmpDir,
      extraMocks: {
        [require.resolve('./identity')]: () => ({
          ...derivation,
          getSeedSecret: jest.fn(() => secret),
          isUnlocked: jest.fn(() => secret !== null),
        }),
      },
    }).mod;
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function writeVaultMeta(meta) {
    fs.writeFileSync(path.join(tmpDir, 'vault-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
  }

  function readVaultMeta() {
    return JSON.parse(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8'));
  }

  // After a reinstall: the seed is back, and one Ledger was added again.
  function seedLocalWallets(extra = []) {
    writeVaultMeta({
      activeWalletIndex: 1,
      addresses: { userWallet: at(0) },
      derivedWallets: [
        { index: 0, name: 'Main Wallet', address: at(0) },
        { index: 1, name: 'Wallet 2', address: at(1) },
        {
          index: HARDWARE_INDEX_BASE,
          name: 'Ledger 1',
          address: LEDGER_ADDRESS,
          type: 'ledger',
          path: "44'/60'/0'/0/0",
        },
        ...extra,
      ],
      nextHardwareWalletIndex: HARDWARE_INDEX_BASE + 1,
    });
  }

  const mnemonic = (name, address, walletPath) => ({
    type: 'mnemonic',
    name,
    address,
    path: walletPath,
  });
  const safe = (name, address, owners, threshold = 1) => ({
    type: 'safe',
    name,
    address,
    owners,
    threshold,
    saltNonce: '42',
  });
  const byName = (rows) => Object.fromEntries(rows.map((row) => [row.name, row]));

  test('renames listed accounts, adds ones the seed proves and leaves the rest', async () => {
    seedLocalWallets();
    const accounts = [
      mnemonic('Main Wallet', at(0), defaultPath(0)),
      mnemonic('Savings', at(1), defaultPath(1)),
      { type: 'ledger', name: 'Cold storage', address: LEDGER_ADDRESS },
      mnemonic('Trading', at(4), defaultPath(4)),
      mnemonic('From MetaMask', atPath("m/44'/60'/0'/0/2"), "m/44'/60'/0'/0/2"),
      mnemonic('Old account', STRANGER, defaultPath(7)),
      { type: 'ledger', name: 'Nano X', address: '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720' },
      { type: 'remote', name: 'Pixel', address: PHONE_ADDRESS },
    ];

    const before = fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8');
    const preview = await identityManager.previewAccountListImport(accounts);
    expect(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8')).toBe(before);

    const rows = byName(preview);
    expect(rows['Main Wallet']).toMatchObject({ kind: 'same', type: 'mnemonic' });
    expect(rows.Savings).toMatchObject({ kind: 'rename', from: 'Wallet 2' });
    expect(rows['Cold storage']).toMatchObject({
      kind: 'rename',
      from: 'Ledger 1',
      type: 'ledger',
    });
    expect(rows.Trading).toMatchObject({ kind: 'add', type: 'mnemonic' });
    expect(rows['From MetaMask']).toMatchObject({ kind: 'add' });
    expect(rows['Old account']).toMatchObject({ kind: 'skip', reason: 'not-from-seed' });
    expect(rows['Nano X']).toMatchObject({ kind: 'skip', reason: 'ledger' });
    expect(rows.Pixel).toMatchObject({ kind: 'skip', reason: 'remote' });
    // One row per account, in the file's order.
    expect(preview.map((row) => row.name)).toEqual(accounts.map((account) => account.name));

    const applied = await identityManager.applyAccountListImport(accounts);
    expect(applied).toEqual(preview);

    const meta = readVaultMeta();
    expect(meta.activeWalletIndex).toBe(1);
    expect(meta.derivedWallets).toEqual([
      { index: 0, name: 'Main Wallet', address: at(0) },
      { index: 1, name: 'Savings', address: at(1) },
      {
        index: HARDWARE_INDEX_BASE,
        name: 'Cold storage',
        address: LEDGER_ADDRESS,
        type: 'ledger',
        path: "44'/60'/0'/0/0",
      },
      // Back on its own BIP-44 index, as Create New Wallet would have made it.
      { index: 4, name: 'Trading', address: at(4) },
      // Off Freedom's scheme: an account at a path, in the never-reused range.
      {
        index: HARDWARE_INDEX_BASE + 1,
        name: 'From MetaMask',
        address: atPath("m/44'/60'/0'/0/2"),
        type: 'mnemonic',
        path: "m/44'/60'/0'/0/2",
      },
    ]);
    expect(meta.nextHardwareWalletIndex).toBe(HARDWARE_INDEX_BASE + 2);
  });

  test('importing the same file again changes nothing', async () => {
    seedLocalWallets();
    const accounts = [
      mnemonic('Savings', at(1), defaultPath(1)),
      mnemonic('Trading', at(4), defaultPath(4)),
    ];
    await identityManager.applyAccountListImport(accounts);
    const after = fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8');

    const again = await identityManager.applyAccountListImport(accounts);
    expect(again.map((row) => row.kind)).toEqual(['same', 'same']);
    expect(fs.readFileSync(path.join(tmpDir, 'vault-meta.json'), 'utf-8')).toBe(after);
  });

  test('locked: renames still apply, recovery-phrase accounts wait for the vault', async () => {
    seedLocalWallets();
    secret = null;
    const accounts = [
      { type: 'ledger', name: 'Cold storage', address: LEDGER_ADDRESS },
      mnemonic('Trading', at(4), defaultPath(4)),
      mnemonic('Old account', STRANGER, defaultPath(7)),
    ];

    const rows = await identityManager.applyAccountListImport(accounts);
    expect(rows.map((row) => [row.kind, row.reason])).toEqual([
      ['rename', undefined],
      ['skip', 'locked'],
      ['skip', 'locked'],
    ]);
    const names = readVaultMeta().derivedWallets.map((wallet) => wallet.name);
    expect(names).toEqual(['Main Wallet', 'Wallet 2', 'Cold storage']);
  });

  test("an index that's taken here puts the account at its path instead", async () => {
    // vault-meta from before the hardware range: a Ledger sitting on index 3.
    seedLocalWallets([{ index: 3, name: 'Old Ledger', address: PHONE_ADDRESS, type: 'ledger' }]);

    await identityManager.applyAccountListImport([mnemonic('Third', at(3), defaultPath(3))]);

    const added = readVaultMeta().derivedWallets.find((wallet) => wallet.name === 'Third');
    expect(added).toEqual({
      index: HARDWARE_INDEX_BASE + 1,
      name: 'Third',
      address: at(3),
      type: 'mnemonic',
      path: defaultPath(3),
    });
  });

  test("a reserved path isn't added, and says so rather than blaming the seed", async () => {
    seedLocalWallets();
    const nodeWallet = "m/44'/60'/0'/0/1";
    const publisher = "m/44'/73404'/0'";
    const accounts = [
      mnemonic('Node', derivation.deriveEthereumKey(MNEMONIC, nodeWallet).address, nodeWallet),
      mnemonic('Publisher', derivation.deriveEthereumKey(MNEMONIC, publisher).address, publisher),
    ];
    const before = readVaultMeta();
    const rows = await identityManager.applyAccountListImport(accounts);
    expect(rows.map((row) => [row.kind, row.reason])).toEqual([
      ['skip', 'reserved-path'],
      ['skip', 'reserved-path'],
    ]);
    expect(readVaultMeta()).toEqual(before);

    // The same answer while locked: it doesn't depend on the vault.
    secret = null;
    const locked = await identityManager.previewAccountListImport(accounts);
    expect(locked.map((row) => row.reason)).toEqual(['reserved-path', 'reserved-path']);
  });

  test('an account brought back just below the hardware range leaves the next wallet usable', async () => {
    seedLocalWallets();
    const top = HARDWARE_INDEX_BASE - 1;
    await identityManager.applyAccountListImport([mnemonic('Top', at(top), defaultPath(top))]);
    expect(readVaultMeta().derivedWallets.find((wallet) => wallet.name === 'Top').index).toBe(top);

    // Before, this became index 1,000,000 with no path: listed, but with no
    // vault key to sign or export with.
    const next = await identityManager.createDerivedWallet('Next');
    expect(next).toEqual({ index: 2, name: 'Next', address: at(2) });
    expect(
      identityManager.hasVaultKey(next.index, identityManager.getWalletRecord(next.index))
    ).toBe(true);
  });

  describe('Safes', () => {
    test('added when its owners are here, or added by the same import, and its address checks out', async () => {
      seedLocalWallets();
      const accounts = [
        // The Safe comes first in the file; its second owner only after it.
        safe('Family Safe', SAFE_ADDRESS, [at(0), at(4)]),
        mnemonic('Trading', at(4), defaultPath(4)),
      ];
      const safeChecks = new Map([[SAFE_ADDRESS.toLowerCase(), true]]);

      const rows = await identityManager.applyAccountListImport(accounts, { safeChecks });
      expect(rows[0]).toMatchObject({
        kind: 'add',
        type: 'safe',
        threshold: 1,
        ownerCount: 2,
        ownerNames: ['Main Wallet', 'Trading'],
      });

      const record = readVaultMeta().derivedWallets.find((wallet) => wallet.name === 'Family Safe');
      expect(record).toEqual({
        index: HARDWARE_INDEX_BASE + 1,
        name: 'Family Safe',
        address: SAFE_ADDRESS,
        type: 'safe',
        // Owners in the file's order, as this computer's indexes.
        owners: [0, 4],
        threshold: 1,
        saltNonce: '42',
        deployed: {},
      });
    });

    test('not added when its address does not follow from its owners, or could not be checked', async () => {
      seedLocalWallets();
      const accounts = [
        safe('Mismatch', SAFE_ADDRESS, [at(0), at(1)]),
        safe('Unchecked', OTHER_SAFE_ADDRESS, [at(0), at(1)]),
      ];
      const safeChecks = new Map([[SAFE_ADDRESS.toLowerCase(), false]]);

      const rows = await identityManager.applyAccountListImport(accounts, { safeChecks });
      expect(rows.map((row) => row.reason)).toEqual(['safe-mismatch', 'safe-unchecked']);
      expect(readVaultMeta().derivedWallets).toHaveLength(3);
    });

    test("saves an owner's address when only the vault knew it", async () => {
      // A record from before addresses were stored.
      seedLocalWallets([{ index: 3, name: 'Legacy owner' }]);
      const safeChecks = new Map([[SAFE_ADDRESS.toLowerCase(), true]]);

      const rows = await identityManager.applyAccountListImport(
        [safe('Family Safe', SAFE_ADDRESS, [at(0), at(3)])],
        { safeChecks }
      );
      expect(rows[0]).toMatchObject({ kind: 'add', ownerNames: ['Main Wallet', 'Legacy owner'] });

      // What Safe operations read the owners' addresses from.
      secret = null;
      expect(identityManager.getWalletRecord(3).address).toBe(at(3));
    });

    test('names the owners it still needs', async () => {
      seedLocalWallets();
      const accounts = [
        safe('Team Safe', SAFE_ADDRESS, [at(0), PHONE_ADDRESS, STRANGER], 2),
        { type: 'remote', name: 'Pixel', address: PHONE_ADDRESS },
      ];
      const safeChecks = new Map([[SAFE_ADDRESS.toLowerCase(), true]]);

      const rows = await identityManager.previewAccountListImport(accounts, { safeChecks });
      expect(rows[0]).toMatchObject({
        kind: 'skip',
        reason: 'owners',
        missingOwners: [
          { name: 'Pixel', address: PHONE_ADDRESS },
          { name: null, address: STRANGER },
        ],
      });
    });

    test('waits for the vault when its missing owners are recovery-phrase accounts in the file', async () => {
      seedLocalWallets();
      secret = null;
      const accounts = [
        safe('Family Safe', SAFE_ADDRESS, [at(0), at(4)]),
        mnemonic('Trading', at(4), defaultPath(4)),
      ];

      const rows = await identityManager.previewAccountListImport(accounts);
      expect(rows[0]).toMatchObject({ kind: 'skip', reason: 'owners-locked' });
    });

    test("doesn't wait for the vault when a missing owner is on a reserved path", async () => {
      seedLocalWallets();
      secret = null;
      const nodeWallet = "m/44'/60'/0'/0/1";
      const nodeAddress = derivation.deriveEthereumKey(MNEMONIC, nodeWallet).address;
      const accounts = [
        safe('Family Safe', SAFE_ADDRESS, [at(0), nodeAddress]),
        mnemonic('Node', nodeAddress, nodeWallet),
      ];

      const rows = await identityManager.previewAccountListImport(accounts);
      expect(rows[1]).toMatchObject({ kind: 'skip', reason: 'reserved-path' });
      expect(rows[0]).toMatchObject({
        kind: 'skip',
        reason: 'owners',
        missingOwners: [{ name: 'Node', address: nodeAddress }],
      });

      // With a locked owner beside it, it still can't be added after unlocking.
      const mixed = [...accounts, mnemonic('Trading', at(4), defaultPath(4))];
      mixed[0] = safe('Family Safe', SAFE_ADDRESS, [at(4), nodeAddress]);
      const mixedRows = await identityManager.previewAccountListImport(mixed);
      expect(mixedRows[0]).toMatchObject({ kind: 'skip', reason: 'owners' });
    });

    test("isn't added with another Safe as an owner", async () => {
      seedLocalWallets([
        {
          index: HARDWARE_INDEX_BASE + 1,
          name: 'Joint',
          address: OTHER_SAFE_ADDRESS,
          type: 'safe',
          owners: [0, 1],
          threshold: 1,
          saltNonce: '7',
          deployed: {},
        },
      ]);
      const safeChecks = new Map([[SAFE_ADDRESS.toLowerCase(), true]]);
      const rows = await identityManager.previewAccountListImport(
        [safe('Nested', SAFE_ADDRESS, [at(0), OTHER_SAFE_ADDRESS])],
        { safeChecks }
      );
      expect(rows[0]).toMatchObject({ kind: 'skip', reason: 'owner-is-safe' });
    });

    test('a listed Safe is only renamed, with its own threshold and owners', async () => {
      seedLocalWallets([
        {
          index: HARDWARE_INDEX_BASE + 1,
          name: 'Joint',
          address: SAFE_ADDRESS,
          type: 'safe',
          owners: [0, 1, HARDWARE_INDEX_BASE],
          threshold: 2,
          saltNonce: '7',
          deployed: { 100: true },
        },
      ]);
      const rows = await identityManager.applyAccountListImport([
        safe('Family Safe', SAFE_ADDRESS, [at(0), at(1)]),
      ]);
      expect(rows[0]).toMatchObject({ kind: 'rename', from: 'Joint', threshold: 2, ownerCount: 3 });
      const record = readVaultMeta().derivedWallets.find(
        (wallet) => wallet.address === SAFE_ADDRESS
      );
      expect(record).toMatchObject({
        name: 'Family Safe',
        owners: [0, 1, HARDWARE_INDEX_BASE],
        saltNonce: '7',
      });
    });
  });
});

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

  function load(safeStorage) {
    const identityMock = {
      ...makeRestartIdentityMock(),
      getSeedSecret: jest.fn(() => ({
        mnemonic: 'test test test test test test test test test test test about',
        passphrase: '',
      })),
    };
    identityMock.deriveAllKeys = jest.fn(() => ({
      userWallet: { address: '0xuser', privateKey: '0x01' },
      beeWallet: { address: VAULT_BEE, privateKey: '0x02' },
      ipfsKey: { privateKey: '0x03', publicKey: '0x04' },
      radicleKey: { privateKey: '0x05', publicKey: '0x06' },
    }));
    identityMock.injectBeeKey = jest.fn(async (dataDir, privateKey, password) => {
      expect(privateKey).toBe('0x02');
      writeKeystore(VAULT_BEE, password);
    });
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: path.join(root, 'identity'),
      electronOverrides: { safeStorage },
      extraMocks: { [require.resolve('./identity')]: () => identityMock },
    });
    return { mod, identityMock, keystore: require('./swarm/ant-keystore-password') };
  }

  const keychain = () => ({
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (text) => Buffer.from(`v11${text}`),
    decryptStringAsync: async (buffer) => ({
      result: buffer.toString().slice(3),
      shouldReEncrypt: false,
    }),
  });

  test('injection seals the keystore password and leaves it out of config.yaml', async () => {
    const { mod, identityMock, keystore } = load(keychain());
    await mod.createNewVault('password123');
    await mod.injectBeeIdentity();

    const password = identityMock.injectBeeKey.mock.calls[0][2];
    expect(identityMock.createBeeConfig).toHaveBeenCalledWith(
      path.join(root, 'ant'),
      null,
      expect.any(Number),
      expect.any(Number)
    );
    expect(await keystore.unsealPassword(path.join(root, 'ant'))).toBe(password);
  });

  test('without a keyring injection keeps the password in config.yaml, sealing nothing', async () => {
    const { mod, identityMock, keystore } = load({
      ...keychain(),
      isAsyncEncryptionAvailable: async () => false,
    });
    await mod.createNewVault('password123');
    await mod.injectBeeIdentity();

    const password = identityMock.injectBeeKey.mock.calls[0][2];
    expect(identityMock.createBeeConfig).toHaveBeenCalledWith(
      path.join(root, 'ant'),
      password,
      expect.any(Number),
      expect.any(Number)
    );
    expect(keystore.hasSealedPassword(path.join(root, 'ant'))).toBe(false);
  });

  test('an unlock re-encrypts the keystore the node could not open, then starts it', async () => {
    const { mod, identityMock, keystore } = load(keychain());
    writeKeystore(VAULT_BEE);
    const start = jest.fn(async () => {
      needed = false;
    });
    let needed = true;
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => needed });

    await mod.unlockVault('password123');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // Same derived key, a new password, sealed; the node starts again.
    expect(identityMock.injectBeeKey).toHaveBeenCalledWith(
      path.join(root, 'ant'),
      '0x02',
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.objectContaining({ beforeWrite: expect.any(Function) })
    );
    const password = identityMock.injectBeeKey.mock.calls[0][2];
    expect(await keystore.unsealPassword(path.join(root, 'ant'))).toBe(password);
    expect(start).toHaveBeenCalledTimes(1);

    // Nothing to do on an unlock when the node opened its keystore.
    needed = false;
    await mod.unlockVault('password123');
    await new Promise((resolve) => setImmediate(resolve));
    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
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
    const { mod, identityMock, keystore } = load(keychain());
    writeKeystore(VAULT_BEE);
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();
    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();

    // The sealed password stops decrypting at a later start (a reset keychain).
    ant.stopForReinjection();
    await settle();

    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    expect(await keystore.unsealPassword(antDir())).toBe(keystoreOnDisk().password);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
    expect(ant.needed).toBe(false);
  });

  test('a start that fails while the vault is locked waits for the unlock', async () => {
    const { mod, identityMock } = load(keychain());
    writeKeystore(VAULT_BEE);
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);

    ant.stopForReinjection();
    await settle();
    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();

    await mod.unlockVault('password123');
    await settle();
    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
  });

  test("a recovery's own start that fails again is not recovered in a loop", async () => {
    const { mod, identityMock } = load(keychain());
    writeKeystore(VAULT_BEE);
    const ant = antSide({ startFails: () => true });
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();

    ant.stopForReinjection();
    await settle();
    await settle();

    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
    // Still asked for: the next unlock tries again.
    expect(ant.needed).toBe(true);
  });

  // K-1 x K-3: a recovery holds no key across an await. A lock while it
  // waits for the keystore lock stops it before any key is read, and the
  // next unlock runs its own recovery rather than joining the stale one.
  test('a lock while a recovery waits for the keystore lock stops it; the next unlock recovers', async () => {
    const { mod, identityMock, keystore } = load(keychain());
    identityMock.lockVault = jest.fn();
    writeKeystore(VAULT_BEE);
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();

    let release;
    const held = keystore.withKeystoreLock(antDir(), () => new Promise((r) => (release = r)));
    const stale = mod.reencryptBeeKeystore();
    await settle();
    await mod.lockVault();
    // Unlocked again while the stale recovery still waits: this unlock's
    // own recovery queues behind it instead of joining it.
    ant.needed = true;
    await mod.unlockVault('password123');
    release();
    await held;
    await expect(stale).rejects.toThrow(/locked/i);
    await settle();
    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    expect(await keystore.unsealPassword(antDir())).toBe(keystoreOnDisk().password);
    expect(ant.hooks.start).toHaveBeenCalledTimes(1);
  });

  test('a lock while a recovery builds the keystore stops it before the write', async () => {
    const { mod, identityMock, keystore } = load(keychain());
    identityMock.lockVault = jest.fn();
    writeKeystore(VAULT_BEE);
    const before = fs.readFileSync(swarmKeyPath(), 'utf8');
    let built;
    identityMock.injectBeeKey = jest.fn(async (dataDir, privateKey, password, opts) => {
      await new Promise((r) => (built = r));
      opts.beforeWrite();
      writeKeystore(VAULT_BEE, password);
    });
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();

    ant.needed = true;
    const recovery = mod.reencryptBeeKeystore();
    await settle();
    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    await mod.lockVault();
    built();
    await expect(recovery).rejects.toThrow(/locked/i);
    expect(fs.readFileSync(swarmKeyPath(), 'utf8')).toBe(before);
    expect(keystore.hasSealedPassword(antDir())).toBe(false);
    expect(ant.hooks.start).not.toHaveBeenCalled();
  });

  test("a start that fails while unlocked still never overwrites another identity's keystore", async () => {
    const { mod, identityMock } = load(keychain());
    writeKeystore(OTHER_BEE);
    const before = fs.readFileSync(swarmKeyPath(), 'utf8');
    const ant = antSide();
    mod.setBeeLifecycle(ant.hooks);
    await mod.unlockVault('password123');
    await settle();

    ant.stopForReinjection();
    await settle();

    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    expect(fs.readFileSync(swarmKeyPath(), 'utf8')).toBe(before);
    expect(ant.hooks.refuseKeyReinjection).toHaveBeenCalledTimes(1);
    expect(ant.hooks.start).not.toHaveBeenCalled();
  });

  test('an Ant data directory Freedom refuses fails the recovery, not the unlock', async () => {
    const { mod, identityMock } = load(keychain());
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, antDir());
    const ant = antSide();
    ant.needed = true;
    mod.setBeeLifecycle(ant.hooks);

    await expect(mod.unlockVault('password123')).resolves.toBeUndefined();
    await settle();
    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    await expect(mod.reencryptBeeKeystore()).rejects.toThrow(/symbolic link/);
  });

  // The K-3 review's reproduction: a keystore for account A, its sealed
  // password lost, and a vault that derives account B. Recovery must keep
  // A's keystore, the only encrypted copy of A's key, not write B's over it.
  test("recovery never overwrites another identity's keystore", async () => {
    const { mod, identityMock, keystore } = load(keychain());
    writeKeystore(OTHER_BEE);
    const before = fs.readFileSync(swarmKeyPath(), 'utf8');
    const start = jest.fn(async () => {});
    const refuseKeyReinjection = jest.fn();
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => true, refuseKeyReinjection });

    await mod.unlockVault('password123');
    await settle();

    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    expect(fs.readFileSync(swarmKeyPath(), 'utf8')).toBe(before);
    expect(keystore.hasSealedPassword(antDir())).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(refuseKeyReinjection).toHaveBeenCalledWith(
      'Swarm keystore belongs to a different identity: re-inject manually'
    );
    await expect(mod.reencryptBeeKeystore()).rejects.toThrow(keystore.IDENTITY_MISMATCH_MESSAGE);
  });

  test('recovery refuses a keystore whose identity it cannot read', async () => {
    const { mod, identityMock } = load(keychain());
    fs.mkdirSync(path.dirname(swarmKeyPath()), { recursive: true });
    fs.writeFileSync(swarmKeyPath(), JSON.stringify({ version: 3, crypto: {} }));
    const refuseKeyReinjection = jest.fn();
    mod.setBeeLifecycle({ start: jest.fn(), needsKeyReinjection: () => true, refuseKeyReinjection });

    await mod.unlockVault('password123');
    await settle();

    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    expect(refuseKeyReinjection).toHaveBeenCalledTimes(1);
  });

  // The K-3 review's reordering: recovery A held at its sealing call after
  // writing its keystore, a second unlock meanwhile, then A released. One
  // recovery runs, and the keystore on disk opens with the sealed password.
  test('overlapping unlocks run one recovery, ending with a matching pair', async () => {
    const storage = keychain();
    let releaseSeal;
    const held = new Promise((resolve) => (releaseSeal = resolve));
    const encrypt = storage.encryptStringAsync;
    storage.encryptStringAsync = jest.fn(async (text) => {
      if (storage.encryptStringAsync.mock.calls.length === 1) await held;
      return encrypt(text);
    });
    const { mod, identityMock, keystore } = load(storage);
    writeKeystore(VAULT_BEE);
    let needed = true;
    const start = jest.fn(async () => {
      needed = false;
    });
    mod.setBeeLifecycle({ start, needsKeyReinjection: () => needed });

    await mod.unlockVault('password123');
    await settle();
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(1);
    const second = mod.reencryptBeeKeystore();
    await mod.unlockVault('password123');
    await settle();
    releaseSeal();
    await second;
    await settle();

    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(await keystore.unsealPassword(antDir())).toBe(keystoreOnDisk().password);
  });

  test('an injection during a recovery waits, and the last pair written matches', async () => {
    const storage = keychain();
    let releaseSeal;
    const held = new Promise((resolve) => (releaseSeal = resolve));
    const encrypt = storage.encryptStringAsync;
    storage.encryptStringAsync = jest.fn(async (text) => {
      if (storage.encryptStringAsync.mock.calls.length === 1) await held;
      return encrypt(text);
    });
    const { mod, identityMock, keystore } = load(storage);
    writeKeystore(VAULT_BEE);
    mod.setBeeLifecycle({ start: jest.fn(async () => {}), needsKeyReinjection: () => true });

    await mod.unlockVault('password123');
    await settle();
    const injection = mod.injectBeeIdentity();
    // Long enough for an unserialized injection to reach its own write.
    for (let i = 0; i < 20 && identityMock.injectBeeKey.mock.calls.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // The injection has not written its keystore while the recovery holds the lock.
    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(1);
    releaseSeal();
    await injection;
    await settle();

    expect(identityMock.injectBeeKey).toHaveBeenCalledTimes(2);
    expect(await keystore.unsealPassword(antDir())).toBe(keystoreOnDisk().password);
    expect(keystoreOnDisk().password).toBe(identityMock.injectBeeKey.mock.calls[1][2]);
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
  posixTest('an identity folder that is a link: the IPC handlers answer with the refusal, not a throw', async () => {
    const dir = process.env.FREEDOM_IDENTITY_DATA;
    const real = path.join(root, 'moved-identity');
    fs.renameSync(dir, real);
    fs.symlinkSync(real, dir);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    // get-status prepares the Radicle home first; an override skips the
    // control-socket length check a long temp root (macOS) would trip.
    process.env.FREEDOM_RADICLE_DATA = path.join(root, 'radicle');

    const { mod, ipcMain } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: root,
    });
    expect(() => mod.registerIdentityIpc()).not.toThrow();

    const explained = `Freedom will not use ${dir} because it is a symbolic link.`;
    await expect(ipcMain.invoke('identity:get-vault-meta')).resolves.toBeNull();
    await expect(ipcMain.invoke(IPC.IDENTITY_GET_STATUS)).resolves.toEqual({
      error: expect.stringContaining(explained),
    });
    // Followed nowhere: the folder behind the link is left as it was.
    expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true);
  });
  posixTest('a linked Radicle or Ant home costs only that node: get-status still reports the vault', async () => {
    const dir = process.env.FREEDOM_IDENTITY_DATA;
    fs.writeFileSync(path.join(dir, 'identity-vault.json'), '{"version":1}');
    fs.writeFileSync(
      path.join(dir, 'vault-meta.json'),
      JSON.stringify({ addresses: { userWallet: '0xabc', beeWallet: '0xdef' } })
    );
    for (const [env, name] of [
      ['FREEDOM_RADICLE_DATA', 'radicle'],
      ['FREEDOM_ANT_DATA', 'ant'],
    ]) {
      const real = path.join(root, `moved-${name}`);
      fs.mkdirSync(real);
      fs.symlinkSync(real, path.join(root, name));
      process.env[env] = path.join(root, name);
    }

    const { mod, ipcMain } = loadMainModule(require.resolve('./identity-manager'), {
      userDataDir: root,
    });
    mod.registerIdentityIpc();

    const status = await ipcMain.invoke(IPC.IDENTITY_GET_STATUS);
    expect(status.error).toBeUndefined();
    expect(status).toMatchObject({
      hasVault: true,
      beeInjected: false,
      radicleInjected: false,
      addresses: { userWallet: '0xabc', beeWallet: '0xdef', radicleDid: null },
    });
    expect(console.warn).toHaveBeenCalledWith(
      '[IdentityManager] Radicle data folder unavailable:',
      expect.stringContaining('symbolic link')
    );
    expect(console.warn).toHaveBeenCalledWith(
      '[IdentityManager] Ant data folder unavailable:',
      expect.stringContaining('symbolic link')
    );
  });

  // A linked node home used to fail injectAllIdentities outright, after the
  // vault (and, in quick setup, Touch ID) already existed, so onboarding
  // never reached its last step. Each node is now injected on its own.
  function linkHome(env, name) {
    const real = path.join(root, `moved-${name}`);
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(root, name));
    process.env[env] = path.join(root, name);
    return real;
  }
  function realHome(env, name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    process.env[env] = dir;
    return dir;
  }
  function loadWithMockIdentity() {
    const identityMock = makeRestartIdentityMock();
    const { mod } = loadMainModule(require.resolve('./identity-manager'), {
      extraMocks: {
        [require.resolve('./identity')]: () => identityMock,
        // An earlier suite's fs-offload stub (a dir that stays busy) is still
        // registered; these tests want the real deletes.
        [require.resolve('./fs-offload')]: () => jest.requireActual('./fs-offload'),
        // Likewise the #513 suite's profile-paths stub, whose
        // prepareRadicleDataDir answers that suite's own Radicle home.
        [require.resolve('./profile-paths')]: () => jest.requireActual('./profile-paths'),
      },
      userDataDir: root,
    });
    return { mod, identityMock };
  }

  posixTest('a linked Radicle home: injectAll still sets up Ant and reports Radicle refused', async () => {
    const real = linkHome('FREEDOM_RADICLE_DATA', 'radicle');
    realHome('FREEDOM_ANT_DATA', 'ant');
    const { mod, identityMock } = loadWithMockIdentity();
    await mod.createNewVault('password-123');

    const results = await mod.injectAllIdentities('FreedomBrowser', false);

    expect(results.bee).toMatchObject({ address: '0xbee' });
    expect(identityMock.injectBeeKey).toHaveBeenCalled();
    expect(results.radicle).toEqual({
      refused: true,
      error: expect.stringContaining('because it is a symbolic link'),
    });
    expect(results.needsRestart).toEqual([]);
    expect(identityMock.injectRadicleKey).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      '[IdentityManager] Radicle identity not injected:',
      expect.stringContaining('symbolic link')
    );
    // Followed nowhere: nothing was written behind the link.
    expect(fs.readdirSync(real)).toEqual([]);
  });

  posixTest('a linked Ant home: injectAll still sets up Radicle and reports Ant refused', async () => {
    const real = linkHome('FREEDOM_ANT_DATA', 'ant');
    realHome('FREEDOM_RADICLE_DATA', 'radicle');
    const { mod, identityMock } = loadWithMockIdentity();
    await mod.createNewVault('password-123');

    const results = await mod.injectAllIdentities('FreedomBrowser', true);

    expect(results.bee).toEqual({
      refused: true,
      error: expect.stringContaining('because it is a symbolic link'),
    });
    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    expect(results.radicle).toMatchObject({ did: 'did:key:zTest' });
    expect(identityMock.injectRadicleKey).toHaveBeenCalled();
    expect(fs.readdirSync(real)).toEqual([]);
  });

  // A real home whose keys/ is a link used to be refused only by the key
  // write, after the stale-state wipe (and, for Ant, after the running node
  // was stopped and never restarted). It is now refused before either.
  function linkKeysDir(home, name) {
    const outside = path.join(root, `outside-${name}-keys`);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(home, 'keys'));
    return outside;
  }

  posixTest('a linked keys/ in a real Ant home: refused before Ant is stopped or wiped', async () => {
    const home = realHome('FREEDOM_ANT_DATA', 'ant');
    realHome('FREEDOM_RADICLE_DATA', 'radicle');
    fs.mkdirSync(path.join(home, 'statestore'));
    fs.writeFileSync(path.join(home, 'identity.json'), '{}');
    const outside = linkKeysDir(home, 'ant');
    const { mod, identityMock } = loadWithMockIdentity();
    const stop = jest.fn(async () => true);
    const start = jest.fn(async () => {});
    mod.setBeeLifecycle({ stop, start });
    await mod.createNewVault('password-123');

    const results = await mod.injectAllIdentities('FreedomBrowser', true);

    expect(results.bee).toEqual({
      refused: true,
      error: expect.stringContaining('symbolic link'),
    });
    expect(stop).not.toHaveBeenCalled();
    expect(identityMock.injectBeeKey).not.toHaveBeenCalled();
    expect(identityMock.createBeeConfig).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'statestore'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'identity.json'))).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(results.radicle).toMatchObject({ did: 'did:key:zTest' });
  });

  posixTest('a linked keys/ in a real Radicle home: refused before node/cobs/storage are wiped', async () => {
    realHome('FREEDOM_ANT_DATA', 'ant');
    const home = realHome('FREEDOM_RADICLE_DATA', 'radicle');
    for (const dir of ['node', 'cobs', 'storage']) fs.mkdirSync(path.join(home, dir));
    const outside = linkKeysDir(home, 'radicle');
    const { mod, identityMock } = loadWithMockIdentity();
    await mod.createNewVault('password-123');

    const results = await mod.injectAllIdentities('FreedomBrowser', false);

    expect(results.radicle).toEqual({
      refused: true,
      error: expect.stringContaining('symbolic link'),
    });
    expect(identityMock.injectRadicleKey).not.toHaveBeenCalled();
    for (const dir of ['node', 'cobs', 'storage']) {
      expect(fs.existsSync(path.join(home, dir))).toBe(true);
    }
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(results.bee).toMatchObject({ address: '0xbee' });
  });

  test('a node failure that is not a refused link still fails injectAll', async () => {
    realHome('FREEDOM_ANT_DATA', 'ant');
    realHome('FREEDOM_RADICLE_DATA', 'radicle');
    const { mod, identityMock } = loadWithMockIdentity();
    identityMock.injectRadicleKey.mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    await mod.createNewVault('password-123');

    await expect(mod.injectAllIdentities('FreedomBrowser', false)).rejects.toThrow('disk full');
  });
});

/**
 * vault-backend against the real freedom-cored binary: the wire contract end
 * to end. Skipped unless FREEDOM_CORED_PATH points at a build, e.g.
 *   FREEDOM_CORED_PATH=…/freedom-core/target/debug/freedom-cored npx jest src/main/core
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Wallet, TypedDataEncoder } = require('ethers');
const { CoreClient } = require('./core-client');
const { toCoreTransaction, toCoreTypedData } = require('../wallet/signing-utils');
const { writeIdentity } = require('../../../test/helpers/radicle-fixture');
const { testDappV4Text, ETH_SIG_UTIL_V4 } = require('../../../test/helpers/metamask-test-dapp');

const binary = process.env.FREEDOM_CORED_PATH;
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {} };
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ABANDON_WALLET = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const ABANDON_KEY = '0x1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727';

describeIfBinary('vault-backend with the real freedom-cored', () => {
  let root;
  let core;
  let vaultBackend;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-backend-'));
    core = new CoreClient({
      spawn,
      command: binary,
      // The node roots, as main passes them (core-process.js; freedom-core
      // design 0017, C1): a confining core writes only those, and takes a
      // Radicle home's gate through the file it opens before it confines
      // itself.
      args: [
        'serve',
        '--data-dir',
        path.join(root, 'identity'),
        '--lock-dir',
        path.join(root, 'locks'),
        '--node-root',
        `bee=${path.join(root, 'bee')}`,
        '--node-root',
        `radicle=${path.join(root, 'radicle')}`,
      ],
      log: quietLog,
      shellVersion: 'jest',
      grantRoot: root,
    });
    jest.resetModules();
    jest.doMock('./core-process', () => ({ getCoreClient: () => core }));
    ({ vaultBackend } = require('./vault-backend'));
    await core.start();
  });

  afterEach(async () => {
    await core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('vault lifecycle and keys', async () => {
    expect(await vaultBackend.status()).toMatchObject({ exists: false, unlocked: false });
    const { addresses } = await vaultBackend.importVault('testpass1', ABANDON);
    expect(addresses.user_wallet).toBe(ABANDON_WALLET);
    expect(await vaultBackend.status()).toMatchObject({ exists: true, unlocked: true });

    const derived = await vaultBackend.addresses({ accounts: [0, 1], publishers: [0] });
    expect(derived.user_wallets[0]).toEqual({ account: 0, address: ABANDON_WALLET });
    expect(derived.radicle.did).toMatch(/^did:key:z6Mk/);

    await expect(vaultBackend.exportPrivateKey('testpass1', 0)).resolves.toBe(ABANDON_KEY);
    await expect(vaultBackend.exportRecoveryPhrase('testpass1')).resolves.toEqual({
      mnemonic: ABANDON,
      passphrase: '',
    });

    await vaultBackend.lock();
    await expect(
      vaultBackend.sign.message({ kind: 'account', index: 0 }, Buffer.from('x'))
    ).rejects.toMatchObject({
      code: 'vault_locked',
      message: 'Vault is locked',
    });
    await expect(vaultBackend.unlock('wrong-password')).rejects.toMatchObject({
      message: 'Incorrect password',
    });
    await expect(vaultBackend.unlock('testpass1')).resolves.toMatchObject({
      addresses: { user_wallet: ABANDON_WALLET },
    });

    await vaultBackend.changePassword('testpass1', 'testpass2');
    await expect(vaultBackend.verifyPassword('testpass1')).rejects.toMatchObject({
      message: 'Incorrect password',
    });
    await vaultBackend.verifyPassword('testpass2');
    await expect(vaultBackend.changePassword('testpass2', 'short')).rejects.toMatchObject({
      message: 'Password must be at least 8 characters',
    });

    await vaultBackend.deleteVault('testpass2');
    expect(await vaultBackend.status()).toMatchObject({ exists: false, unlocked: false });
  }, 60_000);

  test("a secrets file that doesn't read refuses a password change and a delete, with nothing written (cored 0.17.0)", async () => {
    // freedom-core design 0013 (PRF-1c): from 0.17.0 every password change
    // and delete reads the core's `secrets.json` (quick unlock's credential),
    // with or without quick unlock. Main writes none before PRF-2 (its own
    // Touch ID credential is `quick-unlock.dat`), so its flows leave none,
    // and only a file that doesn't read refuses them: `storage`, naming the
    // file, before the commit. mutate() takes the refusal as not committed.
    const identity = path.join(root, 'identity');
    await vaultBackend.importVault('testpass1', ABANDON);
    await vaultBackend.changePassword('testpass1', 'testpass2');
    expect(fs.readdirSync(identity)).not.toContain('secrets.json');

    fs.writeFileSync(path.join(identity, 'secrets.json'), 'not json', { mode: 0o600 });
    const refused = { code: 'storage', data: { kind: 'malformed', file: 'secrets' } };
    await expect(vaultBackend.changePassword('testpass2', 'testpass3')).rejects.toMatchObject(
      refused
    );
    await vaultBackend.verifyPassword('testpass2');
    await expect(vaultBackend.deleteVault('testpass2')).rejects.toMatchObject(refused);
    expect(await vaultBackend.status()).toMatchObject({ exists: true });
    // Not written over.
    expect(fs.readFileSync(path.join(identity, 'secrets.json'), 'utf8')).toBe('not json');

    fs.rmSync(path.join(identity, 'secrets.json'));
    await vaultBackend.changePassword('testpass2', 'testpass3');
    await vaultBackend.deleteVault('testpass3');
    expect(await vaultBackend.status()).toMatchObject({ exists: false });
    expect(fs.readdirSync(identity)).not.toContain('secrets.json');
  }, 60_000);

  test('mnemonics and creation', async () => {
    const phrase = await vaultBackend.generateMnemonic(128);
    expect(phrase.split(' ')).toHaveLength(12);
    await expect(vaultBackend.validateMnemonic(phrase)).resolves.toBe(true);
    await expect(vaultBackend.validateMnemonic('not a phrase')).resolves.toBe(false);
    const created = await vaultBackend.createVault('testpass1', 256);
    expect(created.mnemonic.split(' ')).toHaveLength(24);
    expect(created.addresses.user_wallet).toMatch(/^0x[0-9a-fA-F]{40}$/);
    await expect(vaultBackend.createVault('testpass1')).rejects.toMatchObject({
      code: 'vault_exists',
      message: 'Vault already exists. Use importVault to replace.',
    });
  }, 60_000);

  test('signing in the core matches ethers (freedom-core design 0002)', async () => {
    await vaultBackend.importVault('testpass1', ABANDON);
    const wallet = new Wallet(ABANDON_KEY);
    const key = { kind: 'account', index: 0 };
    const to = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    for (const request of [
      {
        type: 2,
        chainId: 100n,
        nonce: 5,
        gasLimit: 21000n,
        to,
        value: 1n,
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
      },
      { type: 0, chainId: 1, nonce: 0, gasLimit: 50000, to, value: 0, data: '0x1234', gasPrice: 7 },
      {
        chainId: 8453,
        nonce: 1,
        gasLimit: 21000,
        to: null,
        data: '0x6000',
        maxFeePerGas: 3,
        maxPriorityFeePerGas: 3,
      },
    ]) {
      const { tx } = toCoreTransaction(request);
      const { raw } = await vaultBackend.sign.transaction(key, tx);
      expect(raw).toBe(await wallet.signTransaction(request));
    }
    for (const message of [Buffer.from('hi'), Buffer.alloc(0), Buffer.from('ff00', 'hex')]) {
      expect(await vaultBackend.sign.message(key, message)).toBe(await wallet.signMessage(message));
    }
    const domain = { name: 'Ether Mail', version: '1', chainId: 1 };
    const types = {
      Mail: [
        { name: 'contents', type: 'string' },
        { name: 'amount', type: 'uint256' },
      ],
    };
    const message = { contents: 'gm', amount: 10n ** 18n };
    const data = toCoreTypedData({ domain, types: { ...types, EIP712Domain: [] }, message });
    const hash = TypedDataEncoder.hash(domain, types, message);
    // Signed only over the confirmed hash (freedom-core #88).
    expect(await vaultBackend.sign.typedData(key, data, hash)).toBe(
      await wallet.signTypedData(domain, types, message)
    );
    expect(await vaultBackend.typedDataHash(data)).toBe(hash);
    await expect(
      vaultBackend.sign.typedData(key, data, '0x' + '00'.repeat(32))
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    // The view: ethers' getPayload, and the reports.
    const viewed = await vaultBackend.typedDataView(data, { primaryType: 'Mail', chainId: 100 });
    const payload = TypedDataEncoder.getPayload(domain, types, message);
    expect(viewed).toEqual({
      hash,
      view: {
        types: payload.types,
        domain: payload.domain,
        primary_type: payload.primaryType,
        message: payload.message,
        ignored: [],
        named_type: 'match',
        chain: 'mismatch',
      },
    });
    // Without one, the root's name is unknown; a named type is the one
    // signed (cored 0.40.0), so a null, which names none of the types, is
    // refused rather than reported a mismatch.
    const unknown = await vaultBackend.typedDataView(data);
    expect(unknown.view).toMatchObject({ named_type: 'unknown', chain: 'unknown' });
    await expect(vaultBackend.typedDataView(data, { primaryType: null })).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    // MetaMask's test dApp's v4 request, Mail named beside an unused Group:
    // eth-sig-util's hash, the vault's signature over it, and Mail's tree
    // alone in the view.
    const dapp = toCoreTypedData(JSON.parse(testDappV4Text(1)));
    const dappView = await vaultBackend.typedDataView(dapp, { primaryType: 'Mail', chainId: 1 });
    expect(dappView.hash).toBe(ETH_SIG_UTIL_V4[1]);
    expect(Object.keys(dappView.view.types)).toEqual(['Mail', 'Person', 'EIP712Domain']);
    const { Group: _group, ...tree } = dapp.types;
    expect(
      await vaultBackend.sign.typedData(key, dapp, ETH_SIG_UTIL_V4[1], {
        primaryType: 'Mail',
        chainId: '1',
      })
    ).toBe(await wallet.signTypedData(dapp.domain, tree, dapp.message));
    await expect(vaultBackend.sign.typedData(key, dapp, ETH_SIG_UTIL_V4[1])).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    // Stricter than ethers: a bool given "false".
    const bool = {
      domain: {},
      types: { M: [{ name: 'b', type: 'bool' }] },
      message: { b: 'false' },
    };
    await expect(
      vaultBackend.sign.typedData(key, bool, '0x' + '00'.repeat(32))
    ).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    await expect(vaultBackend.typedDataView(bool)).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    // Bee and publisher keys sign only chunks.
    await expect(
      vaultBackend.sign.message({ kind: 'bee_wallet' }, Buffer.from('x'))
    ).rejects.toMatchObject({
      code: 'invalid_argument',
    });
    // Locked: no signing, but the public hash still works.
    await vaultBackend.lock();
    await expect(vaultBackend.sign.message(key, Buffer.from('hi'))).rejects.toMatchObject({
      code: 'vault_locked',
      message: 'Vault is locked',
    });
    expect(await vaultBackend.typedDataHash(data)).toBe(
      TypedDataEncoder.hash(domain, types, message)
    );
  }, 60_000);

  test('node identities', async () => {
    await vaultBackend.importVault('testpass1', ABANDON);
    const bee = path.join(root, 'bee');
    const written = await vaultBackend.writeNodeIdentity(
      { node: 'bee', data_dir: bee, api_port: 1633, p2p_port: 1634 },
      'op-bee'
    );
    expect(written).toMatchObject({ status: 'installed' });
    expect(written.address).toMatch(/^0x/);
    expect(fs.existsSync(path.join(bee, 'keys', 'swarm.key'))).toBe(true);
    expect(fs.readFileSync(path.join(bee, 'config.yaml'), 'utf8')).toContain(
      'api-addr: 127.0.0.1:1633'
    );
    // Radicle's form (freedom-core design 0008, "Identity changes") writes
    // no key file, removes the key pair an older build left, and sets the
    // alias.
    const home = path.join(root, 'radicle');
    writeIdentity(home);
    const radicle = await vaultBackend.writeNodeIdentity(
      { node: 'radicle', home, alias: 'FreedomBrowser', custody: 'sealed' },
      'op-radicle'
    );
    expect(radicle).toEqual({ status: 'installed' });
    expect(fs.readdirSync(path.join(home, 'keys'))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).node.alias).toBe(
      'FreedomBrowser'
    );
  }, 60_000);
});

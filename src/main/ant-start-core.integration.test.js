/**
 * Ant's start through the real freedom-cored (freedom-core design 0013,
 * "At each Ant start"; PRF-7k): ant-manager.js and identity-manager.js, the
 * real keystore module and private files, on the pinned core, with antd's
 * spawn, its health check and its chain bridge stood in (the spawn reads the
 * --password-file the moment antd would). Skipped unless FREEDOM_CORED_PATH
 * points at a build, or FREEDOM_CORED_KEYSTORE_TEST=1 asks for the binary
 * `npm run core:download` fetched (CI's e2e-desktop key-store step on each
 * OS, and the keystore-linux job on its private bus).
 *
 * - **With a key store** (Windows' DPAPI; macOS only under FREEDOM_TEST_KEYCHAIN,
 *   the job's temporary keychain; Linux only on the private bus,
 *   FREEDOM_TEST_SECRET_SERVICE): adoption end to end from a `password:` line
 *   (the core reads it; config.yaml loses it) and from #946's seal (opened
 *   with a stub safeStorage, asked only once the hand-off found no entry;
 *   the seal stays), then the hand-off, the spawn's --password-file (0600 in
 *   the 0700 hand-off directory, opening the keystore) and its done, which
 *   removes it, sent again to the next core when the core died first; a
 *   keystore-less start on the core's minted entry; an identity write that
 *   keeps the line out and removes the seal; and the downgrade: a SEC-3f
 *   build (test/reference/ant-manager.js at its pin) starts Ant from the
 *   seal the core's adoption left.
 * - **With no key store this start** (no executor: the core's first
 *   key-store call finds none, on every OS): config.yaml keeps the line; the
 *   core's identity write keeps it too, and main's own hand-off (with a
 *   keyring) is named for main's run. The lease on main's branch: with main's
 *   own hand-off file live, an identity write answers `lock_held` with
 *   nothing changed, before and after a core restart, goes through once main
 *   removed it, and a file of another run, past the hand-off's 70 s, is
 *   swept and no longer blocks it.
 * - **Main's lock on its branch** (FREEDOM_CORED_TESTHOOKS=1 with
 *   FREEDOM_CORED_PATH naming a `testhooks` build: CI's profile-move-held
 *   job): an identity write held after its lease check
 *   (FREEDOM_CORED_TEST_STEP_HOLD at `bee-antd-taken`) while main starts Ant
 *   on the no-key-store branch: withKeystoreLock makes the start wait, so
 *   antd gets the new generation's password, which opens the new keystore.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn, spawnSync } = require('child_process');
const { Wallet, encryptKeystoreJson } = require('ethers');

jest.mock('electron', () => ({ app: { isPackaged: true } }), { virtual: true });
jest.mock('./logger', () => ({ info() {}, warn() {}, error() {}, debug() {} }));
let mockBinary = null;
jest.mock('./core/cored-binary', () => ({ getCoredBinaryPath: () => mockBinary }));

const { CoreClient } = require('./core/core-client');
const { registerKeystoreShell } = require('./core/keystore-shell');
const { loadMainModule } = require('../../test/helpers/main-process-test-utils');
const { secretServiceBus } = require('../../test/helpers/secret-service-bus');

const sourceBinary = (() => {
  if (process.env.FREEDOM_CORED_PATH) return process.env.FREEDOM_CORED_PATH;
  if (process.env.FREEDOM_CORED_KEYSTORE_TEST !== '1') return null;
  const os_ = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
  const name = process.platform === 'win32' ? 'freedom-cored.exe' : 'freedom-cored';
  const bin = path.join(__dirname, '..', '..', 'freedom-cored-bin', `${os_}-${process.arch}`, name);
  if (!fs.existsSync(bin)) {
    throw new Error('FREEDOM_CORED_KEYSTORE_TEST=1 needs freedom-cored: run npm run core:download');
  }
  return bin;
})();

/** The job's temporary keychain, when it is the user's default: the only
 * keychain these tests touch (as keystore.integration.test.js checks it). */
const testKeychain = (() => {
  const keychain = process.env.FREEDOM_TEST_KEYCHAIN;
  if (process.platform !== 'darwin' || !keychain) return null;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  const out = spawnSync('security', ['default-keychain', '-d', 'user'], { encoding: 'utf8' });
  const actual = real(
    String(out.stdout || '')
      .trim()
      .replace(/^"|"$/g, '')
  );
  const expected = [keychain, `${keychain}-db`].map(real).filter(Boolean);
  return actual && expected.includes(actual) ? actual : null;
})();
const secretService = secretServiceBus();
/** Where the real helper has a key store these tests may use. */
const keyStoreHere = process.platform === 'win32' || Boolean(testKeychain) || secretService;
const testhooks = process.env.FREEDOM_CORED_TESTHOOKS === '1' && process.env.FREEDOM_CORED_PATH;

const describeIfBinary = sourceBinary ? describe : describe.skip;
const describeIfKeyStore = sourceBinary && keyStoreHere ? describe : describe.skip;
const describeIfTesthooks = sourceBinary && testhooks ? describe : describe.skip;
const posix = process.platform !== 'win32';

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const VAULT_PASSWORD = 'ant-start-pass-1';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const shell = { caller: 'shell' };
const modeOf = (target) => fs.statSync(target).mode & 0o777;
const PLATFORM_DIR = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
const ANT_BIN = path.join(
  __dirname,
  '..',
  '..',
  'ant-bin',
  `${PLATFORM_DIR}-${process.arch}`,
  process.platform === 'win32' ? 'antd.exe' : 'antd'
);

// safeStorage's async API with a keyring behind it (`v11`, as Linux's Secret
// Service / KWallet ciphertexts; macOS and Windows key every ciphertext), or
// none (`available: false`).
function fakeSafeStorage({ available = true } = {}) {
  return {
    isAsyncEncryptionAvailable: jest.fn(async () => available),
    getSelectedStorageBackend: jest.fn(() => 'gnome_libsecret'),
    encryptStringAsync: jest.fn(async (text) =>
      Buffer.from(`v11${Buffer.from(text).toString('hex')}`)
    ),
    decryptStringAsync: jest.fn(async (buffer) => {
      const text = buffer.toString();
      if (!/^v1[012][0-9a-f]+$/.test(text)) throw new Error('Error while decrypting');
      return { result: Buffer.from(text.slice(3), 'hex').toString(), shouldReEncrypt: false };
    }),
  };
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let ok;
    try {
      ok = await predicate();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Jest's default 5 s is also its hooks' limit: an afterEach that stops the
// case's core (a 3 s grace, then a kill it waits on) can pass it on a loaded
// Windows runner, and the rest of it would run on into the next case. The
// tests keep their own, longer limits.
jest.setTimeout(60_000);

describeIfBinary("Ant's start through the real freedom-cored (0013, PRF-7k)", () => {
  let root;
  let identity;
  let antData;
  let handoffDir;
  let locks;
  let current;
  let world;
  const clients = [];
  const envKeys = [
    'FREEDOM_IDENTITY_DATA',
    'FREEDOM_ANT_DATA',
    'FREEDOM_IPFS_DATA',
    'FREEDOM_RADICLE_DATA',
  ];
  // The suite's own environment, taken once: a case that ran late can't
  // hand the next one its directories as the environment to go back to.
  const envBefore = {};
  // Which case is the latest: only it puts the environment back.
  let caseNumber = 0;

  beforeAll(() => {
    for (const key of envKeys) envBefore[key] = process.env[key];
  });

  beforeEach(() => {
    caseNumber += 1;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ant-start-core-')));
    fs.chmodSync(root, 0o700);
    identity = path.join(root, 'identity');
    antData = path.join(root, 'ant-data');
    handoffDir = path.join(root, 'run', 'ant-handoff');
    locks = path.join(root, 'locks');
    fs.mkdirSync(locks, { mode: 0o700 });
    fs.mkdirSync(path.join(antData, 'keys'), { recursive: true, mode: 0o700 });
    process.env.FREEDOM_IDENTITY_DATA = identity;
    process.env.FREEDOM_ANT_DATA = antData;
    process.env.FREEDOM_IPFS_DATA = path.join(root, 'ipfs-data');
    process.env.FREEDOM_RADICLE_DATA = path.join(root, 'radicle-data');
    mockBinary = sourceBinary;
    current = { client: null };
  });

  afterEach(async () => {
    // What this case owns, taken before the first await: past the hook's limit
    // the rest runs on after the next case's beforeEach has replaced them.
    const caseRoot = root;
    const caseWorld = world;
    const caseClients = clients.splice(0);
    const caseOwn = caseNumber;
    world = null;
    if (caseWorld) {
      await caseWorld.ant.stopAnt().catch(() => {});
      await caseWorld.ant.settleHandoffs().catch(() => {});
    }
    for (const client of caseClients) await client.stop().catch(() => {});
    // Its Ant hand-off settled and its cores stopped on this case's
    // environment; once a later case has set its own, that one's stays.
    if (caseOwn === caseNumber) {
      for (const key of envKeys) {
        if (envBefore[key] === undefined) delete process.env[key];
        else process.env[key] = envBefore[key];
      }
    }
    fs.rmSync(caseRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /**
   * A core on this profile: `keyStore` registers main's executor (the real
   * helper), else the core finds no key store (no executor). `env` is the
   * core's own environment's additions (test hooks). Its children's pids are
   * kept, to kill one as a crash would.
   */
  async function startCore({ keyStore, env = {} }) {
    const pids = [];
    const client = new CoreClient({
      spawn: (file, args, options) => {
        const child = spawn(file, args, { ...options, env: { ...process.env, ...env } });
        pids.push(child.pid);
        return child;
      },
      command: sourceBinary,
      args: [
        'serve',
        '--data-dir',
        identity,
        '--lock-dir',
        locks,
        '--node-root',
        `bee=${path.resolve(antData)}`,
      ],
      log: quietLog,
      shellVersion: 'jest',
      grantRoot: root,
    });
    if (keyStore) expect(registerKeystoreShell(client)).toBe(true);
    clients.push(client);
    await client.start();
    client.pids = pids;
    current.client = client;
    return client;
  }

  async function stopCore(client) {
    clients.splice(clients.indexOf(client), 1);
    await client.stop();
    if (current.client === client) current.client = null;
  }

  async function importVault(client) {
    await client.request(
      'vault.import',
      {
        password_b64: b64(VAULT_PASSWORD),
        mnemonic_b64: b64(ABANDON),
        user_knows_password: false,
      },
      shell
    );
  }

  /**
   * Main's modules in one registry, on `current.client`: ant-manager.js,
   * identity-manager.js and the keystore module they share (one keystore
   * lock), with `safeStorage`. antd's spawn records each start and reads its
   * --password-file then; `healthy` answers its health check.
   */
  function loadMain(safeStorage) {
    const spawned = [];
    // `bridgeFails`: the chain bridge's start fails, between a start's
    // config step and its spawn.
    const state = { healthy: false, bridgeFails: false };
    const realFs = jest.requireActual('fs');
    const fakeFs = { ...realFs, existsSync: (p) => p === ANT_BIN || realFs.existsSync(p) };
    const antSpawn = jest.fn((binary, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 4_000_000 + spawned.length;
      child.kill = jest.fn(() => {
        setImmediate(() => child.emit('close', 0));
        return true;
      });
      const arg = args.find((a) => a.startsWith('--password-file='));
      const file = arg ? arg.slice('--password-file='.length) : null;
      spawned.push({
        args,
        child,
        file,
        content: file ? realFs.readFileSync(file, 'utf8') : null,
        mode: file && posix ? modeOf(file) : null,
        dirMode: file && posix ? modeOf(path.dirname(file)) : null,
      });
      return child;
    });
    const { mod: ant } = loadMainModule(require.resolve('./ant-manager'), {
      userDataDir: root,
      electronOverrides: { safeStorage },
      extraMocks: {
        [require.resolve('./core/core-process')]: () => ({ getCoreClient: () => current.client }),
        child_process: () => ({ ...jest.requireActual('child_process'), spawn: antSpawn }),
        fs: () => fakeFs,
        [require.resolve('./logger')]: () => quietLog,
        [require.resolve('./settings-store')]: () => ({
          loadSettings: jest.fn(() => ({})),
          saveSettings: jest.fn(() => true),
        }),
        [require.resolve('./networks/network-registry')]: () => ({
          getEndpoints: jest.fn(() => ['https://ethereum.example']),
          getEndpointSources: jest.fn(() => []),
        }),
        [require.resolve('./swarm/ant-chain-bridge')]: () => ({
          startAntChainBridge: jest.fn(async () => {
            if (state.bridgeFails) throw new Error('bind failed');
            return {
              url: 'http://127.0.0.1:1/ant-chain/test',
              close: async () => {},
              pipeLog: () => {},
            };
          }),
        }),
        [require.resolve('./ant-process-marker')]: () => ({
          clearAntProcessMarker: jest.fn(),
          fetchNodeOverlay: jest.fn(async () => null),
          findOwnLiveAntd: jest.fn(async () => null),
          recordAntProcessOverlay: jest.fn(),
          writeAntProcessMarker: jest.fn(() => true),
        }),
        [require.resolve('./profile-resolver')]: () => ({ getActiveProfile: jest.fn(() => null) }),
        [require.resolve('./profile-manager')]: () => ({
          getReservedPorts: jest.fn(async () => new Set()),
          updateNodeConfigWhenIdle: jest.fn(async () => null),
        }),
        [require.resolve('./profile-external-candidates')]: () => ({
          getLegacyExternalCandidateChoice: jest.fn(() => null),
        }),
        [require.resolve('./migrate-user-data')]: () => ({
          isBeeDataMigrationPending: jest.fn(() => false),
        }),
        net: () => ({
          ...jest.requireActual('net'),
          // Every port is free: nothing listens.
          Socket: class {
            setTimeout() {}
            on(event, handler) {
              if (event === 'error') this.onError = handler;
            }
            connect() {
              setImmediate(() => this.onError?.(new Error('ECONNREFUSED')));
            }
            destroy() {}
          },
        }),
        http: () => ({
          ...jest.requireActual('http'),
          get: jest.fn((url, options, callback) => {
            const request = new EventEmitter();
            request.end = () => {
              const response = new EventEmitter();
              response.statusCode = state.healthy ? 200 : 503;
              response.resume = () => {};
              callback(response);
              setImmediate(() => {
                response.emit('data', '{"status":"ok"}');
                response.emit('end');
              });
            };
            request.destroy = () => {};
            return request;
          }),
        }),
        [require.resolve('./wallet/remote/account-proof')]: () => ({
          proveRemoteAccount: async () => true,
        }),
        [require.resolve('./swarm/feed-store')]: () => ({
          coreOps: { getEthereumWalletIdentityReferences: async () => [] },
        }),
      },
    });
    const guard = require('./core/node-identity-guard');
    guard.setIdentityDir(identity);
    guard.setStartupRecovery(null);
    world = {
      ant,
      im: require('./identity-manager'),
      keystore: require('./swarm/ant-keystore-password'),
      run: require('./wallet/intent-store').RUN_ID,
      spawned,
      state,
      safeStorage,
      // Main's fs in this registry, to fail one of its unlinks.
      fs: fakeFs,
    };
    return world;
  }

  // A Web3 v3 keystore for a fixed synthetic account (cheap scrypt, in the
  // form the core's reader takes), as an older build left it.
  const account = new Wallet('0x' + '22'.repeat(32));
  const swarmKey = () => path.join(antData, 'keys', 'swarm.key');
  const configFile = () => path.join(antData, 'config.yaml');
  const sealFile = () => path.join(antData, 'keys', 'keystore-password.sealed');
  async function writeKeystore(password) {
    const json = await encryptKeystoreJson(
      { address: account.address, privateKey: account.privateKey },
      password,
      { scrypt: { N: 1 << 10 } }
    );
    fs.writeFileSync(swarmKey(), json, { mode: 0o600 });
  }
  const opens = async (password) =>
    (await world.keystore.keystoreOpensWith(antData, password)).opens;
  const configText = () => fs.readFileSync(configFile(), 'utf8');
  const handoffs = () => (fs.existsSync(handoffDir) ? fs.readdirSync(handoffDir).sort() : []);
  const secretsEntries = () => {
    const file = path.join(identity, 'secrets.json');
    return fs.existsSync(file)
      ? Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).entries || {})
      : [];
  };

  async function started(w, count = 1) {
    await w.ant.startAnt();
    await waitFor(() => w.spawned.length >= count, 20_000, 'antd spawned');
    return w.spawned[count - 1];
  }

  describeIfKeyStore('a key store keeps the password', () => {
    test("adoption from a line: the core reads it, config.yaml loses it, antd gets the core's hand-off, done removes it", async () => {
      const client = await startCore({ keyStore: true });
      await importVault(client);
      await writeKeystore('line-password-1');
      fs.writeFileSync(configFile(), 'api-addr: 127.0.0.1:1633\npassword: line-password-1\n', {
        mode: 0o600,
      });
      const w = loadMain(fakeSafeStorage());
      w.ant.setUseInjectedIdentity(true);

      const antd = await started(w);
      expect(path.dirname(antd.file)).toBe(handoffDir);
      expect(path.basename(antd.file)).toMatch(new RegExp(`^bee-${w.run}-[0-9a-f]{32}$`));
      expect(antd.content).toBe('line-password-1');
      if (posix) {
        expect(antd.mode).toBe(0o600);
        expect(antd.dirMode).toBe(0o700);
      }
      // The core holds the entry: config.yaml has no line, even right after
      // the adoption from it.
      expect(configText()).not.toMatch(/^password:/m);
      expect(secretsEntries()).toEqual(['bee-keystore-password']);
      expect(w.safeStorage.decryptStringAsync).not.toHaveBeenCalled();

      // Once the API answers: done, and the file is gone.
      w.state.healthy = true;
      await waitFor(() => !fs.existsSync(antd.file), 10_000, 'the hand-off removed');
      expect(w.ant.getStatus()).toEqual({ status: 'running', error: null });
      expect(handoffs()).toEqual([]);
    }, 60_000);

    test('adoption from a seal, asked only once the hand-off found no entry; the seal stays; the next start opens nothing', async () => {
      const client = await startCore({ keyStore: true });
      await importVault(client);
      await writeKeystore('sealed-password-1');
      fs.writeFileSync(configFile(), 'api-addr: 127.0.0.1:1633\n', { mode: 0o600 });
      const w = loadMain(fakeSafeStorage());
      expect(await w.keystore.sealPassword(antData, 'sealed-password-1')).toBe(true);
      const seal = fs.readFileSync(sealFile());
      // The seal's own check opened it once: only the start's count below.
      w.safeStorage.decryptStringAsync.mockClear();
      w.ant.setUseInjectedIdentity(true);

      const antd = await started(w);
      expect(antd.content).toBe('sealed-password-1');
      expect(w.safeStorage.decryptStringAsync).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(sealFile())).toEqual(seal);
      expect(configText()).not.toMatch(/^password:/m);
      expect(secretsEntries()).toEqual(['bee-keystore-password']);

      // antd exits: done, and the file is gone.
      antd.child.emit('close', 1);
      await waitFor(() => !fs.existsSync(antd.file), 10_000, 'the hand-off removed');

      // Adopted: the next start's hand-off answers at once, and main opens
      // no seal again.
      const next = await started(w, 2);
      expect(next.content).toBe('sealed-password-1');
      expect(w.safeStorage.decryptStringAsync).toHaveBeenCalledTimes(1);
      expect(await opens(next.content)).toBe(true);

      // Downgrade: a SEC-3f build starts Ant from the seal the core left.
      await w.ant.stopAnt();
      await w.ant.settleHandoffs();
      const reference = require('../../test/reference/ant-manager');
      const referenceKeystore = require('../../test/reference/ant-keystore-password');
      const { sealedPassword } = await reference.ensureConfig(antData, 1633, 1634);
      expect(sealedPassword).toBe('sealed-password-1');
      expect(await opens(sealedPassword)).toBe(true);
      const file = referenceKeystore.writePasswordFile(sealedPassword, root);
      expect(fs.readFileSync(file.path, 'utf8')).toBe('sealed-password-1');
      expect(file.remove()).toBe(true);
    }, 60_000);

    test('an identity write keeps the line out and removes the seal; the next start hands off its password', async () => {
      const client = await startCore({ keyStore: true });
      await importVault(client);
      await writeKeystore('old-password');
      const w = loadMain(fakeSafeStorage());
      expect(await w.keystore.sealPassword(antData, 'old-password')).toBe(true);
      w.safeStorage.decryptStringAsync.mockClear();

      await w.im.injectBeeIdentity();
      expect(fs.existsSync(sealFile())).toBe(false);
      expect(configText()).not.toMatch(/^password:/m);
      expect(secretsEntries()).toEqual(['bee-keystore-password']);

      w.ant.setUseInjectedIdentity(true);
      const antd = await started(w);
      expect(await opens(antd.content)).toBe(true);
      expect(w.safeStorage.decryptStringAsync).not.toHaveBeenCalled();
    }, 90_000);

    // Round 1 on #1425: one failed unlink of main's own hand-off (a start
    // that stopped before antd ran) must not strand it. The core spares main's files of
    // this run, and main sweeps only on a no-key-store start, so the next
    // start (here the core's) and the identity write remove it first.
    test("main's own hand-off whose removal failed is removed by the next start, and holds no identity write off", async () => {
      let client = await startCore({ keyStore: false });
      await importVault(client);
      const w = loadMain(fakeSafeStorage());
      await w.im.injectBeeIdentity();
      w.ant.setUseInjectedIdentity(true);

      // No key store: main's own hand-off, written; the chain bridge then
      // fails, and the one removal of that hand-off fails with it.
      const realUnlink = w.fs.unlinkSync;
      let failed = null;
      const unlink = jest.spyOn(w.fs, 'unlinkSync').mockImplementation((target) => {
        if (!failed && path.basename(String(target)).startsWith('password-')) {
          failed = path.basename(String(target));
          throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
        }
        return realUnlink(target);
      });
      w.state.bridgeFails = true;
      await w.ant.startAnt();
      unlink.mockRestore();
      w.state.bridgeFails = false;
      expect(w.ant.getStatus().status).toBe('error');
      expect(w.spawned).toHaveLength(0);
      expect(failed).toMatch(new RegExp(`^password-${w.run}-[0-9a-f]{16}$`));
      const stranded = failed;
      expect(handoffs()).toEqual([stranded]);

      // The next core has a key store: the start takes the core's path,
      // after removing the stranded file.
      await stopCore(client);
      client = await startCore({ keyStore: true });
      await client.request('vault.unlock', { password_b64: b64(VAULT_PASSWORD) }, shell);
      const antd = await started(w);
      expect(fs.existsSync(path.join(handoffDir, stranded))).toBe(false);
      expect(path.basename(antd.file)).toMatch(new RegExp(`^bee-${w.run}-[0-9a-f]{32}$`));
      await w.ant.stopAnt();
      await w.ant.settleHandoffs();

      // And an identity write isn't held off by it.
      await w.im.injectBeeIdentity();
      expect(handoffs()).toEqual([]);
    }, 90_000);

    test('a keystore-less start: the core mints the entry and hands it off; config.yaml has no line', async () => {
      await startCore({ keyStore: true });
      const w = loadMain(fakeSafeStorage());

      const antd = await started(w);
      expect(antd.content).toMatch(/^[0-9a-f]{64}$/);
      expect(configText()).not.toMatch(/^password:/m);
      expect(secretsEntries()).toEqual(['bee-keystore-password']);
      expect(fs.existsSync(sealFile())).toBe(false);
      expect(w.safeStorage.encryptStringAsync).not.toHaveBeenCalled();
      antd.child.emit('close', 0);
      await waitFor(() => !fs.existsSync(antd.file), 10_000, 'the hand-off removed');
    }, 60_000);

    // A done written to a core that dies before it answers fails
    // core_unavailable; main sends it again at the next core's ready.
    (posix ? test : test.skip)(
      'a done the core died before answering goes to the next core',
      async () => {
        const client = await startCore({ keyStore: true });
        await importVault(client);
        await writeKeystore('line-password-2');
        fs.writeFileSync(configFile(), 'password: line-password-2\n', { mode: 0o600 });
        const w = loadMain(fakeSafeStorage());
        w.ant.setUseInjectedIdentity(true);
        const antd = await started(w);

        // The core hangs; antd exits, and its done is written to the hung core,
        // which is then killed before it answers.
        const pid = client.pids.at(-1);
        const restarted = new Promise((resolve) => client.once('ready', resolve));
        process.kill(pid, 'SIGSTOP');
        antd.child.emit('close', 0);
        await new Promise((resolve) => setTimeout(resolve, 200));
        process.kill(pid, 'SIGKILL');
        await w.ant.settleHandoffs();
        expect(fs.existsSync(antd.file)).toBe(true);

        // The client restarts the core: the done goes to that one.
        await restarted;
        await waitFor(() => !fs.existsSync(antd.file), 10_000, 'the hand-off removed');
      },
      60_000
    );
  });

  describe('no key store this start (no executor)', () => {
    test('config.yaml keeps the line where Electron has no keyring either; no hand-off', async () => {
      const client = await startCore({ keyStore: false });
      await importVault(client);
      await writeKeystore('kept-password');
      fs.writeFileSync(configFile(), 'api-addr: 127.0.0.1:1633\npassword: kept-password\n', {
        mode: 0o600,
      });
      const w = loadMain(fakeSafeStorage({ available: false }));
      w.ant.setUseInjectedIdentity(true);

      const antd = await started(w);
      expect(antd.file).toBeNull();
      expect(configText()).toMatch(/^password: kept-password$/m);
      expect(handoffs()).toEqual([]);
      expect(secretsEntries()).toEqual([]);
    }, 60_000);

    test("the core's identity write keeps the line; with a keyring main's own hand-off is named for its run", async () => {
      const client = await startCore({ keyStore: false });
      await importVault(client);
      const w = loadMain(fakeSafeStorage());
      await w.im.injectBeeIdentity();
      expect(configText()).toMatch(/^password: \S+$/m);
      expect(secretsEntries()).toEqual([]);

      w.ant.setUseInjectedIdentity(true);
      const antd = await started(w);
      expect(path.dirname(antd.file)).toBe(handoffDir);
      expect(path.basename(antd.file)).toMatch(new RegExp(`^password-${w.run}-[0-9a-f]{16}$`));
      if (posix) {
        expect(antd.mode).toBe(0o600);
        expect(antd.dirMode).toBe(0o700);
      }
      expect(await opens(antd.content)).toBe(true);
      // #946's path: sealed, and the line gone once the seal was verified.
      expect(configText()).not.toMatch(/^password:/m);
      expect(fs.existsSync(sealFile())).toBe(true);
      w.state.healthy = true;
      await waitFor(() => !fs.existsSync(antd.file), 10_000, "main's hand-off removed");
    }, 90_000);

    test("the lease on main's branch: main's live hand-off holds identity writes off, across a core restart", async () => {
      let client = await startCore({ keyStore: false });
      await importVault(client);
      const w = loadMain(fakeSafeStorage());
      await w.im.injectBeeIdentity();
      const before = () => [fs.readFileSync(swarmKey()), configText()];
      const pair = before();

      // Main's own hand-off, live, as a start on this branch writes it.
      const own = w.keystore.writePasswordFile('pw-live', root, w.run);
      await expect(w.im.injectBeeIdentity()).rejects.toMatchObject({ code: 'lock_held' });
      expect(before()).toEqual(pair);

      // The lease is the file: a restarted core sees it too.
      await stopCore(client);
      client = await startCore({ keyStore: false });
      await client.request('vault.unlock', { password_b64: b64(VAULT_PASSWORD) }, shell);
      await expect(w.im.injectBeeIdentity()).rejects.toMatchObject({ code: 'lock_held' });
      expect(before()).toEqual(pair);

      // Main removes it (antd read it): the write goes through.
      expect(own.remove()).toBe(true);
      await w.im.injectBeeIdentity();
      const after = before();
      expect(after[0].equals(pair[0])).toBe(false);

      // Another run's file, past the hand-off's 70 s with no antd: swept by
      // the write that names main's run, and it no longer blocks it.
      const stale = path.join(handoffDir, `password-killed-run-1234-${'0f'.repeat(8)}`);
      fs.writeFileSync(stale, 'pw-old', { mode: 0o600 });
      const past = new Date(Date.now() - 120_000);
      fs.utimesSync(stale, past, past);
      await w.im.injectBeeIdentity();
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.readFileSync(swarmKey()).equals(after[0])).toBe(false);

      // One younger than that is still a lease.
      const young = path.join(handoffDir, `password-killed-run-1234-${'0e'.repeat(8)}`);
      fs.writeFileSync(young, 'pw-young', { mode: 0o600 });
      const pinned = before();
      await expect(w.im.injectBeeIdentity()).rejects.toMatchObject({ code: 'lock_held' });
      expect(before()).toEqual(pinned);
      expect(fs.existsSync(young)).toBe(true);
    }, 120_000);
  });

  describeIfTesthooks("main's lock on its branch (testhooks core)", () => {
    test("an identity write held after its lease check makes main's own hand-off wait: it holds the new password", async () => {
      const hold = path.join(root, 'step-hold');
      const client = await startCore({
        keyStore: false,
        env: { FREEDOM_CORED_TEST_STEP_HOLD: hold },
      });
      await importVault(client);
      const w = loadMain(fakeSafeStorage());
      // A first generation, started once on this branch: sealed, no line.
      await w.im.injectBeeIdentity();
      w.ant.setUseInjectedIdentity(true);
      const first = await started(w);
      expect(await opens(first.content)).toBe(true);
      w.state.healthy = true;
      await waitFor(() => !fs.existsSync(first.file), 10_000, "main's first hand-off removed");
      await w.ant.stopAnt();
      const firstKeystore = fs.readFileSync(swarmKey());

      // The next write, held right after its lease check (no lease: main's
      // first hand-off is gone; antd's lock taken).
      fs.writeFileSync(hold, 'bee-antd-taken');
      const injection = w.im.injectBeeIdentity();
      await waitFor(() => fs.existsSync(`${hold}.held`), 20_000, 'the write held');

      // Main's start decides and writes its own hand-off meanwhile
      // (ensureConfig, the step startAnt takes): it waits for the keystore
      // lock the write holds.
      let configured = false;
      const configuring = w.ant.ensureConfig(antData, 1633, 1634).finally(() => {
        configured = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(configured).toBe(false);
      expect(handoffs()).toEqual([]);

      fs.writeFileSync(`${hold}.release`, '');
      await injection;
      const { handoff } = await configuring;
      // The new generation's keystore, and main's hand-off its password.
      expect(fs.readFileSync(swarmKey()).equals(firstKeystore)).toBe(false);
      expect(path.basename(handoff.path)).toMatch(new RegExp(`^password-${w.run}-[0-9a-f]{16}$`));
      expect(await opens(fs.readFileSync(handoff.path, 'utf8'))).toBe(true);
      expect(configText()).not.toMatch(/^password:/m);
      handoff.release();
      expect(handoffs()).toEqual([]);
    }, 120_000);
  });
});

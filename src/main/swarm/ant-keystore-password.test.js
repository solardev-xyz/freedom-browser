/**
 * K-3: the Ant keystore password is sealed in the OS keychain (safeStorage)
 * instead of sitting in config.yaml beside keys/swarm.key, and reaches antd
 * only as a short-lived --password-file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');

const posixTest = process.platform === 'win32' ? test.skip : test;
const linuxTest = process.platform === 'linux' ? test : test.skip;
const modeOf = (target) => fs.statSync(target).mode & 0o777;

// safeStorage's async API with a keyring behind it (`v11` ciphertexts, as
// Linux's Secret Service / KWallet ones; `v12` is the Secret Portal's),
// whose ciphertext is not the plaintext. `prefix: 'v10'` is Chromium's
// fixed fallback key. `backend` is the legacy label, which does not decide.
function fakeSafeStorage({ backend = 'gnome_libsecret', available = true, prefix = 'v11' } = {}) {
  return {
    isAsyncEncryptionAvailable: jest.fn(async () => available),
    getSelectedStorageBackend: jest.fn(() => backend),
    encryptStringAsync: jest.fn(async (text) =>
      Buffer.from(`${prefix}${Buffer.from(text).toString('hex')}`)
    ),
    decryptStringAsync: jest.fn(async (buffer) => {
      const text = buffer.toString();
      if (!/^v1[012][0-9a-f]+$/.test(text))
        throw new Error('Error while decrypting the ciphertext');
      return { result: Buffer.from(text.slice(3), 'hex').toString(), shouldReEncrypt: false };
    }),
  };
}

// A seal record as sealPassword writes it, for a ciphertext and the
// keystore bytes it is bound to (null: no keystore).
function sealRecord(ciphertext, keystoreBytes = null) {
  const crypto = require('crypto');
  return JSON.stringify({
    version: 2,
    ciphertext: Buffer.from(ciphertext).toString('base64'),
    keystoreSha256:
      keystoreBytes === null
        ? null
        : crypto.createHash('sha256').update(keystoreBytes).digest('hex'),
  });
}

// Main's run as a hand-off names it (the intent journal's form), and an
// earlier run's.
const RUN = 'run-0123456789abcdef';
const OTHER_RUN = 'killed-run-fedcba98';

function loadWith(safeStorage, userDataDir = os.tmpdir()) {
  const { mod } = loadMainModule(require.resolve('./ant-keystore-password'), {
    userDataDir,
    electronOverrides: { safeStorage },
  });
  return mod;
}

describe('ant keystore password (K-3)', () => {
  let dataDir;
  // Child processes a test started. Each is killed here even when its test
  // failed or timed out first: a child left running keeps Jest from exiting.
  const children = [];
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-keystore-'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test('seals with a keychain-backed safeStorage and opens it again', async () => {
    const keystore = loadWith(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'pw-123')).toBe(true);

    const file = keystore.sealedPasswordPath(dataDir);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('pw-123');
    if (process.platform !== 'win32') expect(modeOf(file)).toBe(0o600);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-123');
  });

  test('does not seal where safeStorage has no keyring, or none at all', async () => {
    const keyringless = [fakeSafeStorage({ available: false }), undefined];
    if (process.platform === 'linux') {
      // The fixed fallback key, whatever the legacy label says.
      keyringless.push(fakeSafeStorage({ prefix: 'v10' }));
      keyringless.push(fakeSafeStorage({ prefix: 'v10', backend: 'basic_text' }));
    }
    for (const storage of keyringless) {
      const keystore = loadWith(storage);
      expect(await keystore.sealPassword(dataDir, 'pw')).toBe(false);
      expect(keystore.hasSealedPassword(dataDir)).toBe(false);
      expect(await keystore.unsealPassword(dataDir)).toBeNull();
    }
  });

  // Electron 45's async providers, as the K-3 review measured them: the
  // legacy label describes the synchronous selection, not the key that
  // made the ciphertext.
  linuxTest('Linux: classified by the ciphertext, never by the legacy backend label', async () => {
    const keyed = [
      fakeSafeStorage({ backend: 'basic_text', prefix: 'v11' }), // Secret Service, unknown desktop
      fakeSafeStorage({ backend: 'gnome_libsecret', prefix: 'v12' }), // Secret Portal
      fakeSafeStorage({ backend: 'kwallet6', prefix: 'v11' }),
    ];
    for (const storage of keyed) {
      const keystore = loadWith(storage);
      expect(await keystore.sealPassword(dataDir, 'pw-keyed')).toBe(true);
      expect(await keystore.unsealPassword(dataDir)).toBe('pw-keyed');
      keystore.forgetSealedPassword(dataDir);
    }
  });

  linuxTest('Linux: a fallback-key (v10) seal on disk is never opened', async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    fs.mkdirSync(path.join(dataDir, 'keys'));
    const v10 = `v10${Buffer.from('pw-weak').toString('hex')}`;
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord(v10), { mode: 0o600 });

    await expect(keystore.unsealPassword(dataDir)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
  });

  test('non-Linux platforms seal their keyed v10 ciphertexts', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const keystore = loadWith(fakeSafeStorage({ prefix: 'v10' }));
      expect(await keystore.sealPassword(dataDir, 'pw-mac')).toBe(true);
      expect(await keystore.unsealPassword(dataDir)).toBe('pw-mac');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('a sealed password that will not open is the re-inject error', async () => {
    const keystore = loadWith(fakeSafeStorage());
    fs.mkdirSync(path.join(dataDir, 'keys'));
    fs.writeFileSync(
      keystore.sealedPasswordPath(dataDir),
      Buffer.from('other-key').toString('base64')
    );
    await expect(keystore.unsealPassword(dataDir)).rejects.toThrow(
      keystore.KeystorePasswordUnavailableError
    );
    await expect(keystore.unsealPassword(dataDir)).rejects.toThrow(
      'Swarm key needs re-injecting: unlock your vault'
    );

    // The keychain went away.
    const keyringless = loadWith(fakeSafeStorage({ available: false }));
    await expect(keyringless.unsealPassword(dataDir)).rejects.toThrow(keystore.REINJECT_MESSAGE);
  });

  test('a keychain key rotation stores the password under the new key', async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    await keystore.sealPassword(dataDir, 'pw-789');
    storage.decryptStringAsync.mockResolvedValueOnce({ result: 'pw-789', shouldReEncrypt: true });
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-789');
    expect(storage.encryptStringAsync).toHaveBeenCalledTimes(2);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-789');
  });

  // A seal is staged in a private sibling, read back and opened to the
  // exact password, and only then published: a failed or interrupted seal
  // leaves the previous state, never a file that won't open.
  const stagingLeft = () =>
    fs
      .readdirSync(path.join(dataDir, 'keys'))
      .filter((name) => name !== 'keystore-password.sealed');

  test('a seal whose write fails part-way publishes nothing', async () => {
    const keystore = loadWith(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'pw-before')).toBe(true);
    const before = fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8');

    const realWrite = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((target, data, ...rest) => {
      if (typeof target === 'number') {
        realWrite(target, String(data).slice(0, 5), ...rest);
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return realWrite(target, data, ...rest);
    });
    expect(await keystore.sealPassword(dataDir, 'pw-after')).toBe(false);
    fs.writeFileSync.mockRestore();

    expect(fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8')).toBe(before);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-before');
    expect(stagingLeft()).toEqual([]);
  });

  test('a seal whose publication is interrupted keeps the previous one', async () => {
    const keystore = loadWith(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'pw-before')).toBe(true);
    const sealed = keystore.sealedPasswordPath(dataDir);

    const realRename = fs.renameSync;
    // The rename goes through the held keys/ handle (/proc/self/fd/… on Linux).
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(to) === path.basename(sealed)) {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    expect(await keystore.sealPassword(dataDir, 'pw-after')).toBe(false);
    fs.renameSync.mockRestore();

    expect(await keystore.unsealPassword(dataDir)).toBe('pw-before');
    expect(stagingLeft()).toEqual([]);
  });

  // keys/ is held as a directory handle across the keychain awaits: one
  // swapped for a link meanwhile never receives the seal through the link.
  posixTest('a keys/ swapped for a link during the seal never gets it outside', async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    const keysDir = path.join(dataDir, 'keys');
    fs.mkdirSync(keysDir, { mode: 0o700 });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-keystore-outside-'));
    try {
      const decrypt = storage.decryptStringAsync.getMockImplementation();
      storage.decryptStringAsync.mockImplementationOnce(async (buffer) => {
        fs.renameSync(keysDir, `${keysDir}.moved`);
        fs.symlinkSync(outside, keysDir);
        return decrypt(buffer);
      });

      expect(await keystore.sealPassword(dataDir, 'pw-swapped')).toBe(false);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(fs.existsSync(path.join(`${keysDir}.moved`, 'keystore-password.sealed'))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // A link at the seal's name is #943's refusal, never a lost password: a
  // re-injection armed by it would write the key again beside the link.
  posixTest('a link at the seal stays a refusal, never a re-inject', async () => {
    const keystore = loadWith(fakeSafeStorage());
    const keysDir = path.join(dataDir, 'keys');
    fs.mkdirSync(keysDir, { mode: 0o700 });
    const outside = path.join(dataDir, 'outside.sealed');
    fs.writeFileSync(outside, 'x', { mode: 0o600 });
    fs.symlinkSync(outside, path.join(keysDir, 'keystore-password.sealed'));

    const err = await keystore.unsealPassword(dataDir).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('UNSAFE_PRIVATE_PATH');
    expect(err).not.toBeInstanceOf(keystore.KeystorePasswordUnavailableError);
  });

  test('a seal that does not read back as the password is never published', async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    storage.decryptStringAsync.mockResolvedValueOnce({
      result: 'something-else',
      shouldReEncrypt: false,
    });

    expect(await keystore.sealPassword(dataDir, 'pw-exact')).toBe(false);
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);
    expect(stagingLeft()).toEqual([]);
    // It read back what was on disk: the staged file, not the ciphertext in memory.
    expect(storage.decryptStringAsync).toHaveBeenCalledTimes(1);
  });

  test('staging files a crash left are removed, the seal is not', async () => {
    const keystore = loadWith(fakeSafeStorage());
    const keysDir = path.join(dataDir, 'keys');
    fs.mkdirSync(keysDir, { mode: 0o700 });
    fs.writeFileSync(path.join(keysDir, 'swarm.key'), '{}');
    expect(await keystore.sealPassword(dataDir, 'pw-kept')).toBe(true);
    for (const name of [
      '.keystore-password.staged',
      '..keystore-password.staged.4242.a1b2c3d4e5f6.tmp',
      '.keystore-password.sealed.4242.a1b2c3d4e5f6.tmp',
    ]) {
      fs.writeFileSync(path.join(keysDir, name), 'partial');
    }

    const keysHandle = require('../private-files').openPrivateDir(keysDir);
    try {
      keystore.removeStaleSealStaging(keysHandle);
    } finally {
      keysHandle.close();
    }
    expect(fs.readdirSync(keysDir).sort()).toEqual(['keystore-password.sealed', 'swarm.key']);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-kept');
  });

  posixTest('the --password-file is private, in the profile, and removed for good', () => {
    const keystore = loadWith(fakeSafeStorage());
    const file = keystore.writePasswordFile('pw-456', dataDir, RUN);
    expect(fs.readFileSync(file.path, 'utf8')).toBe('pw-456');
    // Its own file in the profile's one handoff directory, reused by
    // launches, named for main's run (freedom-core design 0013, "Where the
    // core has no key store").
    expect(path.dirname(file.path)).toBe(path.join(dataDir, 'run', 'ant-handoff'));
    expect(path.basename(file.path)).toMatch(new RegExp(`^password-${RUN}-[0-9a-f]{16}$`));
    expect(modeOf(file.path)).toBe(0o600);
    expect(modeOf(path.join(dataDir, 'run', 'ant-handoff'))).toBe(0o700);
    expect(modeOf(path.join(dataDir, 'run'))).toBe(0o700);

    expect(file.remove()).toBe(true);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(fs.readdirSync(path.join(dataDir, 'run', 'ant-handoff'))).toEqual([]);
    expect(() => file.remove()).not.toThrow();

    // The next launch reuses the directory.
    const next = keystore.writePasswordFile('pw-789', dataDir, RUN);
    expect(path.dirname(next.path)).toBe(path.dirname(file.path));
    next.remove();
  });

  test('a removal that failed is tried again', () => {
    const keystore = loadWith(fakeSafeStorage());
    const file = keystore.writePasswordFile('pw-retry', dataDir, RUN);
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });

    expect(file.remove()).toBe(false);
    expect(fs.existsSync(file.path)).toBe(true);
    unlink.mockRestore();
    expect(file.remove()).toBe(true);
    expect(fs.existsSync(file.path)).toBe(false);
  });

  // Round 1 on #1425: a removal that failed once is kept, and tried again
  // before the next start's password step and each Bee identity write;
  // nothing else of this run would take main's own file.
  test('a removal that failed is kept, and removeFailedHandoffs removes it', () => {
    const keystore = loadWith(fakeSafeStorage());
    const file = keystore.writePasswordFile('pw-stranded', dataDir, RUN);
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    expect(file.remove()).toBe(false);
    unlink.mockRestore();
    expect(fs.existsSync(file.path)).toBe(true);

    expect(keystore.removeFailedHandoffs()).toBe(0);
    expect(fs.existsSync(file.path)).toBe(false);
    // Removed: nothing left to try.
    const later = jest.spyOn(fs, 'unlinkSync');
    expect(keystore.removeFailedHandoffs()).toBe(0);
    expect(later).not.toHaveBeenCalled();
  });

  test('the hand-off is written from bytes that are wiped once written', () => {
    const keystore = loadWith(fakeSafeStorage());
    const from = jest.spyOn(Buffer, 'from');
    const file = keystore.writePasswordFile('pw-wiped-after', dataDir, RUN);
    const made = from.mock.calls
      .map(([value], i) => [value, from.mock.results[i].value])
      .filter(([value]) => value === 'pw-wiped-after');
    from.mockRestore();
    expect(made).toHaveLength(1);
    expect(made[0][1].every((byte) => byte === 0)).toBe(true);
    expect(fs.readFileSync(file.path, 'utf8')).toBe('pw-wiped-after');
    file.remove();
  });

  // A launch killed before it removed its handoff (SIGKILL, a crash, power
  // loss) leaves the plaintext file; the profile's next start removes it,
  // and never one of its own starts' live handoffs. The test waits for the
  // writer's file to appear rather than reading the writer's stdout, which
  // a sandboxed runner's filtering of local sockets may never deliver.
  // 30 s, since a second Node starting on a loaded host can take longer
  // than Jest's 5 s.
  posixTest(
    'a handoff a killed launch left is removed at the next start',
    async () => {
      const { spawn } = require('child_process');
      const modulePath = require.resolve('./ant-keystore-password');
      const writer = spawn(
        process.execPath,
        [
          '-e',
          `const k = require(${JSON.stringify(modulePath)});
         k.writePasswordFile('pw-orphaned', ${JSON.stringify(dataDir)}, ${JSON.stringify(OTHER_RUN)});
         setInterval(() => {}, 1000);`,
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] }
      );
      children.push(writer);
      // The file appears whole: it is written to a dot-name, fsynced and
      // renamed into place.
      const root = loadWith(fakeSafeStorage()).handoffRoot(dataDir);
      const prefix = `password-${OTHER_RUN}-`;
      const orphan = await new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          const names = fs.existsSync(root)
            ? fs.readdirSync(root).filter((name) => name.startsWith(prefix))
            : [];
          if (names.length === 0) return;
          clearInterval(poll);
          resolve(path.join(root, names[0]));
        }, 20);
        // Never what keeps Jest running if the test times out first.
        poll.unref();
        const fail = (err) => {
          clearInterval(poll);
          reject(err);
        };
        writer.on('error', fail);
        writer.on('exit', (code) => fail(new Error(`writer exited early: ${code}`)));
      });
      writer.removeAllListeners('exit');
      const exited = new Promise((resolve) => writer.on('exit', resolve));
      writer.kill('SIGKILL');
      await exited;
      expect(fs.readFileSync(orphan, 'utf8')).toBe('pw-orphaned');

      // The next launch: a fresh module, with a live handoff of its own.
      const keystore = loadWith(fakeSafeStorage());
      const live = keystore.writePasswordFile('pw-live', dataDir, RUN);
      expect(keystore.sweepAbandonedHandoffs(dataDir, RUN)).toBe(1);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.readFileSync(live.path, 'utf8')).toBe('pw-live');

      // Once its own antd has read it, it is no longer live either.
      live.remove();
      expect(keystore.sweepAbandonedHandoffs(dataDir, RUN)).toBe(0);
    },
    30_000
  );

  test("a hand-off names main's run in the intent journal's form, or isn't written", () => {
    const keystore = loadWith(fakeSafeStorage());
    for (const run of [undefined, '', 'short', 'a'.repeat(65), 'run/../x', 'run 0123456', 7]) {
      expect(() => keystore.writePasswordFile('pw', dataDir, run)).toThrow(TypeError);
      expect(() => keystore.sweepAbandonedHandoffs(dataDir, run)).toThrow(TypeError);
    }
    expect(fs.existsSync(path.join(dataDir, 'run', 'ant-handoff'))).toBe(false);
    // The intent journal's run id is one.
    expect(require('../wallet/intent-store').RUN_ID).toMatch(keystore.RUN_FORM);
  });

  // One directory, two writers (freedom-core design 0013): main's sweep, on
  // the no-key-store branch, spares the core's hand-offs of its own run and
  // its own live ones, and takes every other run's, main's or the core's,
  // SEC-3f's unnamed ones, and anything that is no hand-off.
  posixTest("main's sweep spares this run's core hand-offs and takes every other run's", () => {
    const keystore = loadWith(fakeSafeStorage());
    const live = keystore.writePasswordFile('pw-live', dataDir, RUN);
    const dir = path.join(dataDir, 'run', 'ant-handoff');
    const put = (name) => fs.writeFileSync(path.join(dir, name), 'x', { mode: 0o600 });
    const coreOfRun = `bee-${RUN}-${'0a'.repeat(16)}`;
    const swept = [
      `bee-${OTHER_RUN}-${'0b'.repeat(16)}`,
      `password-${OTHER_RUN}-${'0c'.repeat(8)}`,
      `password-${RUN}-${'0d'.repeat(8)}`,
      'password-0123456789abcdef',
      `bee-${RUN}-${'0A'.repeat(16)}`,
      'stray',
    ];
    put(coreOfRun);
    swept.forEach(put);

    expect(keystore.sweepAbandonedHandoffs(dataDir, RUN)).toBe(swept.length);
    expect(fs.readdirSync(dir).sort()).toEqual([coreOfRun, path.basename(live.path)].sort());
    expect(keystore.isCoreHandoffOf(coreOfRun, RUN)).toBe(true);
    expect(keystore.isCoreHandoffOf(coreOfRun, OTHER_RUN)).toBe(false);
    live.remove();
  });
});

// #946's seal, opened for the core to adopt (freedom-core design 0013,
// "#946's seal, read by the core"): the file's text as read, and its
// password, the keychain asked only for a seal of the pinned keystore.
describe('the seal offered for adoption', () => {
  let dataDir;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-adopt-'));
    fs.mkdirSync(path.join(dataDir, 'keys'), { recursive: true, mode: 0o700 });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const offered = (keystore) => {
    const privateFiles = require('../private-files');
    const data = privateFiles.openPrivateDir(dataDir);
    try {
      return keystore.sealForAdoption(data, keystore.pinKeystore(data));
    } finally {
      data.close();
    }
  };

  test('a seal of this keystore: its text and password; the file stays', async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    fs.writeFileSync(path.join(dataDir, 'keys', 'swarm.key'), '{"address":"aa"}');
    expect(await keystore.sealPassword(dataDir, 'pw-adopted')).toBe(true);
    const text = fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8');

    expect(await offered(keystore)).toEqual({ record: text, password: 'pw-adopted' });
    expect(fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8')).toBe(text);
  });

  test("another keystore's seal, no seal, or one that isn't one: nothing, and no keychain call", async () => {
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    expect(await offered(keystore)).toBeNull();
    fs.writeFileSync(path.join(dataDir, 'keys', 'swarm.key'), '{"address":"aa"}');
    const sealed = keystore.sealedPasswordPath(dataDir);
    fs.writeFileSync(sealed, sealRecord('v11aa', '{"address":"bb"}'));
    expect(await offered(keystore)).toBeNull();
    fs.writeFileSync(sealed, sealRecord('v11aa'));
    expect(await offered(keystore)).toBeNull();
    fs.writeFileSync(sealed, '{"version":1}');
    expect(await offered(keystore)).toBeNull();
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
  });

  test('a seal the keychain will not open, or no keyring: nothing', async () => {
    fs.writeFileSync(path.join(dataDir, 'keys', 'swarm.key'), '{"address":"aa"}');
    const keyBytes = fs.readFileSync(path.join(dataDir, 'keys', 'swarm.key'));
    const keystore = loadWith(fakeSafeStorage());
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v11zz', keyBytes));
    expect(await offered(keystore)).toBeNull();
    const keyringless = loadWith(fakeSafeStorage({ available: false }));
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v1170', keyBytes));
    expect(await offered(keyringless)).toBeNull();
  });

  linuxTest('Linux: a fallback-key (v10) seal is never opened for adoption', async () => {
    fs.writeFileSync(path.join(dataDir, 'keys', 'swarm.key'), '{"address":"aa"}');
    const keyBytes = fs.readFileSync(path.join(dataDir, 'keys', 'swarm.key'));
    const storage = fakeSafeStorage();
    const keystore = loadWith(storage);
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v1070', keyBytes));
    expect(await offered(keystore)).toBeNull();
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
  });
});

// The no-key-store branch (freedom-core design 0013, "Where the core has no
// key store"; T12): the core answers a definitive `unavailable` (here no
// executor, as the core says with none), and #946's path stays: main seals
// the password where Electron has a keyring, hands antd its own hand-off,
// and keeps the line where there is none. The core's path is ant-manager's
// and the real core's (ant-manager.test.js, ant-start-core.integration).
describe('Ant config.yaml and the sealed password (K-3)', () => {
  let userDataDir;
  let dataDir;
  let configPath;
  let swarmKeyPath;

  beforeEach(() => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ant-config-'));
    dataDir = path.join(userDataDir, 'ant-data');
    configPath = path.join(dataDir, 'config.yaml');
    swarmKeyPath = path.join(dataDir, 'keys', 'swarm.key');
    fs.mkdirSync(path.join(dataDir, 'keys'), { recursive: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  // The core with no key store this start: every Bee request answers
  // `key_store_unavailable` with a definitive reason.
  const noKeyStore = () => {
    const unavailable = () =>
      Promise.reject(
        Object.assign(new Error('The key store is unavailable'), {
          code: 'key_store_unavailable',
          data: { reason: 'no_executor' },
        })
      );
    return {
      adoptBeePassword: jest.fn(unavailable),
      beeHandoff: jest.fn(unavailable),
      beeHandoffDone: jest.fn(async () => {}),
      onCoreReady: jest.fn(() => () => {}),
    };
  };

  function loadAntManager(safeStorage, core = noKeyStore()) {
    const { mod } = loadMainModule(require.resolve('../ant-manager'), {
      userDataDir,
      electronOverrides: { safeStorage },
      extraMocks: {
        [require.resolve('../core/vault-backend')]: () => ({ vaultBackend: core }),
        [require.resolve('../logger')]: () => ({
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
        }),
        [require.resolve('../settings-store')]: () => ({
          loadSettings: jest.fn(() => ({})),
          saveSettings: jest.fn(() => true),
        }),
        [require.resolve('../networks/network-registry')]: () => ({
          getEndpoints: jest.fn(() => ['https://ethereum.example']),
          getEndpointSources: jest.fn(() => []),
        }),
      },
    });
    return {
      ant: mod,
      keystore: require('./ant-keystore-password'),
    };
  }

  const configText = () => fs.readFileSync(configPath, 'utf8');
  // ensureConfig as these tests read it: the password main's own hand-off
  // holds (then released, as antd's start does), or null with none.
  const configure = async (ant) => {
    const { configPath: written, handoff } = await ant.ensureConfig(dataDir, 1633, 1634);
    let sealedPassword = null;
    if (handoff) {
      sealedPassword = fs.readFileSync(handoff.path, 'utf8');
      handoff.release();
    }
    return { configPath: written, sealedPassword };
  };
  // A real Web3 v3 keystore for a fixed synthetic account (cheap scrypt).
  const { Wallet, encryptKeystoreJson } = require('ethers');
  const account = new Wallet('0x' + '11'.repeat(32));
  const writeRealKeystore = async (password) => {
    const json = await encryptKeystoreJson(
      { address: account.address, privateKey: account.privateKey },
      password,
      { scrypt: { N: 1 << 10 } }
    );
    fs.writeFileSync(swarmKeyPath, json, { mode: 0o600 });
  };
  const opensKeystore = async (password) =>
    (await Wallet.fromEncryptedJson(fs.readFileSync(swarmKeyPath, 'utf8'), password)).address ===
    account.address;

  test('a fresh node keeps its password sealed, out of config.yaml', async () => {
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const { configPath: written, sealedPassword } = await configure(ant);
    expect(written).toBe(configPath);
    expect(sealedPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(configText()).not.toMatch(/^password:/m);
    expect(await keystore.unsealPassword(dataDir)).toBe(sealedPassword);
  });

  test('without a keyring the password stays in the owner-only config.yaml', async () => {
    const { ant, keystore } = loadAntManager(fakeSafeStorage({ available: false }));
    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toBeNull();
    expect(configText()).toMatch(/^password: [0-9a-f]{64}$/m);
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);
  });

  test("an older build's password moves out of config.yaml on first start", async () => {
    await writeRealKeystore('legacy-password');
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\npassword: legacy-password\n');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());

    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toBe('legacy-password');
    expect(configText()).not.toContain('legacy-password');
    expect(await keystore.unsealPassword(dataDir)).toBe('legacy-password');

    // And it stays sealed on later starts.
    expect((await configure(ant)).sealedPassword).toBe('legacy-password');
    expect(configText()).not.toMatch(/^password:/m);
  });

  // Ant reads config.yaml with serde_yaml: the password is the decoded
  // scalar, and that is what must be sealed.
  test.each([
    ['double quotes', 'password: "quoted-password"', 'quoted-password'],
    ['single quotes', "password: 'single-quoted'", 'single-quoted'],
    [
      'a trailing comment',
      'password: public-fixture-password # operator comment',
      'public-fixture-password',
    ],
    [
      'escapes',
      'password: "tab\\tquote\\"back\\\\slash\\u00e9"  # note',
      'tab\tquote"back\\slash\u00e9',
    ],
    ['a doubled single quote', "password: 'it''s'", "it's"],
    ['a # inside the value', 'password: hash#inside', 'hash#inside'],
  ])(
    "an older build's password with %s migrates as Ant decodes it",
    async (_label, line, decoded) => {
      await writeRealKeystore(decoded);
      fs.writeFileSync(configPath, `api-addr: 127.0.0.1:1633\n${line}\n`);
      const { ant, keystore } = loadAntManager(fakeSafeStorage());

      const { sealedPassword } = await configure(ant);
      expect(sealedPassword).toBe(decoded);
      expect(await keystore.unsealPassword(dataDir)).toBe(decoded);
      expect(configText()).not.toMatch(/^password:/m);
    }
  );

  test('without a keyring a quoted password is written back as the same YAML value', async () => {
    fs.writeFileSync(swarmKeyPath, '{}');
    fs.writeFileSync(configPath, 'password: "with space # and hash"\n');
    const { ant } = loadAntManager(fakeSafeStorage({ available: false }));

    await configure(ant);
    const { readConfigPassword } = require('./ant-config-password');
    expect(readConfigPassword(configText())).toEqual({
      kind: 'value',
      value: 'with space # and hash',
    });
  });

  test('a password line it does not decode is left exactly as it is, unsealed', async () => {
    fs.writeFileSync(swarmKeyPath, '{}');
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\npassword: !!str tagged-value\n');
    const storage = fakeSafeStorage();
    const { ant, keystore } = loadAntManager(storage);

    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toBeNull();
    expect(configText()).toMatch(/^password: !!str tagged-value$/m);
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  });

  test('the password line goes only once its seal is verified and published', async () => {
    await writeRealKeystore('still-valid');
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\npassword: still-valid\n');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const sealed = keystore.sealedPasswordPath(dataDir);
    const realRename = fs.renameSync;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(to) === path.basename(sealed)) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return realRename(from, to);
    });

    // This start keeps the password where Ant reads it...
    expect((await configure(ant)).sealedPassword).toBeNull();
    expect(configText()).toMatch(/^password: still-valid$/m);
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);

    // ...and the next one, with the disk back, migrates it.
    rename.mockRestore();
    expect((await configure(ant)).sealedPassword).toBe('still-valid');
    expect(configText()).not.toMatch(/^password:/m);
  });

  // The K-3 round-5 window: the broken-seal fallback checks the keystore as
  // it is after the seal's keychain await, and that it is still the one
  // checked before the config.yaml password is accepted.
  test('a keystore appearing while a broken seal opens is checked, and refused', async () => {
    const storage = fakeSafeStorage();
    const { ant, keystore } = loadAntManager(storage);
    // An unopenable seal bound to no keystore, and no keystore yet.
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v11zz'));
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: stale-config-password\n';
    fs.writeFileSync(configPath, configBefore);
    storage.decryptStringAsync.mockImplementationOnce(async () => {
      await writeRealKeystore('replacement-password');
      throw new Error('Error while decrypting the ciphertext');
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(await opensKeystore('replacement-password')).toBe(true);
  });

  test("a keystore replaced during the fallback's check is refused", async () => {
    await writeRealKeystore('from-config');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v11zz', '{}'));
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: from-config\n';
    fs.writeFileSync(configPath, configBefore);
    const replacement = '{"address":"' + '44'.repeat(20) + '","replaced":"during the check"}';
    // keystoreOpensWith has read swarm.key's bytes and is about to run scrypt
    // on them: the keystore is replaced now.
    const realParse = JSON.parse;
    let swapped = false;
    jest.spyOn(JSON, 'parse').mockImplementation((text, ...rest) => {
      if (!swapped && typeof text === 'string' && text.includes('"Crypto"')) {
        swapped = true;
        fs.writeFileSync(swarmKeyPath, replacement);
      }
      return realParse(text, ...rest);
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    JSON.parse.mockRestore();
    expect(swapped).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(swarmKeyPath, 'utf8')).toBe(replacement);
  });

  // K-3 round 6: ensureConfig pins keys/swarm.key's digest before any await,
  // and a synchronous guard re-reads it immediately before every commit.
  // A keystore appearing during a fresh start's keyring awaits, however
  // they end, gets no config.yaml and no seal.
  test.each([
    [
      'the keyring availability check',
      (storage, appear) =>
        storage.isAsyncEncryptionAvailable.mockImplementationOnce(async () => {
          await appear();
          return false;
        }),
    ],
    [
      'a failed encryption',
      (storage, appear) =>
        storage.encryptStringAsync.mockImplementationOnce(async () => {
          await appear();
          throw new Error('encryption failed');
        }),
    ],
    [
      'a fallback-key (v10) ciphertext',
      (storage, appear) =>
        storage.encryptStringAsync.mockImplementationOnce(async (text) => {
          await appear();
          return Buffer.from(`v10${Buffer.from(text).toString('hex')}`);
        }),
    ],
  ])('a keystore appearing during %s on a fresh start is refused', async (_label, arrange) => {
    const storage = fakeSafeStorage();
    arrange(storage, () => writeRealKeystore('replacement-password'));
    const { ant, keystore } = loadAntManager(storage);

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.readdirSync(path.join(dataDir, 'keys'))).toEqual(['swarm.key']);
    expect(await opensKeystore('replacement-password')).toBe(true);
  });

  // A keystore replaced while a healthy seal is opened, or while a rotated
  // key reseals it, is never handed the old password.
  const sealedStart = async (storage) => {
    await writeRealKeystore('sealed-password');
    const { ant, keystore } = loadAntManager(storage);
    expect(await keystore.sealPassword(dataDir, 'sealed-password')).toBe(true);
    const configBefore = 'api-addr: 127.0.0.1:1633\n';
    fs.writeFileSync(configPath, configBefore);
    const sealBefore = fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8');
    return { ant, keystore, configBefore, sealBefore };
  };

  test('a keystore replaced during an ordinary decrypt is refused', async () => {
    const storage = fakeSafeStorage();
    const { ant, keystore, configBefore, sealBefore } = await sealedStart(storage);
    const decrypt = storage.decryptStringAsync.getMockImplementation();
    storage.decryptStringAsync.mockImplementationOnce(async (buffer) => {
      await writeRealKeystore('replacement-password');
      return decrypt(buffer);
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8')).toBe(sealBefore);
    expect(await opensKeystore('replacement-password')).toBe(true);
  });

  test("a keystore replaced during a rotated key's reseal is refused", async () => {
    const storage = fakeSafeStorage();
    const { ant, keystore, configBefore, sealBefore } = await sealedStart(storage);
    const decrypt = storage.decryptStringAsync.getMockImplementation();
    storage.decryptStringAsync.mockImplementationOnce(async (buffer) => ({
      ...(await decrypt(buffer)),
      shouldReEncrypt: true,
    }));
    const encrypt = storage.encryptStringAsync.getMockImplementation();
    storage.encryptStringAsync.mockImplementationOnce(async (text) => {
      await writeRealKeystore('replacement-password');
      return encrypt(text);
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8')).toBe(sealBefore);
    expect(fs.readdirSync(path.join(dataDir, 'keys')).sort()).toEqual([
      'keystore-password.sealed',
      'swarm.key',
    ]);
  });

  test('a healthy sealed start still runs no scrypt', async () => {
    await writeRealKeystore('sealed-password');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'sealed-password')).toBe(true);
    // The registry the module requires ethers from, after loadAntManager.
    const decrypt = jest.spyOn(require('ethers').Wallet, 'fromEncryptedJson');

    expect((await configure(ant)).sealedPassword).toBe('sealed-password');
    expect(decrypt).not.toHaveBeenCalled();
  });

  // Every commit a start makes is immediately preceded by the guard: a
  // seal or reseal publication, an orphaned seal's removal, the sealed
  // password handed back by unsealPassword, the config.yaml write, and the
  // password handed back for Ant. A commit added without one, or a guard
  // removed, fails this.
  describe('every commit is guarded', () => {
    const COMMITS = new Set(['config.yaml', 'keystore-password.sealed']);
    const run = async (storage, { arrange = async () => {} } = {}) => {
      const { ant, keystore } = loadAntManager(storage);
      await arrange(keystore);
      const events = [];
      keystore._setGuardHookForTests((site) => events.push(`guard:${site}`));
      const realRename = fs.renameSync;
      jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        const name = path.basename(String(to));
        if (COMMITS.has(name)) events.push(`commit:${name}`);
        return realRename(from, to);
      });
      // Removing the published seal (an orphan's, here) is a commit too.
      const realUnlink = fs.unlinkSync;
      jest.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        if (path.basename(String(target)) === 'keystore-password.sealed') {
          events.push('commit:forget');
        }
        return realUnlink(target);
      });
      // So is unsealPassword handing a password back to its caller.
      const realUnseal = keystore.unsealPassword;
      jest.spyOn(keystore, 'unsealPassword').mockImplementation(async (...args) => {
        const password = await realUnseal(...args);
        if (password !== null) events.push('commit:unseal');
        return password;
      });
      try {
        await configure(ant);
        events.push('returned');
      } finally {
        keystore._setGuardHookForTests(null);
        fs.renameSync.mockRestore();
        fs.unlinkSync.mockRestore();
        keystore.unsealPassword.mockRestore();
      }
      return events;
    };
    const GUARD_FOR = {
      'commit:config.yaml': ['guard:config'],
      'commit:keystore-password.sealed': ['guard:seal', 'guard:reseal'],
      'commit:forget': ['guard:forget'],
      'commit:unseal': ['guard:unseal'],
      returned: ['guard:handoff'],
    };
    const expectGuarded = (events, expectedCommits) => {
      events.forEach((event, index) => {
        if (GUARD_FOR[event])
          expect([event, GUARD_FOR[event]]).toEqual([
            event,
            expect.arrayContaining([events[index - 1]]),
          ]);
      });
      expect(events.filter((event) => GUARD_FOR[event])).toEqual(expectedCommits);
    };

    test.each([
      [
        'a fresh start with a keyring',
        {},
        ['commit:keystore-password.sealed', 'commit:config.yaml', 'returned'],
      ],
      [
        'a fresh start without one',
        { storage: { available: false } },
        ['commit:config.yaml', 'returned'],
      ],
      [
        'a migration',
        {
          arrange: async () => {
            await writeRealKeystore('migrated-password');
            fs.writeFileSync(configPath, 'password: migrated-password\n');
          },
        },
        ['commit:keystore-password.sealed', 'commit:config.yaml', 'returned'],
      ],
      [
        'a healthy sealed start',
        {
          arrange: async (keystore) => {
            await writeRealKeystore('sealed-password');
            await keystore.sealPassword(dataDir, 'sealed-password');
          },
        },
        ['commit:unseal', 'commit:config.yaml', 'returned'],
      ],
      [
        "a rotated key's reseal",
        {
          rotate: true,
          arrange: async (keystore) => {
            await writeRealKeystore('sealed-password');
            await keystore.sealPassword(dataDir, 'sealed-password');
          },
        },
        ['commit:keystore-password.sealed', 'commit:unseal', 'commit:config.yaml', 'returned'],
      ],
      [
        'the broken-seal fallback',
        {
          arrange: async (keystore) => {
            await writeRealKeystore('from-config');
            fs.writeFileSync(keystore.sealedPasswordPath(dataDir), sealRecord('v11zz'));
            fs.writeFileSync(configPath, 'password: from-config\n');
          },
        },
        ['commit:config.yaml', 'returned'],
      ],
      [
        'a raw config.yaml password',
        { arrange: async () => fs.writeFileSync(configPath, 'password: !!str raw\n') },
        ['commit:config.yaml', 'returned'],
      ],
      [
        'an orphaned seal',
        {
          arrange: async (keystore) => {
            fs.writeFileSync(swarmKeyPath, '{}');
            await keystore.sealPassword(dataDir, 'orphaned');
            fs.rmSync(swarmKeyPath);
          },
        },
        ['commit:forget', 'commit:keystore-password.sealed', 'commit:config.yaml', 'returned'],
      ],
    ])(
      '%s',
      async (
        _label,
        { storage: storageOptions = {}, rotate = false, arrange },
        expectedCommits
      ) => {
        const storage = fakeSafeStorage(storageOptions);
        if (rotate) {
          const decrypt = storage.decryptStringAsync.getMockImplementation();
          storage.decryptStringAsync.mockImplementation(async (buffer) => ({
            ...(await decrypt(buffer)),
            shouldReEncrypt: storage.decryptStringAsync.mock.calls.length === 2,
          }));
        }
        const events = await run(storage, { arrange });
        expectGuarded(events, expectedCommits);
      }
    );

    // The two guards a removal would most quietly lose: the sequences a
    // start records without them are refused (as removing either guard from
    // the code was checked to fail the scenarios above).
    test.each([
      [
        'guard:forget',
        async (keystore) => {
          fs.writeFileSync(swarmKeyPath, '{}');
          await keystore.sealPassword(dataDir, 'orphaned');
          fs.rmSync(swarmKeyPath);
        },
      ],
      [
        'guard:unseal',
        async (keystore) => {
          await writeRealKeystore('sealed-password');
          await keystore.sealPassword(dataDir, 'sealed-password');
        },
      ],
    ])('a start without %s is refused', async (guard, arrange) => {
      const events = await run(fakeSafeStorage(), { arrange });
      expect(events).toContain(guard);
      const withoutGuard = events.filter((event) => event !== guard);
      expect(() =>
        expectGuarded(
          withoutGuard,
          withoutGuard.filter((e) => GUARD_FOR[e])
        )
      ).toThrow();
    });
  });

  test('a seal that will not open never shadows a password config.yaml still has', async () => {
    await writeRealKeystore('from-config');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const unopenable = sealRecord('v11zz', '{}');
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), unopenable);
    fs.writeFileSync(configPath, 'password: from-config\n');

    expect((await configure(ant)).sealedPassword).toBeNull();
    expect(configText()).toMatch(/^password: from-config$/m);
    // The seal is left as it was, not replaced.
    expect(fs.readFileSync(keystore.sealedPasswordPath(dataDir), 'utf8')).toBe(unopenable);
  });

  posixTest("the no-key-store branch's start sweeps a killed launch's hand-offs", async () => {
    const handoffDir = path.join(userDataDir, 'run', 'ant-handoff');
    fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
    const orphan = path.join(handoffDir, 'password-0123456789abcdef');
    fs.writeFileSync(orphan, 'pw-orphaned', { mode: 0o600 });
    const otherRun = path.join(handoffDir, `password-${OTHER_RUN}-${'0e'.repeat(8)}`);
    fs.writeFileSync(otherRun, 'pw-other-run', { mode: 0o600 });
    // A per-launch directory of an older layout: its file goes; the directory
    // itself only where it can be removed through the handle (Linux).
    fs.mkdirSync(path.join(handoffDir, 'h-killed'), { mode: 0o700 });
    fs.writeFileSync(path.join(handoffDir, 'h-killed', 'password'), 'pw-older', { mode: 0o600 });
    const { ant } = loadAntManager(fakeSafeStorage());
    // The core's hand-off of this run is the core's to end.
    const { RUN_ID } = require('../wallet/intent-store');
    const coreOfRun = path.join(handoffDir, `bee-${RUN_ID}-${'0f'.repeat(16)}`);
    fs.writeFileSync(coreOfRun, 'pw-core', { mode: 0o600 });

    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(otherRun)).toBe(false);
    expect(fs.existsSync(path.join(handoffDir, 'h-killed', 'password'))).toBe(false);
    expect(fs.existsSync(path.join(handoffDir, 'h-killed'))).toBe(process.platform !== 'linux');
    expect(fs.readFileSync(coreOfRun, 'utf8')).toBe('pw-core');
  });

  test('a refused recovery is the node status, and unlocks stop retrying it', () => {
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const lifecycle = ant.createAntLifecycle({ needsKeyReinjection: undefined });
    lifecycle.refuseKeyReinjection(keystore.IDENTITY_MISMATCH_MESSAGE);
    expect(ant.getStatus()).toEqual({ status: 'error', error: keystore.IDENTITY_MISMATCH_MESSAGE });
    expect(lifecycle.needsKeyReinjection()).toBe(false);
  });

  // The K-3 review's crash window, with real Web3 keystores: injection
  // wrote a new swarm.key (new password) and died before persisting that
  // password, so config.yaml still holds the old one. Sealing it would drop
  // the line and clear the re-injection; it is checked against the keystore
  // first, and the start asks for re-injection with everything kept.
  test('an old config.yaml password beside a new keystore is not sealed', async () => {
    await writeRealKeystore('old-config-password');
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\npassword: old-config-password\n');
    // The crash: a new keystore, its password never persisted.
    await writeRealKeystore('new-keystore-password');
    const keystoreBefore = fs.readFileSync(swarmKeyPath, 'utf8');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(configText()).toBe('api-addr: 127.0.0.1:1633\npassword: old-config-password\n');
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);
    expect(fs.readFileSync(swarmKeyPath, 'utf8')).toBe(keystoreBefore);
    expect(await opensKeystore('new-keystore-password')).toBe(true);
  });

  // The K-3 round-3 race vectors: the keystore is checked on every
  // migration, and one that appears or changes after the check fails the
  // start closed, with nothing written.
  test('a keystore that appears while the password is encrypted is checked, and refused', async () => {
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: stale-config-password\n';
    fs.writeFileSync(configPath, configBefore);
    const storage = fakeSafeStorage();
    const encrypt = storage.encryptStringAsync.getMockImplementation();
    storage.encryptStringAsync.mockImplementationOnce(async (text) => {
      // Injection lands a new keystore, with its own password, meanwhile.
      await writeRealKeystore('the-new-keystore-password');
      return encrypt(text);
    });
    const { ant, keystore } = loadAntManager(storage);

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readdirSync(path.join(dataDir, 'keys'))).toEqual(['swarm.key']);
    expect(await opensKeystore('the-new-keystore-password')).toBe(true);
  });

  test('a keystore that changes while the checked seal is written fails closed', async () => {
    await writeRealKeystore('checked-password');
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: checked-password\n';
    fs.writeFileSync(configPath, configBefore);
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    let replacement;
    const realWrite = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((target, data, ...rest) => {
      // The staged seal's first descriptor write: swarm.key is replaced.
      if (typeof target === 'number' && !replacement && String(data).includes('"keystoreSha256"')) {
        replacement = realWrite.bind(fs);
        realWrite(swarmKeyPath, '{"address":"' + '22'.repeat(20) + '","replaced":true}');
      }
      return realWrite(target, data, ...rest);
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    fs.writeFileSync.mockRestore();
    expect(replacement).toBeDefined();
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readdirSync(path.join(dataDir, 'keys'))).toEqual(['swarm.key']);
    expect(fs.readFileSync(swarmKeyPath, 'utf8')).toBe(
      '{"address":"' + '22'.repeat(20) + '","replaced":true}'
    );
  });

  // The K-3 round-4 window: the keystore replaced while the verified seal is
  // published (the second seal write), after the last check before it.
  const replaceOnSealWrite = (nth, replacementBytes) => {
    const realWrite = fs.writeFileSync;
    let seen = 0;
    return jest.spyOn(fs, 'writeFileSync').mockImplementation((target, data, ...rest) => {
      if (typeof target === 'number' && String(data).includes('"keystoreSha256"')) {
        seen += 1;
        if (seen === nth) realWrite(swarmKeyPath, replacementBytes);
      }
      return realWrite(target, data, ...rest);
    });
  };
  const REPLACEMENT = '{"address":"' + '33'.repeat(20) + '","replaced":"while published"}';

  test('a keystore replaced while the verified seal is published takes the seal back', async () => {
    await writeRealKeystore('checked-password');
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: checked-password\n';
    fs.writeFileSync(configPath, configBefore);
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const spy = replaceOnSealWrite(2, REPLACEMENT);

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    spy.mockRestore();
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(swarmKeyPath, 'utf8')).toBe(REPLACEMENT);
    expect(fs.readdirSync(path.join(dataDir, 'keys'))).toEqual(['swarm.key']);
  });

  test('a seal that cannot be taken back still fails closed, and the next start refuses it', async () => {
    await writeRealKeystore('checked-password');
    const configBefore = 'api-addr: 127.0.0.1:1633\npassword: checked-password\n';
    fs.writeFileSync(configPath, configBefore);
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    const spy = replaceOnSealWrite(2, REPLACEMENT);
    const realUnlink = fs.unlinkSync;
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (path.basename(String(target)) === 'keystore-password.sealed') {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      }
      return realUnlink(target);
    });

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    spy.mockRestore();
    unlink.mockRestore();
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
    expect(fs.readFileSync(swarmKeyPath, 'utf8')).toBe(REPLACEMENT);
    // The leftover seal is bound to the checked keystore, not this one.
    await expect(keystore.unsealPassword(dataDir)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(configBefore);
  });

  test('the matching config.yaml password is sealed, and the seal opens the keystore', async () => {
    await writeRealKeystore('matching-password');
    fs.writeFileSync(configPath, 'password: matching-password\n');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());

    expect((await configure(ant)).sealedPassword).toBe('matching-password');
    expect(configText()).not.toMatch(/^password:/m);
    expect(await opensKeystore(await keystore.unsealPassword(dataDir))).toBe(true);
  });

  test('a keystore that is not one keeps its config.yaml password, unsealed', async () => {
    fs.writeFileSync(swarmKeyPath, '{"address":"' + '11'.repeat(20) + '"}');
    fs.writeFileSync(configPath, 'password: some-password\n');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(configText()).toBe('password: some-password\n');
    expect(keystore.hasSealedPassword(dataDir)).toBe(false);
  });

  // Where nothing would be sealed (no keyring, or Linux's fallback key) the
  // check never runs, so a keyring-less host pays no scrypt per start: the
  // stale password is not migrated, and the start goes on as before (had
  // the check run, it would have refused this password).
  test('without a keyring the check never runs: nothing is migrated anyway', async () => {
    await writeRealKeystore('new-keystore-password');
    fs.writeFileSync(configPath, 'password: old-config-password\n');
    const storage =
      process.platform === 'linux'
        ? fakeSafeStorage({ prefix: 'v10' })
        : fakeSafeStorage({ available: false });
    const { ant } = loadAntManager(storage);

    expect((await configure(ant)).sealedPassword).toBeNull();
    expect(configText()).toMatch(/^password: old-config-password$/m);
  });

  // A crash between writing keys/swarm.key and republishing its seal: the
  // seal records the SHA-256 of the keystore it was made for, so a new
  // keystore beside an old seal is a broken pair. The sealed password never
  // reaches Ant, and the start asks for re-injection (identity check first).
  test('a new swarm.key without its seal republished is a broken pair', async () => {
    fs.writeFileSync(swarmKeyPath, '{"address":"aa","old":true}');
    const storage = fakeSafeStorage();
    const { ant, keystore } = loadAntManager(storage);
    expect(await keystore.sealPassword(dataDir, 'pw-for-old-keystore')).toBe(true);
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\n');
    // Injection wrote a new keystore, and the process died before the seal.
    fs.writeFileSync(swarmKeyPath, '{"address":"aa","new":true}');
    storage.decryptStringAsync.mockClear();

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
    expect(configText()).toBe('api-addr: 127.0.0.1:1633\n');
    expect(keystore.hasSealedPassword(dataDir)).toBe(true);
  });

  test('a seal made before any keystore does not open a keystore written later', async () => {
    const { keystore } = loadAntManager(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'pw-before-keystore')).toBe(true);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-before-keystore');

    fs.writeFileSync(swarmKeyPath, '{}');
    await expect(keystore.unsealPassword(dataDir)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    // Sealing again binds it to the keystore now on disk.
    expect(await keystore.sealPassword(dataDir, 'pw-after-keystore')).toBe(true);
    expect(await keystore.unsealPassword(dataDir)).toBe('pw-after-keystore');
  });

  test('a seal whose keystore is gone is replaced with a new password', async () => {
    fs.writeFileSync(swarmKeyPath, '{}');
    const { ant, keystore } = loadAntManager(fakeSafeStorage());
    expect(await keystore.sealPassword(dataDir, 'pw-orphaned')).toBe(true);
    fs.rmSync(swarmKeyPath);

    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(await keystore.unsealPassword(dataDir)).toBe(sealedPassword);
  });

  test('a keystore whose sealed password will not open is never given a new one', async () => {
    fs.writeFileSync(swarmKeyPath, '{}');
    const storage = fakeSafeStorage();
    const { ant, keystore } = loadAntManager(storage);
    expect(await keystore.sealPassword(dataDir, 'original')).toBe(true);
    fs.writeFileSync(configPath, 'api-addr: 127.0.0.1:1633\n');
    storage.decryptStringAsync.mockRejectedValue(
      new Error('Error while decrypting the ciphertext')
    );

    await expect(configure(ant)).rejects.toThrow(keystore.REINJECT_MESSAGE);
    expect(configText()).toBe('api-addr: 127.0.0.1:1633\n');
    expect(keystore.hasSealedPassword(dataDir)).toBe(true);
  });

  test('without a keystore, a sealed password that will not open is replaced', async () => {
    const storage = fakeSafeStorage();
    const { ant, keystore } = loadAntManager(storage);
    fs.writeFileSync(keystore.sealedPasswordPath(dataDir), 'bm90LXNlYWxlZA==');

    const { sealedPassword } = await configure(ant);
    expect(sealedPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(await keystore.unsealPassword(dataDir)).toBe(sealedPassword);
  });

  // On integration the core writes keys/swarm.key and config.yaml together
  // (freedom-cored nodes.rs, nodes.write_identity), and on the no-key-store
  // branch main seals the password at the next start (SEC-3f).
  describe('the core writes the keystore, main seals its password', () => {
    const sealPath = () => path.join(dataDir, 'keys', 'keystore-password.sealed');
    // config.yaml as the core writes it for Bee: injection.js's template,
    // with the password plain.
    const coreConfig = (password) =>
      [
        '# Bee Configuration (generated by identity injection)',
        'api-addr: 127.0.0.1:1633',
        'p2p-addr: :1634',
        'swap-enable: false',
        'mainnet: true',
        'full-node: false',
        'skip-postage-snapshot: true',
        'resolver-options: https://ethereum-rpc.publicnode.com',
        'storage-incentives-enable: false',
        `data-dir: ${dataDir}`,
        `password: ${password}`,
        '',
      ].join('\n');

    test('the password the core wrote is sealed at the next start, and its line removed', async () => {
      const password = 'c0'.repeat(32);
      await writeRealKeystore(password);
      fs.writeFileSync(configPath, coreConfig(password), { mode: 0o600 });
      const { ant, keystore } = loadAntManager(fakeSafeStorage());

      const { sealedPassword } = await configure(ant);
      expect(sealedPassword).toBe(password);
      expect(configText()).not.toMatch(/^password:/m);
      expect(await keystore.unsealPassword(dataDir)).toBe(password);
      expect(await opensKeystore(password)).toBe(true);
    });

    // Why the core's identity write removes the old seal in its journal
    // (cored 0.38.0; main's forgetPreviousSeal did before PRF-7k): left
    // beside the new keystore, it is a broken pair, so the start uses the
    // checked config.yaml password but never migrates it.
    test("a seal of the previous keystore left beside the core's write blocks the migration", async () => {
      const storage = fakeSafeStorage();
      fs.writeFileSync(swarmKeyPath, '{"address":"aa","previous":true}');
      const { ant, keystore } = loadAntManager(storage);
      expect(await keystore.sealPassword(dataDir, 'previous-password')).toBe(true);
      const password = 'c1'.repeat(32);
      await writeRealKeystore(password);
      fs.writeFileSync(configPath, coreConfig(password), { mode: 0o600 });

      const { sealedPassword } = await configure(ant);
      expect(sealedPassword).toBeNull();
      expect(configText()).toMatch(new RegExp(`^password: ${password}$`, 'm'));
      expect(keystore.hasSealedPassword(dataDir)).toBe(true);
    });

    // The upgrade hazard (SEC-2 audit, #946). Where there is a keyring, a
    // profile from a main release with #946 has the password only in
    // keys/keystore-password.sealed and no password: line. Integration's
    // ensureConfig before this merge refused that ("A keystore exists ...
    // refusing to generate a new password"), and Ant would not start.
    test("a main release's sealed profile still starts Ant on integration", async () => {
      const password = 'ab'.repeat(32);
      await writeRealKeystore(password);
      const storage = fakeSafeStorage();
      // The seal as main's sealPassword publishes it: the keychain's
      // ciphertext, bound to this swarm.key's SHA-256.
      fs.writeFileSync(
        sealPath(),
        sealRecord(await storage.encryptStringAsync(password), fs.readFileSync(swarmKeyPath)),
        { mode: 0o600 }
      );
      // config.yaml as main's createBeeConfig(dataDir, null, ...) wrote it.
      fs.writeFileSync(configPath, coreConfig(password).replace(/^password: .*\n/m, ''), {
        mode: 0o600,
      });
      const seal = fs.readFileSync(sealPath());
      storage.encryptStringAsync.mockClear();
      const { ant, keystore } = loadAntManager(storage);

      // What startAnt hands antd: main's own --password-file, holding
      // exactly it.
      const { sealedPassword } = await configure(ant);
      expect(sealedPassword).toBe(password);
      expect(await opensKeystore(sealedPassword)).toBe(true);
      expect(configText()).not.toMatch(/^password:/m);
      // Opened as it is, not sealed again.
      expect(fs.readFileSync(sealPath())).toEqual(seal);
      expect(storage.encryptStringAsync).not.toHaveBeenCalled();
      expect(keystore.hasSealedPassword(dataDir)).toBe(true);
    });
  });
});

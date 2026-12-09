/**
 * Identity Vault
 *
 * Securely stores and manages the user's mnemonic and optional BIP-39 passphrase.
 * - Encrypts them with user password (AES-GCM via PBKDF2)
 * - Stores encrypted vault in app data directory
 * - Provides lock/unlock interface
 */

const { encrypt, decrypt } = require('@metamask/browser-passworder');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  isValidMnemonic,
  createMnemonic,
  deriveUserWallet,
  deriveWalletAtPath,
  readSeedSecret,
} = require('./derivation');
const { VAULT_LOCKED_MESSAGE } = require('../wallet/vault-errors');

// Vault state: { mnemonic, passphrase } while unlocked
let unlockedSecret = null;
let autoLockTimer = null;

// A vault holding a passphrase gets its own version, so a build that doesn't
// understand passphrases refuses it instead of opening a different, empty wallet
// from the words alone. Every other vault stays readable by those builds.
const VAULT_VERSION = 1;
const VAULT_VERSION_WITH_PASSPHRASE = 2;

// Called on every lock (explicit or the inactivity auto-lock), so whatever
// holds keys derived from the mnemonic drops them at the same moment.
const lockListeners = new Set();

// Moves on with every lock. An unlock whose decryption was still running
// when the vault was locked (or deleted, which locks it) must not publish
// its mnemonic afterwards (K-1).
let lockGeneration = 0;

// Default auto-lock timeout (15 minutes)
const DEFAULT_AUTO_LOCK_MS = 15 * 60 * 1000;

/**
 * Get the vault file path
 * @param {string} dataDir - App data directory
 * @returns {string} Path to vault file
 */
function getVaultPath(dataDir) {
  return path.join(dataDir, 'identity-vault.json');
}

// Owner read/write only. The vault is encrypted, but a world-readable copy
// lets any local account run an offline password search against it (K-2).
const VAULT_FILE_MODE = 0o600;

const POSIX = process.platform !== 'win32';
// Never follow a link planted at the vault's name (POSIX).
const READ_FLAGS = fs.constants.O_RDONLY | (POSIX ? fs.constants.O_NOFOLLOW : 0);

// Test seam: called at each step of a vault write ('file-synced' once the
// temp file is fsynced, 'renamed', 'dir-synced'), so the crash tests can
// stop the process at an exact point.
let writeObserver = null;

function digestOf(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Read the vault through one descriptor: narrow it to VAULT_FILE_MODE first
 * (vaults written before K-2 got the umask's mode, usually 0644; a file that
 * does not parse is narrowed too), then read it from the same descriptor, so
 * a name swapped meanwhile is never the one read.
 * @returns {{ bytes: Buffer, digest: string }}
 */
function readVaultBytes(vaultPath) {
  let fd;
  try {
    fd = fs.openSync(vaultPath, READ_FLAGS);
  } catch (err) {
    throw symlinkedVaultError(vaultPath, err) || err;
  }
  try {
    if (POSIX) {
      try {
        if ((fs.fstatSync(fd).mode & 0o777) !== VAULT_FILE_MODE) fs.fchmodSync(fd, VAULT_FILE_MODE);
      } catch (err) {
        console.warn('[Vault] Could not restrict the vault file mode:', err.message);
      }
    }
    const bytes = fs.readFileSync(fd);
    return { bytes, digest: digestOf(bytes) };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * O_NOFOLLOW refuses a symbolic link at the vault's name with a bare ELOOP
 * (EMLINK on some BSDs). Say what is actually wrong instead.
 * @returns {Error|null}
 */
function symlinkedVaultError(vaultPath, err) {
  if (!POSIX || (err.code !== 'ELOOP' && err.code !== 'EMLINK')) return null;
  try {
    if (!fs.lstatSync(vaultPath).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const error = new Error(
    `The vault file ${vaultPath} is a symbolic link. Freedom only opens the vault ` +
      'as a regular file: replace the link with the file it points to.',
    { cause: err }
  );
  error.code = err.code;
  return error;
}

/**
 * The digest of the vault file as it is now, or null when there is none.
 * A write refuses to replace a file that is not the one it started from.
 */
function liveVaultDigest(vaultPath) {
  try {
    return readVaultBytes(vaultPath).digest;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Read and parse the vault file (see readVaultBytes).
 * @param {string} dataDir
 * @returns {{version: number, encrypted: string, createdAt?: string}}
 */
function readVaultData(dataDir) {
  return readVaultFile(dataDir).vaultData;
}

function readVaultFile(dataDir) {
  const { bytes, digest } = readVaultBytes(getVaultPath(dataDir));
  return { vaultData: JSON.parse(bytes.toString('utf-8')), digest };
}

// Vault mutations (create, import, password change, delete) run one at a
// time per data directory: a password change that had read the old vault
// must not land on top of a vault deleted and recreated meanwhile, and two
// creates must not both hand out a recovery phrase (K-2).
const mutationChains = new Map();

// Temp files writeVaultFile creates next to the vault (see tempPath there).
const VAULT_TEMP_RE = /^identity-vault\.json\.\d+\.[0-9a-f]{12}\.tmp$/;

/**
 * Remove temp files a write left behind when its process died between
 * creating the temp file and the rename (a hard crash skips the catch that
 * would remove it). Each is a full encrypted copy of a recovery phrase, so
 * one surviving a deleteVault would keep the deleted phrase on disk.
 *
 * Runs at the start of every vault mutation: mutations are serialized per
 * data directory (withVaultMutation) and a profile's data directory belongs
 * to a single running instance, so no live write owns a temp file then.
 */
function sweepVaultTempFiles(dataDir) {
  let names;
  try {
    names = fs.readdirSync(dataDir);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const name of names) {
    if (VAULT_TEMP_RE.test(name)) fs.rmSync(path.join(dataDir, name), { force: true });
  }
}

function withVaultMutation(dataDir, fn) {
  const key = path.resolve(dataDir);
  const run = (mutationChains.get(key) || Promise.resolve()).then(() => {
    sweepVaultTempFiles(dataDir);
    return fn();
  });
  const tail = run.catch(() => {});
  mutationChains.set(key, tail);
  tail.then(() => {
    if (mutationChains.get(key) === tail) mutationChains.delete(key);
  });
  return run;
}

/**
 * Decrypt the vault with `password`, without touching the lock state.
 * Every caller gets the whole seed, so nothing that re-saves or checks a
 * vault can drop the passphrase by reading the words alone.
 * @returns {Promise<{mnemonic: string, passphrase: string}>}
 */
async function decryptVaultSecret(vaultData, password) {
  const { version } = vaultData;
  if (version !== VAULT_VERSION && version !== VAULT_VERSION_WITH_PASSPHRASE) {
    throw new Error(`Unsupported vault version: ${version}`);
  }
  let decrypted;
  try {
    decrypted = await decrypt(password, vaultData.encrypted);
  } catch (err) {
    if (err.message.includes('Incorrect password')) {
      throw new Error('Incorrect password', { cause: err });
    }
    throw err;
  }
  const passphrase = decrypted?.passphrase ?? '';
  // The version says whether a passphrase is there. A vault whose contents
  // disagree with it is refused rather than opened as a different wallet.
  const hasPassphrase = typeof passphrase === 'string' && passphrase !== '';
  if (hasPassphrase !== (version === VAULT_VERSION_WITH_PASSPHRASE)) {
    throw new Error(`Vault version ${version} does not match its contents`);
  }
  return { mnemonic: decrypted?.mnemonic, passphrase };
}

// On Windows, renaming over a file another process holds open (antivirus,
// the search indexer) fails for a moment with EPERM/EACCES/EBUSY, where the
// in-place write this replaced never did; graceful-fs retries the same codes.
// On POSIX these codes are permanent, so they are rethrown at once.
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400, 800];

/**
 * Rename the temp file over the vault, but only while the vault is still the
 * one the operation started from (checked again before every attempt).
 */
async function renameOverVault(tempPath, vaultPath, expectedDigest) {
  for (let attempt = 0; ; attempt += 1) {
    if (liveVaultDigest(vaultPath) !== expectedDigest) {
      throw new Error('The vault changed while it was being saved; nothing was replaced');
    }
    try {
      fs.renameSync(tempPath, vaultPath);
      return;
    } catch (err) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (POSIX || !RENAME_RETRY_CODES.has(err.code) || delay === undefined) throw err;
      writeObserver?.('rename-retry', err.code);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function fsyncDirectory(dir) {
  // Makes the rename itself durable. Directories cannot be opened for fsync
  // on Windows, where the rename is already durable enough for this.
  if (!POSIX) return;
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    console.warn('[Vault] Could not fsync the vault directory:', err.message);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Replace the vault file atomically: write a private temp file next to it,
 * fsync it, check that it decrypts back to `secret` (words and passphrase)
 * with `password`, and
 * only then rename it over the vault. A crash, a full disk or a bad write
 * leaves the previous vault (and its password) in place.
 *
 * `expectedDigest` is the live vault the operation started from (null: no
 * vault). If the file there is no longer that one, nothing is replaced.
 */
async function writeVaultFile(vaultPath, vaultData, password, secret, expectedDigest) {
  const tempPath = `${vaultPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tempPath, 'wx', VAULT_FILE_MODE);
    try {
      fs.writeFileSync(fd, JSON.stringify(vaultData, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    writeObserver?.('file-synced', tempPath);

    const written = JSON.parse(fs.readFileSync(tempPath, 'utf-8'));
    const readBack = await decryptVaultSecret(written, password);
    if (readBack.mnemonic !== secret.mnemonic || readBack.passphrase !== secret.passphrase) {
      throw new Error('The new vault did not decrypt to the same recovery phrase');
    }

    await renameOverVault(tempPath, vaultPath, expectedDigest);
    writeObserver?.('renamed', vaultPath);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
  fsyncDirectory(path.dirname(vaultPath));
  writeObserver?.('dir-synced', vaultPath);
}

/**
 * Check if a vault exists
 * @param {string} dataDir - App data directory
 * @returns {boolean}
 */
function vaultExists(dataDir) {
  return fs.existsSync(getVaultPath(dataDir));
}

/**
 * Create a new vault with a generated mnemonic
 * @param {string} dataDir - App data directory
 * @param {string} password - User's password
 * @param {number} strength - Mnemonic strength (128=12 words, 256=24 words)
 * @returns {Promise<string>} The generated mnemonic (for backup display)
 */
function createVault(dataDir, password, strength = 256) {
  return withVaultMutation(dataDir, async () => {
    if (vaultExists(dataDir)) {
      throw new Error('Vault already exists. Use importVault to replace.');
    }

    const mnemonic = createMnemonic(strength);
    await saveVault(dataDir, password, { mnemonic }, null);

    return mnemonic;
  });
}

/**
 * Import an existing mnemonic into a new vault
 * @param {string} dataDir - App data directory
 * @param {string} password - User's password
 * @param {string} mnemonic - The mnemonic to import
 * @param {boolean} overwrite - Whether to overwrite existing vault
 * @param {string} passphrase - BIP-39 passphrase, as typed ('' for none)
 */
function importVault(dataDir, password, mnemonic, overwrite = false, passphrase = '') {
  return withVaultMutation(dataDir, async () => {
    // Refuses invalid words and a passphrase no derivation can use (not text,
    // or not well-formed Unicode), before anything is written.
    readSeedSecret({ mnemonic, passphrase });

    if (vaultExists(dataDir) && !overwrite) {
      throw new Error('Vault already exists. Set overwrite=true to replace.');
    }

    await saveVault(
      dataDir,
      password,
      { mnemonic, passphrase },
      liveVaultDigest(getVaultPath(dataDir))
    );
  });
}

/**
 * Save the seed to the vault file. A vault with no passphrase is written
 * exactly as it was before passphrases existed.
 * @private
 * @param {string} dataDir
 * @param {string} password
 * @param {{mnemonic: string, passphrase?: string}} seed
 * @param {string|null} expectedDigest
 */
async function saveVault(dataDir, password, seed, expectedDigest) {
  const secret = readSeedSecret(seed);
  if (!password || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // Encrypt the seed
  const { mnemonic, passphrase } = secret;
  const encrypted = await encrypt(password, passphrase ? { mnemonic, passphrase } : { mnemonic });

  // Save to file
  const vaultPath = getVaultPath(dataDir);
  const vaultData = {
    version: passphrase ? VAULT_VERSION_WITH_PASSPHRASE : VAULT_VERSION,
    encrypted,
    createdAt: new Date().toISOString(),
  };

  await writeVaultFile(vaultPath, vaultData, password, secret, expectedDigest);
}

/**
 * Unlock the vault and load the seed into memory
 * @param {string} dataDir - App data directory
 * @param {string} password - User's password
 * @param {number} autoLockMs - Auto-lock timeout (0 to disable)
 * @returns {Promise<void>}
 */
async function unlockVault(dataDir, password, autoLockMs = DEFAULT_AUTO_LOCK_MS) {
  if (!vaultExists(dataDir)) {
    throw new Error('No vault found. Create one first.');
  }
  const generation = lockGeneration;

  const { mnemonic, passphrase } = await decryptVaultSecret(readVaultData(dataDir), password);
  // The vault was locked (or deleted, which locks it) while the decryption
  // ran: that lock wins, so the seed is never published after it (K-1).
  if (generation !== lockGeneration) {
    throw new Error('The vault was locked while it was being unlocked');
  }

  // Validate decrypted mnemonic
  if (!isValidMnemonic(mnemonic)) {
    throw new Error('Decrypted data is not a valid mnemonic');
  }
  unlockedSecret = Object.freeze({ mnemonic, passphrase });

  // Set up auto-lock timer
  if (autoLockMs > 0) {
    resetAutoLockTimer(autoLockMs);
  }
}

/**
 * Lock the vault (clear the seed from memory) and tell every lock listener.
 */
function lockVault() {
  lockGeneration += 1;
  unlockedSecret = null;
  if (autoLockTimer) {
    clearTimeout(autoLockTimer);
    autoLockTimer = null;
  }
  for (const listener of lockListeners) {
    try {
      listener();
    } catch (err) {
      console.error('[Vault] Lock listener failed:', err.message);
    }
  }
}

/**
 * Run `listener` whenever the vault locks, including the auto-lock.
 * @param {() => void} listener
 * @returns {() => void} removes the listener
 */
function onLock(listener) {
  lockListeners.add(listener);
  return () => lockListeners.delete(listener);
}

/**
 * Check if vault is unlocked
 * @returns {boolean}
 */
function isUnlocked() {
  return unlockedSecret !== null;
}

/**
 * The unlocked seed, for deriving keys. There's deliberately no getter for the
 * words alone: deriving from them would silently give a different wallet when
 * the seed has a passphrase.
 * @returns {{mnemonic: string, passphrase: string}|null} Null if locked
 */
function getSeedSecret() {
  return unlockedSecret;
}

/**
 * Reset the auto-lock timer (called on activity)
 * @param {number} autoLockMs - Timeout in milliseconds
 */
function resetAutoLockTimer(autoLockMs = DEFAULT_AUTO_LOCK_MS) {
  if (autoLockTimer) {
    clearTimeout(autoLockTimer);
  }

  if (autoLockMs > 0 && unlockedSecret) {
    autoLockTimer = setTimeout(() => {
      console.log('[Vault] Auto-locking due to inactivity');
      lockVault();
    }, autoLockMs);
    // Don't keep the event loop alive solely for this timer. Production
    // Electron stays running via windows / IPC handles, so the timer still
    // fires normally; in Jest, the worker can exit cleanly once tests finish
    // without waiting for a pending auto-lock to elapse.
    autoLockTimer.unref();
  }
}

/**
 * Change the vault password
 * @param {string} dataDir - App data directory
 * @param {string} currentPassword - Current password
 * @param {string} newPassword - New password
 */
function changePassword(dataDir, currentPassword, newPassword) {
  return withVaultMutation(dataDir, async () => {
    if (!vaultExists(dataDir)) {
      throw new Error('No vault found');
    }
    // Verify the current password by decrypting, without unlocking: a locked
    // vault stays locked, and an unlocked one keeps its auto-lock timer.
    const { vaultData, digest } = readVaultFile(dataDir);
    const secret = await decryptVaultSecret(vaultData, currentPassword);
    if (!isValidMnemonic(secret.mnemonic)) {
      throw new Error('Decrypted data is not a valid mnemonic');
    }

    // Re-encrypt the whole seed (words and passphrase) with the new password.
    // saveVault replaces the file only once the new copy decrypts to the same
    // seed with it, and only if the vault is still the one read above, so a
    // failure keeps the old vault and the old password.
    await saveVault(dataDir, newPassword, secret, digest);
  });
}

/**
 * Delete the vault (dangerous - requires confirmation)
 * @param {string} dataDir - App data directory
 * @param {string} password - Password to confirm
 */
function deleteVault(dataDir, password) {
  return withVaultMutation(dataDir, async () => {
    if (!vaultExists(dataDir)) {
      throw new Error('No vault found. Create one first.');
    }
    // Verify the password against the vault as read here, and remember which
    // file that was: the check takes hundreds of milliseconds of PBKDF2.
    const { vaultData, digest } = readVaultFile(dataDir);
    const { mnemonic } = await decryptVaultSecret(vaultData, password);
    if (!isValidMnemonic(mnemonic)) {
      throw new Error('Decrypted data is not a valid mnemonic');
    }

    // Like every replace (renameOverVault), only remove the file whose
    // password was just checked: a vault put there from outside meanwhile
    // was never verified and is left alone.
    const vaultPath = getVaultPath(dataDir);
    const live = liveVaultDigest(vaultPath);
    if (live !== null && live !== digest) {
      throw new Error('The vault changed while it was being deleted; nothing was removed');
    }
    lockVault();
    if (live !== null) {
      fs.rmSync(vaultPath, { force: true });
    }
    // withVaultMutation swept leftover temp copies before the password check;
    // nothing can have written one since, but sweep again so the phrase is
    // gone from the directory however this ran.
    sweepVaultTempFiles(dataDir);
  });
}

/**
 * Verify a password against the vault without mutating state.
 * Used for gating sensitive exports (private key, mnemonic).
 * @param {string} dataDir - App data directory
 * @param {string} password - Password to verify
 * @throws {Error} If password is incorrect or vault doesn't exist
 */
async function verifyPassword(dataDir, password) {
  if (!vaultExists(dataDir)) {
    throw new Error('No vault found');
  }
  await decryptVaultSecret(readVaultData(dataDir), password);
}

/**
 * Export what's needed to restore this wallet (for backup). The words alone
 * would restore a different wallet when the seed has a passphrase.
 * Vault must be unlocked
 * @returns {{mnemonic: string, passphrase: string}}
 */
function exportRecoveryPhrase() {
  if (!unlockedSecret) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }
  return { ...unlockedSecret };
}

/**
 * Export private key for a specific wallet account
 * Vault must be unlocked
 * @param {number} accountIndex - Account index (0, 1, 2, ...)
 * @param {string} [path] - The account's stored derivation path, when it has one
 * @returns {string} The private key (0x-prefixed hex)
 */
function exportPrivateKey(accountIndex = 0, path) {
  if (!unlockedSecret) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }
  const wallet = path
    ? deriveWalletAtPath(unlockedSecret, path)
    : deriveUserWallet(unlockedSecret, accountIndex);
  return wallet.privateKey;
}

module.exports = {
  _setVaultWriteObserver: (observer) => {
    writeObserver = observer;
  },
  getVaultPath,
  vaultExists,
  createVault,
  importVault,
  unlockVault,
  lockVault,
  onLock,
  isUnlocked,
  getSeedSecret,
  resetAutoLockTimer,
  changePassword,
  deleteVault,
  exportRecoveryPhrase,
  exportPrivateKey,
  verifyPassword,
};

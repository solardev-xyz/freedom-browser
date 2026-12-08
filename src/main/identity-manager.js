/**
 * Identity Manager
 *
 * Orchestrates the unified identity system:
 * - Manages vault state (locked/unlocked)
 * - Derives keys from mnemonic when unlocked
 * - Injects keys into node data directories
 * - Provides IPC handlers for renderer communication
 */

const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const IPC = require('../shared/ipc-channels');
const fsOffload = require('./fs-offload');
const {
  getAntDataDir,
  getIdentityDataDir,
  getIpfsDataDir,
  getRadicleDataDir,
  prepareRadicleDataDir,
} = require('./profile-paths');
const { getActiveProfile } = require('./profile-resolver');
const keystorePassword = require('./swarm/ant-keystore-password');
const { withPrivateDir } = require('./private-files');
const { VAULT_LOCKED_MESSAGE } = require('./wallet/vault-errors');
const { verifiedDeployedMark, verifiedDeployments } = require('./wallet/safe/deployed-mark');
const {
  REMOTE_ERROR_CODES,
  createRemoteError,
  createAccountUncheckedError,
} = require('./wallet/remote/errors');
const {
  currentVaultEpoch,
  advanceVaultEpoch,
  assertVaultEpoch,
} = require('./identity/vault-epoch');
const { withPasswordAttempt } = require('./identity/password-attempts');

// Identity module - loaded lazily
let identityModule = null;

// Optional Bee node lifecycle hooks, wired by the main process (see index.js).
// Bee holds an exclusive LevelDB lock on statestore while running, so it must be
// stopped before its stale state is wiped during (re)injection — otherwise the
// wipe fails with EPERM on Windows (issue #90). `stop` resolves to whether Bee
// was running; `start` brings it back up with the freshly injected identity.
let beeLifecycle = { stop: null, start: null };

/**
 * Register Bee node lifecycle hooks used around identity (re)injection.
 * `needsKeyReinjection` answers whether the node's last start could not open
 * its keystore (K-3); the next unlock then re-injects the key.
 * `refuseKeyReinjection(message)` reports that it would not: the keystore
 * holds another identity. `onKeyReinjectionNeeded(listener)` subscribes to
 * a start that stops for re-injection, so an already unlocked vault
 * recovers at once rather than on its next unlock.
 * `restartingUntil(promise)` tells the node manager that a recovery will
 * start the node once `promise` settles, so page calls wait for it (#988);
 * `abandonRestart()` that a node `stop` stopped will not be started again.
 * @param {{stop?: () => Promise<boolean>, start?: () => Promise<void>,
 *   needsKeyReinjection?: () => boolean,
 *   refuseKeyReinjection?: (message: string) => void,
 *   onKeyReinjectionNeeded?: (listener: () => void) => void,
 *   restartingUntil?: (promise: Promise<unknown>) => void,
 *   abandonRestart?: () => void}} hooks
 */
function setBeeLifecycle(hooks = {}) {
  if (typeof hooks.onKeyReinjectionNeeded === 'function') {
    hooks.onKeyReinjectionNeeded(recoverBeeKeystoreIfUnlocked);
  }
  beeLifecycle = {
    stop: typeof hooks.stop === 'function' ? hooks.stop : null,
    start: typeof hooks.start === 'function' ? hooks.start : null,
    needsKeyReinjection:
      typeof hooks.needsKeyReinjection === 'function' ? hooks.needsKeyReinjection : null,
    refuseKeyReinjection:
      typeof hooks.refuseKeyReinjection === 'function' ? hooks.refuseKeyReinjection : null,
    restartingUntil:
      typeof hooks.restartingUntil === 'function' ? hooks.restartingUntil : null,
    abandonRestart: typeof hooks.abandonRestart === 'function' ? hooks.abandonRestart : null,
  };
}

// Optional Radicle node lifecycle hook, wired by the main process (see
// index.js). The embedded node writes node/, cobs/ and storage/ while it
// runs, so a re-key must stop it, with proof that it stopped, before wiping
// them (R-8). `withStopped(work)` runs `work` as one operation of the node's
// lifecycle queue (radicle-manager withRadicleStopped): it stops the node
// (throwing, without running `work`, when the stop is not proven), awaits
// `work`, and restarts a node that was running. Starts, alias changes and
// other re-keys queue behind it.
let radicleLifecycle = { withStopped: null };

/**
 * Register the Radicle node lifecycle hook used around identity (re)injection.
 * @param {{withStopped?: <T>(work: () => Promise<T>) => Promise<T>}} hooks
 */
function setRadicleLifecycle(hooks = {}) {
  radicleLifecycle = {
    withStopped: typeof hooks.withStopped === 'function' ? hooks.withStopped : null,
  };
}

// Cached derived keys. Valid only while the vault is unlocked: every lock
// path clears them (an explicit lock, the vault's inactivity auto-lock, a
// vault delete), and every reader goes through getDerivedKeys(), which also
// checks the vault's own lock state. Before this, the auto-lock cleared only
// the vault's mnemonic, and signers that read this cache (bee-wallet feed and
// SOC signing, identity injection) kept working while the status said
// "locked" (K-1).
let derivedKeys = null;

// Set once at app quit: no unlock, signing or injection after that (K-1).
let vaultAuthorityClosed = false;

// Zero the derived keys that are mutable byte arrays (the Ed25519 Radicle
// and IPFS keys) before dropping them, so a reference something else still
// holds no longer opens anything. The mnemonic and the secp256k1 keys are
// JavaScript strings, which cannot be wiped in place; dropping them is all
// that can be done there.
function wipeDerivedKeys(keys) {
  if (!keys) return;
  for (const key of Object.values(keys)) {
    if (key?.privateKey instanceof Uint8Array) key.privateKey.fill(0);
  }
}

function clearDerivedKeys() {
  const keys = derivedKeys;
  derivedKeys = null;
  wipeDerivedKeys(keys);
}

// Every lock, vault delete or replacement, and app quit: move the vault
// epoch on and drop every derived key, synchronously, before anything can
// await. Work that read a key in an earlier epoch then refuses to use it
// (identity/vault-epoch.js).
function revokeVaultAuthority() {
  advanceVaultEpoch();
  clearDerivedKeys();
}

/**
 * The derived keys for work that started in `epoch`, or the vault-locked
 * error if the vault was locked (or deleted, or the app began quitting)
 * since. Call it right before a key is used or written, after every await.
 * @param {number} epoch
 * @returns {Object}
 */
function keysForEpoch(epoch) {
  if (vaultAuthorityClosed) throw new Error(VAULT_LOCKED_MESSAGE);
  assertVaultEpoch(epoch);
  return requireDerivedKeys();
}

// Publish keys derived for an unlock/create/import only if no lock, delete
// or quit happened while it ran.
function publishDerivedKeys(identity, secret, epoch) {
  if (vaultAuthorityClosed || epoch !== currentVaultEpoch()) {
    // The vault module may have published the seed just before: take
    // it back, or the vault would read as unlocked without keys.
    identity.lockVault();
    throw new Error('The vault was locked while it was being opened');
  }
  // Derive first, so a failed derivation leaves the current set in place;
  // then zero the set being replaced (a re-unlock while unlocked, by
  // password or Touch ID), so its byte arrays don't outlive it.
  const next = identity.deriveAllKeys(secret);
  const previous = derivedKeys;
  derivedKeys = next;
  if (previous && previous !== next) wipeDerivedKeys(previous);
}

/**
 * At app quit: revoke the vault's authority and refuse any new unlock,
 * signing or injection for the rest of the process. Running nodes keep the
 * identities they already have.
 */
function closeVaultAuthority() {
  vaultAuthorityClosed = true;
  revokeVaultAuthority();
  try {
    loadIdentityModule().lockVault();
  } catch (err) {
    console.warn('[IdentityManager] Could not lock the vault at quit:', err.message);
  }
}

// Track which nodes have been injected
let injectedNodes = {
  bee: false,
  ipfs: false,
  radicle: false,
};

// Vault metadata file
const VAULT_META_FILE = 'vault-meta.json';
const LEGACY_NON_CATALOG_BEE_API_PORT = 1633;
const LEGACY_NON_CATALOG_BEE_P2P_PORT = 1634;

/**
 * Get the path to the vault metadata file
 */
function getVaultMetaPath() {
  return path.join(getIdentityDataDir(), VAULT_META_FILE);
}

/**
 * Get vault metadata
 * @returns {Object|null} Metadata or null if not found
 */
function getVaultMeta() {
  const metaPath = getVaultMetaPath();
  if (!fs.existsSync(metaPath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch (err) {
    console.error('[IdentityManager] Failed to read vault meta:', err.message);
    return null;
  }
}

/**
 * Save vault metadata
 * @param {Object} meta - Metadata to save
 */
function saveVaultMeta(meta) {
  const metaPath = getVaultMetaPath();
  const dir = path.dirname(metaPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
  console.log('[IdentityManager] Vault metadata saved, userKnowsPassword:', meta.userKnowsPassword);
}

/**
 * Load the ESM identity module dynamically
 */
function loadIdentityModule() {
  if (identityModule) return identityModule;

  try {
    identityModule = require('./identity');
    // The inactivity auto-lock runs inside the vault module; this hook is how
    // it reaches the cache above.
    if (typeof identityModule.onLock === 'function') {
      identityModule.onLock(revokeVaultAuthority);
    }
    return identityModule;
  } catch (err) {
    console.error('[IdentityManager] Failed to load identity module:', err);
    throw err;
  }
}

/**
 * Check if a vault exists
 * @returns {Promise<boolean>}
 */
async function hasVault() {
  const identity = await loadIdentityModule();
  const dataDir = getIdentityDataDir();
  return identity.vaultExists(dataDir);
}

/**
 * Check if vault is currently unlocked
 * @returns {Promise<boolean>}
 */
async function isVaultUnlocked() {
  const identity = await loadIdentityModule();
  return identity.isUnlocked();
}

/**
 * Create a new vault with a generated mnemonic
 * @param {string} password - User's password
 * @param {number} strength - Mnemonic strength (128=12 words, 256=24 words)
 * @param {boolean} userKnowsPassword - Whether the user knows the password (false for Quick Setup)
 * @returns {Promise<string>} The generated mnemonic (for backup display)
 */
async function createNewVault(password, strength = 256, userKnowsPassword = true) {
  if (vaultAuthorityClosed) throw new Error(VAULT_LOCKED_MESSAGE);
  const epoch = currentVaultEpoch();
  const identity = await loadIdentityModule();
  const dataDir = getIdentityDataDir();

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const mnemonic = await identity.createVault(dataDir, password, strength);
  console.log('[IdentityManager] New vault created');

  // Auto-unlock after creation
  await identity.unlockVault(dataDir, password);
  publishDerivedKeys(identity, mnemonic, epoch);

  // Save vault metadata including public addresses (so we can display without unlock)
  saveVaultMeta({
    userKnowsPassword,
    createdAt: new Date().toISOString(),
    addresses: {
      userWallet: derivedKeys.userWallet.address,
      beeWallet: derivedKeys.beeWallet.address,
    },
  });

  return mnemonic;
}

/**
 * Import an existing mnemonic into a new vault
 * @param {string} password - User's password
 * @param {string} mnemonic - The mnemonic to import
 * @param {boolean} userKnowsPassword - Whether the user knows the password (false for Quick Setup)
 * @param {Object} [options]
 * @param {string} [options.passphrase] - BIP-39 passphrase, as typed ('' for none)
 * @param {string|null} [options.path] - Also add the account at this path and make it active
 * @returns {Promise<{wallet: Object|null, pathAccountError?: {path: string, added: boolean, message: string}}>}
 *   `wallet` is the account added at `path` (null if none was needed or it
 *   failed); `pathAccountError` says why, when the vault was saved but adding
 *   or activating that account failed. Only failures before the vault is
 *   written reject.
 */
async function importExistingMnemonic(password, mnemonic, userKnowsPassword = true, options = {}) {
  if (vaultAuthorityClosed) throw new Error(VAULT_LOCKED_MESSAGE);
  const epoch = currentVaultEpoch();
  const { passphrase = '', path: walletPath = null } = options ?? {};
  const identity = await loadIdentityModule();
  const dataDir = getIdentityDataDir();

  // Checked before anything is written: an import can't be repeated once the vault exists.
  const pathWallet =
    walletPath === null ? null : identity.deriveWalletAtPath({ mnemonic, passphrase }, walletPath);

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  await identity.importVault(dataDir, password, mnemonic, false, passphrase);
  console.log('[IdentityManager] Mnemonic imported to vault');

  // Auto-unlock after import
  await identity.unlockVault(dataDir, password);
  publishDerivedKeys(identity, identity.getSeedSecret(), epoch);

  // Save vault metadata including public addresses (so we can display without unlock)
  saveVaultMeta({
    userKnowsPassword,
    createdAt: new Date().toISOString(),
    addresses: {
      userWallet: derivedKeys.userWallet.address,
      beeWallet: derivedKeys.beeWallet.address,
    },
  });

  // The first account of most schemes is the main wallet, which already exists.
  if (!pathWallet || pathWallet.address === derivedKeys.userWallet.address) {
    return { wallet: null };
  }
  // The vault is saved and unlocked by now, and an import can't be repeated
  // once it exists. So a failure from here on is not an import failure: the
  // import is reported as done, with what went wrong for the extra account,
  // which can still be added from the wallet's account list.
  let wallet = null;
  try {
    wallet = await addWalletAtPath('', pathWallet.path);
    await setActiveWalletIndex(wallet.index);
    return { wallet };
  } catch (err) {
    console.error('[IdentityManager] Imported, but the path account failed:', err.message);
    return {
      wallet,
      pathAccountError: { path: pathWallet.path, added: wallet !== null, message: err.message },
    };
  }
}

/**
 * The address an import would give, shown before anything is saved. It's the
 * only check on a passphrase, because every string gives a valid wallet.
 * Public data only; the key stays in the main process.
 *
 * @param {string} mnemonic
 * @param {Object} [options]
 * @param {string} [options.passphrase] - BIP-39 passphrase, as typed ('' for none)
 * @param {string|null} [options.path] - Invalid or reserved paths throw
 * @returns {Promise<{address: string, path: string, isMainWallet: boolean}>}
 */
async function previewImport(mnemonic, options = {}) {
  const { passphrase = '', path: walletPath = null } = options ?? {};
  const identity = await loadIdentityModule();
  const secret = { mnemonic, passphrase };

  const main = identity.deriveUserWallet(secret, 0);
  const derived = walletPath === null ? main : identity.deriveWalletAtPath(secret, walletPath);
  return {
    address: derived.address,
    path: derived.path,
    isMainWallet: derived.address === main.address,
  };
}

/**
 * Unlock the vault with password
 * @param {string} password - User's password
 * @returns {Promise<void>}
 */
async function unlockVault(password) {
  if (vaultAuthorityClosed) throw new Error(VAULT_LOCKED_MESSAGE);
  const epoch = currentVaultEpoch();
  const identity = await loadIdentityModule();
  const dataDir = getIdentityDataDir();

  await identity.unlockVault(dataDir, password);

  const secret = identity.getSeedSecret();
  if (!secret) {
    throw new Error('Failed to retrieve mnemonic after unlock');
  }

  publishDerivedKeys(identity, secret, epoch);
  console.log('[IdentityManager] Vault unlocked, keys derived');

  // The Swarm node could not open its keystore at its last start: write it
  // again from the recovery phrase, with a new password (K-3).
  if (beeLifecycle.needsKeyReinjection?.() === true) {
    recoverBeeKeystoreIfUnlocked();
  }

  // Migrate old vaults: save addresses to metadata if not present
  const meta = getVaultMeta();
  if (meta && !meta.addresses) {
    console.log('[IdentityManager] Migrating vault metadata to include addresses');
    saveVaultMeta({
      ...meta,
      addresses: {
        userWallet: derivedKeys.userWallet.address,
        beeWallet: derivedKeys.beeWallet.address,
      },
    });
  }
}

/**
 * Lock the vault
 */
async function lockVault() {
  // No await before the revocation: it takes effect when this is called.
  const identity = loadIdentityModule();
  identity.lockVault();
  // The lock hook already did this; a vault module without the hook (a
  // test double) still gets it.
  revokeVaultAuthority();
  console.log('[IdentityManager] Vault locked');
}

/**
 * Get derived keys, or null while the vault is locked. Checks the vault's
 * lock state on every call, so a lock path that missed the cache still
 * cannot hand out a key.
 * @returns {Object|null}
 */
function getDerivedKeys() {
  if (!derivedKeys || vaultAuthorityClosed) return null;
  if (loadIdentityModule().isUnlocked() !== true) {
    clearDerivedKeys();
    return null;
  }
  return derivedKeys;
}

/**
 * The derived keys, or throw the vault-locked error.
 * @returns {Object}
 */
function requireDerivedKeys() {
  const keys = getDerivedKeys();
  if (!keys) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }
  return keys;
}

/**
 * Derive a Swarm publisher key at a specific origin index.
 * Vault must be unlocked. Keys are derived on-demand (not pre-cached)
 * because the number of origins is unbounded.
 * @param {number} originIndex - Origin index (0, 1, 2, ...)
 * @returns {Promise<Object>} { privateKey, publicKey, address, path, originIndex }
 */
async function getPublisherKey(originIndex) {
  const identity = await loadIdentityModule();
  const secret = identity.getSeedSecret();

  if (!secret) {
    throw new Error('Vault must be unlocked to derive publisher keys');
  }

  return identity.derivePublisherKey(secret, originIndex);
}

/**
 * Derive a site's publisher key number `index` (identity/derivation.js
 * deriveSitePublisherKey, #1155). Vault must be unlocked; derived on demand.
 * @param {string} site - The site's permission key
 * @param {number} index - The site's identity number
 * @returns {Promise<Object>} { privateKey, publicKey, address, path }
 */
async function getSitePublisherKey(site, index) {
  const identity = await loadIdentityModule();
  // The whole seed, passphrase included, like the wallet: the keys follow the
  // active wallet, and with no passphrase they are the words' own (#1155).
  const secret = identity.getSeedSecret();

  if (!secret) {
    throw new Error('Vault must be unlocked to derive publisher keys');
  }

  return identity.deriveSitePublisherKey(secret, site, index);
}

/**
 * Derive a site's encryption key (key agreement only, see
 * identity/derivation.js deriveSiteEncryptionKey). Vault must be unlocked.
 * Derived on demand, like publisher keys, so nothing outlives a lock.
 * @param {string} site - The site's permission key
 * @returns {Promise<Object>} { privateKey, publicKey, path }
 */
async function getSiteEncryptionKey(site) {
  const identity = await loadIdentityModule();
  // The whole seed, passphrase included: a key from the words alone would be
  // open to anyone holding only the words.
  const secret = identity.getSeedSecret();

  if (!secret) {
    throw new Error('Vault must be unlocked to derive encryption keys');
  }

  return identity.deriveSiteEncryptionKey(secret, site);
}

/**
 * Derive a browser Ethereum wallet key by wallet/account index.
 * Vault must be unlocked. This returns the same key material used by
 * wallet transaction/message signing without persisting it elsewhere.
 * @param {number} walletIndex - Wallet account index (0, 1, 2, ...)
 * @returns {Promise<Object>} { privateKey, publicKey, address, path, accountIndex }
 */
async function getUserWalletKey(walletIndex) {
  if (typeof walletIndex !== 'number' || !Number.isInteger(walletIndex) || walletIndex < 0) {
    throw new Error('Wallet index must be a non-negative integer');
  }

  const record = getWalletRecord(walletIndex);
  if (!record) {
    throw new Error(`Wallet with index ${walletIndex} does not exist`);
  }
  if (!hasVaultKey(walletIndex, record)) {
    throw new Error('This account has no derivable private key — the key never leaves its device');
  }

  const identity = await loadIdentityModule();
  const secret = identity.getSeedSecret();
  if (!secret) {
    throw new Error('Vault must be unlocked to derive wallet keys');
  }

  return deriveWalletForRecord(identity, secret, record);
}

/**
 * Check if the Swarm identity has been injected into Ant's data directory.
 */
function isBeeIdentityInjected() {
  const dataDir = getAntDataDir();
  const keystorePath = path.join(dataDir, 'keys', 'swarm.key');
  return fs.existsSync(keystorePath);
}

function isIpfsIdentityPrepared() {
  return false;
}

/**
 * Check if IPFS has an active injected runtime identity.
 *
 * The desktop app now uses native freedom-ipfs as a read-oriented retrieval
 * node. It deliberately uses ephemeral libp2p identities today, so there is no
 * durable vault-derived PeerID to report as injected.
 */
function isIpfsIdentityInjected() {
  return false;
}

/**
 * Check if Radicle identity has been injected
 */
function isRadicleIdentityInjected() {
  const dataDir = getRadicleDataDir();
  const keyPath = path.join(dataDir, 'keys', 'radicle');
  return fs.existsSync(keyPath);
}

/**
 * Read the active native IPFS PeerID (no unlock required).
 *
 * Native freedom-ipfs uses ephemeral libp2p identities for retrieval today and
 * does not expose a stable app/node PeerID.
 * @returns {string|null}
 */
function readIpfsPeerId() {
  return null;
}

/**
 * Read Radicle DID from public key file (no unlock required)
 * The file is in OpenSSH format: "ssh-ed25519 <base64> <comment>"
 * @returns {Promise<string|null>}
 */
async function readRadicleDid() {
  const dataDir = await prepareRadicleDataDir();
  const pubKeyPath = path.join(dataDir, 'keys', 'radicle.pub');

  if (!fs.existsSync(pubKeyPath)) {
    return null;
  }

  try {
    const identity = await loadIdentityModule();
    // Read the OpenSSH format public key
    const pubKeyContent = fs.readFileSync(pubKeyPath, 'utf-8').trim();
    // Format: "ssh-ed25519 <base64> <comment>"
    const parts = pubKeyContent.split(' ');
    if (parts.length < 2 || parts[0] !== 'ssh-ed25519') {
      console.error('[IdentityManager] Invalid Radicle public key format');
      return null;
    }

    // Decode base64 blob
    const blob = Buffer.from(parts[1], 'base64');
    // OpenSSH blob format: uint32 keytype_len, keytype, uint32 pubkey_len, pubkey
    // Skip keytype (4 bytes len + 11 bytes "ssh-ed25519" = 15 bytes)
    // Then read pubkey (4 bytes len + 32 bytes key)
    const keytypeLen = blob.readUInt32BE(0);
    const pubkeyOffset = 4 + keytypeLen;
    const pubkeyLen = blob.readUInt32BE(pubkeyOffset);
    const publicKey = blob.slice(pubkeyOffset + 4, pubkeyOffset + 4 + pubkeyLen);

    return identity.didFromPublicKey(publicKey);
  } catch (err) {
    console.error('[IdentityManager] Failed to read Radicle DID:', err.message);
    return null;
  }
}

/**
 * Generate a random password for the Bee keystore. It is sealed in the OS
 * keychain, not written beside the keystore, when there is a keychain
 * (persistBeeKeystorePassword).
 * @returns {string}
 */
function generateBeeKeystorePassword() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Keep `password` for `dataDir`'s keystore: sealed in the OS keychain, or
 * in the owner-only config.yaml where there is none. Either way the other
 * copy is dropped, so the node never reads a stale password.
 */
async function persistBeeKeystorePassword(identity, dataDir, password) {
  const sealed = await keystorePassword.sealPassword(dataDir, password);
  if (!sealed) keystorePassword.forgetSealedPassword(dataDir);
  identity.createBeeConfig(
    dataDir,
    sealed ? null : password,
    getBeeApiPortForIdentityConfig(),
    getBeeP2pPortForIdentityConfig()
  );
}

// The recovery running for each Swarm data directory, if any, with the
// vault epoch it was started in: a second unlock while it runs joins it
// instead of starting another. A recovery from an earlier epoch (the vault
// was locked and unlocked again meanwhile) is not joined: it stops at its
// epoch check, and the new unlock queues its own behind it.
const keystoreRecoveries = new Map();

/**
 * Re-encrypt the Swarm keystore with a new password after its sealed one
 * stopped decrypting (a reset keychain, a profile copied to another
 * machine). Same key, derived from the recovery phrase again, so the node
 * keeps its identity and state; nothing is wiped. Starts the node again.
 *
 * Only for the unlocked vault's own identity: the keystore's unencrypted
 * `address` must be the derived Swarm address. A keystore of another
 * identity (an imported data directory, another vault's), or one whose
 * address cannot be read, is never overwritten; the node reports it
 * instead, and a manual re-injection remains possible.
 *
 * Bound to the vault epoch it starts in (K-1): a lock, vault delete or quit
 * while it waits for the keystore lock or builds the keystore stops it
 * before the key is written, with the vault-locked error.
 *
 * One recovery at a time per data directory, and under the same keystore
 * lock as injection and the node's startup migration (ant-manager
 * ensureConfig), so the keystore on disk always ends with its own password.
 * @returns {Promise<boolean>} whether the keystore was re-encrypted
 */
function reencryptBeeKeystore() {
  const epoch = currentVaultEpoch();
  let dataDir;
  try {
    keysForEpoch(epoch);
    // Throws for a data directory Freedom refuses (a symbolic link, K-3):
    // a rejection, never a throw into the unlock that asked.
    dataDir = path.resolve(getAntDataDir());
  } catch (err) {
    return Promise.reject(err);
  }
  const running = keystoreRecoveries.get(dataDir);
  if (running && running.epoch === epoch) return running.promise;
  const promise = recoverBeeKeystore(dataDir, epoch).finally(() => {
    if (keystoreRecoveries.get(dataDir)?.promise === promise) {
      keystoreRecoveries.delete(dataDir);
    }
  });
  keystoreRecoveries.set(dataDir, { epoch, promise });
  beeLifecycle.restartingUntil?.(promise);
  return promise;
}

/**
 * Re-inject the Swarm key now if the vault is unlocked; a locked vault
 * does it on its next unlock (unlockVault). Called on unlock and when a
 * node start stops for re-injection while the vault is already unlocked.
 * A start that the recovery itself makes and that stops again joins the
 * recovery still running (keystoreRecoveries) rather than starting another,
 * so a keystore that keeps failing is tried once, not in a loop.
 */
function recoverBeeKeystoreIfUnlocked() {
  if (!getDerivedKeys()) return;
  void reencryptBeeKeystore().catch((err) => {
    console.warn('[IdentityManager] Could not re-inject the Swarm key:', err.message);
  });
}

async function recoverBeeKeystore(dataDir, epoch) {
  const identity = await loadIdentityModule();
  const recovered = await keystorePassword.withKeystoreLock(dataDir, async () => {
    // The vault may have been locked while this waited for the lock.
    keysForEpoch(epoch);
    // An earlier recovery or an injection may have settled it meanwhile.
    if (beeLifecycle.needsKeyReinjection && beeLifecycle.needsKeyReinjection() !== true) {
      return false;
    }
    // Read from the cache only now, after every await so far.
    const { beeWallet } = keysForEpoch(epoch);
    const derived = beeWallet.address.toLowerCase().replace(/^0x/, '');
    if (keystorePassword.keystoreAddress(dataDir) !== derived) {
      throw new keystorePassword.KeystoreIdentityMismatchError();
    }
    const password = generateBeeKeystorePassword();
    // Checked again once the keystore is built, right before it is written.
    await identity.injectBeeKey(dataDir, beeWallet.privateKey, password, {
      beforeWrite: () => keysForEpoch(epoch),
    });
    // The keystore is on disk now: keep its password whatever the vault
    // does meanwhile, or nothing could open it (as in injectBeeIdentity).
    await persistBeeKeystorePassword(identity, dataDir, password);
    return true;
  }).catch((err) => {
    if (err instanceof keystorePassword.KeystoreIdentityMismatchError) {
      console.warn('[IdentityManager] Not re-injecting the Swarm key:', err.message);
      beeLifecycle.refuseKeyReinjection?.(err.message);
    }
    throw err;
  });
  if (!recovered) return false;
  injectedNodes.bee = true;
  console.log('[IdentityManager] Swarm keystore re-encrypted with a new password');
  // Outside the lock: the start takes it again for its config.
  if (beeLifecycle.start) {
    await beeLifecycle.start();
  }
  return true;
}

function getBeeApiPortForIdentityConfig() {
  const profile = getActiveProfile();
  const apiPort = profile?.metadata?.nodes?.bee?.apiPort;
  if (Number.isInteger(apiPort)) {
    return apiPort;
  }

  if (!profile || profile.source !== 'catalog') {
    return LEGACY_NON_CATALOG_BEE_API_PORT;
  }

  throw new Error('Active profile is missing a Bee API port');
}

function getBeeP2pPortForIdentityConfig() {
  const profile = getActiveProfile();
  const p2pPort = profile?.metadata?.nodes?.bee?.p2pPort;
  if (Number.isInteger(p2pPort)) {
    return p2pPort;
  }

  if (!profile || profile.source !== 'catalog') {
    return LEGACY_NON_CATALOG_BEE_P2P_PORT;
  }

  throw new Error('Active profile is missing a Bee P2P port');
}

// On Windows, deleting LevelDB-backed dirs (statestore/localstore) throws
// EPERM while the node still holds the `LOCK` file open without
// FILE_SHARE_DELETE (issue #90). Node's own rm maxRetries/retryDelay does
// NOT help here: on Windows an open-handle EPERM is short-circuited by
// libuv/Node's fixWinEPERM path (which only clears a read-only *attribute*) and
// never reaches the retry-sleep loop, so it throws immediately. We therefore
// run our own retry loop, giving the node a moment to exit and the OS to
// release the handle. Verified on Windows on ARM against a real Bee node.
//
// Neither the delete nor the back-off blocks the main thread (#513): node data
// can be several GB (the rm runs in a worker via fs-offload, which preserves
// rmSync's error codes for the check below), and the back-off adds up to
// ~4.5 s across attempts (an async delay, not Atomics.wait).
const RM_MAX_ATTEMPTS = 10;
const RM_RETRY_DELAY_MS = 100;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Recursively remove a path, retrying on transient Windows lock errors
 * (EPERM/EBUSY) until the holding process exits and releases the handle.
 * Resolves true if the path existed and was removed.
 * @param {string} targetPath - Absolute path to remove
 * @returns {Promise<boolean>}
 */
async function removePathWithRetry(targetPath) {
  // Same "does it exist" answer fs.existsSync gave (follows symlinks, any
  // stat error reads as absent), without the sync syscall.
  try {
    await fs.promises.stat(targetPath);
  } catch {
    return false;
  }
  for (let attempt = 1; attempt <= RM_MAX_ATTEMPTS; attempt++) {
    try {
      await fsOffload.removePath(targetPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      const transient = err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'ENOTEMPTY';
      if (!transient || attempt === RM_MAX_ATTEMPTS) {
        throw err;
      }
      await delay(attempt * RM_RETRY_DELAY_MS);
    }
  }
  return true;
}

/**
 * Remove Bee's persisted state directories so a freshly injected identity
 * isn't mixed with state derived from the previous key. Sequential, in the
 * listed order.
 * @param {string} dataDir - Bee data directory
 */
async function removeStaleBeeDirs(dataDir) {
  const staleDirs = ['statestore', 'localstore', 'kademlia-metrics', 'stamperstore'];
  for (const dir of staleDirs) {
    if (await removePathWithRetry(path.join(dataDir, dir))) {
      console.log(`[IdentityManager] Removed old ${dir} (identity change)`);
    }
  }
}

/**
 * Wipe Bee's stale persisted state ahead of a fresh key injection.
 *
 * A running Bee node holds an exclusive LevelDB lock on `statestore`; on Windows
 * deleting it then fails with EPERM (issue #90). The retry loop in
 * removePathWithRetry only helps if the holder exits, so we first stop the node
 * via the registered lifecycle hook and wait for it to exit, releasing the lock.
 *
 * @param {string} dataDir - Bee data directory
 * @returns {Promise<boolean>} whether Bee was running and was stopped
 */
async function wipeStaleBeeState(dataDir) {
  let beeWasRunning = false;
  if (beeLifecycle.stop) {
    try {
      beeWasRunning = (await beeLifecycle.stop()) === true;
    } catch (err) {
      console.warn('[IdentityManager] Bee stop hook failed before wipe:', err.message);
    }
  }

  // When re-injecting with a new key, Bee's persisted state (overlay address,
  // auxiliary keys) becomes invalid. Remove everything except the directories
  // we're about to write fresh (keys/ and config.yaml).
  try {
    await removeStaleBeeDirs(dataDir);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EBUSY') {
      throw new Error(
        'Could not reset node data because it is still in use. ' +
          'Please close Freedom completely and try again.',
        { cause: err }
      );
    }
    throw err;
  }
  for (const keyFile of ['libp2p_v2.key', 'pss.key']) {
    if (await removePathWithRetry(path.join(dataDir, 'keys', keyFile))) {
      console.log(`[IdentityManager] Removed old ${keyFile} (password mismatch prevention)`);
    }
  }

  // antd self-generates a native node identity (identity.json + signing.key)
  // whenever it starts on a data dir that has no injected `keys/swarm.key`
  // (e.g. the node auto-started at launch before the vault was unlocked). If
  // those files survive, antd keeps that throwaway identity instead of loading
  // the swarm.key we're about to inject — so the node would run under the wrong
  // wallet (different overlay, none of the user's postage stamps or chequebook).
  // Remove them so the injected keystore becomes the sole identity on restart.
  for (const idFile of ['identity.json', 'signing.key']) {
    if (await removePathWithRetry(path.join(dataDir, idFile))) {
      console.log(`[IdentityManager] Removed antd self-generated ${idFile} (identity injection)`);
    }
  }

  return beeWasRunning;
}

/**
 * Refuse a node home whose keys/ folder Freedom will not write through (a
 * symbolic link, or not a folder: K-3) before anything in that home is
 * stopped or wiped. The key write itself opens keys/ through the home's
 * handle and refuses the same way, but only after the stale-state wipe has
 * run (and, for Ant, after the node was stopped), so checking first leaves
 * the home, and a running node, exactly as they were. A missing keys/ is
 * fine: the injection creates it.
 * @param {string} dataDir - the node's data directory
 * @throws {UnsafePrivatePathError}
 */
function assertNodeKeysDirUsable(dataDir) {
  withPrivateDir(dataDir, (home) => {
    home.openDir('keys', { create: false });
  });
}

/**
 * Inject Bee identity
 * Generates its own random password for the keystore (sealed in the OS
 * keychain, or stored in config.yaml where there is none)
 * This is intentionally different from the vault password
 * @returns {Promise<{address: string}>}
 */
async function injectBeeIdentity(epoch = currentVaultEpoch()) {
  // Bound to the vault epoch, not to a key object: a lock, delete or quit
  // while this awaits (the node's stop and wipe, keystore generation) stops
  // it before the key is written (K-1).
  keysForEpoch(epoch);

  const identity = await loadIdentityModule();
  const dataDir = getAntDataDir();

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // A keys/ Freedom refuses ends here, before the node is stopped or wiped.
  assertNodeKeysDirUsable(dataDir);

  // Stop Bee (if running) and wipe its stale state before writing fresh keys.
  // A wipe that fails leaves the node stopped, with no start to follow, so
  // page calls stop waiting for it (#988).
  const beeWasRunning = await wipeStaleBeeState(dataDir).catch((err) => {
    beeLifecycle.abandonRestart?.();
    throw err;
  });

  let address;
  try {
    // Generate a random password for the Bee keystore
    // This is separate from the vault password - defense in depth
    const beePassword = generateBeeKeystorePassword();

    // Inject the key with the random password, and keep that password where
    // the node can open the keystore on startup: the OS keychain, or
    // config.yaml without one (K-3). Under the keystore lock, so no recovery
    // or node start writes another password in between. The key is read
    // from the cache only inside the lock, after every await so far, and
    // checked again once the (slow) keystore is built, before it is written
    // (K-1). Once the keystore is on disk its password is always kept, even
    // if the vault locks meanwhile: it is not vault key material, and
    // dropping it would leave a keystore nothing can open.
    await keystorePassword.withKeystoreLock(dataDir, async () => {
      const { beeWallet } = keysForEpoch(epoch);
      address = beeWallet.address;
      await identity.injectBeeKey(dataDir, beeWallet.privateKey, beePassword, {
        beforeWrite: () => keysForEpoch(epoch),
      });
      await persistBeeKeystorePassword(identity, dataDir, beePassword);
    });

    injectedNodes.bee = true;
  } finally {
    // If we stopped a running node to wipe it, bring it back up (with the
    // new identity, or the one it had if injection stopped) so the user
    // isn't left with a silently-stopped node.
    if (beeWasRunning && beeLifecycle.start) {
      try {
        await beeLifecycle.start();
      } catch (err) {
        console.warn('[IdentityManager] Bee start hook failed after injection:', err.message);
      }
    }
  }

  console.log(`[IdentityManager] Bee identity injected: ${address}`);
  return { address };
}

/**
 * Report IPFS identity mode.
 *
 * Native freedom-ipfs currently uses ephemeral identities by design. Keep IPFS
 * visible in onboarding/status, but do not derive or persist a stable PeerID
 * that the runtime cannot consume.
 * @returns {Promise<{mode: string, active: boolean, peerId: null, stableIdentitySupported: boolean}>}
 */
async function injectIpfsIdentity(epoch = currentVaultEpoch()) {
  keysForEpoch(epoch);

  injectedNodes.ipfs = false;

  console.log('[IdentityManager] IPFS uses ephemeral native identities for retrieval');
  return {
    mode: 'ephemeral',
    active: false,
    peerId: null,
    stableIdentitySupported: false,
  };
}

/**
 * Inject Radicle identity
 * @param {string} alias - Node alias
 * @returns {Promise<{did: string}>}
 */
async function injectRadicleIdentity(
  alias = 'FreedomBrowser',
  epoch = currentVaultEpoch(),
  { beforeRekey = null } = {}
) {
  // Bound to the vault epoch, like injectBeeIdentity (K-1).
  keysForEpoch(epoch);

  const identity = await loadIdentityModule();
  const dataDir = await prepareRadicleDataDir();
  keysForEpoch(epoch);

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // A keys/ Freedom refuses ends here, before the node is stopped and
  // node/cobs/storage are wiped (K-3).
  assertNodeKeysDirUsable(dataDir);

  // The wipe and the key write, with the node stopped (R-8). They run inside
  // one operation of the node's lifecycle queue: the node is stopped, with
  // the add-on's proof, before the first removal, and nothing starts it
  // again until the key is written (or the injection fails); then it
  // restarts if it was running. A stop without proof throws before any of
  // this, and the data is left alone. `beforeRekey` runs first inside the
  // section, once the stop is proved: injectAllIdentities re-keys Ant there,
  // so no node changes identity unless Radicle can change it too.
  const rekey = async () => {
    if (beforeRekey) await beforeRekey();
    keysForEpoch(epoch);
    assertNodeKeysDirUsable(dataDir);

    // When re-injecting with a new key, Radicle's persisted node state (fingerprint,
    // routing db, etc.) becomes invalid. Remove stale state directories.
    const staleDirs = ['node', 'cobs', 'storage'];
    for (const dir of staleDirs) {
      if (await removePathWithRetry(path.join(dataDir, dir))) {
        console.log(`[IdentityManager] Removed old ${dir} (identity change)`);
      }
    }

    // Read from the cache only now, after every await.
    const { radicleKey } = keysForEpoch(epoch);
    const injected = identity.injectRadicleKey(
      dataDir,
      radicleKey.privateKey,
      radicleKey.publicKey,
      alias
    );

    injectedNodes.radicle = true;
    return injected;
  };
  const did = radicleLifecycle.withStopped
    ? await radicleLifecycle.withStopped(rekey)
    : await rekey();

  console.log(`[IdentityManager] Radicle identity injected: ${did}`);
  return { did };
}

/**
 * Run one node's injection, answering `{ refused: true, error }` when that
 * node's home is a symbolic link Freedom refuses (K-3) instead of failing
 * every other node with it. Any other failure still throws.
 */
async function injectNodeUnlessRefused(label, inject) {
  try {
    return await inject();
  } catch (err) {
    if (err?.code !== 'UNSAFE_PRIVATE_PATH' || !err.link) throw err;
    console.warn(`[IdentityManager] ${label} identity not injected:`, err.message);
    return { refused: true, error: err.message };
  }
}

/**
 * The error a failed Radicle injection reaches onboarding with, saying which
 * node has which identity and how to retry (R-8). `bee` is Ant's result when
 * Ant was already re-keyed in the same run, else null.
 */
function radicleInjectionError(err, bee) {
  const reason = err?.message || String(err);
  let message;
  if (err?.code === 'RADICLE_NOT_STOPPED') {
    message =
      `Radicle node could not be stopped, so no node was given the new identity: ${reason}. ` +
      'Ant and Radicle keep their current identities. Stop Radicle (or restart Freedom) ' +
      'and run identity setup again.';
  } else if (bee && !bee.refused && !bee.alreadyInjected) {
    message =
      `Radicle was not given the new identity: ${reason}. Ant already uses the new ` +
      'identity; Radicle keeps its old one. Run identity setup again to re-key Radicle.';
  } else {
    message = `Radicle was not given the new identity: ${reason}. ` +
      "Ant's identity was not changed either. Run identity setup again to retry.";
  }
  const wrapped = new Error(message);
  wrapped.code = err?.code;
  wrapped.cause = err;
  return wrapped;
}

/**
 * Inject all identities
 * @param {string} radicleAlias - Alias for Radicle node
 * @param {boolean} force - Force overwrite even if keys exist
 * @returns {Promise<Object>}
 */
async function injectAllIdentities(radicleAlias = 'FreedomBrowser', force = false) {
  const epoch = currentVaultEpoch();
  const keys = keysForEpoch(epoch);

  const results = {
    // Include user wallet (Account 0) - not injected anywhere, just derived
    userWallet: { address: keys.userWallet.address },
    // Track if any node was re-injected (needs restart)
    needsRestart: [],
  };

  // Each node home is injected on its own: one Freedom refuses (the Ant or
  // Radicle data folder is a symbolic link, K-3) costs only that node, which
  // answers `{ refused: true, error }` and says why when it is started. The
  // vault and the other node still get set up, so onboarding completes.

  // Inject Bee (only if not already injected OR force)
  // Bee generates its own random keystore password internally
  let beeDone = false;
  let beeError = null;
  const injectBee = async () => {
    results.bee = await injectNodeUnlessRefused('Ant', async () => {
      if (!force && isBeeIdentityInjected()) {
        return { address: keysForEpoch(epoch).beeWallet.address, alreadyInjected: true };
      }
      const wasInjected = isBeeIdentityInjected();
      const bee = await injectBeeIdentity(epoch);
      if (wasInjected && force) {
        // Bee's restart is owned by injectBeeIdentity (via the lifecycle hook),
        // which stops the lock-holding node before the wipe and starts it again
        // with the new key. Deliberately NOT added to needsRestart so the
        // renderer doesn't restart Bee a second time (issue #90).
        bee.reinjected = true;
      }
      return bee;
    }).catch((err) => {
      beeError = err;
      throw err;
    });
    beeDone = true;
  };

  // Native freedom-ipfs uses ephemeral libp2p identities for read-only
  // retrieval today. Keep this in the result so onboarding can show IPFS as an
  // intentional identity mode rather than a failed injection.
  results.ipfs = await injectIpfsIdentity(epoch);

  // Inject Radicle (only if not already injected OR force). Finish any pending
  // carry-over of an older profile's Radicle home first: judged against a
  // short home still being migrated, the identity would read as missing and
  // re-injection would wipe the node/cobs/storage that are on their way in.
  //
  // When Radicle is re-keyed, Ant is re-keyed inside Radicle's stopped
  // section (R-8): only once Radicle's node is proved stopped. A Radicle stop
  // that fails then changes no node's keys; a later Radicle failure says
  // that Ant already has the new identity and Radicle does not.
  try {
    results.radicle = await injectNodeUnlessRefused('Radicle', async () => {
      await prepareRadicleDataDir();
      if (force || !isRadicleIdentityInjected()) {
        const wasInjected = isRadicleIdentityInjected();
        const radicle = await injectRadicleIdentity(radicleAlias, epoch, {
          beforeRekey: beeDone ? null : injectBee,
        });
        if (wasInjected && force) {
          // Radicle's restart is owned by injectRadicleIdentity (the lifecycle
          // hook stops the node before the wipe and restarts it after), so it
          // is not in needsRestart: the renderer would restart it a second time.
          radicle.reinjected = true;
        }
        return radicle;
      }
      const identity = await loadIdentityModule();
      const { radicleKey } = keysForEpoch(epoch);
      const radicleIdentity = identity.createRadicleIdentity(
        radicleKey.privateKey,
        radicleKey.publicKey,
        radicleAlias
      );
      return { did: radicleIdentity.did, alreadyInjected: true };
    });
  } catch (err) {
    // Ant's own failure, inside Radicle's section, is reported as it is.
    if (err === beeError) throw err;
    throw radicleInjectionError(err, beeDone ? results.bee : null);
  }

  // Radicle needed no re-key, or its home was refused before the section.
  if (!beeDone) await injectBee();

  console.log('[IdentityManager] All identities injected/verified');
  return results;
}

/**
 * Get identity status
 * Returns addresses without requiring vault unlock by reading from:
 * - vault-meta.json for wallet addresses (stored at vault creation)
 * - native IPFS mode (ephemeral; no durable PeerID today)
 * - Radicle public key for DID
 * @returns {Promise<Object>}
 */
async function getIdentityStatus() {
  // The vault decides which view the wallet panel shows, so read it first:
  // an identity folder Freedom refuses (a symbolic link, K-3) is the one
  // failure that ends in `{ error }` for the whole status.
  const hasVaultResult = await hasVault();
  const isUnlocked = await isVaultUnlocked();

  // A node home Freedom refuses (the Radicle or Ant data folder is a symbolic
  // link) only costs that node's fields: the wallet stays reachable and the
  // node says why when it is started. Finish any pending Radicle carry-over
  // first, so the short home isn't judged while it is still being filled.
  const radicleHomeReady = await nodeHomeReadable('Radicle', async () => {
    await prepareRadicleDataDir();
    return true;
  }, false);

  // Try to get addresses - works even when vault is locked
  let addresses = null;
  const keys = getDerivedKeys();

  if (keys) {
    // Vault is unlocked - compute from derived keys (most accurate)
    const identity = await loadIdentityModule();

    const radicleIdentity = identity.createRadicleIdentity(
      keys.radicleKey.privateKey,
      keys.radicleKey.publicKey,
      'FreedomBrowser'
    );

    addresses = {
      userWallet: keys.userWallet.address,
      beeWallet: keys.beeWallet.address,
      ipfsPeerId: null,
      radicleDid: radicleIdentity.did,
    };
  } else if (hasVaultResult) {
    // Vault is locked - read from stored metadata and node config files
    const meta = getVaultMeta();

    addresses = {
      userWallet: meta?.addresses?.userWallet || null,
      beeWallet: meta?.addresses?.beeWallet || null,
      ipfsPeerId: readIpfsPeerId(),
      radicleDid: radicleHomeReady
        ? await nodeHomeReadable('Radicle', readRadicleDid, null)
        : null,
    };
  }

  return {
    hasVault: hasVaultResult,
    isUnlocked,
    beeInjected: await nodeHomeReadable('Ant', isBeeIdentityInjected, false),
    ipfsInjected: isIpfsIdentityInjected(),
    ipfsIdentityPrepared: isIpfsIdentityPrepared(),
    ipfsIdentityMode: 'ephemeral',
    ipfsStableIdentitySupported: false,
    ipfsNativeIdentityActive: false,
    radicleInjected: radicleHomeReady
      ? await nodeHomeReadable('Radicle', isRadicleIdentityInjected, false)
      : false,
    addresses,
  };
}

/**
 * Read one node's home for the identity status, answering `fallback` (and
 * saying why in the log) when that home is refused rather than failing the
 * whole status.
 */
async function nodeHomeReadable(label, read, fallback) {
  try {
    return await read();
  } catch (err) {
    console.warn(`[IdentityManager] ${label} data folder unavailable:`, err.message);
    return fallback;
  }
}

/**
 * Export what's needed to restore this wallet, for backup (vault must be unlocked)
 * @returns {Promise<{mnemonic: string, passphrase: string}>}
 */
async function exportRecoveryPhrase() {
  const identity = await loadIdentityModule();
  return identity.exportRecoveryPhrase();
}

/**
 * Throw unless `accountIndex` holds a vault-derived key that can be
 * exported. Same guard as withVaultPrivateKey, so a deleted device account
 * (no record) cannot export a phantom mnemonic key derived at its index.
 */
function assertPrivateKeyExportable(accountIndex) {
  if (!hasVaultKey(accountIndex, getWalletRecord(accountIndex))) {
    throw new Error('This account has no exportable private key — the key never leaves its device');
  }
}

/**
 * Export one account's private key from the unlocked vault. Callers must
 * have re-authenticated the user first (password or Touch ID).
 */
async function exportPrivateKeyForAccount(accountIndex) {
  assertPrivateKeyExportable(accountIndex);
  const identity = await loadIdentityModule();
  return identity.exportPrivateKey(accountIndex, getWalletRecord(accountIndex)?.path);
}

// ============================================
// Multi-Wallet Support
// ============================================

/**
 * Wallet account types. Entries in vault-meta's `derivedWallets[]` without
 * a `type` field predate hardware-wallet support and are mnemonic-derived.
 */
const WALLET_TYPES = {
  MNEMONIC: 'mnemonic',
  LEDGER: 'ledger',
  REMOTE: 'remote', // phone / other device signing over openlv
  SAFE: 'safe', // Safe smart account owned by other wallet records
};

/**
 * The key behind a mnemonic wallet record: at its stored path when it has
 * one, otherwise at the path its index implies.
 *
 * @param {Object} identity - The identity module
 * @param {{mnemonic: string, passphrase: string}} secret - From identity.getSeedSecret()
 * @param {{index: number, path?: string}} record
 * @returns {{privateKey: string, publicKey: string, address: string, path: string}}
 */
function deriveWalletForRecord(identity, secret, record) {
  return record.path
    ? identity.deriveWalletAtPath(secret, record.path)
    : identity.deriveUserWallet(secret, record.index);
}

/** User-facing labels for non-mnemonic account types (auto-names, error text). */
const DEVICE_LABELS = {
  [WALLET_TYPES.LEDGER]: 'Ledger',
  [WALLET_TYPES.REMOTE]: 'Phone',
  [WALLET_TYPES.SAFE]: 'Safe',
};

/**
 * Whether a device record's device has shown that it holds the record's
 * address.
 *
 * Ledger records (#1065): main reads the address back from the device
 * when an account is added, so a new record starts `matched`. Records
 * added before that took the chrome's word for the address and start
 * `unchecked`: the first Ledger connected with them checks them, and a
 * device that doesn't match makes them `mismatched`.
 *
 * Phone records (#1078): main has the phone sign a fresh challenge as the
 * account before adding it, so a new record starts `matched`. Records
 * added before that start `unchecked`. The next time the phone answers
 * for one (a check from Wallet Settings, or any phone signature main
 * verifies) it becomes `matched`, or `mismatched` when the phone answers
 * from another account.
 *
 * A mismatched record is kept and shown as such; a later match makes it
 * `matched`. Only a `matched` record can own a new Safe.
 */
const ADDRESS_CHECK = {
  UNCHECKED: 'unchecked',
  MATCHED: 'matched',
  MISMATCHED: 'mismatched',
};

/** The device record types that carry an address check. */
const ADDRESS_CHECKED_TYPES = new Set([WALLET_TYPES.LEDGER, WALLET_TYPES.REMOTE]);

function addressCheckOf(record) {
  return record.addressCheck === ADDRESS_CHECK.MATCHED ||
    record.addressCheck === ADDRESS_CHECK.MISMATCHED
    ? record.addressCheck
    : ADDRESS_CHECK.UNCHECKED;
}

/** Type-specific record fields to expose through the record seams. */
function extraRecordFields(record) {
  const fields = {};
  if (record.path) {
    fields.path = record.path;
  }
  if (ADDRESS_CHECKED_TYPES.has(record.type)) {
    fields.addressCheck = addressCheckOf(record);
  }
  if (record.type === WALLET_TYPES.SAFE) {
    fields.owners = record.owners;
    fields.threshold = record.threshold;
    fields.saltNonce = record.saltNonce;
    fields.deployed = verifiedDeployments(record.deployed);
  }
  return fields;
}

/**
 * Hardware accounts are allocated from a disjoint, never-reused slice of
 * the wallet index space, starting here.
 *
 * A wallet's `index` is two things at once: the account id every
 * persisted reference stores (dApp permissions, Swarm publisher
 * identities, `activeWalletIndex`) and — for mnemonic accounts — the
 * BIP-44 account index its key is derived at. Letting hardware accounts
 * take ids from that same pool breaks both roles: the mnemonic account
 * at the squatted derivation index can never be re-created (the hardware
 * guards block derivation at that index), stranding any funds it holds,
 * and every persisted reference to that index silently rebinds to a
 * different address and signing backend.
 *
 * Mnemonic accounts at an explicit path share this slice for the same
 * reason: their index is only an account id, so it must not take a slot
 * from the default scheme or ever be reused.
 *
 * @see nextHardwareWalletIndex
 */
const HARDWARE_INDEX_BASE = 1000000;

function isHardwareWalletIndex(index) {
  return Number.isInteger(index) && index >= HARDWARE_INDEX_BASE;
}

/**
 * Whether the vault holds the key for this index, the check every key
 * derivation for signing or export goes through.
 *
 * The high range is refused unless a mnemonic record there names its path:
 * a deleted device account has no record, and a stale reference to it (dApp
 * permission, publisher identity, an index from untrusted renderer code)
 * would otherwise derive a phantom key at m/44'/60'/<index>'/0/0.
 *
 * @param {number} walletIndex
 * @param {Object|null} record - The index's record from getWalletRecord
 * @returns {boolean}
 */
function hasVaultKey(walletIndex, record) {
  if (record && record.type !== WALLET_TYPES.MNEMONIC) {
    return false;
  }
  return !isHardwareWalletIndex(walletIndex) || Boolean(record?.path);
}

/**
 * Allocate the index for a new hardware account: monotonic and never
 * reused, so deleting a Ledger does not hand its index — and with it
 * every dApp permission and publisher identity pinned to that index — to
 * the next device account that gets added.
 *
 * The counter lives in vault-meta; the on-disk wallet list is used as a
 * high-water mark so a missing or stale counter can never produce a
 * collision.
 *
 * @param {Object} meta - Parsed vault-meta
 * @param {Array<Object>} wallets - Current wallet list
 * @returns {number}
 */
function nextHardwareWalletIndex(meta, wallets) {
  const counter = Number.isInteger(meta.nextHardwareWalletIndex)
    ? meta.nextHardwareWalletIndex
    : HARDWARE_INDEX_BASE;
  const highWater = wallets.reduce(
    (max, wallet) => (isHardwareWalletIndex(wallet.index) ? Math.max(max, wallet.index + 1) : max),
    HARDWARE_INDEX_BASE
  );
  return Math.max(counter, highWater);
}

/**
 * The wallet list stored in vault-meta, with the implicit pre-multi-wallet
 * default (just the main wallet) when `derivedWallets` was never written.
 *
 * @param {Object} meta - Parsed vault-meta
 * @returns {Array<Object>} Raw derivedWallets entries
 */
function getWalletList(meta) {
  return (
    meta.derivedWallets || [
      { index: 0, name: 'Main Wallet', address: meta.addresses?.userWallet || null },
    ]
  );
}

/**
 * Look up a single wallet account record by index, normalized: `type`
 * always present, address falling back to the stored main-wallet address
 * for index 0. Returns null when the index is unknown.
 *
 * Used by the signer factory and the vault-access guard to decide which
 * signing backend an index resolves to — must stay synchronous and cheap.
 *
 * @param {number} walletIndex
 * @param {Object} [meta] - Already-loaded vault-meta, to skip the disk read
 * @returns {{index: number, name: string, address: string|null, type: string, path?: string}|null}
 */
function getWalletRecord(walletIndex, meta = getVaultMeta()) {
  if (!meta) {
    return null;
  }
  const record = getWalletList(meta).find((wallet) => wallet.index === walletIndex);
  if (!record) {
    return null;
  }
  let address = record.address || null;
  if (!address && record.index === 0) {
    address = meta.addresses?.userWallet || null;
  }
  return {
    index: record.index,
    name: record.name,
    address,
    type: record.type || WALLET_TYPES.MNEMONIC,
    ...extraRecordFields(record),
  };
}

/**
 * Get list of derived user wallets
 * @returns {Array<{index: number, name: string, address: string, type: string}>}
 */
async function getDerivedWallets() {
  const identity = await loadIdentityModule();
  const meta = getVaultMeta();

  if (!meta) {
    return [];
  }

  // Initialize with default wallet if derivedWallets not present
  if (!meta.derivedWallets) {
    const mainWalletAddress = meta.addresses?.userWallet || null;
    const wallets = [
      {
        index: 0,
        name: 'Main Wallet',
        address: mainWalletAddress,
      },
    ];

    // Update meta with derivedWallets (include address for persistence)
    saveVaultMeta({
      ...meta,
      derivedWallets: wallets,
      activeWalletIndex: 0,
    });

    return wallets.map((wallet) => ({ ...wallet, type: WALLET_TYPES.MNEMONIC }));
  }

  // If vault is unlocked, derive addresses; otherwise use stored addresses
  const secret = identity.getSeedSecret();
  const wallets = [];

  for (const wallet of meta.derivedWallets) {
    const type = wallet.type || WALLET_TYPES.MNEMONIC;
    let address = null;

    if (type !== WALLET_TYPES.MNEMONIC) {
      // Device accounts (Ledger, phone): the address was read from the
      // device when the account was added; nothing to derive locally.
      address = wallet.address || null;
    } else if (secret && wallet.path) {
      // A path this build refuses (a hand-edited vault-meta) can't sign, but
      // must not take the rest of the wallet list down with it.
      try {
        address = identity.deriveWalletAtPath(secret, wallet.path).address;
      } catch (err) {
        console.warn(`[IdentityManager] Wallet ${wallet.index}: ${err.message}`);
        address = wallet.address || null;
      }
    } else if (secret) {
      // Derive address from the seed
      const derived = identity.deriveUserWallet(secret, wallet.index);
      address = derived.address;
    } else {
      // Use stored address from wallet object, or fallback to meta.addresses for index 0
      if (wallet.address) {
        address = wallet.address;
      } else if (wallet.index === 0) {
        address = meta.addresses?.userWallet || null;
      }
    }

    wallets.push({
      index: wallet.index,
      name: wallet.name,
      address,
      type,
      ...extraRecordFields(wallet),
    });
  }

  return wallets;
}

/**
 * The addresses Freedom-held keys a page could get a signature from sign as:
 * the Ant node key and every wallet account (mnemonic and device accounts
 * alike, since `personal_sign` of 32 bytes is a Single Owner Chunk
 * signature). Readable while the vault is locked, from vault-meta.json.
 *
 * App-scoped publisher keys are not listed: they sign nothing but SOC
 * digests of Freedom's own writes, and need the mnemonic to derive.
 *
 * @returns {Promise<{ addresses: Set<string>, complete: boolean }>}
 *   lower-case bare-hex addresses; `complete` is false when an account's
 *   address is not known (a locked vault with an older record, or a vault
 *   whose vault-meta.json is missing or unreadable).
 */
async function getFreedomSigningAddresses() {
  const addresses = new Set();
  const add = (address) => {
    if (typeof address === 'string' && address) {
      addresses.add(address.replace(/^0x/i, '').toLowerCase());
    }
  };
  const keys = getDerivedKeys();
  add(keys?.beeWallet?.address);
  add(keys?.userWallet?.address);

  const meta = getVaultMeta();
  if (!meta) {
    // No vault holds no identity. A vault whose meta is missing or
    // unreadable lists accounts nowhere else, so the list is not complete.
    return { addresses, complete: !(await hasVault()) };
  }

  let complete = true;
  add(meta.addresses?.beeWallet);
  add(meta.addresses?.userWallet);
  if (!keys && !meta.addresses?.beeWallet) complete = false;

  for (const wallet of await getDerivedWallets()) {
    if (wallet.address) add(wallet.address);
    else complete = false;
  }
  return { addresses, complete };
}

/**
 * Refuse a device account address that is malformed or already in the
 * wallet list, or a wallet list that doesn't exist yet.
 *
 * @returns {Object} The vault meta
 */
function assertDeviceWalletAddable(type, address) {
  const label = DEVICE_LABELS[type];
  const { isAddress } = require('ethers');
  if (typeof address !== 'string' || !isAddress(address)) {
    throw new Error(`Invalid ${label} account address`);
  }

  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  const duplicate = getWalletList(meta).find(
    (wallet) => wallet.address && wallet.address.toLowerCase() === address.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`This account is already in your wallet list as "${duplicate.name}"`);
  }
  return meta;
}

/**
 * Add a device account (Ledger, phone) to the wallet list.
 *
 * The address comes from the device when the account is added and is
 * persisted — it can never be re-derived locally. Does not require the
 * vault to be unlocked (no mnemonic involved), only that a vault exists
 * so there is a wallet list to add to.
 *
 * @param {string} type - WALLET_TYPES.LEDGER or WALLET_TYPES.REMOTE
 * @param {string} name - Display name ('' → auto "<label> N")
 * @param {string} address - Checksummed address reported by the device
 * @param {object} [extra] - Extra record fields (e.g. Ledger's path)
 */
async function addDeviceWallet(type, name, address, extra = {}) {
  const label = DEVICE_LABELS[type];
  const meta = assertDeviceWalletAddable(type, address);
  const wallets = getWalletList(meta);

  const newIndex = nextHardwareWalletIndex(meta, wallets);
  const sameTypeCount = wallets.filter((w) => w.type === type).length;
  const newWallet = {
    index: newIndex,
    name: (name || '').trim() || `${label} ${sameTypeCount + 1}`,
    address,
    type,
    ...extra,
  };
  wallets.push(newWallet);

  saveVaultMeta({
    ...meta,
    derivedWallets: wallets,
    nextHardwareWalletIndex: newIndex + 1,
  });

  return { ...newWallet };
}

/**
 * Add a Ledger hardware-wallet account.
 *
 * The address and path come from the chrome, which read them from the
 * device during discovery. Main doesn't take its word for the address: it
 * asks the attached device for the address at that path (without showing
 * it on the device) and refuses the account unless the two are the same
 * (#1065), so a compromised chrome can't list an address the user's
 * Ledger doesn't hold.
 *
 * @param {string} name - Display name ('' → auto "Ledger N")
 * @param {string} address - Checksummed address read from the device
 * @param {string} path - Derivation path in device format (e.g. "44'/60'/0'/0/0")
 * @returns {Promise<{index: number, name: string, address: string, type: string, path: string, addressCheck: string}>}
 */
async function addLedgerWallet(name, address, path) {
  if (typeof path !== 'string' || !path) {
    throw new Error('Missing derivation path for Ledger account');
  }
  const { isAddress } = require('ethers');
  if (typeof address !== 'string' || !isAddress(address)) {
    throw new Error('Invalid Ledger account address');
  }
  const { readAddresses } = require('./wallet/ledger/transport');
  const { LEDGER_ERROR_CODES, createLedgerError } = require('./wallet/ledger/errors');
  const [onDevice] = await readAddresses([path]);
  if (typeof onDevice !== 'string' || onDevice.toLowerCase() !== address.toLowerCase()) {
    throw createLedgerError(LEDGER_ERROR_CODES.ADDRESS_MISMATCH);
  }
  return addDeviceWallet(WALLET_TYPES.LEDGER, name, address, {
    path,
    addressCheck: ADDRESS_CHECK.MATCHED,
  });
}

/**
 * Ledger records no device has matched yet (`unchecked` or
 * `mismatched`), for the check that runs when a Ledger is connected.
 *
 * @returns {Array<{index: number, name: string, address: string, path: string, addressCheck: string}>}
 */
function getLedgerRecordsToCheck() {
  const meta = getVaultMeta();
  if (!meta) {
    return [];
  }
  return getWalletList(meta)
    .filter((wallet) => wallet.type === WALLET_TYPES.LEDGER)
    .map((wallet) => getWalletRecord(wallet.index, meta))
    .filter((record) => record.addressCheck !== ADDRESS_CHECK.MATCHED);
}

/**
 * Record what a device said about a Ledger record: whether it derives the
 * record's address at the record's path. A `matched` record stays
 * matched: a device that doesn't match it later is another Ledger, and
 * signing checks the device every time anyway. Never deletes a record.
 *
 * @param {number} index - Wallet index of the Ledger record
 * @param {boolean} matched
 * @returns {string|null} The record's check state, or null if it isn't a Ledger record
 */
function recordLedgerAddressCheck(index, matched) {
  return recordAddressCheck(WALLET_TYPES.LEDGER, index, matched);
}

/**
 * Add a remote (phone / other device) account, signing over openlv.
 *
 * The address comes from the chrome, which relays the phone's answer to
 * eth_requestAccounts. Main doesn't take its word for it (#1078): it has
 * the phone sign a fresh challenge as the account and refuses the account
 * unless the signature recovers to it, so a compromised chrome can't list
 * an address no key behind the phone session answers for. No answer
 * (timeout, cancel, rejection) adds nothing either.
 *
 * @param {string} name - Display name ('' → auto "Phone N")
 * @param {string} address - Address the phone reported via eth_requestAccounts
 * @returns {Promise<{index: number, name: string, address: string, type: string, addressCheck: string}>}
 */
async function addRemoteWallet(name, address) {
  // Malformed and duplicate addresses are refused before the phone is asked.
  assertDeviceWalletAddable(WALLET_TYPES.REMOTE, address);
  const { proveRemoteAccount } = require('./wallet/remote/account-proof');
  let matched;
  try {
    matched = await proveRemoteAccount(address);
  } catch (err) {
    const unproven = createRemoteError(REMOTE_ERROR_CODES.ADDRESS_UNPROVEN);
    unproven.cause = err;
    throw unproven;
  }
  if (!matched) {
    throw createRemoteError(REMOTE_ERROR_CODES.ADDRESS_MISMATCH);
  }
  return addDeviceWallet(WALLET_TYPES.REMOTE, name, address, {
    addressCheck: ADDRESS_CHECK.MATCHED,
  });
}

/**
 * Check an existing phone record on the phone (#1078): the phone signs a
 * fresh challenge as the account, and the outcome is kept on the record.
 * No answer leaves the record as it was.
 *
 * @param {number} index - Wallet index of the phone record
 * @returns {Promise<{index: number, name: string, address: string, type: string, addressCheck: string}>}
 */
async function checkRemoteWallet(index) {
  const record = getWalletRecord(index);
  if (!record || record.type !== WALLET_TYPES.REMOTE) {
    throw new Error(`Wallet ${index} is not a phone account`);
  }
  const { proveRemoteAccount } = require('./wallet/remote/account-proof');
  const matched = await proveRemoteAccount(record.address, index);
  return { ...record, addressCheck: recordRemoteAddressCheck(index, matched) };
}

/**
 * Record what a device's answer showed about a device record: whether it
 * answered as the record's address. A `matched` record stays matched: a
 * later answer from another account is that device on another account,
 * and every signature is checked against the record anyway. Never
 * deletes a record.
 *
 * @param {string} type - A type in ADDRESS_CHECKED_TYPES
 * @param {number} index - Wallet index of the record
 * @param {boolean} matched
 * @returns {string|null} The record's check state, or null if it isn't such a record
 */
function recordAddressCheck(type, index, matched) {
  const meta = getVaultMeta();
  if (!meta) {
    return null;
  }
  const wallets = getWalletList(meta);
  const record = wallets.find((w) => w.index === index && w.type === type);
  if (!record) {
    return null;
  }
  const next =
    matched || addressCheckOf(record) === ADDRESS_CHECK.MATCHED
      ? ADDRESS_CHECK.MATCHED
      : ADDRESS_CHECK.MISMATCHED;
  if (record.addressCheck !== next) {
    record.addressCheck = next;
    saveVaultMeta({ ...meta, derivedWallets: wallets });
  }
  return next;
}

/** What the phone's answer showed about a phone record (see recordAddressCheck). */
function recordRemoteAddressCheck(index, matched) {
  return recordAddressCheck(WALLET_TYPES.REMOTE, index, matched);
}

/**
 * Safe owners whose address their device must have proven (#1065,
 * #1078): in a 1-of-2 Safe an owner address planted by the chrome would
 * control the funds alone. Each entry builds the refusal for a record that is
 * `unchecked` or `mismatched`.
 */
const SAFE_OWNER_ADDRESS_CHECKS = {
  [WALLET_TYPES.LEDGER]: createLedgerAccountUncheckedError,
  [WALLET_TYPES.REMOTE]: createAccountUncheckedError,
};

/** The refusal for a Ledger Safe owner no device has matched (#1065). */
function createLedgerAccountUncheckedError(name, { mismatched = false } = {}) {
  const { LEDGER_ERROR_CODES } = require('./wallet/ledger/errors');
  const err = new Error(
    mismatched
      ? `"${name}" can't own a Safe: the Ledger last connected doesn't hold it. Connect the Ledger that does and open Connect Hardware Wallet, then try again.`
      : `"${name}" can't own a Safe until it has been checked on its Ledger. Connect that Ledger and open Connect Hardware Wallet, then try again.`
  );
  err.code = LEDGER_ERROR_CODES.ACCOUNT_UNCHECKED;
  return err;
}

function assertSafeOwnerAddressChecked(record) {
  const refuse = SAFE_OWNER_ADDRESS_CHECKS[record.type];
  if (!refuse) {
    return;
  }
  const state = addressCheckOf(record);
  if (state === ADDRESS_CHECK.MATCHED) {
    return;
  }
  throw refuse(record.name, { mismatched: state === ADDRESS_CHECK.MISMATCHED });
}

/**
 * Add a Safe smart-account record.
 *
 * The init params (owners, threshold, saltNonce) are FROZEN once stored —
 * they are what makes the CREATE2 address reproducible on other chains
 * (retroactive deployment recovers funds sent there), so nothing may ever
 * rewrite them. `owners` are wallet indexes of existing records; the
 * caller (safe-service) resolves their addresses and predicts `address`
 * before storing.
 *
 * Only the shipped presets are accepted: 1-of-2 and 2-of-3. 2-of-2 is
 * deliberately not offered — losing either device bricks the funds.
 *
 * @param {string} name - Display name ('' → auto "Safe N")
 * @param {Object} params
 * @param {string} params.address - Predicted counterfactual address
 * @param {number[]} params.owners - Wallet indexes of the owner records
 * @param {number} params.threshold
 * @param {string} params.saltNonce
 * @returns {Promise<Object>} The stored record
 */
async function addSafeWallet(name, { address, owners, threshold, saltNonce }) {
  const validPreset =
    Array.isArray(owners) &&
    ((owners.length === 2 && threshold === 1) || (owners.length === 3 && threshold === 2));
  if (!validPreset) {
    throw new Error('A Safe needs 1 of 2 or 2 of 3 owners');
  }
  if (new Set(owners).size !== owners.length) {
    throw new Error('Duplicate owner accounts');
  }
  for (const ownerIndex of owners) {
    const record = getWalletRecord(ownerIndex);
    if (!record) {
      throw new Error(`Owner wallet index ${ownerIndex} does not exist`);
    }
    if (record.type === WALLET_TYPES.SAFE) {
      throw new Error('A Safe cannot own another Safe');
    }
    assertSafeOwnerAddressChecked(record);
  }
  if (typeof saltNonce !== 'string' || !/^\d+$/.test(saltNonce)) {
    throw new Error('Invalid Safe salt nonce');
  }

  return addDeviceWallet(WALLET_TYPES.SAFE, name, address, {
    owners: [...owners],
    threshold,
    saltNonce,
    deployed: {},
  });
}

/**
 * Record that a Safe's contract is now live on a chain. Deployment state
 * is the ONLY mutable part of a safe record — init params stay frozen.
 *
 * The caller must have verified the deployment (#1066): the mark says so
 * (wallet/safe/deployed-mark.js), and replaces a mark of a release before
 * #1066 on that chain.
 *
 * @param {number} index - Wallet index of the safe record
 * @param {number} chainId
 */
async function markSafeDeployed(index, chainId) {
  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }
  const wallets = getWalletList(meta);
  const record = wallets.find((w) => w.index === index);
  if (!record || record.type !== WALLET_TYPES.SAFE) {
    throw new Error(`Wallet ${index} is not a Safe account`);
  }
  record.deployed = { ...(record.deployed || {}), [chainId]: verifiedDeployedMark() };
  saveVaultMeta({ ...meta, derivedWallets: wallets });
}

/**
 * Get the active wallet index
 * @returns {number}
 */
function getActiveWalletIndex() {
  const meta = getVaultMeta();
  return meta?.activeWalletIndex ?? 0;
}

/**
 * Set the active wallet index
 * @param {number} index - Wallet index to set as active
 */
async function setActiveWalletIndex(index) {
  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  // Verify wallet exists
  const wallets = getWalletList(meta);
  const walletExists = wallets.some((w) => w.index === index);

  if (!walletExists) {
    throw new Error(`Wallet with index ${index} does not exist`);
  }

  saveVaultMeta({
    ...meta,
    activeWalletIndex: index,
  });
}

/**
 * Create a new derived wallet
 * @param {string} name - Wallet name
 * @returns {Promise<{index: number, name: string, address: string}>}
 */
async function createDerivedWallet(name) {
  const identity = await loadIdentityModule();
  const secret = identity.getSeedSecret();

  if (!secret) {
    throw new Error('Vault must be unlocked to create a new wallet');
  }

  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  // Get current wallets
  const wallets = getWalletList(meta);

  // Find next available index (use account index, starting from max + 1).
  // Only mnemonic accounts constrain it — this index *is* the BIP-44
  // account index the key is derived at, and hardware accounts live in
  // their own range (see HARDWARE_INDEX_BASE). The taken-index skip is a
  // safety net for vault-meta written before that split, where a Ledger
  // may still sit on a low index.
  const taken = new Set(wallets.map((w) => w.index));
  const maxIndex = wallets.reduce(
    (max, w) => (isHardwareWalletIndex(w.index) ? max : Math.max(max, w.index)),
    -1
  );
  // The address check covers an account already added at this same key by
  // its explicit path.
  const takenAddresses = listedWalletAddresses(identity, secret, wallets, meta);
  // An imported account list can bring back an account just below the
  // hardware range; the next one must not cross into it, where an index with
  // no path has no vault key. Start again from the lowest free index instead.
  let newIndex = isHardwareWalletIndex(maxIndex + 1) ? 0 : maxIndex + 1;
  let derived = identity.deriveUserWallet(secret, newIndex);
  while (taken.has(newIndex) || takenAddresses.has(derived.address.toLowerCase())) {
    newIndex += 1;
    if (isHardwareWalletIndex(newIndex)) {
      throw new Error('No free account index is left for a new wallet');
    }
    derived = identity.deriveUserWallet(secret, newIndex);
  }

  // Add to list (include address so it persists when vault is locked)
  const newWallet = {
    index: newIndex,
    name: name || `Wallet ${newIndex + 1}`,
    address: derived.address,
  };
  wallets.push(newWallet);

  // Save updated metadata
  saveVaultMeta({
    ...meta,
    derivedWallets: wallets,
  });

  return {
    index: newIndex,
    name: newWallet.name,
    address: derived.address,
  };
}

/**
 * Lowercased address -> wallet record for everything in the wallet list.
 * Records written before addresses were stored fall back to derivation, and
 * index 0 to the main wallet address in vault-meta.
 *
 * @param {Object} identity - The identity module
 * @param {{mnemonic: string, passphrase: string}|null} secret - From identity.getSeedSecret();
 *   null while the vault is locked, when a record with no stored address is left out
 * @param {Array<Object>} wallets - Raw derivedWallets entries
 * @param {Object} meta - Parsed vault-meta
 * @returns {Map<string, Object>}
 */
function listedWalletAddresses(identity, secret, wallets, meta) {
  const listed = new Map();
  for (const wallet of wallets) {
    let address = wallet.address || (wallet.index === 0 ? meta.addresses?.userWallet : null);
    if (!address && secret && (wallet.type || WALLET_TYPES.MNEMONIC) === WALLET_TYPES.MNEMONIC) {
      address = deriveWalletForRecord(identity, secret, wallet).address;
    }
    if (address) {
      listed.set(address.toLowerCase(), wallet);
    }
  }
  return listed;
}

/**
 * Add a mnemonic account at an explicit derivation path, for wallets that
 * came from elsewhere (MetaMask, MEW, Ledger Live, or the user's own scheme).
 *
 * @param {string} name - Display name ('' → auto "Wallet N")
 * @param {string} path - Derivation path; invalid or reserved paths throw
 * @returns {Promise<{index: number, name: string, address: string, type: string, path: string}>}
 */
async function addWalletAtPath(name, path) {
  const identity = await loadIdentityModule();
  const secret = identity.getSeedSecret();
  if (!secret) {
    throw new Error('Vault must be unlocked to create a new wallet');
  }

  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  const derived = identity.deriveWalletAtPath(secret, path);
  const wallets = getWalletList(meta);
  const duplicate = listedWalletAddresses(identity, secret, wallets, meta).get(
    derived.address.toLowerCase()
  );
  if (duplicate) {
    throw new Error(`This account is already in your wallet list as "${duplicate.name}"`);
  }

  const newIndex = nextHardwareWalletIndex(meta, wallets);
  const newWallet = {
    index: newIndex,
    name: (name || '').trim() || `Wallet ${wallets.length + 1}`,
    address: derived.address,
    type: WALLET_TYPES.MNEMONIC,
    path: derived.path,
  };
  wallets.push(newWallet);

  saveVaultMeta({
    ...meta,
    derivedWallets: wallets,
    nextHardwareWalletIndex: newIndex + 1,
  });

  return { ...newWallet };
}

/**
 * The address a derivation path gives, shown before the user adds the
 * account. Public data only; the key stays in the main process.
 *
 * @param {string} path - Derivation path; invalid or reserved paths throw
 * @returns {Promise<{path: string, address: string, existingName: string|null}>}
 */
async function previewWalletAtPath(path) {
  const identity = await loadIdentityModule();
  const secret = identity.getSeedSecret();
  if (!secret) {
    throw new Error('Vault must be unlocked to preview a wallet');
  }

  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  const derived = identity.deriveWalletAtPath(secret, path);
  const existing = listedWalletAddresses(identity, secret, getWalletList(meta), meta).get(
    derived.address.toLowerCase()
  );
  return { path: derived.path, address: derived.address, existingName: existing?.name ?? null };
}

/**
 * Rename a derived wallet
 * @param {number} index - Wallet index
 * @param {string} newName - New wallet name
 */
async function renameDerivedWallet(index, newName) {
  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  const wallets = getWalletList(meta);
  const walletIndex = wallets.findIndex((w) => w.index === index);

  if (walletIndex === -1) {
    throw new Error(`Wallet with index ${index} does not exist`);
  }

  wallets[walletIndex].name = newName;

  saveVaultMeta({
    ...meta,
    derivedWallets: wallets,
  });
}

/** Freedom's own scheme, where a recovery-phrase account's index is its BIP-44 account. */
const DEFAULT_SCHEME_PATH = /^m\/44'\/60'\/(\d+)'\/0\/0$/;

/**
 * Merge an account list (wallet/account-list.js) into the wallet list, on
 * copies: nothing is saved here.
 *
 * Accounts are matched by address. One already listed takes the file's name.
 * One that isn't is added only when this computer can show the address is
 * really that account, because the list is shown and used as the user's own:
 *  - a recovery-phrase account when the unlocked vault derives that address
 *    at the file's path;
 *  - a Safe when every owner is listed (or added by this same import) and its
 *    address follows from them, which the caller works out (`safeChecks`)
 *    because that needs the Safe stack (protocol-kit), loaded lazily there.
 * Ledger and phone accounts are never added from a file: only the device can
 * show the address is its own. Nothing is ever removed.
 *
 * @param {Object} identity - The identity module
 * @param {Object} meta - Parsed vault-meta
 * @param {Array<Object>} accounts - Entries from parseAccountList
 * @param {Map<string, boolean>} safeChecks - Lowercased Safe address → whether it
 *   follows from its owners; a Safe missing here couldn't be checked
 * @returns {{rows: Array<Object>, wallets: Array<Object>, nextIndex: number, changed: boolean}}
 */
function planAccountListImport(identity, meta, accounts, safeChecks) {
  const secret = identity.getSeedSecret();
  const wallets = getWalletList(meta).map((wallet) => ({ ...wallet }));
  const listed = listedWalletAddresses(identity, secret, wallets, meta);
  const takenIndexes = new Set(wallets.map((wallet) => wallet.index));
  let nextIndex = nextHardwareWalletIndex(meta, wallets);
  const inFile = new Map(accounts.map((account) => [account.address.toLowerCase(), account]));
  const filePosition = new Map(
    accounts.map((account, position) => [account.address.toLowerCase(), position])
  );
  const rows = new Array(accounts.length);

  const row = (kind, account, extra = {}) => ({
    kind,
    name: account.name,
    address: account.address,
    type: account.type,
    ...(account.type === WALLET_TYPES.SAFE
      ? { threshold: account.threshold, ownerCount: account.owners.length }
      : {}),
    ...extra,
  });
  const skip = (account, reason, extra) => row('skip', account, { reason, ...extra });
  const add = (account, record, extra) => {
    wallets.push(record);
    listed.set(account.address.toLowerCase(), record);
    takenIndexes.add(record.index);
    return row('add', account, extra);
  };

  const addRecoveryPhraseAccount = (account) => {
    // A key Freedom uses for something else is never an account, whatever the
    // vault derives there; checked first so it reads the same while locked.
    if (identity.isReservedWalletPath(account.path)) return skip(account, 'reserved-path');
    if (!secret) return skip(account, 'locked');
    let derived;
    try {
      derived = identity.deriveWalletAtPath(secret, account.path);
    } catch {
      derived = null;
    }
    if (derived?.address.toLowerCase() !== account.address.toLowerCase()) {
      return skip(account, 'not-from-seed');
    }
    // On Freedom's own scheme the record goes back to its own index, as
    // createDerivedWallet would have made it; anything else, or an index
    // already in use here, is an account at a path in the high range.
    const scheme = DEFAULT_SCHEME_PATH.exec(derived.path);
    const accountIndex = scheme ? Number(scheme[1]) : null;
    if (
      accountIndex !== null &&
      !isHardwareWalletIndex(accountIndex) &&
      !takenIndexes.has(accountIndex)
    ) {
      return add(account, { index: accountIndex, name: account.name, address: derived.address });
    }
    return add(account, {
      index: nextIndex++,
      name: account.name,
      address: derived.address,
      type: WALLET_TYPES.MNEMONIC,
      path: derived.path,
    });
  };

  const addSafe = (account) => {
    const owners = account.owners.map((owner) => listed.get(owner.toLowerCase()) || null);
    if (owners.some((owner) => owner && owner.type === WALLET_TYPES.SAFE)) {
      return skip(account, 'owner-is-safe');
    }
    const missing = account.owners.filter((_owner, i) => !owners[i]);
    if (missing.length > 0) {
      const missingOwners = missing.map((owner) => ({
        name: inFile.get(owner.toLowerCase())?.name ?? null,
        address: owner,
      }));
      // Owners that only wait for the vault are added once it is unlocked:
      // each one's own row (planned before any Safe) was skipped as locked,
      // not for a reason unlocking doesn't change, such as a reserved path.
      const waitsForUnlock = missing.every(
        (owner) => rows[filePosition.get(owner.toLowerCase())]?.reason === 'locked'
      );
      return skip(account, waitsForUnlock ? 'owners-locked' : 'owners', { missingOwners });
    }
    const check = safeChecks.get(account.address.toLowerCase());
    if (check === false) return skip(account, 'safe-mismatch');
    if (check !== true) return skip(account, 'safe-unchecked');
    // A record from before addresses were stored was matched by deriving its
    // address; the Safe looks its owners' addresses up in the record, so
    // that address is saved with it.
    owners.forEach((owner, i) => {
      if (!owner.address) owner.address = account.owners[i];
    });
    return add(
      account,
      {
        index: nextIndex++,
        name: account.name,
        address: account.address,
        type: WALLET_TYPES.SAFE,
        owners: owners.map((owner) => owner.index),
        threshold: account.threshold,
        saltNonce: account.saltNonce,
        deployed: {},
      },
      { ownerNames: owners.map((owner) => owner.name) }
    );
  };

  // Safes last, so an owner added by this same import counts.
  const order = accounts
    .map((_account, position) => position)
    .sort(
      (a, b) => (accounts[a].type === WALLET_TYPES.SAFE) - (accounts[b].type === WALLET_TYPES.SAFE)
    );

  for (const position of order) {
    const account = accounts[position];
    const record = listed.get(account.address.toLowerCase());
    if (record) {
      const local = {
        ...account,
        type: record.type || WALLET_TYPES.MNEMONIC,
        threshold: record.threshold,
        owners: record.owners,
      };
      if (record.name === account.name) {
        rows[position] = row('same', local);
      } else {
        rows[position] = row('rename', local, { from: record.name });
        record.name = account.name;
      }
      continue;
    }
    switch (account.type) {
      case WALLET_TYPES.MNEMONIC:
        rows[position] = addRecoveryPhraseAccount(account);
        break;
      case WALLET_TYPES.SAFE:
        rows[position] = addSafe(account);
        break;
      default:
        // Ledger and phone: only the device can add its account.
        rows[position] = skip(account, account.type);
    }
  }

  const changed = rows.some((entry) => entry.kind === 'rename' || entry.kind === 'add');
  return { rows, wallets, nextIndex, changed };
}

/**
 * What importing an account list would do, one row per account in the file:
 * `same`, `rename` (with `from`), `add`, or `skip` with a `reason`.
 *
 * @param {Array<Object>} accounts - Entries from parseAccountList
 * @param {{safeChecks?: Map<string, boolean>}} [options]
 * @returns {Promise<Array<Object>>}
 */
async function previewAccountListImport(accounts, { safeChecks = new Map() } = {}) {
  const identity = await loadIdentityModule();
  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }
  return planAccountListImport(identity, meta, accounts, safeChecks).rows;
}

/**
 * Import an account list: plan it against the wallet list as it is now and
 * save the renames and additions in one write.
 *
 * @param {Array<Object>} accounts - Entries from parseAccountList
 * @param {{safeChecks?: Map<string, boolean>}} [options]
 * @returns {Promise<Array<Object>>} The rows of what was done
 */
async function applyAccountListImport(accounts, { safeChecks = new Map() } = {}) {
  const identity = await loadIdentityModule();
  // Read and write with nothing awaited in between, so no other change to
  // the wallet list can land in the middle.
  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }
  const plan = planAccountListImport(identity, meta, accounts, safeChecks);
  if (plan.changed) {
    saveVaultMeta({
      ...meta,
      derivedWallets: plan.wallets,
      nextHardwareWalletIndex: plan.nextIndex,
    });
  }
  return plan.rows;
}

function getSwarmPublisherIdentityReferences(walletIndex) {
  const { getEthereumWalletIdentityReferences } = require('./swarm/feed-store');
  return getEthereumWalletIdentityReferences(walletIndex);
}

function formatPublisherIdentityReferenceError(walletIndex, references) {
  const origins = references.map((reference) => reference.origin);
  const shownOrigins = origins.slice(0, 3).join(', ');
  const extraCount = origins.length - 3;
  const extra = extraCount > 0 ? ` and ${extraCount} more` : '';
  return `Cannot delete wallet with index ${walletIndex}; it is active or pinned to Swarm feeds for ${shownOrigins}${extra}. Switch the affected publisher identities before deleting this wallet.`;
}

/**
 * Delete a derived wallet
 * @param {number} index - Wallet index (cannot be 0)
 */
async function deleteDerivedWallet(index) {
  if (index === 0) {
    throw new Error('Cannot delete the main wallet (index 0)');
  }

  const meta = getVaultMeta();
  if (!meta) {
    throw new Error('No vault found');
  }

  const wallets = getWalletList(meta);
  const walletIndex = wallets.findIndex((w) => w.index === index);

  if (walletIndex === -1) {
    throw new Error(`Wallet with index ${index} does not exist`);
  }

  const publisherIdentityReferences = getSwarmPublisherIdentityReferences(index);
  if (publisherIdentityReferences.length > 0) {
    const err = new Error(formatPublisherIdentityReferenceError(index, publisherIdentityReferences));
    err.code = 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE';
    err.references = publisherIdentityReferences;
    throw err;
  }

  // Safe owners are referenced by index; deleting one would leave the
  // Safe unable to collect that signature (and break executor selection).
  const owningSafe = wallets.find(
    (w) => w.type === WALLET_TYPES.SAFE && (w.owners || []).includes(index)
  );
  if (owningSafe) {
    throw new Error(
      `This account is an owner of "${owningSafe.name}" — delete that Safe account first`
    );
  }

  // A Safe's half-signed state is keyed by wallet index (safe-pending.json
  // entry, in-memory SafeMessage session). Discard both WITH the record:
  // a later account that reuses the index must neither inherit nor be
  // blocked by the deleted Safe's leftovers. Cleanup precedes the meta
  // write so a failure never leaves a deleted record with live state.
  // The pending store goes first: clearPending can refuse (an unreadable
  // store throws SAFE_PENDING_UNREADABLE), and a refused delete must keep
  // the Safe whole, including a live session's collected signatures.
  // discardSession cannot fail, so it runs only once the store is clear.
  // (Lazy requires — both modules are dependency-light — keep the Safe
  // stack out of ordinary wallet operations.)
  if (wallets[walletIndex].type === WALLET_TYPES.SAFE) {
    require('./wallet/safe/pending-store').clearPending(index);
    require('./wallet/safe/message-sessions').discardSession(index);
  }

  // Remove from list
  wallets.splice(walletIndex, 1);

  // If active wallet was deleted, reset to main wallet
  let activeIndex = meta.activeWalletIndex ?? 0;
  if (activeIndex === index) {
    activeIndex = 0;
  }

  saveVaultMeta({
    ...meta,
    derivedWallets: wallets,
    activeWalletIndex: activeIndex,
  });

  // A dApp permission is a standing authorisation to sign with this one
  // account (plus any auto-approve rules on top). It cannot outlive the
  // account: the stored index would dangle, and for a hardware account it
  // would dangle into an index that has no signer at all.
  // Lazy require: dapp-permissions pulls in electron's `app` for its
  // storage path, which identity-manager must not need at load time.
  const { revokePermissionsForWalletIndex } = require('./wallet/dapp-permissions');
  revokePermissionsForWalletIndex(index);
}

/**
 * Get active wallet address
 * @returns {Promise<string|null>}
 */
async function getActiveWalletAddress() {
  const identity = await loadIdentityModule();
  const meta = getVaultMeta();

  if (!meta) {
    return null;
  }

  const activeIndex = meta.activeWalletIndex ?? 0;

  // Hardware accounts always use the stored device address — there is
  // no local derivation, unlocked vault or not.
  const record = getWalletRecord(activeIndex, meta);
  if (record && record.type !== WALLET_TYPES.MNEMONIC) {
    return record.address;
  }

  const secret = identity.getSeedSecret();

  if (secret) {
    const derived = deriveWalletForRecord(identity, secret, record || { index: activeIndex });
    return derived.address;
  }

  // Vault locked - can only return main wallet address from stored meta
  return activeIndex === 0 ? (record?.address ?? null) : null;
}

/**
 * Change vault password
 * @param {string} currentPassword
 * @param {string} newPassword
 */
async function changeVaultPassword(currentPassword, newPassword) {
  const identity = await loadIdentityModule();
  const dataDir = getIdentityDataDir();
  await identity.changePassword(dataDir, currentPassword, newPassword);
  console.log('[IdentityManager] Vault password changed');
}

/**
 * Delete vault (dangerous!)
 * @param {string} password - Must verify password
 */
async function deleteVaultData(password) {
  // Revoke first, before any await: work holding a key from this vault
  // stops now, whatever the password check decides (K-1).
  const identity = loadIdentityModule();
  identity.lockVault();
  revokeVaultAuthority();
  const dataDir = getIdentityDataDir();
  await identity.deleteVault(dataDir, password);
  revokeVaultAuthority();
  injectedNodes = { bee: false, ipfs: false, radicle: false };
  console.log('[IdentityManager] Vault deleted');
}

/**
 * Startup repair (K-3): the vault and the quick-unlock credential an older
 * build wrote with the umask's mode (usually 0644) become owner-only,
 * through a no-follow descriptor, so a link planted at either name is left
 * alone. For the vault this only narrows its mode before anything reads it:
 * vault.js owns the vault's own reads and writes (#939: it narrows on read
 * and replaces the file atomically through an owner-only temp file).
 * quick-unlock.js reads and writes the credential through the same
 * directory handle as here.
 */
function repairIdentityFiles() {
  try {
    withPrivateDir(getIdentityDataDir(), (dir) => {
      dir.repair('identity-vault.json');
      dir.repair('quick-unlock.dat');
    });
  } catch (err) {
    // A data directory that is a link is refused (profile-paths); say so
    // without taking startup down.
    console.warn('[IdentityManager] Identity files not repaired:', err.message);
  }
}

/**
 * Register IPC handlers for identity operations
 */
function registerIdentityIpc() {
  repairIdentityFiles();

  // Generate mnemonic (without saving vault)
  ipcMain.handle(IPC.IDENTITY_GENERATE_MNEMONIC, async (_event, strength) => {
    try {
      const identity = await loadIdentityModule();
      const mnemonic = identity.createMnemonic(strength);
      return { success: true, mnemonic };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create new vault
  ipcMain.handle(
    IPC.IDENTITY_CREATE_VAULT,
    async (_event, password, strength, userKnowsPassword) => {
      try {
        const mnemonic = await createNewVault(password, strength, userKnowsPassword);
        return { success: true, mnemonic };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  );

  // Import mnemonic
  ipcMain.handle(
    IPC.IDENTITY_IMPORT_MNEMONIC,
    async (_event, password, mnemonic, userKnowsPassword, options) => {
      try {
        const result = await importExistingMnemonic(password, mnemonic, userKnowsPassword, options);
        return { success: true, ...result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  );

  // The address an import would give, before anything is saved
  ipcMain.handle(IPC.IDENTITY_PREVIEW_IMPORT, async (_event, mnemonic, options) => {
    try {
      return { success: true, ...(await previewImport(mnemonic, options)) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get vault metadata (setup type, etc.)
  ipcMain.handle('identity:get-vault-meta', () => {
    try {
      return getVaultMeta();
    } catch (err) {
      // An identity folder that is a symbolic link is refused (K-3); no
      // metadata, said in the log rather than an unhandled IPC error.
      console.warn('[IdentityManager] Vault metadata unavailable:', err.message);
      return null;
    }
  });

  // Unlock vault
  // Every handler that checks the vault password goes through the shared
  // wrong-password back-off (K-4).
  ipcMain.handle(IPC.IDENTITY_UNLOCK, async (_event, password) => {
    try {
      await withPasswordAttempt(() => unlockVault(password));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Lock vault
  ipcMain.handle(IPC.IDENTITY_LOCK, async () => {
    try {
      await lockVault();
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get status
  ipcMain.handle(IPC.IDENTITY_GET_STATUS, async () => {
    try {
      return await getIdentityStatus();
    } catch (err) {
      return { error: err.message };
    }
  });

  // Inject all identities
  ipcMain.handle(IPC.IDENTITY_INJECT_ALL, async (_event, radicleAlias, force = false) => {
    try {
      const results = await injectAllIdentities(radicleAlias, force);
      return { success: true, ...results };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Export mnemonic (requires password re-verification)
  ipcMain.handle(IPC.IDENTITY_EXPORT_MNEMONIC, async (_event, password) => {
    try {
      if (!password) {
        return { success: false, error: 'Password is required to export mnemonic' };
      }
      const identity = await loadIdentityModule();
      const dataDir = getIdentityDataDir();
      await withPasswordAttempt(() => identity.verifyPassword(dataDir, password));
      return { success: true, ...(await exportRecoveryPhrase()) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Export private key for a specific wallet (requires password re-verification)
  ipcMain.handle(IPC.IDENTITY_EXPORT_PRIVATE_KEY, async (_event, accountIndex, password) => {
    try {
      if (!password) {
        return { success: false, error: 'Password is required to export private key' };
      }
      assertPrivateKeyExportable(accountIndex);
      const identity = await loadIdentityModule();
      const dataDir = getIdentityDataDir();
      await withPasswordAttempt(() => identity.verifyPassword(dataDir, password));
      const privateKey = await exportPrivateKeyForAccount(accountIndex);
      return { success: true, privateKey };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Change password
  ipcMain.handle(IPC.IDENTITY_CHANGE_PASSWORD, async (_event, currentPassword, newPassword) => {
    try {
      await withPasswordAttempt(() => changeVaultPassword(currentPassword, newPassword));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete vault
  ipcMain.handle(IPC.IDENTITY_DELETE_VAULT, async (_event, password) => {
    try {
      await withPasswordAttempt(() => deleteVaultData(password));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Validate mnemonic (for import form)
  ipcMain.handle(IPC.IDENTITY_VALIDATE_MNEMONIC, async (_event, mnemonic) => {
    try {
      const identity = await loadIdentityModule();
      return { valid: identity.isValidMnemonic(mnemonic) };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  });

  // ============================================
  // Multi-Wallet IPC Handlers
  // ============================================

  // Get list of derived wallets
  ipcMain.handle('wallet:get-derived-wallets', async () => {
    try {
      const wallets = await getDerivedWallets();
      return { success: true, wallets };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get active wallet index
  ipcMain.handle('wallet:get-active-index', () => {
    try {
      const index = getActiveWalletIndex();
      return { success: true, index };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Set active wallet
  ipcMain.handle('wallet:set-active-wallet', async (_event, index) => {
    try {
      await setActiveWalletIndex(index);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create new derived wallet
  ipcMain.handle('wallet:create-derived-wallet', async (_event, name) => {
    try {
      const wallet = await createDerivedWallet(name);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Preview the address of a derivation path before adding it
  ipcMain.handle('wallet:preview-wallet-at-path', async (_event, path) => {
    try {
      const preview = await previewWalletAtPath(path);
      return { success: true, ...preview };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Add a mnemonic account at an explicit derivation path
  ipcMain.handle('wallet:add-wallet-at-path', async (_event, name, path) => {
    try {
      const wallet = await addWalletAtPath(name, path);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Add a Ledger hardware-wallet account (address read from the device)
  ipcMain.handle('wallet:add-ledger-wallet', async (_event, name, address, path) => {
    try {
      const wallet = await addLedgerWallet(name, address, path);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // Add a remote (phone) account (address reported over openlv)
  ipcMain.handle('wallet:add-remote-wallet', async (_event, name, address) => {
    try {
      const wallet = await addRemoteWallet(name, address);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // Check an existing phone account on the phone (#1078)
  ipcMain.handle('wallet:check-remote-wallet', async (_event, index) => {
    try {
      const wallet = await checkRemoteWallet(index);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // Rename wallet
  ipcMain.handle('wallet:rename-wallet', async (_event, index, newName) => {
    try {
      await renameDerivedWallet(index, newName);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete wallet
  ipcMain.handle('wallet:delete-wallet', async (_event, index) => {
    try {
      await deleteDerivedWallet(index);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get active wallet address
  ipcMain.handle('wallet:get-active-address', async () => {
    try {
      const address = await getActiveWalletAddress();
      return { success: true, address };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  console.log('[IdentityManager] IPC handlers registered');
}

module.exports = {
  // Initialization
  loadIdentityModule,
  registerIdentityIpc,

  // Vault operations
  hasVault,
  isVaultUnlocked,
  createNewVault,
  importExistingMnemonic,
  previewImport,
  unlockVault,
  lockVault,
  exportRecoveryPhrase,
  assertPrivateKeyExportable,
  exportPrivateKeyForAccount,
  changeVaultPassword,
  deleteVaultData,

  // Key operations
  getDerivedKeys,
  getPublisherKey,
  getSitePublisherKey,
  getSiteEncryptionKey,
  getUserWalletKey,

  // Multi-wallet operations
  WALLET_TYPES,
  HARDWARE_INDEX_BASE,
  isHardwareWalletIndex,
  hasVaultKey,
  getWalletRecord,
  getDerivedWallets,
  getFreedomSigningAddresses,
  getActiveWalletIndex,
  setActiveWalletIndex,
  createDerivedWallet,
  addWalletAtPath,
  previewWalletAtPath,
  addLedgerWallet,
  getLedgerRecordsToCheck,
  recordLedgerAddressCheck,
  addRemoteWallet,
  ADDRESS_CHECK,
  checkRemoteWallet,
  recordRemoteAddressCheck,
  addSafeWallet,
  markSafeDeployed,
  renameDerivedWallet,
  deleteDerivedWallet,
  getActiveWalletAddress,
  previewAccountListImport,
  applyAccountListImport,

  // Identity injection
  setBeeLifecycle,
  setRadicleLifecycle,
  reencryptBeeKeystore,
  closeVaultAuthority,
  repairIdentityFiles,
  removeStaleBeeDirs,
  wipeStaleBeeState,
  injectBeeIdentity,
  injectIpfsIdentity,
  injectRadicleIdentity,
  injectAllIdentities,

  // Status
  getIdentityStatus,
  isBeeIdentityInjected,
  isIpfsIdentityInjected,
  isIpfsIdentityPrepared,
  isRadicleIdentityInjected,

  // Data directories
  getIdentityDataDir,
  getAntDataDir,
  getIpfsDataDir,
  getRadicleDataDir,
};

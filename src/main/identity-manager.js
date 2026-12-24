/**
 * Identity Manager
 *
 * Orchestrates the unified identity system on top of the identity core
 * (freedom-cored, through core/vault-backend.js):
 * - vault lifecycle and lock state live in the core; nothing here holds keys
 * - vault-meta.json (public addresses, wallet records) is the core's from
 *   PRF-6(a) (freedom-core design 0013, "`vault-meta.json`"): every change
 *   goes through `accounts.*`, and the core writes the file with the vault
 *   on a create or an import. Main reads the file, never writing it, only
 *   for its synchronous lookups (`getVaultMeta`)
 * - node identities are written by the core (nodes.write_identity)
 * - IPC handlers for the renderer
 */

const { BrowserWindow, ipcMain } = require('electron');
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
const { VAULT_LOCKED_MESSAGE, isVaultLockedError } = require('./wallet/vault-errors');
const { forSenderWindow, chromeWindowIdOf } = require('./windows/request-window');
const { vaultBackend } = require('./core/vault-backend');
const { isStateUnknown } = require('./core/core-client');
const {
  blockNode,
  unblockNode,
  nodeWriteStatus,
  restoreNodeWrite,
} = require('./core/node-identity-guard');
const { withPrivateDir } = require('./private-files');
const keystorePassword = require('./swarm/ant-keystore-password');
// Main's run, the intent journal's: each Bee identity write names it
// (freedom-core design 0013, 5.4c).
const { RUN_ID } = require('./main-run');
const { verifiedDeployments } = require('./wallet/safe/deployed-mark');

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
// other re-keys queue behind it. Under the freedom-radicled service the
// proof is the process's exit, which frees the home's gate for the core's
// write (freedom-core design 0008, "Identity changes").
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

// Track which nodes have been injected
let injectedNodes = {
  bee: false,
  ipfs: false,
  radicle: false,
};

// Vault metadata file
const VAULT_META_FILE = 'vault-meta.json';
// The core's vault file (freedom-core fc-vault); only its existence is read here.
const VAULT_FILE = 'identity-vault.json';
const LEGACY_NON_CATALOG_BEE_API_PORT = 1633;
const LEGACY_NON_CATALOG_BEE_P2P_PORT = 1634;

/**
 * Get the path to the vault metadata file
 */
function getVaultMetaPath() {
  return path.join(getIdentityDataDir(), VAULT_META_FILE);
}

/**
 * Get vault metadata, read from the file the core writes: main's
 * synchronous lookups only (the account seams below, the locked status).
 * The chrome's reads go through the core (`accounts.meta`, `accounts.list`,
 * `accounts.active`).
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
 * Addresses of mnemonic accounts and publisher keys from the core, or null
 * while the vault is locked. Public data only.
 * @param {{accounts?: number[], publishers?: number[]}} request
 */
async function deriveAddresses({ accounts = [], publishers = [] } = {}) {
  try {
    // keys.addresses takes at most 64 indices of each kind per request.
    const result = { user_wallets: [], publishers: [] };
    for (let i = 0; i === 0 || i < accounts.length || i < publishers.length; i += 64) {
      const part = await vaultBackend.addresses({
        accounts: accounts.slice(i, i + 64),
        publishers: publishers.slice(i, i + 64),
      });
      result.user_wallets.push(...part.user_wallets);
      result.publishers.push(...part.publishers);
      result.bee_wallet = part.bee_wallet;
      result.radicle = part.radicle;
    }
    return result;
  } catch (err) {
    if (isVaultLockedError(err)) return null;
    throw err;
  }
}

/**
 * Check if a vault exists
 * @returns {Promise<boolean>}
 */
async function hasVault() {
  try {
    return (await vaultBackend.status()).exists;
  } catch (err) {
    if (err.code !== 'core_unavailable') throw err;
    // The core is down. The file still tells whether this profile has a
    // vault (as before the core), so nodes keep their vault-backed mode.
    return fs.existsSync(path.join(getIdentityDataDir(), VAULT_FILE));
  }
}

/**
 * Check if vault is currently unlocked
 * @returns {Promise<boolean>}
 */
async function isVaultUnlocked() {
  return (await vaultBackend.status()).unlocked;
}

/**
 * Create a new vault with a generated mnemonic
 * @param {string} password - User's password
 * @param {number} strength - Mnemonic strength (128=12 words, 256=24 words)
 * @param {boolean} userKnowsPassword - Whether the user knows the password (false for Quick Setup)
 * @returns {Promise<string>} The generated mnemonic (for backup display)
 */
async function createNewVault(password, strength = 256, userKnowsPassword = true) {
  // The core writes the vault and its vault-meta.json (the public addresses,
  // shown without unlocking) as one operation, and unlocks after creation,
  // as before (design 0013, "The vault and its metadata, one write"). A lost
  // reply's reconcile needs nothing from main either: Quick Setup's
  // credential is written with the vault too (`quick_unlock: true`).
  const { mnemonic } = await vaultBackend.createVault(password, strength, { userKnowsPassword });
  console.log('[IdentityManager] New vault created');
  return mnemonic;
}

/**
 * Import an existing mnemonic into a new vault
 * @param {string} password - User's password
 * @param {string} mnemonic - The mnemonic to import
 * @param {boolean} userKnowsPassword - Whether the user knows the password (false for Quick Setup)
 * @param {Object} [options]
 * @param {boolean} [options.quickUnlock] - Quick Setup's vault, created with
 *   quick unlock's credential in the core (design 0013)
 * @param {string} [options.passphrase] - BIP-39 passphrase, as typed ('' for none)
 * @param {string|null} [options.path] - Also add the account at this path and make it active
 * @returns {Promise<{wallet: Object|null, pathAccountError?: {path: string, added: boolean, message: string}}>}
 *   `wallet` is the account added at `path` (null if none was needed or it
 *   failed); `pathAccountError` says why, when the vault was saved but adding
 *   or activating that account failed. Only failures before the vault is
 *   written reject.
 */
async function importExistingMnemonic(
  password,
  mnemonic,
  userKnowsPassword = true,
  { quickUnlock = false, passphrase = '', path: walletPath = null } = {}
) {
  // Checked before anything is written: an import can't be repeated once the
  // vault exists.
  const pathWallet =
    walletPath === null ? null : await previewImport(mnemonic, { passphrase, path: walletPath });

  // The vault and its vault-meta.json, written by the core as one operation.
  await vaultBackend.importVault(password, mnemonic, {
    overwrite: false,
    quickUnlock,
    userKnowsPassword,
    passphrase,
  });
  console.log('[IdentityManager] Mnemonic imported to vault');

  // The first account of most schemes is the main wallet, which already exists.
  if (!pathWallet || pathWallet.isMainWallet) return { wallet: null };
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
 * Public data only; the core keeps nothing of it.
 *
 * @param {string} mnemonic
 * @param {Object} [options]
 * @param {string} [options.passphrase] - BIP-39 passphrase, as typed ('' for none)
 * @param {string|null} [options.path] - Invalid or reserved paths throw
 * @returns {Promise<{address: string, path: string, isMainWallet: boolean}>}
 */
async function previewImport(mnemonic, { passphrase = '', path: walletPath = null } = {}) {
  return vaultBackend.previewImport(mnemonic, { passphrase, path: walletPath });
}

/**
 * Unlock the vault with password
 * @param {string} password - User's password
 * @returns {Promise<void>}
 */
async function unlockVault(password) {
  await vaultBackend.unlock(password);
  console.log('[IdentityManager] Vault unlocked');
  afterUnlock();
}

/**
 * Unlock the vault with quick unlock's credential in the core, after main's
 * Touch ID prompt (design 0013, PRF-2b): the password stays in the core.
 * @returns {Promise<void>}
 */
async function quickUnlockVault() {
  await vaultBackend.quickUnlock();
  console.log('[IdentityManager] Vault unlocked with quick unlock');
  afterUnlock();
}

/**
 * The recovery phrase through quick unlock's credential, after main's Touch
 * ID prompt. The core unlocks the vault first, as the password flow does.
 * @returns {Promise<{mnemonic: string, passphrase: string}>}
 */
async function quickExportRecoveryPhrase() {
  const phrase = await vaultBackend.quickExportRecoveryPhrase();
  afterUnlock();
  return phrase;
}

/**
 * One account's private key through quick unlock's credential, after main's
 * Touch ID prompt; the vault is unlocked first.
 * @returns {Promise<string>}
 */
async function quickExportPrivateKeyForAccount(accountIndex) {
  assertPrivateKeyExportable(accountIndex);
  const privateKey = await vaultBackend.quickExportPrivateKey(accountIndex);
  afterUnlock();
  return privateKey;
}

/**
 * What follows every unlock. An older vault-meta.json without `addresses`
 * gains them in the core, which writes them as both unlocks answer (design
 * 0013, "The unlock's migration").
 */
function afterUnlock() {
  // The Swarm node could not open its keystore at its last start: the core
  // writes it again, same key, with a new password (K-3).
  if (beeLifecycle.needsKeyReinjection?.() === true) {
    recoverBeeKeystoreIfUnlocked();
  }
}

/**
 * Lock the vault
 */
async function lockVault() {
  await vaultBackend.lock();
  console.log('[IdentityManager] Vault locked');
}

/**
 * The Bee wallet's address, or null while the vault is locked.
 * @returns {Promise<string|null>}
 */
async function getBeeWalletAddress() {
  const addresses = await deriveAddresses();
  return addresses ? addresses.bee_wallet : null;
}

/**
 * The profile's Bee wallet address, as the vault's keys establish it (never
 * a node's report, #1571): derived now while the vault is unlocked, else the
 * public address the core keeps in the vault's metadata, readable while
 * locked. `{ address, locked }`: no address with `locked` for a locked vault
 * that keeps none, and with neither for a profile with no vault yet.
 * @returns {Promise<{ address: string|null, locked: boolean }>}
 */
async function getPublicBeeWallet() {
  // One snapshot of the vault, used throughout: none, unlocked, or locked.
  // With the core down, the vault file says whether there is one, and its
  // keys can't be derived (as hasVault reads it).
  let status;
  try {
    status = await vaultBackend.status();
  } catch (err) {
    if (err.code !== 'core_unavailable') throw err;
    status = { exists: fs.existsSync(path.join(getIdentityDataDir(), VAULT_FILE)), unlocked: false };
  }
  if (!status.exists) return { address: null, locked: false };
  if (status.unlocked) {
    const derived = await deriveAddresses();
    return { address: derived?.bee_wallet ?? null, locked: false };
  }
  // A stored address that isn't one counts as none: an unlock is needed.
  const stored = getVaultMeta()?.addresses?.beeWallet;
  if (typeof stored === 'string' && /^0x[0-9a-fA-F]{40}$/.test(stored)) return { address: stored, locked: false };
  return { address: null, locked: true };
}

/**
 * A Swarm publisher key's address (owner lookups need no private key).
 * @param {number} originIndex
 * @returns {Promise<string>}
 */
async function getPublisherAddress(originIndex) {
  if (typeof originIndex !== 'number' || originIndex < 0 || !Number.isInteger(originIndex)) {
    throw new Error('Origin index must be a non-negative integer');
  }
  const addresses = await deriveAddresses({ publishers: [originIndex] });
  if (!addresses) {
    throw new Error('Vault must be unlocked to derive publisher keys');
  }
  return addresses.publishers[0].address;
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
 * Read the active native IPFS PeerID (no unlock required).
 *
 * Native freedom-ipfs uses ephemeral libp2p identities for retrieval today and
 * does not expose a stable app/node PeerID.
 * @returns {string|null}
 */
function readIpfsPeerId() {
  return null;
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

// One re-keying per node at a time: stop, wipe, write and restart are one
// unit, so one attempt's success can't lift the block of another that is
// still wiping or writing (node-identity-guard.js).
const nodeInjections = new Map();

function serializedInjection(node, task) {
  const run = (nodeInjections.get(node) || Promise.resolve()).then(task);
  nodeInjections.set(
    node,
    run.catch(() => {})
  );
  return run;
}

/**
 * The Bee form of `nodes.write_identity` (freedom-core design 0013, "The
 * identity write"): the core writes keys/swarm.key under a fresh random
 * password, separate from the vault password, and keeps that password in the
 * profile's secrets file where a key store answers (config.yaml then has no
 * `password:` line), or in config.yaml's line where none does; either way it
 * removes #946's seal of the previous keystore's password in the same
 * journal. `run` is main's run id (the intent journal's): with it the core
 * sweeps other runs' stale hand-offs in the pass that looks for a lease,
 * and a live hand-off of this run (the core's until its done, or main's own
 * on the no-key-store branch) makes the write answer `lock_held`. Called
 * under the keystore lock (ant-manager.js), never without it: on the
 * no-key-store branch that lock is what orders main's own hand-off with
 * this write.
 */
function beeIdentitySpec(dataDir, apiPort, p2pPort) {
  return { node: 'bee', data_dir: dataDir, api_port: apiPort, p2p_port: p2pPort, run: RUN_ID };
}

/**
 * Refuse a node home whose keys/ folder Freedom will not write through (a
 * symbolic link, or not a folder: K-3) before anything in that home is
 * stopped or wiped. The core's key write refuses it too, but only after Ant
 * was stopped and its stale state wiped, so checking first leaves the home,
 * and a running node, exactly as they were. A missing keys/ is fine: the
 * write creates it. (Radicle's change wipes nothing before it checks.)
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
 * The core generates its own random password for the keystore and keeps it
 * (beeIdentitySpec); the next node start hands it to antd (ant-manager
 * ensureConfig, K-3).
 * @returns {Promise<{address: string}>}
 */
function injectBeeIdentity() {
  return serializedInjection('bee', injectBeeIdentityNow);
}

async function injectBeeIdentityNow() {
  if (!(await isVaultUnlocked())) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }
  const dataDir = getAntDataDir();
  // Read the ports first: a missing one fails before anything is wiped.
  const apiPort = getBeeApiPortForIdentityConfig();
  const p2pPort = getBeeP2pPortForIdentityConfig();

  // The public address first: a write reconciled after a lost reply only
  // reports its status.
  const expected = await deriveAddresses();
  if (!expected) throw new Error(VAULT_LOCKED_MESSAGE);

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // A keys/ Freedom refuses ends here, before the node is stopped or wiped.
  assertNodeKeysDirUsable(dataDir);

  // From here until the write is known to be installed, Bee must not start:
  // its files may be wiped or half written (node-identity-guard.js).
  blockNode('bee', 'writing');
  let beeWasRunning;
  let result;
  try {
    // Under the data directory's keystore lock (K-3), so neither a node
    // start's config step (ant-manager ensureConfig: its adoption, its
    // hand-off, and on the no-key-store branch its seal and main's own
    // hand-off) nor an automatic recovery reads or writes the keystore and
    // its password in between.
    ({ beeWasRunning, result } = await keystorePassword.withKeystoreLock(dataDir, async () => {
      // Stop Bee (if running) and wipe its stale state before writing fresh keys.
      const wasRunning = await wipeStaleBeeState(dataDir);
      // A hand-off of main's own whose removal failed is a lease of this
      // run: removed first, so the write doesn't answer lock_held for it.
      keystorePassword.removeFailedHandoffs();
      // The core writes keys/swarm.key and its password's place (the
      // secrets file's entry, or config.yaml's line) together, through its
      // journal, so the keystore and its password always match.
      const written = await vaultBackend.writeNodeIdentity(
        beeIdentitySpec(dataDir, apiPort, p2pPort),
        crypto.randomUUID()
      );
      return { beeWasRunning: wasRunning, result: written };
    }));
  } catch (err) {
    blockNode('bee', 'pending_recovery');
    // No start follows, so page calls stop waiting for one (#988).
    beeLifecycle.abandonRestart?.();
    throw err;
  }
  if (result.status !== 'installed') {
    // Keep Bee stopped until a later write installs its identity.
    blockNode('bee', result.status);
    beeLifecycle.abandonRestart?.();
    throw new Error(`The Bee identity write did not finish (${result.status})`);
  }
  unblockNode('bee');

  injectedNodes.bee = true;

  // If we stopped a running node to wipe it, bring it back up with the new
  // identity so the user isn't left with a silently-stopped node.
  if (beeWasRunning && beeLifecycle.start) {
    try {
      await beeLifecycle.start();
    } catch (err) {
      console.warn('[IdentityManager] Bee start hook failed after injection:', err.message);
    }
  }

  const address = result.address || expected.bee_wallet;
  console.log(`[IdentityManager] Bee identity injected: ${address}`);
  return { address };
}

// The recovery running for each Swarm data directory, if any: a second
// unlock while it runs joins it instead of starting another.
const keystoreRecoveries = new Map();

/**
 * Re-encrypt the Swarm keystore with a new password after the node's start
 * found no password that opens it (the core's key-store key gone or its
 * entry refused, a keystore with no entry and nothing to adopt, or #946's
 * seal that won't open: a reset keychain, a profile copied to another
 * machine). The core writes the same key again (nodes.write_identity), so
 * the node keeps its identity and state; nothing is wiped. Starts the node
 * again.
 *
 * Only for the unlocked vault's own identity: the keystore's unencrypted
 * `address` must be the derived Swarm address. A keystore of another
 * identity (an imported data directory, another vault's), or one whose
 * address cannot be read, is never overwritten; the node reports it
 * instead, and a manual re-injection remains possible.
 *
 * One recovery at a time per data directory. It is a re-keying like
 * injection (serializedInjection), so neither lifts the other's node block,
 * and runs under the same keystore lock as injection and the node's startup
 * migration (ant-manager ensureConfig), so the keystore on disk always ends
 * with its own password.
 * @returns {Promise<boolean>} whether the keystore was re-encrypted
 */
function reencryptBeeKeystore() {
  let dataDir;
  try {
    dataDir = path.resolve(getAntDataDir());
  } catch (err) {
    return Promise.reject(err);
  }
  const running = keystoreRecoveries.get(dataDir);
  if (running) return running;
  const recovery = serializedInjection('bee', () => recoverBeeKeystore(dataDir)).finally(() => {
    keystoreRecoveries.delete(dataDir);
  });
  keystoreRecoveries.set(dataDir, recovery);
  beeLifecycle.restartingUntil?.(recovery);
  return recovery;
}

/**
 * Re-encrypt the Swarm keystore now if the vault is unlocked; a locked one
 * does it at its next unlock (afterUnlock). Called at an unlock, and when a
 * node start stops for re-injection while the vault is already unlocked.
 * The start a recovery itself makes, if it stops again, joins that recovery
 * (keystoreRecoveries) instead of starting another, so a keystore that keeps
 * failing is tried once, not in a loop.
 */
function recoverBeeKeystoreIfUnlocked() {
  reencryptBeeKeystore().catch((err) => {
    if (isVaultLockedError(err)) return;
    console.warn('[IdentityManager] Could not re-inject the Swarm key:', err.message);
  });
}

async function recoverBeeKeystore(dataDir) {
  if (!(await isVaultUnlocked())) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }
  // Read the ports first: a missing one fails before anything is written.
  const apiPort = getBeeApiPortForIdentityConfig();
  const p2pPort = getBeeP2pPortForIdentityConfig();
  const expected = await deriveAddresses();
  if (!expected) throw new Error(VAULT_LOCKED_MESSAGE);
  const derived = String(expected.bee_wallet).toLowerCase().replace(/^0x/, '');

  const recovered = await keystorePassword
    .withKeystoreLock(dataDir, async () => {
      // An earlier recovery or an injection may have settled it meanwhile.
      if (beeLifecycle.needsKeyReinjection && beeLifecycle.needsKeyReinjection() !== true) {
        return false;
      }
      if (keystorePassword.keystoreAddress(dataDir) !== derived) {
        throw new keystorePassword.KeystoreIdentityMismatchError();
      }
      // The same key again: the node's state stays valid, so nothing is
      // wiped (wipeStaleBeeState). Until the write is known to be
      // installed, Bee must not start (node-identity-guard.js).
      blockNode('bee', 'writing');
      let result;
      try {
        keystorePassword.removeFailedHandoffs();
        result = await vaultBackend.writeNodeIdentity(
          beeIdentitySpec(dataDir, apiPort, p2pPort),
          crypto.randomUUID()
        );
      } catch (err) {
        blockNode('bee', 'pending_recovery');
        throw err;
      }
      if (result.status !== 'installed') {
        blockNode('bee', result.status);
        throw new Error(`The Bee identity write did not finish (${result.status})`);
      }
      unblockNode('bee');
      return true;
    })
    .catch((err) => {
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

/**
 * Report IPFS identity mode.
 *
 * Native freedom-ipfs currently uses ephemeral identities by design. Keep IPFS
 * visible in onboarding/status, but do not derive or persist a stable PeerID
 * that the runtime cannot consume.
 * @returns {Promise<{mode: string, active: boolean, peerId: null, stableIdentitySupported: boolean}>}
 */
async function injectIpfsIdentity() {
  if (!(await isVaultUnlocked())) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }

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
 * Inject Radicle identity: on the freedom-radicled service, an identity
 * change, which writes no key (changeRadicleIdentityOnService).
 * @param {string} alias - Node alias
 * @param {{beforeRekey?: (() => Promise<void>)|null}} [options] beforeRekey
 *   runs once the node is proved stopped, before its identity changes: the
 *   other node's re-key, so a Radicle stop that fails changes neither (R-8)
 * @returns {Promise<{did: string}>}
 */
function injectRadicleIdentity(alias = 'FreedomBrowser', options = {}) {
  return serializedInjection('radicle', () => injectRadicleIdentityNow(alias, options));
}

async function injectRadicleIdentityNow(alias, { beforeRekey = null } = {}) {
  if (!(await isVaultUnlocked())) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }

  const dataDir = await prepareRadicleDataDir();

  // Ensure directory exists
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const expected = await deriveAddresses();
  if (!expected) throw new Error(VAULT_LOCKED_MESSAGE);

  await changeRadicleIdentityOnService(dataDir, alias, beforeRekey);
  // The sealed form returns no DID: the node runs as the derived one,
  // released sealed at its next start.
  const did = expected.radicle.did;
  console.log(`[IdentityManager] Radicle identity changed: ${did}`);
  return { did };
}

// The waits before each retry of a Radicle identity change the core answered
// `lock_held` or `pending_recovery` (changeRadicleIdentityOnService): five
// writes in all. Each `lock_held` comes after the core's own 5 s on the gate.
const RADICLE_CHANGE_RETRY_MS = Object.freeze([1_000, 2_000, 4_000, 8_000]);
const radicleChangeRetry = { delaysMs: RADICLE_CHANGE_RETRY_MS };
const RADICLE_HOME_IN_USE =
  'The Radicle data is in use by another process. Close it and try again.';

/**
 * A Radicle identity change on the freedom-radicled service (freedom-core
 * design 0008, "Identity changes"; 0001, "Multi-file writes"). One owner
 * holds the home's gate at each step:
 * 1. the lifecycle hook stops the service; its exit frees the gate
 *    (`beforeRekey`, the Swarm node's re-key, then runs);
 * 2. the core takes the gate for the whole change: `nodes.write_identity
 *    { node: 'radicle', home, alias, custody: 'sealed', wipe: true }`
 *    journals the wipe of node/, cobs/ and storage/ and the removal of
 *    keys/radicle and keys/radicle.pub, then does them and installs the
 *    config. No key file is written, and main removes nothing itself;
 * 3. the hook starts the service again if it was running. Main's block
 *    (node-identity-guard.js), set before the first write, comes off only on
 *    `installed`, so after any outcome that may have written the start is
 *    refused with its reason.
 *
 * `lock_held` (another process holds the gate, the core touched nothing)
 * and `pending_recovery` (the core committed but couldn't finish) keep the
 * service stopped, and the write is tried again, after each of
 * RADICLE_CHANGE_RETRY_MS: a later write finishes an outstanding journal
 * before its own. Out of tries, `pending_recovery` keeps the block, which
 * the core's startup recovery at the next launch resolves; `lock_held`
 * alone wrote nothing, so main's record goes back to what it was, and the
 * node restarts as it was, as after a re-key that failed before its write.
 * Other error replies wrote nothing either; a lost reply
 * (`core_unavailable`), or a success whose state is unknown
 * (`state_unknown`, freedom-core #697), may have, and keeps the block.
 */
async function changeRadicleIdentityOnService(home, alias, beforeRekey = null) {
  const change = async () => {
    if (beforeRekey) await beforeRekey();
    const before = nodeWriteStatus('radicle');
    blockNode('radicle', 'writing');
    // Whether an answer so far may have left the home part-written.
    let unfinished = false;
    const giveUp = (err) => {
      if (unfinished) blockNode('radicle', 'pending_recovery');
      else restoreNodeWrite('radicle', before);
      throw err;
    };
    const delays = radicleChangeRetry.delaysMs;
    let failure = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (attempt > 0) await delay(delays[attempt - 1]);
      let written;
      try {
        written = await vaultBackend.writeNodeIdentity(
          { node: 'radicle', home, alias, custody: 'sealed', wipe: true },
          crypto.randomUUID()
        );
      } catch (err) {
        if (err?.code === 'lock_held') {
          console.warn('[IdentityManager] The Radicle home is in use; the identity change waits');
          failure = Object.assign(new Error(RADICLE_HOME_IN_USE), { code: 'lock_held' });
          continue;
        }
        if (err?.code === 'core_unavailable' || isStateUnknown(err)) unfinished = true;
        return giveUp(err);
      }
      const status = typeof written?.status === 'string' ? written.status : 'unknown';
      if (status === 'installed') {
        unblockNode('radicle');
        injectedNodes.radicle = true;
        return written;
      }
      // pending_recovery: the core finishes it at the next start, so the
      // message onboarding shows says so.
      const unfinishedWrite = new Error(
        status === 'pending_recovery'
          ? 'The Radicle identity write did not finish (pending_recovery); restart Freedom to complete it, or try the change again'
          : `The Radicle identity write did not finish (${status})`
      );
      if (status !== 'pending_recovery') {
        // corrupt: only a fresh write while unlocked repairs it.
        blockNode('radicle', status);
        throw unfinishedWrite;
      }
      console.warn('[IdentityManager] The Radicle identity write is pending recovery; retrying');
      unfinished = true;
      failure = unfinishedWrite;
    }
    return giveUp(failure);
  };
  return radicleLifecycle.withStopped ? radicleLifecycle.withStopped(change) : change();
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
 * The error a failed Radicle identity change reaches onboarding with, saying
 * which node has which identity and how to retry (R-8). `bee` is Ant's
 * result when Ant was re-keyed in the same run, else null.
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
      'identity. Run identity setup again to re-key Radicle.';
  } else {
    message =
      `Radicle was not given the new identity: ${reason}. ` +
      "Ant's identity was not changed either. Run identity setup again to retry.";
  }
  return Object.assign(new Error(message, { cause: err }), { code: err?.code });
}

/**
 * Inject all identities
 * @param {string} radicleAlias - Alias for Radicle node
 * @param {boolean} force - Force overwrite even if keys exist
 * @returns {Promise<Object>}
 */
async function injectAllIdentities(radicleAlias = 'FreedomBrowser', force = false) {
  const addresses = await deriveAddresses({ accounts: [0] });
  if (!addresses) {
    throw new Error(VAULT_LOCKED_MESSAGE);
  }

  const results = {
    // Include user wallet (Account 0) - not injected anywhere, just derived
    userWallet: { address: addresses.user_wallets[0].address },
    // Track if any node was re-injected (needs restart)
    needsRestart: [],
  };

  // Each node home is injected on its own: one Freedom refuses (the Ant or
  // Radicle data folder is a symbolic link, K-3) costs only that node, which
  // answers `{ refused: true, error }` and says why when it is started. The
  // vault and the other node still get set up, so onboarding completes.

  // Inject Bee (only if not already injected OR force)
  // The core generates its own random keystore password
  let beeDone = false;
  let beeError = null;
  const injectBee = async () => {
    results.bee = await injectNodeUnlessRefused('Ant', async () => {
      if (!force && isBeeIdentityInjected()) {
        return { address: addresses.bee_wallet, alreadyInjected: true };
      }
      const wasInjected = isBeeIdentityInjected();
      const bee = await injectBeeIdentity();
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
  results.ipfs = await injectIpfsIdentity();

  // Radicle. Finish any pending carry-over of an older profile's Radicle home
  // first, so a forced identity change below wipes the home that is in place,
  // not a short home whose node/cobs/storage are still on their way in.
  // Under the freedom-radicled service no key is injected: the derived
  // identity arrives sealed at each start. Only a forced re-injection is an
  // identity change, which wipes the node's state (freedom-core design
  // 0008, "Identity changes": "When"). The service writes no key file, so
  // keys/ says nothing either way and isn't read. Radicle's restart is
  // owned by injectRadicleIdentity (the lifecycle hook stops the node before
  // the change and restarts it after), so it is not in needsRestart: the
  // renderer would restart it a second time.
  //
  // Ant is re-keyed inside Radicle's stopped section (R-8): only once
  // Radicle's node is proved stopped. A Radicle stop that fails then changes
  // no node's keys; a later Radicle failure says that Ant already has the
  // new identity and Radicle does not.
  try {
    results.radicle = await injectNodeUnlessRefused('Radicle', async () => {
      await prepareRadicleDataDir();
      if (!force) return { did: addresses.radicle.did };
      const radicle = await injectRadicleIdentity(radicleAlias, { beforeRekey: injectBee });
      return { ...radicle, reinjected: true };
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
 * - the freedom-radicled service's running generation for the Radicle DID
 *   (see radicleServiceStatus)
 * @returns {Promise<Object>}
 */
async function getIdentityStatus() {
  const hasVaultResult = await hasVault();
  const isUnlocked = await isVaultUnlocked();

  // Try to get addresses - works even when vault is locked
  let addresses = null;
  const derived = isUnlocked ? await deriveAddresses({ accounts: [0] }) : null;
  const radicle = radicleServiceStatus(derived);

  if (derived) {
    // Vault is unlocked - from the core (most accurate)
    addresses = {
      userWallet: derived.user_wallets[0].address,
      beeWallet: derived.bee_wallet,
      ipfsPeerId: null,
      radicleDid: radicle.active?.did ?? null,
    };
  } else if (hasVaultResult) {
    // Vault is locked - read from stored metadata and node config files
    const meta = getVaultMeta();

    addresses = {
      userWallet: meta?.addresses?.userWallet || null,
      beeWallet: meta?.addresses?.beeWallet || null,
      ipfsPeerId: readIpfsPeerId(),
      radicleDid: radicle.active?.did ?? null,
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
    // The service never writes a key file, so its absence says nothing
    // (0008, "Main no longer reads keys/"): not consulted.
    radicleInjected: false,
    addresses,
    radicle,
  };
}

/**
 * Read one node's home for the identity status, answering `fallback` (and
 * saying why in the log) when that home is refused (a symbolic link, K-3)
 * rather than failing the whole status: the wallet stays reachable, and the
 * node says why when it is started.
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
 * The Radicle identities under the freedom-radicled service (freedom-core
 * design 0008, Main's side), neither read from the home's keys/:
 * - `active`: the running node's, `{ did, ephemeral }` from its generation's
 *   `rad.identity` reply, or null with no generation running. It alone is
 *   the DID shown for the node; `addresses.radicleDid` is its DID.
 * - `nextDid`: the identity Radicle will use at its next start, the derived
 *   DID from `keys.addresses` while the vault is unlocked, else null. Never
 *   the running node's: creating, locking or deleting the vault changes the
 *   running node's identity only at its next start.
 */
function radicleServiceStatus(derived) {
  const active = require('./radicle-manager').activeRadicleIdentity();
  return {
    active: active ? { did: active.did, ephemeral: active.ephemeral === true } : null,
    nextDid: derived?.radicle?.did ?? null,
  };
}

/**
 * Export the recovery phrase for backup, with its BIP-39 passphrase ('' for
 * none): the words alone open another wallet. The core verifies `password`,
 * then needs the vault unlocked (the JS order: password first, then the
 * lock state).
 * @param {string} password
 * @returns {Promise<{mnemonic: string, passphrase: string}>}
 */
async function exportRecoveryPhrase(password) {
  return vaultBackend.exportRecoveryPhrase(password);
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
 * Export one account's private key from the unlocked vault. The core
 * verifies `password` (typed, or unsealed by Touch ID) first.
 */
async function exportPrivateKeyForAccount(accountIndex, password) {
  assertPrivateKeyExportable(accountIndex);
  return vaultBackend.exportPrivateKey(password, accountIndex);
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

/** User-facing labels for non-mnemonic account types (auto-names, error text). */
const DEVICE_LABELS = {
  [WALLET_TYPES.LEDGER]: 'Ledger',
  [WALLET_TYPES.REMOTE]: 'Phone',
  [WALLET_TYPES.SAFE]: 'Safe',
};

/**
 * Whether a device record's device has shown that it holds the record's
 * address. A record a device doesn't match is `mismatched`, kept, and
 * shown as such; a later match makes it `matched`. Only a `matched`
 * record can own a new Safe.
 *
 * - Ledger records (#1065): main reads the address back from the device
 *   at the record's path when an account is added, so a new record starts
 *   `matched`. Records added before that took the chrome's word for the
 *   address and start `unchecked`: the first Ledger connected with them
 *   (discovery, or the check before every signature) checks them.
 * - Phone records (#1078): main adds an address the phone answered to the
 *   window's connect job, heard in main's own phone panel, and the record
 *   starts `unchecked` (freedom-core design 0012, "One scan"), as records
 *   added before #1078 do. The next time the phone answers for one (Check
 *   on Phone, from Wallet Settings, or any phone signature main verifies)
 *   it becomes `matched`, or `mismatched` when the phone answers from
 *   another account.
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
 * different address and signing backend. The core allocates hardware
 * indices, monotonic and never reused (`accounts.add_ledger`, …).
 *
 * Mnemonic accounts at an explicit path share this slice for the same
 * reason: their index is only an account id, so it must not take a slot
 * from the default scheme or ever be reused.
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
  const record = getWalletList(meta).find((wallet) => wallet?.index === walletIndex);
  return record ? normalizedRecord(record, meta) : null;
}

/** A wallet-list row as getWalletRecord gives it: the main wallet's address from `addresses.userWallet` when its row has none. */
function normalizedRecord(record, meta) {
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
 * The wallet-list record stored with `address` (case-insensitive), as
 * getWalletRecord normalizes it, or null. An address names one record at
 * most: a second account at an address in the list is refused. Only stored
 * addresses count (a Safe's, a device's); synchronous and cheap.
 *
 * @param {string} address
 * @param {Object} [meta] - Already-loaded vault-meta, to skip the disk read
 * @returns {Object|null}
 */
/**
 * As `findWalletRecordByAddress`, but a vault-meta.json that is there and
 * can't be read throws rather than answering none: a caller that would take
 * "none" as "removed" must not take a failed read for it.
 */
function findWalletRecordByAddressStrict(address) {
  const meta = readVaultMetaStrict();
  return meta ? findWalletRecordByAddress(address, meta) : null;
}

/**
 * vault-meta.json as the core wrote it, read directly (Codex rounds 6 and 7
 * on #1563): null only when there is no such file and no vault (no
 * accounts). A file, or a directory, that can't be read throws, so "no
 * account" is never a failed read's answer (`existsSync` answers false for
 * both). So does a missing file while the vault exists, or beside a
 * `.unreadable` copy: the core moves a damaged file aside and lists no
 * accounts, which is metadata unavailable, not accounts removed.
 */
function readVaultMetaStrict() {
  const metaPath = getVaultMetaPath();
  let text;
  try {
    text = fs.readFileSync(metaPath, 'utf-8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    const movedAside = fs.existsSync(`${metaPath}.unreadable`);
    const vault = fs.existsSync(path.join(getIdentityDataDir(), VAULT_FILE));
    if (movedAside || vault) {
      throw Object.assign(new Error("The wallet's account list is unavailable"), { code: 'ACCOUNTS_UNAVAILABLE' });
    }
    return null;
  }
  return JSON.parse(text);
}

function findWalletRecordByAddress(address, meta = getVaultMeta()) {
  if (!meta || typeof address !== 'string' || !address) return null;
  const wanted = address.toLowerCase();
  // The very row with that address, normalized (the main wallet's address
  // from `addresses.userWallet`), never another row looked up again by its
  // index (Codex on #1564): two rows sharing an index keep their own names.
  // One row at a time, the first match returned: a malformed row elsewhere
  // in the list can't fail the lookup.
  for (const row of getWalletList(meta)) {
    if (!row || typeof row !== 'object') continue;
    const wallet = normalizedRecord(row, meta);
    if (typeof wallet.address === 'string' && wallet.address.toLowerCase() === wanted) return wallet;
  }
  return null;
}

/**
 * Get list of derived user wallets, from the core (`accounts.list`): mnemonic
 * accounts' addresses derived while the vault is unlocked, the stored ones
 * otherwise; the first list's default written once. `caller` is `'chrome'`
 * for the chrome's request, null for main's own.
 * @returns {Promise<Array<{index: number, name: string, address: string, type: string}>>}
 */
async function getDerivedWallets(caller = null) {
  return vaultBackend.accounts.list(caller);
}

/**
 * Refuse a device account address that is malformed or already in the
 * wallet list, or a wallet list that doesn't exist yet: main's check before
 * it asks the phone (the core checks again as it adds the record).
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
 * Add a Ledger account through the core (freedom-core design 0016,
 * `ledger.add`, LDG-3).
 *
 * The chrome names the account by its derivation scheme and index, never
 * by an address: the core reads the address at that path from the device
 * with the display on, the user confirms it on the Ledger, and the core
 * writes the record (`matched`) with the device's address
 * (wallet/ledger/core-accounts.js). Main doesn't call `accounts.add_ledger`
 * here, and takes no address from the chrome.
 *
 * @param {string} name - Display name ('' → auto "Ledger N")
 * @param {string} scheme - 'live' or 'legacy' (core-accounts.js)
 * @param {number} index - The account's index in that scheme
 * @returns {Promise<{index: number, name: string, address: string, type: string, path: string, addressCheck: string}>}
 */
async function addLedgerWalletFromDevice(name, scheme, index) {
  const { addAccount } = require('./wallet/ledger/core-accounts');
  return addAccount({ name, scheme, index });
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
 * Add a remote (phone / other device) account, signing over openlv.
 *
 * The address must come from the phone, not the chrome (freedom-core
 * design 0012, "One scan"). Main runs the connect job in the window's own
 * phone panel and keeps the phone's answer (wallet/remote/bridge.js
 * `addFromConnectAnswer`). It adds only an address the phone answered to
 * the latest connect job of `windowId`, the window whose chrome asked,
 * less than 10 minutes ago, and one account per answer; the core gets the
 * answer's copy of the address, never the chrome's. So a compromised
 * chrome can't plant an address the phone didn't answer, and adding runs
 * no phone job: one scan. The answer is used up only once the core has
 * written the record: a refused or lost write leaves it, so the chrome can
 * try the add again without a new scan, within those 10 minutes. The record starts `unchecked` (the core writes no
 * `addressCheck`). The phone shows it holds the account when the account
 * is made a Safe owner (a new Safe refuses an unchecked phone owner, and
 * Check on Phone, `checkRemoteWallet`, matches it) or with the first phone
 * signature main verifies for it (wallet/signers.js).
 *
 * @param {string} name - Display name ('' → auto "Phone N")
 * @param {string} address - The phone's account the chrome picked
 * @param {number|null} windowId - The window of the chrome that asked
 * @returns {Promise<{index: number, name: string, address: string, type: string}>}
 */
async function addRemoteWallet(name, address, windowId) {
  // Malformed and duplicate addresses are refused first.
  assertDeviceWalletAddable(WALLET_TYPES.REMOTE, address);
  const { addFromConnectAnswer } = require('./wallet/remote/bridge');
  return addFromConnectAnswer(windowId, address, (answered) =>
    vaultBackend.accounts.addRemote({ name, address: answered })
  );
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
  return { ...record, addressCheck: await recordRemoteAddressCheck(index, matched) };
}

/**
 * Record what a device's answer showed about a device record: whether it
 * answered as the record's address (a Ledger: whether it derives the
 * address at the record's path). A `matched` record stays matched: a
 * later answer that doesn't match is another Ledger, or the phone on
 * another account, and every signature is checked against the record
 * anyway. Never deletes a record. The core keeps it on the record
 * (`accounts.record_address_check`).
 *
 * @param {string} type - A type in ADDRESS_CHECKED_TYPES
 * @param {number} index - Wallet index of the record
 * @param {boolean} matched
 * @returns {Promise<string|null>} The record's check state, or null if it isn't such a record
 */
async function recordAddressCheck(type, index, matched) {
  const before = getWalletRecord(index)?.addressCheck;
  const state = await vaultBackend.accounts.recordAddressCheck(type, index, matched);
  if (state && state !== before) notifyWalletRecordsChanged();
  return state;
}

/**
 * Tell every chrome window its copy of the wallet list is stale: a device's
 * answer changed a record's check, which the Safe owner warning, the new
 * Safe's owner list and the "Doesn't match" badge show (#1065). Only the
 * windows' own contents, not their guest pages: a page has no business
 * hearing when the user signed with a device.
 */
function notifyWalletRecordsChanged() {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.webContents.send(IPC.WALLET_RECORDS_CHANGED);
    } catch {
      // The window may be closing.
    }
  }
}

/** What a device said about a Ledger record (see recordAddressCheck). */
function recordLedgerAddressCheck(index, matched) {
  return recordAddressCheck(WALLET_TYPES.LEDGER, index, matched);
}

/** What the phone's answer showed about a phone record (see recordAddressCheck). */
function recordRemoteAddressCheck(index, matched) {
  return recordAddressCheck(WALLET_TYPES.REMOTE, index, matched);
}

/**
 * Get the active wallet index, read from the core's file (main's
 * synchronous lookups; the chrome's goes through `accounts.active`)
 * @returns {number}
 */
function getActiveWalletIndex() {
  const meta = getVaultMeta();
  return meta?.activeWalletIndex ?? 0;
}

/**
 * Set the active wallet index
 * @param {number} index - Wallet index to set as active
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 */
async function setActiveWalletIndex(index, caller = null) {
  await vaultBackend.accounts.setActive(index, caller);
}

/**
 * Create a new derived wallet: the core picks the next mnemonic index and
 * derives its address, and needs the vault unlocked.
 * @param {string} name - Wallet name
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 * @returns {Promise<{index: number, name: string, address: string}>}
 */
async function createDerivedWallet(name, caller = null) {
  return vaultBackend.accounts.addMnemonic(name, caller);
}

/**
 * Add a mnemonic account at an explicit derivation path, for wallets that
 * came from elsewhere (MetaMask, MEW, Ledger Live, or the user's own scheme).
 * The core derives it, refuses an invalid or reserved path and an address
 * already in the list, and needs the vault unlocked.
 *
 * @param {string} name - Display name ('' → auto "Wallet N")
 * @param {string} path - Derivation path
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 * @returns {Promise<{index: number, name: string, address: string, type: string, path: string}>}
 */
async function addWalletAtPath(name, path, caller = null) {
  return vaultBackend.accounts.addAtPath(name, path, caller);
}

/**
 * The address a derivation path gives, shown before the user adds the
 * account. Public data only; the key stays in the core.
 *
 * @param {string} path - Derivation path; invalid or reserved paths throw
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 * @returns {Promise<{path: string, address: string, existingName: string|null}>}
 */
async function previewWalletAtPath(path, caller = null) {
  return vaultBackend.accounts.previewPath(path, caller);
}

/**
 * What importing an account list's accounts would do (#1037): a row for
 * each, `same`, `rename` (with `from`), `add`, or `skip` with a `reason`,
 * from the identity core, which checks the accounts and works out each
 * Safe's address (`accounts.preview_import`). Nothing is saved.
 *
 * @param {Array<Object>} accounts - The file's accounts (wallet/account-list.js)
 * @returns {Promise<Array<Object>>}
 */
async function previewAccountListImport(accounts) {
  return vaultBackend.accounts.previewImport(accounts);
}

/**
 * Import an account list's accounts: the core plans it against the wallet
 * list as it is now and saves the renames and additions in one write
 * (`accounts.import`).
 *
 * @param {Array<Object>} accounts - The file's accounts (wallet/account-list.js)
 * @returns {Promise<Array<Object>>} The rows of what was done
 */
async function applyAccountListImport(accounts) {
  return vaultBackend.accounts.importList(accounts);
}

/**
 * Rename a derived wallet
 * @param {number} index - Wallet index
 * @param {string} newName - New wallet name
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 */
async function renameDerivedWallet(index, newName, caller = null) {
  await vaultBackend.accounts.rename(index, newName, caller);
}

/**
 * The Swarm publisher identities that still name account `walletIndex`:
 * the feed store is the core's (every hello names `swarm_stores`, design
 * 0015, D3 and D8), so the core's `getEthereumWalletIdentityReferences`
 * shell op answers with a promise, in the core's order (ICU root
 * collation), which main keeps.
 * @param {number} walletIndex
 * @returns {Promise<Array>}
 */
function getSwarmPublisherIdentityReferences(walletIndex) {
  return require('./swarm/feed-store').coreOps.getEthereumWalletIdentityReferences(walletIndex);
}

/**
 * Whether `accounts.remove` failed before the core ended anything: a refusal
 * (`invalid_argument`, whose `data.code`, when it set one, became the error's
 * code) or a request main never sent (`requirement_unmet`).
 */
function removalRefusedBeforeCleanup(err) {
  if (err?.code === 'requirement_unmet' || err?.code === 'invalid_argument') return true;
  return typeof err?.data?.code === 'string' && err.code === err.data.code;
}

/** The code of a removal refused while a Safe's work waits. */
const SAFE_PENDING_WORK = 'SAFE_PENDING_WORK';
const PENDING_SAFE_TX_TEXT =
  'This account has a multi-owner transaction waiting for signatures. Finish or discard it first.';
const PENDING_SAFE_MESSAGE_TEXT =
  'This account has a multi-owner signature request waiting. Finish or reject it first.';
const PENDING_SAFE_CLEANUP_TEXT =
  "Freedom couldn't finish ending an earlier multi-owner signature request for this account, so nothing was removed. Try again.";
const PENDING_SAFE_UNKNOWN_TEXT =
  "Freedom couldn't check this account's waiting multi-owner transactions, so nothing was removed. Try again.";
const REMOVAL_UNREADABLE_TEXT =
  "Freedom couldn't read this account's details, so nothing was removed. Try again.";
const REMOVAL_UNKNOWN_TEXT = "This account isn't in your wallet.";
const REMOVAL_HELD_UNKNOWN_TEXT =
  "Freedom couldn't check this account's payments that haven't gone through, so nothing was removed. Try again.";
/** The code of a removal refused because main couldn't be sure which account it is. */
const ACCOUNT_UNKNOWN = 'ACCOUNT_UNKNOWN';

/**
 * Why account `index` can't be removed now, or null: the account, or a Safe
 * it is or owns, has work parked in main or the core, a half-signed SafeTx
 * (the core's pending store, read authoritatively: a store it can't read is
 * refused too, never taken as empty) or a SafeMessage session
 * (core-messages.js). Removing it would discard that work, which only its
 * own board may do. An activation or execution held in the intent journal
 * doesn't block it: the panel says what stays possible (`heldWorkOf`).
 */
async function pendingSafeWork(index, record) {
  if (!record) return null;
  const meta = getVaultMeta();
  const safes =
    record.type === WALLET_TYPES.SAFE
      ? [index]
      : (meta ? getWalletList(meta) : [])
          .filter((wallet) => wallet.type === WALLET_TYPES.SAFE && Array.isArray(wallet.owners) && wallet.owners.includes(index))
          .map((wallet) => wallet.index);
  const pendingStore = require('./wallet/safe/pending-store');
  for (const safeIndex of safes) {
    // A live request blocks the removal; an ended one whose cleanup failed
    // before is ended again now, and blocks it only if that fails again.
    let session;
    try {
      session = await require('./wallet/safe/core-messages').settleEnded(safeIndex);
    } catch {
      return PENDING_SAFE_CLEANUP_TEXT;
    }
    if (session === 'live') return PENDING_SAFE_MESSAGE_TEXT;
    // The core's pending store, the one the removal clears, read now: an
    // answer it can't give is no answer, and the removal waits for one.
    let entry;
    try {
      entry = await pendingStore.readPending(safeIndex);
    } catch {
      return PENDING_SAFE_UNKNOWN_TEXT;
    }
    if (entry) return PENDING_SAFE_TX_TEXT;
  }
  return null;
}

/**
 * Main's record of account `index`, read from vault-meta.json, which the
 * core writes: null when the file has no such account (or there is no
 * file). A file that is there and can't be read throws ACCOUNT_UNKNOWN: a
 * removal never goes ahead on a guess at what the account is.
 */
function removalRecordOf(index) {
  let meta;
  try {
    meta = readVaultMetaStrict();
  } catch {
    throw Object.assign(new Error(REMOVAL_UNREADABLE_TEXT), { code: ACCOUNT_UNKNOWN });
  }
  return meta ? getWalletRecord(index, meta) : null;
}

/** The Safe in main's records that names account `index` as an owner, or null. */
function safeOwning(index) {
  const meta = getVaultMeta();
  return (
    (meta ? getWalletList(meta) : []).find(
      (wallet) => wallet.type === WALLET_TYPES.SAFE && Array.isArray(wallet.owners) && wallet.owners.includes(index)
    ) ?? null
  );
}

// Removals, one at a time (Codex round 5 on #1563): each reads its account,
// and whether a Safe owns it, only once the one before has ended, so the
// owner relationship it checks is still the core's when it asks.
let removalTurn = Promise.resolve();

const sameAccount = (a, b) =>
  a?.type === b?.type && String(a?.address ?? '').toLowerCase() === String(b?.address ?? '').toLowerCase();


/**
 * An account's removal asked in the requesting chrome window's approvals
 * panel (wallet-approvals.js `confirmAccountRemoval`), from main's own
 * record of it: what adds it back (the recovery phrase, at its own path or
 * not, the Ledger, the phone; a Safe's setup only from an exported account
 * list), and what the journal still holds of it. The chrome's own
 * confirmation decides nothing. Throws the panel's refusal.
 */
async function confirmRemoval(index, record, sender) {
  let held;
  try {
    held = await require('./wallet/held-work').heldWorkOf(record);
  } catch {
    throw Object.assign(new Error(REMOVAL_HELD_UNKNOWN_TEXT), { code: SAFE_PENDING_WORK });
  }
  const { DEPLOY_CHAIN_ID } = require('./wallet/safe/core-accounts');
  const answer = await require('./approvals/wallet-approvals').getWalletApprovals().confirmAccountRemoval({
    sender,
    index,
    account: { type: record.type, address: record.address ?? null, path: record.path ?? null },
    ...(record.type === WALLET_TYPES.SAFE
      ? { chainId: DEPLOY_CHAIN_ID, safe: { address: record.address, owners: record.owners, threshold: record.threshold } }
      : {}),
    held,
  });
  if (answer?.approved !== true) {
    throw Object.assign(new Error(answer?.error || 'User rejected the request'), { code: answer?.code || 'USER_REJECTED' });
  }
}

/**
 * Delete a derived wallet, through the core (`accounts.remove`, design 0013),
 * which refuses the main wallet, a missing index, a Safe's owner and an
 * account the Swarm feeds still name (main's feed store finds those, and
 * passes them), then ends a Safe's open approvals, clears its pending
 * SafeTx (safe-pending.json, the core's from PRF-6(d)), forgets the
 * account's dApp grants (main's copy follows `approval.changed`) and
 * removes the record, in one request.
 *
 * Removals run one at a time. A Safe's exclusion is main's: taken before
 * the request, refused (SAFE_BUSY) while one of its steps runs, a send has
 * reserved it or an activation is in flight, and released after. Under it,
 * main refuses the removal (SAFE_PENDING_WORK) while the account, or a
 * Safe it is or owns, has a half-signed SafeTx or a SafeMessage session
 * waiting (`pendingSafeWork`): that work is its board's to finish or
 * discard, never a deletion's. A Safe's owner is refused by main itself.
 * Any other account the chrome asks to remove is then asked in the
 * window's approvals panel (`confirmRemoval`), and removed only on that
 * approval; what the journal still holds of it is said there, and blocks
 * nothing. Its half-signed state in main, keyed by wallet index (its
 * approval record, the SafeMessage session, and main's copy of its pending
 * entry), goes once the record has: a later account that reuses the index
 * must neither inherit nor be blocked by it.
 *
 * A removal that fails after it may have reached the core's cleanup (a
 * `storage` or `not_moved` answer from a later step, or no answer at all)
 * may have ended the Safe's approvals and cleared its pending SafeTx in the
 * core while the account stays: main drops its approval record too, so a
 * Ledger owner's next step asks for the SafeTx to be confirmed again, and
 * reads the pending entry again. A refusal the core answers before any
 * cleanup (`invalid_argument`, carried as its `data.code`) and a request
 * never sent (`requirement_unmet`) leave them.
 *
 * @param {number} index - Wallet index (cannot be 0)
 * @param {'chrome'|null} [caller] - the chrome's request, or main's own
 * @param {object} [options]
 * @param {object} [options.sender] - the asking chrome's webContents: its
 *   window's panel asks for a Safe's removal
 */
async function deleteDerivedWallet(index, caller = null, options = {}) {
  const run = removalTurn.then(
    () => deleteInTurn(index, caller, options),
    () => deleteInTurn(index, caller, options)
  );
  removalTurn = run.catch(() => {});
  return run;
}

async function deleteInTurn(index, caller, { sender = null } = {}) {
  // The core's feed store answers with a promise.
  const references =
    Number.isInteger(index) && index >= 0 ? await getSwarmPublisherIdentityReferences(index) : [];
  // Main's record of the account, read once (Codex round 4 on #1563): the
  // one identity the exclusion, the checks and the panel use. None in the
  // file: the core's list says whether there is one (and an older core
  // refuses that read as it refuses the removal); either way nothing is
  // removed on main's guess.
  const record = removalRecordOf(index);
  if (!record) {
    const listed = await getDerivedWallets(caller);
    const there = Array.isArray(listed) && listed.some((wallet) => wallet?.index === index);
    throw Object.assign(new Error(there ? REMOVAL_UNREADABLE_TEXT : REMOVAL_UNKNOWN_TEXT), { code: ACCOUNT_UNKNOWN });
  }
  const isSafe = record.type === WALLET_TYPES.SAFE;
  // Lazy requires (the Safe modules are dependency-light) keep the Safe
  // stack out of ordinary wallet operations.
  const safeApprovals = isSafe ? require('./wallet/safe/safe-approvals') : null;
  const deletion = safeApprovals ? safeApprovals.beginDeletion(index, record.address) : null;
  try {
    // Under the exclusion, still the same account.
    if (isSafe && !sameAccount(record, removalRecordOf(index))) {
      throw Object.assign(new Error(REMOVAL_UNREADABLE_TEXT), { code: ACCOUNT_UNKNOWN });
    }
    const waiting = await pendingSafeWork(index, record);
    if (waiting) throw Object.assign(new Error(waiting), { code: SAFE_PENDING_WORK });
    // A Safe's owner is refused here, never sent to the core on a check it
    // might no longer hold (Codex round 5 on #1563).
    const owner = index === 0 ? null : safeOwning(index);
    if (owner) {
      throw Object.assign(new Error(`This account is an owner of "${owner.name}" — delete that Safe account first`), {
        code: 'SAFE_OWNER',
      });
    }
    // The chrome's removal of any other account is the panel's to decide;
    // the main wallet the core refuses without asking.
    if (caller === 'chrome' && index !== 0) await confirmRemoval(index, record, sender);
    try {
      await vaultBackend.accounts.remove(index, references, caller);
    } catch (err) {
      if (isSafe && !removalRefusedBeforeCleanup(err)) {
        require('./wallet/safe/approval-records').forget(index);
        await require('./wallet/safe/pending-store').refreshPending(index);
      }
      throw err;
    }
    if (isSafe) {
      require('./wallet/safe/approval-records').forget(index);
      require('./wallet/safe/core-messages').discardSession(index);
      require('./wallet/safe/pending-store').forgetPending(index);
      require('./wallet/safe/execution-holds').getExecutionHolds().forget(index);
    }
  } finally {
    deletion?.release();
  }
}

/**
 * Get active wallet address
 * @returns {Promise<string|null>}
 */
async function getActiveWalletAddress() {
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

  // An account at a path of its own: the core's list derives it there.
  if (record?.path) {
    const listed = await vaultBackend.accounts.list();
    return listed.find((wallet) => wallet.index === activeIndex)?.address ?? null;
  }

  const derived = await deriveAddresses({ accounts: [activeIndex] });
  if (derived) {
    return derived.user_wallets[0].address;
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
  // Quick unlock stays on through the change (design 0013).
  await require('./quick-unlock').changePasswordKeepingQuickUnlock(currentPassword, newPassword);
  console.log('[IdentityManager] Vault password changed');
}

/**
 * Delete vault (dangerous!)
 * @param {string} password - Must verify password
 */
async function deleteVaultData(password) {
  await vaultBackend.deleteVault(password);
  injectedNodes = { bee: false, ipfs: false, radicle: false };
  console.log('[IdentityManager] Vault deleted');
}

/**
 * Startup repair (K-3): the vault and the quick-unlock credential an older
 * build wrote with the umask's mode (usually 0644) become owner-only,
 * through a no-follow descriptor, so a link planted at either name is left
 * alone. The core writes the vault (an atomic 0600 replace) and tightens an
 * older one at its own startup too; quick-unlock.js reads the vault and
 * reads and writes the credential through the same directory handle as here.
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

/** What the chrome may ask of an import: a passphrase and a path, no more. */
function importOptionsFrom(options) {
  return { passphrase: options?.passphrase ?? '', path: options?.path ?? null };
}

/**
 * The renderer's `userKnowsPassword` for a new vault (its setup choice),
 * which the core writes into vault-meta.json and requires as a boolean:
 * absent means true, the reference's default; anything else that isn't a
 * boolean is refused here, "Invalid parameters".
 */
function knowsPasswordFrom(value) {
  if (value === undefined) return true;
  if (typeof value !== 'boolean') throw new Error('Invalid parameters');
  return value;
}

/**
 * Register IPC handlers for identity operations. The chrome's vault-meta
 * requests go to the core as the chrome's (`'chrome'`); the device, phone
 * and Safe additions stay main's own, after its checks.
 */
function registerIdentityIpc() {
  repairIdentityFiles();

  // Generate mnemonic (without saving vault)
  ipcMain.handle(IPC.IDENTITY_GENERATE_MNEMONIC, async (_event, strength) => {
    try {
      const mnemonic = await vaultBackend.generateMnemonic(strength);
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
        const knows = knowsPasswordFrom(userKnowsPassword);
        const mnemonic = await createNewVault(password, strength, knows);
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
        const result = await importExistingMnemonic(
          password,
          mnemonic,
          knowsPasswordFrom(userKnowsPassword),
          importOptionsFrom(options)
        );
        return { success: true, ...result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
  );

  // The address an import would give, before anything is saved
  ipcMain.handle(IPC.IDENTITY_PREVIEW_IMPORT, async (_event, mnemonic, options) => {
    try {
      return { success: true, ...(await previewImport(mnemonic, importOptionsFrom(options))) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get vault metadata (setup type, etc.), the core's file; null without
  // one, or when the core can't answer (as an unreadable file read before).
  ipcMain.handle('identity:get-vault-meta', async () => {
    try {
      return await vaultBackend.accounts.meta('chrome');
    } catch (err) {
      console.warn('[IdentityManager] Vault metadata not read:', err.message);
      return null;
    }
  });

  // Unlock vault
  ipcMain.handle(IPC.IDENTITY_UNLOCK, async (_event, password) => {
    try {
      await unlockVault(password);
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
      // The core verifies the password, then needs the vault unlocked.
      return { success: true, ...(await exportRecoveryPhrase(password)) };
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
      const privateKey = await exportPrivateKeyForAccount(accountIndex, password);
      return { success: true, privateKey };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Change password
  ipcMain.handle(IPC.IDENTITY_CHANGE_PASSWORD, async (_event, currentPassword, newPassword) => {
    try {
      await changeVaultPassword(currentPassword, newPassword);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete vault
  ipcMain.handle(IPC.IDENTITY_DELETE_VAULT, async (_event, password) => {
    try {
      await deleteVaultData(password);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Validate mnemonic (for import form)
  ipcMain.handle(IPC.IDENTITY_VALIDATE_MNEMONIC, async (_event, mnemonic) => {
    try {
      return { valid: await vaultBackend.validateMnemonic(mnemonic) };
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
      const wallets = await getDerivedWallets('chrome');
      return { success: true, wallets };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Get active wallet index
  ipcMain.handle('wallet:get-active-index', async () => {
    try {
      const index = await vaultBackend.accounts.active('chrome');
      return { success: true, index };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Set active wallet
  ipcMain.handle('wallet:set-active-wallet', async (_event, index) => {
    try {
      await setActiveWalletIndex(index, 'chrome');
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Create new derived wallet
  ipcMain.handle('wallet:create-derived-wallet', async (_event, name) => {
    try {
      const wallet = await createDerivedWallet(name, 'chrome');
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Preview the address of a derivation path before adding it
  ipcMain.handle('wallet:preview-wallet-at-path', async (_event, path) => {
    try {
      const preview = await previewWalletAtPath(path, 'chrome');
      return { success: true, ...preview };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Add a mnemonic account at an explicit derivation path
  ipcMain.handle('wallet:add-wallet-at-path', async (_event, name, path) => {
    try {
      const wallet = await addWalletAtPath(name, path, 'chrome');
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Add a Ledger hardware-wallet account (design 0016, `ledger.add`): the
  // chrome sends (name, scheme, index), and the core reads the address from
  // the device, for the user to confirm there, and writes the record.
  ipcMain.handle('wallet:add-ledger-wallet', async (_event, name, scheme, index) => {
    try {
      const wallet = await addLedgerWalletFromDevice(name, scheme, index);
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // Add a remote (phone) account: one the phone answered to the sender
  // window's latest connect job.
  ipcMain.handle('wallet:add-remote-wallet', async (event, name, address) => {
    try {
      const wallet = await addRemoteWallet(name, address, chromeWindowIdOf(event?.sender));
      return { success: true, wallet };
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
  });

  // Check an existing phone account on the phone (#1078), for the window
  // that asked (APS-4): the check's code shows in its phone panel.
  ipcMain.handle(
    'wallet:check-remote-wallet',
    forSenderWindow(async (_event, index) => {
      try {
        const wallet = await checkRemoteWallet(index);
        return { success: true, wallet };
      } catch (err) {
        return { success: false, error: err.message, code: err.code };
      }
    })
  );

  // Rename wallet
  ipcMain.handle('wallet:rename-wallet', async (_event, index, newName) => {
    try {
      await renameDerivedWallet(index, newName, 'chrome');
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete wallet
  // A Safe's removal is asked in the asking window's approvals panel; its
  // refusal comes back coded, for the chrome to say nothing more of.
  const DELETE_CODES = new Set([SAFE_PENDING_WORK, 'USER_REJECTED', 'NO_WINDOW', 'LIMIT_EXCEEDED', ACCOUNT_UNKNOWN]);
  ipcMain.handle('wallet:delete-wallet', async (event, index) => {
    try {
      await deleteDerivedWallet(index, 'chrome', { sender: event?.sender ?? null });
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message, ...(DELETE_CODES.has(err?.code) ? { code: err.code } : {}) };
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
  registerIdentityIpc,

  // Vault operations
  hasVault,
  isVaultUnlocked,
  createNewVault,
  importExistingMnemonic,
  previewImport,
  unlockVault,
  quickUnlockVault,
  lockVault,
  exportRecoveryPhrase,
  quickExportRecoveryPhrase,
  assertPrivateKeyExportable,
  exportPrivateKeyForAccount,
  quickExportPrivateKeyForAccount,
  changeVaultPassword,
  deleteVaultData,

  // Public key data (the core signs; design 0002)
  deriveAddresses,
  getBeeWalletAddress,
  getPublicBeeWallet,
  getPublisherAddress,

  // Multi-wallet operations
  WALLET_TYPES,
  HARDWARE_INDEX_BASE,
  isHardwareWalletIndex,
  hasVaultKey,
  getWalletRecord,
  findWalletRecordByAddress,
  findWalletRecordByAddressStrict,
  readVaultMetaStrict,
  getDerivedWallets,
  getActiveWalletIndex,
  setActiveWalletIndex,
  createDerivedWallet,
  addWalletAtPath,
  previewWalletAtPath,
  addLedgerWalletFromDevice,
  getLedgerRecordsToCheck,
  recordLedgerAddressCheck,
  addRemoteWallet,
  ADDRESS_CHECK,
  checkRemoteWallet,
  recordRemoteAddressCheck,
  renameDerivedWallet,
  previewAccountListImport,
  applyAccountListImport,
  deleteDerivedWallet,
  getActiveWalletAddress,

  // Identity injection
  setBeeLifecycle,
  reencryptBeeKeystore,
  setRadicleLifecycle,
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

  // Data directories
  getIdentityDataDir,
  getAntDataDir,
  getIpfsDataDir,
  getRadicleDataDir,

  // For tests: the retry schedule of a Radicle identity change.
  RADICLE_CHANGE_RETRY_MS,
  _internal: { radicleChangeRetry },
};

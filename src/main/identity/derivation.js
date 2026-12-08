/**
 * Unified key derivation from BIP-39 mnemonic
 *
 * Derives all node identities from a single mnemonic:
 * - Ethereum keys (secp256k1) via BIP-44
 * - Ed25519 keys via SLIP-0010
 */

const { createHash } = require('crypto');
const { mnemonicToSeedSync, validateMnemonic, generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english.js');
const { HDNodeWallet, Mnemonic } = require('ethers');

// SLIP-0010 for Ed25519 derivation
const { HDKey } = require('micro-key-producer/slip10.js');

// Derivation paths
// Using custom coin types for Ed25519 to avoid conflicts
// 73404 = "RAD" in ASCII (R=82, A=65, D=68 -> 82*1000 + 65*10 + 68 = nah, just picked unique numbers)
// These are in the "unregistered" range (>= 0x80000000 is hardened)
const PATHS = {
  // Ethereum (secp256k1) - standard BIP-44
  USER_WALLET: "m/44'/60'/0'/0/0",      // Account 0 - main user wallet
  BEE_WALLET: "m/44'/60'/0'/0/1",       // Account 1 - Bee node wallet

  // Ed25519 via SLIP-0010 - custom coin types
  // All segments must be hardened for Ed25519
  RADICLE: "m/44'/73404'/0'/0'/0'",     // Radicle DID
  IPFS: "m/44'/73405'/0'/0'/0'",        // IPFS PeerID

  // Swarm publisher keys (secp256k1) - dedicated namespace for feed signing.
  // Counter-numbered (before #1155): m/44'/73406'/{originIndex}'/0/0
  // Per site: m/44'/73406'/{a}'/{b}'/{c}'/{n}', see sitePublisherKeyPath
  SWARM_PUBLISHER: "m/44'/73406'",       // base path (without trailing segments)

  // Page encryption keys (secp256k1) - one per site, for key agreement only.
  // m/44'/73407'/{a}'/{b}'/{c}', where a, b, c come from the site's
  // permission key (see siteEncryptionKeyPath)
  SWARM_ENCRYPTION: "m/44'/73407'",      // base path (without trailing segments)
};

// Domain separation for the hash that turns a site into its key path. The
// path, and so the key, must never change for a site: anything encrypted to
// the key would become unreadable. Changing this string, the hash, or the
// way the permission key is formed is therefore a breaking change. The label
// is vendor-neutral on purpose: the Swarm provider API's encryption
// extension (SWIP) specifies this recipe, so every browser that follows it
// derives the same key for a site from the same recovery phrase.
const SITE_ENCRYPTION_KEY_DOMAIN = 'swarm-provider/encryption-key/v1\n';

// The same for a site's publisher keys (#1155): the recipe the Swarm
// provider SWIP specifies, so a restored recovery phrase gives a site the
// same signing keys, and so the same feeds, in any browser that follows it.
// Changing it changes the owner of every feed those keys signed.
const SITE_PUBLISHER_KEY_DOMAIN = 'swarm-provider/publisher-key/v1\n';

// A wallet account at an explicit path may not sit on a key Freedom already
// uses for something else: a dApp could then ask that key to sign, and
// Settings could export it. Every namespace in PATHS other than the user's
// own m/44'/60' wallets belongs here, including the per-site encryption keys,
// which must only ever be used for key agreement.
const RESERVED_WALLET_PATH_PREFIXES = [
  "m/44'/73404'",
  "m/44'/73405'",
  PATHS.SWARM_PUBLISHER,
  PATHS.SWARM_ENCRYPTION,
];
const MAX_WALLET_PATH_DEPTH = 10;
const MAX_WALLET_PATH_INDEX = 0x7fffffff;
const INVALID_WALLET_PATH = "Enter a path like m/44'/60'/0'/0/0";

/**
 * What keys come from: the BIP-39 words, plus the passphrase when the seed has
 * one. A passphrase is used exactly as typed, so it must not be trimmed or
 * lowercased: every string gives a valid wallet, with no error for a wrong one.
 * A bare string is a seed with no passphrase.
 * @typedef {string|{mnemonic: string, passphrase?: string}} SeedSecret
 */

/**
 * @param {SeedSecret} secret
 * @returns {{mnemonic: string, passphrase: string}}
 */
function readSeedSecret(secret) {
  const { mnemonic, passphrase = '' } =
    typeof secret === 'string' ? { mnemonic: secret } : (secret ?? {});
  if (!isValidMnemonic(mnemonic)) {
    throw new Error('Invalid mnemonic');
  }
  if (typeof passphrase !== 'string') {
    throw new Error('Passphrase must be text');
  }
  // A lone UTF-16 surrogate can't be encoded as UTF-8. ethers replaces it and
  // derives an address, @scure/bip39 throws, so a preview could show a wallet
  // that the vault then can't open. Refuse it here, before either runs.
  if (!passphrase.isWellFormed()) {
    throw new Error('Passphrase contains a character that cannot be used');
  }
  return { mnemonic, passphrase };
}

/**
 * Generate a new BIP-39 mnemonic
 * @param {number} strength - Entropy bits (128 = 12 words, 256 = 24 words)
 * @returns {string} Space-separated mnemonic words
 */
function createMnemonic(strength = 256) {
  return generateMnemonic(wordlist, strength);
}

/**
 * Validate a BIP-39 mnemonic
 * @param {string} mnemonic - Space-separated mnemonic words
 * @returns {boolean} True if valid
 */
function isValidMnemonic(mnemonic) {
  if (!mnemonic || typeof mnemonic !== 'string') return false;
  return validateMnemonic(mnemonic, wordlist);
}

/**
 * Derive all keys from a seed
 * @param {SeedSecret} secret
 * @returns {Object} All derived keys and identities
 */
function deriveAllKeys(secret) {
  const seed = getSeed(secret);

  // Derive Ethereum keys (secp256k1) via ethers.js
  const userWallet = deriveEthereumKey(secret, PATHS.USER_WALLET);
  const beeWallet = deriveEthereumKey(secret, PATHS.BEE_WALLET);

  // Derive Ed25519 keys via SLIP-0010
  const radicleKey = deriveEd25519Key(seed, PATHS.RADICLE);
  const ipfsKey = deriveEd25519Key(seed, PATHS.IPFS);
  // The BIP-39 seed opens every key above; nothing needs it past here (K-1).
  seed.fill(0);

  return {
    userWallet,
    beeWallet,
    radicleKey,
    ipfsKey,
  };
}

/**
 * Derive an Ethereum key at a specific BIP-44 path
 * @param {SeedSecret} secret
 * @param {string} path - Derivation path (e.g., "m/44'/60'/0'/0/0")
 * @returns {Object} { privateKey, publicKey, address }
 */
function deriveEthereumKey(secret, path) {
  const { mnemonic, passphrase } = readSeedSecret(secret);
  // Create Mnemonic object and derive HD wallet at specific path
  const mnemonicObj = Mnemonic.fromPhrase(mnemonic, passphrase);
  const wallet = HDNodeWallet.fromMnemonic(mnemonicObj, path);

  return {
    privateKey: wallet.privateKey,         // 0x-prefixed hex
    publicKey: wallet.publicKey,           // 0x-prefixed hex (compressed)
    address: wallet.address,               // 0x-prefixed checksummed address
    path,
  };
}

/**
 * Derive a user wallet at a specific account index
 * Uses BIP-44 path: m/44'/60'/{accountIndex}'/0/0
 * Account 0 is the main wallet, accounts 1+ are additional wallets
 * @param {SeedSecret} secret
 * @param {number} accountIndex - Account index (0, 1, 2, ...)
 * @returns {Object} { privateKey, publicKey, address, path, accountIndex }
 */
function deriveUserWallet(secret, accountIndex = 0) {
  if (typeof accountIndex !== 'number' || accountIndex < 0 || !Number.isInteger(accountIndex)) {
    throw new Error('Account index must be a non-negative integer');
  }

  const path = `m/44'/60'/${accountIndex}'/0/0`;
  const wallet = deriveEthereumKey(secret, path);

  return {
    ...wallet,
    accountIndex,
  };
}

/**
 * Normalize a user-supplied wallet path to its canonical `m/...` form.
 * Ledger's format (no leading `m/`) is accepted. Numbers are rewritten
 * without leading zeros, so `m/044'/...` cannot slip past the reserved-path
 * check while still deriving the same key.
 * @param {string} path
 * @returns {string} Canonical path, e.g. "m/44'/60'/0'/0/0"
 */
function normalizeWalletPath(path) {
  if (typeof path !== 'string') {
    throw new Error(INVALID_WALLET_PATH);
  }
  const trimmed = path.trim();
  const segments = (trimmed.startsWith('m/') ? trimmed.slice(2) : trimmed).split('/');
  if (segments.length > MAX_WALLET_PATH_DEPTH) {
    throw new Error(INVALID_WALLET_PATH);
  }
  const normalized = segments.map((segment) => {
    const match = /^(\d{1,10})('?)$/.exec(segment);
    if (!match || Number(match[1]) > MAX_WALLET_PATH_INDEX) {
      throw new Error(INVALID_WALLET_PATH);
    }
    return `${Number(match[1])}${match[2]}`;
  });
  return `m/${normalized.join('/')}`;
}

/**
 * Derive a user wallet at an explicit path, for accounts that don't follow
 * Freedom's default `m/44'/60'/{accountIndex}'/0/0` scheme. Every derivation
 * re-checks the path, signing included, because the path comes back from
 * vault-meta.json, which sits outside the encrypted vault.
 * @param {SeedSecret} secret
 * @param {string} path - Derivation path, with or without the leading `m/`
 * @returns {Object} { privateKey, publicKey, address, path } with `path` canonical
 */
function deriveWalletAtPath(secret, path) {
  const normalized = normalizeWalletPath(path);
  if (normalized === PATHS.BEE_WALLET) {
    throw new Error("This path is your Swarm node's wallet, so it can't be added as an account");
  }
  if (isReservedPrefix(normalized)) {
    throw new Error("This path is reserved for Freedom's node, publishing and encryption keys");
  }
  return deriveEthereumKey(secret, normalized);
}

function isReservedPrefix(normalized) {
  return RESERVED_WALLET_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

/**
 * Whether deriveWalletAtPath refuses `path` because Freedom uses the key there
 * for something else (the Swarm node's wallet, publishing or encryption), as
 * opposed to the path being malformed, which this reports as false.
 * @param {string} path
 * @returns {boolean}
 */
function isReservedWalletPath(path) {
  let normalized;
  try {
    normalized = normalizeWalletPath(path);
  } catch {
    return false;
  }
  return normalized === PATHS.BEE_WALLET || isReservedPrefix(normalized);
}

/**
 * Derive an Ed25519 key at a specific SLIP-0010 path
 * @param {Uint8Array} seed - BIP-39 seed bytes
 * @param {string} path - Derivation path (must be all hardened for Ed25519)
 * @returns {Object} { privateKey, publicKey, path }
 */
function deriveEd25519Key(seed, path) {
  // micro-key-producer's slip10 HDKey for Ed25519 derivation
  const master = HDKey.fromMasterSeed(seed);
  const derived = master.derive(path);

  return {
    privateKey: derived.privateKey,        // Uint8Array (32 bytes)
    publicKey: derived.publicKeyRaw,       // Uint8Array (32 bytes) - raw, without prefix
    path,
  };
}

/**
 * Derive a Swarm publisher key at a specific origin index.
 * Uses BIP-44 path: m/44'/73406'/{originIndex}'/0/0
 * These are dedicated secp256k1 keys for feed signing — separate from
 * the user wallet, Bee wallet, and all other identity namespaces.
 * @param {SeedSecret} secret
 * @param {number} originIndex - Origin index (0, 1, 2, ...)
 * @returns {Object} { privateKey, publicKey, address, path, originIndex }
 */
function derivePublisherKey(secret, originIndex) {
  if (typeof originIndex !== 'number' || originIndex < 0 || !Number.isInteger(originIndex)) {
    throw new Error('Origin index must be a non-negative integer');
  }

  const path = `${PATHS.SWARM_PUBLISHER}/${originIndex}'/0/0`;
  const key = deriveEthereumKey(secret, path);

  return {
    ...key,
    originIndex,
  };
}

/**
 * The derivation path of a site's encryption key. Three hardened indexes
 * (93 bits) taken from a SHA-256 of the site's permission key, so that two
 * sites practically never share a key, and the same recovery phrase gives
 * the same key for a site on any device, with no stored index.
 * @param {string} site - The site's permission key (e.g. 'myapp.eth')
 * @returns {string} m/44'/73407'/{a}'/{b}'/{c}'
 */
function siteEncryptionKeyPath(site) {
  return `${PATHS.SWARM_ENCRYPTION}/${siteHardenedIndexes(SITE_ENCRYPTION_KEY_DOMAIN, site)}`;
}

/**
 * Three hardened path indexes for a site: the first three big-endian 32-bit
 * words of SHA-256(domain + site), each with its top bit cleared.
 * @returns {string} "{a}'/{b}'/{c}'"
 */
function siteHardenedIndexes(domain, site) {
  if (typeof site !== 'string' || site.length === 0) {
    throw new Error('Site must be a non-empty string');
  }
  const digest = createHash('sha256').update(domain + site, 'utf8').digest();
  return [0, 4, 8].map((offset) => `${digest.readUInt32BE(offset) & 0x7fffffff}'`).join('/');
}

/**
 * The derivation path of a site's publisher key number `index` (0 for the
 * site's first app-scoped identity, 1 for its second, ...). Restoring the
 * recovery phrase restores each one, found by trying index 0, 1, 2, ...
 * @param {string} site - The site's permission key (e.g. 'myapp.eth')
 * @param {number} index - The site's identity number
 * @returns {string} m/44'/73406'/{a}'/{b}'/{c}'/{index}'
 */
function sitePublisherKeyPath(site, index) {
  if (!Number.isInteger(index) || index < 0 || index > 0x7fffffff) {
    throw new Error('Site key index must be an integer from 0 to 2^31 - 1');
  }
  return `${PATHS.SWARM_PUBLISHER}/${siteHardenedIndexes(SITE_PUBLISHER_KEY_DOMAIN, site)}/${index}'`;
}

/**
 * Derive a site's publisher key number `index`: a secp256k1 key that signs
 * the site's feeds and single-owner chunks (an app-scoped identity).
 * Like every other key, it comes from the whole seed, passphrase included:
 * a wallet with a BIP-39 passphrase gets its own site keys, so the keys
 * follow the active wallet, and the words alone can't produce them. With no
 * passphrase the seed is the words' own, so these keys are the SWIP's.
 * @param {SeedSecret} secret
 * @param {string} site - The site's permission key
 * @param {number} index - The site's identity number
 * @returns {Object} { privateKey, publicKey, address, path }
 */
function deriveSitePublisherKey(secret, site, index) {
  return deriveEthereumKey(secret, sitePublisherKeyPath(site, index));
}

/**
 * Derive a site's encryption key: a secp256k1 key used only for key
 * agreement (ECDH) on behalf of that site, never for signing.
 * Like every other key, it comes from the whole seed, passphrase included.
 * @param {SeedSecret} secret
 * @param {string} site - The site's permission key
 * @returns {Object} { privateKey, publicKey, path }
 */
function deriveSiteEncryptionKey(secret, site) {
  const { privateKey, publicKey, path } = deriveEthereumKey(secret, siteEncryptionKeyPath(site));
  return { privateKey, publicKey, path };
}

/**
 * Get the BIP-39 seed (for direct use with SLIP-0010)
 * @param {SeedSecret} secret
 * @returns {Uint8Array} 64-byte seed
 */
function getSeed(secret) {
  const { mnemonic, passphrase } = readSeedSecret(secret);
  return mnemonicToSeedSync(mnemonic, passphrase);
}

module.exports = {
  readSeedSecret,
  createMnemonic,
  isValidMnemonic,
  deriveAllKeys,
  deriveEthereumKey,
  deriveEd25519Key,
  deriveUserWallet,
  normalizeWalletPath,
  isReservedWalletPath,
  deriveWalletAtPath,
  derivePublisherKey,
  siteEncryptionKeyPath,
  deriveSiteEncryptionKey,
  sitePublisherKeyPath,
  deriveSitePublisherKey,
  getSeed,
  PATHS,
};

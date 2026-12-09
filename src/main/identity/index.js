/**
 * Unified Identity Module
 *
 * Derives and manages all node identities from a single BIP-39 mnemonic.
 */

// Key derivation
const {
  createMnemonic,
  isValidMnemonic,
  deriveAllKeys,
  deriveEthereumKey,
  deriveEd25519Key,
  deriveUserWallet,
  deriveWalletAtPath,
  isReservedWalletPath,
  derivePublisherKey,
  siteEncryptionKeyPath,
  deriveSiteEncryptionKey,
  sitePublisherKeyPath,
  deriveSitePublisherKey,
  getSeed,
  PATHS,
} = require('./derivation');

// Key formats
const {
  createBeeKeystore,
  getBeeAddress,
  createIpfsIdentity,
  createRadicleIdentity,
  didFromPublicKey,
} = require('./formats');

// Key injection
const {
  injectBeeKey,
  injectIpfsKey,
  injectRadicleKey,
  createMinimalIpfsConfig,
  createBeeConfig,
} = require('./injection');

// Identity vault
const {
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
} = require('./vault');

module.exports = {
  createMnemonic,
  isValidMnemonic,
  deriveAllKeys,
  deriveEthereumKey,
  deriveEd25519Key,
  deriveUserWallet,
  deriveWalletAtPath,
  isReservedWalletPath,
  derivePublisherKey,
  siteEncryptionKeyPath,
  deriveSiteEncryptionKey,
  sitePublisherKeyPath,
  deriveSitePublisherKey,
  getSeed,
  PATHS,
  createBeeKeystore,
  getBeeAddress,
  createIpfsIdentity,
  createRadicleIdentity,
  didFromPublicKey,
  injectBeeKey,
  injectIpfsKey,
  injectRadicleKey,
  createMinimalIpfsConfig,
  createBeeConfig,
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

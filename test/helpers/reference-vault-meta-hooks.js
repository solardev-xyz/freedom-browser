/**
 * What the reference identity-manager.js (reference-vault-meta.js) reaches
 * outside vault-meta.json, answered as the identity core answers it
 * (freedom-core design 0013, "`vault-meta.json`"), for the simulated core
 * of the unit suites (simulated-store-core.js), which sets `state` before
 * each call:
 *   - a device read answers the address main already checked
 *     (`accounts.add_ledger` and `accounts.add_remote` take main's record;
 *     simulated-store-core.js leaves the phone record's `addressCheck` out,
 *     as the core does);
 *   - the Swarm references are those main passed (`swarm_references`);
 *   - a deleted Safe's approvals are ended, its pending entry cleared once
 *     `safe_pending` is moved, and the account's dApp grants forgotten, by
 *     the core (`state.onEndSafe`, `state.onClearPending`,
 *     `state.onForget`), and its exclusion and message session stay main's,
 *     so they do nothing here.
 * The reference requires each of its modules by name, so one module serves
 * them all.
 */

const state = {
  device: null,
  references: [],
  onEndSafe: null,
  onClearPending: null,
  onForget: null,
};

module.exports = {
  state,
  // ../../src/main/core/vault-backend's radicleDid, which left main with the
  // add-on: a key file's did:key, from its raw Ed25519 public key (0xed01
  // multicodec prefix, base58btc), as the core's keys.radicle_did answers.
  // Like the core, it refuses a key that isn't exactly 32 bytes.
  radicleDid: async (publicKey) => {
    const key = Buffer.from(publicKey);
    if (key.length !== 32) {
      throw Object.assign(new Error('Invalid public key'), { code: 'invalid_argument' });
    }
    const multicodec = Buffer.concat([Buffer.from([0xed, 0x01]), key]);
    return `did:key:z${require('ethers').encodeBase58(multicodec)}`;
  },
  // ./wallet/ledger/transport
  readAddresses: async (paths) => paths.map(() => state.device),
  // ./wallet/remote/account-proof
  proveRemoteAccount: async () => true,
  // ./swarm/feed-store
  getEthereumWalletIdentityReferences: () => state.references,
  // ./wallet/safe/safe-approvals
  beginDeletion: () => ({ release() {} }),
  endSafe: async (index) => state.onEndSafe?.(index),
  // ./wallet/safe/message-sessions
  discardSession: () => {},
  // ./wallet/safe/pending-store
  clearPending: (index) => state.onClearPending?.(index),
  // ./wallet/dapp-permissions
  revokePermissionsForWalletIndex: async (index) => state.onForget?.(index),
  // ./radicle/radicle-backend-kind (removed with the Radicle add-on): what a
  // packaged build of the reference commit always ran.
  radicleBackendKind: () => 'service',
};

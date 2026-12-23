/**
 * Storage extension of the Swarm provider (#1404, #1405): a site funds
 * storage for the user's own node.
 *
 * - swarm_getStorageOwner: the address the site should buy batches for. The
 *   node wallet (`bee-wallet`), and only while Ant stamps with it; app-scoped
 *   owners need a node that stamps with more than one key (freedom-hq/ant#349).
 * - swarm_addBatch: the site hands over a batch it paid for. Main reads the
 *   batch from Gnosis through the chain-data router, checks it is owned by
 *   that address and still funded, then has antd adopt it
 *   (`POST /v0/storage/connect`), optionally bound to the site's relay so the
 *   node uploads through it and needs no tokens (freedom-hq/ant#345).
 * - swarm_getStorageStatus: the batches this origin added, from antd.
 * - swarm_signIn: an ERC-4361 sign-in with the storage-owner key, built here
 *   from the origin; the page only supplies the nonce and an expiry.
 *
 * Results are `{ ok: true, value }` or `{ ok: false, code, reason, message }`;
 * swarm-provider-ipc.js turns them into provider errors.
 */

const { Interface, Wallet, getAddress } = require('ethers');
// Loaded on first use: the chain-data router pulls in the logger and the
// network stack, which the provider's tests don't stand up.
const chainData = () => require('../networks/chain-data-router');
const antApi = require('./ant-storage-api');
const { buildSiweMessage } = require('../siwe-auth/message');
const { isLoopbackHost } = require('../siwe-auth/challenge');
const { getDerivedKeys } = require('../identity-manager');
const { currentVaultEpoch } = require('../identity/vault-epoch');
const { VAULT_LOCKED_MESSAGE } = require('../wallet/vault-errors');
const { usableBytesForDepth } = require('./batch-sizes');
const {
  parseWalletScan,
  isWalletScanFinished,
  mayRediscoverUnreported,
} = require('./ant-wallet-scan');

const GNOSIS_CHAIN_ID = 100;
const POSTAGE_STAMP = '0x45a1502382541Cd610CC9068e88727426b696293';
const BLOCK_SECONDS = 5;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const POSTAGE_INTERFACE = new Interface([
  'function batches(bytes32) view returns (address owner, uint8 depth, uint8 bucketDepth, bool immutableFlag, uint256 normalisedBalance, uint256 lastUpdatedBlockNumber)',
  'function remainingBalance(bytes32) view returns (uint256)',
  'function lastPrice() view returns (uint64)',
]);

/** Batches one origin may add (swarm_getCapabilities().limits). */
const MAX_STORAGE_BATCHES_PER_ORIGIN = 16;

/** The fixed sign-in statement and resource (SWIP storage extension). */
const SIGN_IN_STATEMENT = 'Sign in with the key that owns your Swarm storage.';
const SIGN_IN_RESOURCE = 'urn:swarm-provider:storage-owner';
const NONCE = /^[A-Za-z0-9]{8,}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const BATCH_ID = /^(0x)?[0-9a-fA-F]{64}$/;

function fail(code, reason, message) {
  return { ok: false, code, reason, message };
}

const invalid = (reason, message) => fail(-32602, reason, message);

const NODE_KEY_TIMEOUT_MS = 5_000;

function checksummed(address) {
  try {
    return getAddress(address);
  } catch {
    return null;
  }
}
const NODE_KEY_MISMATCH_MESSAGE =
  "The node isn't using this identity's node key yet; set up the identity again, then retry";

/**
 * The storage owner for this origin: the vault's node wallet, but only while
 * Ant stamps with that key. Freedom gives Ant the key when the identity is
 * set up. A node that started before then, whose re-keying failed, or an
 * external node, runs with a key of its own. A batch bought for the vault's
 * address would then be one the node can't use, and a sign-in would prove an
 * address that owns nothing. So the node's own address (`GET /addresses`)
 * must match.
 * @returns {Promise<{ ok: true, value: { owner: string, identityMode: string } } | Object>}
 */
async function getStorageOwner() {
  const keys = getDerivedKeys();
  if (!keys?.beeWallet?.address) return fail(-32603, 'vault_locked', VAULT_LOCKED_MESSAGE);
  const owner = getAddress(keys.beeWallet.address);
  const res = await antApi.getAddresses({ timeoutMs: NODE_KEY_TIMEOUT_MS });
  if (!res.ok) {
    return res.unreachable || res.notSent
      ? fail(4900, 'node-stopped', 'The node is not running')
      : fail(4900, 'node-not-ready', res.message || 'The node is not ready');
  }
  if (checksummed(res.data?.ethereum) !== owner) {
    return fail(4900, 'node-not-ready', NODE_KEY_MISMATCH_MESSAGE);
  }
  return { ok: true, value: { owner, identityMode: 'bee-wallet' } };
}

/**
 * A relay URL the storage extension accepts: `wss://…/chunks/stream`, or
 * `ws://` on a loopback host (a relay on this machine, tests).
 */
function validateRelay(relay) {
  if (relay === undefined || relay === null) return { ok: true, value: null };
  if (typeof relay !== 'string') return invalid('invalid_relay', 'relay must be a string');
  let url;
  try {
    url = new URL(relay);
  } catch {
    return invalid('invalid_relay', 'relay is not a URL');
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) {
    return invalid('invalid_relay', 'relay must be a wss:// URL');
  }
  if (
    !url.pathname.endsWith('/chunks/stream') ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    return invalid('invalid_relay', 'relay must be a …/chunks/stream endpoint');
  }
  return { ok: true, value: url.href };
}

function normalizeBatchId(batchId) {
  if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) return null;
  return batchId.replace(/^0x/, '').toLowerCase();
}

/** A batch ID from the node's `/stamps` (bare or `0x` hex), as normalizeBatchId keys it. */
function stampKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/^0x/i, '')
    .toLowerCase();
}

const BATCH_IN_USE_MESSAGE = 'The node already holds this batch';
const REDISCOVERY_MESSAGE =
  'The node is still finding the storage its wallet owns; try again in a few minutes';

/**
 * Whether `origin` may hand `batchId` to the node. Ant's connect re-binds an
 * already registered batch to the relay it is given, so a batch the node
 * already holds can only be re-added by the origin that added it: never the
 * user's own batch (Publish Setup) or one another site added, or any site
 * with the storage grant could route those uploads through its relay.
 * Both refusals are the one `batch_in_use`, so the answer doesn't say whose
 * batch it is. Fails closed when the node's batches can't be read, and while
 * Ant is still rediscovering the batches its wallet owns (ant-wallet-scan.js):
 * `/stamps` can then leave out the user's own batch. `/health` is read before
 * `/stamps`, as publish setup does, so a finished scan means the listing has
 * every batch it found.
 *
 * A batch the node already lists before any site adds it can't be added by
 * any site: it is the node's, as the user's own batches are. Since Ant
 * v0.5.81 (freedom-hq/ant#368) that includes a batch another address bought
 * for the node wallet: a background scan of the PostageStamp contract's
 * `BatchCreated` logs finds and registers it, after `walletScan` reports
 * `done` (the scan isn't part of it). A provider's batch the node picks up
 * that way before its site's first add (a restart in between, or a purchase
 * the start-up scan reads) is refused here, and the node pushes its chunks
 * itself instead of through the provider's relay.
 * @param {string} batchId - normalised (normalizeBatchId)
 * @param {string} origin
 * @param {(batchId: string) => string|null} claimedBy - the origin that added it
 */
async function checkBatchClaim(batchId, origin, claimedBy) {
  const claimant = claimedBy(batchId);
  if (claimant) {
    return claimant === origin
      ? { ok: true, addedBefore: true }
      : invalid('batch_in_use', BATCH_IN_USE_MESSAGE);
  }
  const health = await antApi.getHealth({ timeoutMs: NODE_KEY_TIMEOUT_MS });
  if (!health.ok) {
    return health.unreachable || health.notSent
      ? fail(4900, 'node-stopped', 'The node is not running')
      : fail(4900, 'node-not-ready', health.message || 'The node is not ready');
  }
  const scan = parseWalletScan(health.data?.walletScan);
  if (scan ? !isWalletScanFinished(scan) : mayRediscoverUnreported(health.data?.version)) {
    return fail(4900, 'node-not-ready', REDISCOVERY_MESSAGE);
  }
  const res = await antApi.getStamps({ timeoutMs: NODE_KEY_TIMEOUT_MS });
  if (!res.ok || !Array.isArray(res.data?.stamps)) {
    return res.unreachable || res.notSent
      ? fail(4900, 'node-stopped', 'The node is not running')
      : fail(4900, 'node-not-ready', "Could not read the node's batches");
  }
  if (res.data.stamps.some((s) => stampKey(s?.batchID) === batchId)) {
    return invalid('batch_in_use', BATCH_IN_USE_MESSAGE);
  }
  return { ok: true };
}

async function call(data) {
  const { result, verified } = await chainData().request(GNOSIS_CHAIN_ID, 'eth_call', [
    { to: POSTAGE_STAMP, data },
    'latest',
  ]);
  return { result, verified };
}

/**
 * A batch as the PostageStamp contract has it, with its expiry at today's
 * storage price. `exists: false` for a batch the contract doesn't hold.
 */
async function readBatch(batchId) {
  const id = `0x${batchId}`;
  const batch = await call(POSTAGE_INTERFACE.encodeFunctionData('batches', [id]));
  const [owner, depth, bucketDepth, immutableFlag] = POSTAGE_INTERFACE.decodeFunctionResult(
    'batches',
    batch.result
  );
  if (owner === ZERO_ADDRESS) return { exists: false, verified: batch.verified };
  const [remainingCall, priceCall] = await Promise.all([
    call(POSTAGE_INTERFACE.encodeFunctionData('remainingBalance', [id])),
    call(POSTAGE_INTERFACE.encodeFunctionData('lastPrice')),
  ]);
  const [remaining] = POSTAGE_INTERFACE.decodeFunctionResult(
    'remainingBalance',
    remainingCall.result
  );
  const [price] = POSTAGE_INTERFACE.decodeFunctionResult('lastPrice', priceCall.result);
  const ttlSeconds = price > 0n ? Number((remaining / price) * BigInt(BLOCK_SECONDS)) : 0;
  return {
    exists: true,
    owner: getAddress(owner),
    depth: Number(depth),
    bucketDepth: Number(bucketDepth),
    immutable: immutableFlag,
    funded: remaining > 0n,
    expiresAt: ttlSeconds > 0 ? new Date(Date.now() + ttlSeconds * 1000).toISOString() : null,
    // Shown on the add-storage prompt: a single Direct RPC (a short quorum)
    // could report any size and expiry.
    verified:
      batch.verified === true && remainingCall.verified === true && priceCall.verified === true,
  };
}

/**
 * swarm_addBatch's params on their own, before anything is read: the batch
 * id and relay, and no other keys. describeAddBatch runs this first; the
 * chrome runs it before the storage prompts too.
 * @returns {{ ok: true, value: { batchId: string, relay: string|null } } | Object}
 */
function checkAddBatchParams(params) {
  const p = params || {};
  for (const key of Object.keys(p)) {
    if (key !== 'batchId' && key !== 'relay') {
      return { ...invalid('unsupported_option', `unknown parameter "${key}"`), option: key };
    }
  }
  const batchId = normalizeBatchId(p.batchId);
  if (!batchId) return invalid('invalid_batch_id', 'batchId must be 64 hex characters');
  const relay = validateRelay(p.relay);
  if (!relay.ok) return relay;
  return { ok: true, value: { batchId, relay: relay.value } };
}

/**
 * What swarm_addBatch would do, checked against the chain: main's own
 * reading of the batch, which is all the prompt shows. Run again before
 * the batch is handed to the node.
 * @param {Object} params - the page's swarm_addBatch params
 * @param {{ origin: string, claimedBy: (batchId: string) => string|null }} context
 *   the requesting origin, and who added a batch before (checkBatchClaim)
 * @returns {Promise<{ ok: true, value: Object } | Object>}
 */
async function describeAddBatch(params, { origin, claimedBy } = {}) {
  if (typeof origin !== 'string' || !origin || typeof claimedBy !== 'function') {
    throw new TypeError('describeAddBatch needs the requesting origin and a claimedBy lookup');
  }
  const checked = checkAddBatchParams(params);
  if (!checked.ok) return checked;
  const { batchId, relay } = checked.value;
  const owner = await getStorageOwner();
  if (!owner.ok) return owner;

  let batch;
  try {
    batch = await readBatch(batchId);
  } catch (err) {
    return fail(4900, 'node-not-ready', `Could not read the batch from Gnosis: ${err.message}`);
  }
  if (!batch.exists) return invalid('batch_not_found', 'No such batch on chain');
  if (batch.owner !== owner.value.owner) {
    return invalid('not_batch_owner', 'The batch is owned by another address');
  }
  if (!batch.funded) return invalid('batch_expired', "The batch's balance has run out");
  const claim = await checkBatchClaim(batchId, origin, claimedBy);
  if (!claim.ok) return claim;
  return {
    ok: true,
    value: {
      batchId,
      owner: batch.owner,
      depth: batch.depth,
      bucketDepth: batch.bucketDepth,
      immutable: batch.immutable,
      // The size the storage plans quote for this depth, as the storage
      // screen shows it.
      capacityBytes: usableBytesForDepth(batch.depth) || 0,
      expiresAt: batch.expiresAt,
      relay,
      relayHost: relay ? new URL(relay).host : null,
      verified: batch.verified,
      // This origin added the batch before (a new relay, a retry). Only such
      // a re-add may run on the storage auto-approve: a batch's first add is
      // always asked about, since anyone can see a batch bought for the node
      // wallet on chain and a site could otherwise claim another site's.
      addedBefore: claim.addedBefore === true,
    },
  };
}

/**
 * Hand a described batch to the node (`POST /v0/storage/connect`).
 * @returns {Promise<{ ok: true } | Object>}
 */
async function connectBatch({ batchId, relay }) {
  const res = await antApi.connectBatch({ batchId, relay });
  if (res.ok) return { ok: true };
  // No answer: the node may have adopted the batch all the same.
  if (antApi.isUncertainWrite(res)) {
    return {
      ...fail(4900, 'node-not-ready', res.message || 'The node did not answer'),
      uncertain: true,
    };
  }
  if (res.status === 403) return invalid('not_batch_owner', 'The node does not own this batch');
  if (res.status === 404 && /batch not found/i.test(res.message || '')) {
    return invalid('batch_not_found', 'No such batch on chain');
  }
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    // An Ant without the connect route (before freedom-hq/ant#354).
    return fail(4900, 'node-not-ready', 'This node cannot adopt batches yet; update Ant');
  }
  if (res.status === 410) return invalid('batch_expired', "The batch's balance has run out");
  if (res.status === 400 && /relay/i.test(res.message || '')) {
    return invalid('invalid_relay', res.message);
  }
  if (res.unreachable || res.refused || res.timedOut || res.status === 503) {
    return fail(4900, 'node-not-ready', res.message || 'The node is not ready');
  }
  return fail(-32603, 'internal_error', res.message || 'The node could not adopt the batch');
}

/** Bytes per chunk: what a stamp covers. */
const CHUNK_BYTES = 4096;

/**
 * What the node stored with a batch, as the SWIP has it: the chunks it
 * stamped × 4096, each chunk once (freedom-hq/pinnow#17); a mutable
 * batch reads low once a bucket wraps, as its count starts over. A node that
 * doesn't count them (an Ant before `stampedChunks`, or bee) leaves the
 * older figure from the fullest bucket, which overstates a small upload
 * many times over: 40 kB read as 43 MB of a depth-20 batch.
 */
function usedBytes(s) {
  if (Number.isSafeInteger(s.stampedChunks)) return s.stampedChunks * CHUNK_BYTES;
  return Math.max(0, s.sizeBytes - s.remainingBytes);
}

/**
 * The batches an origin added, as the node reports them now.
 * @param {Array<{ batchId: string, relay: string|null }>} added
 * @param {Array<Object>} stamps - stamp-service getStamps() output
 */
function storageStatus(added, stamps, owner) {
  const byId = new Map(stamps.map((s) => [String(s.batchId).replace(/^0x/, '').toLowerCase(), s]));
  return added.map(({ batchId, relay }) => {
    const s = byId.get(batchId);
    const usable = !!s?.usable;
    // From the node's raw `/stamps` (stamp-service): bee-js clamps an
    // expired batch's TTL to 1 s, so its ttlSeconds never reads 0.
    const expired = !usable && s?.expired === true;
    let reason = null;
    if (!s) reason = 'not-on-node';
    else if (expired) reason = 'expired';
    else if (!usable && s.remainingBytes === 0) reason = 'full';
    // Just bought (or just connected): the storers learn of a batch within
    // ~70 s, and Ant already takes uploads for it. Only a node that says so
    // (Ant's `propagating` flag) counts: without it a stuck or rejected
    // batch looks the same, and the upload path refuses it.
    else if (!usable && s.propagating === true) reason = 'propagating';
    else if (!usable) reason = 'not-usable';
    return {
      batchId,
      owner,
      depth: s?.depth ?? null,
      capacityBytes: s?.sizeBytes ?? 0,
      usedBytes: s ? usedBytes(s) : 0,
      fullness: s?.fullness ?? 0,
      expiresAt: expired ? null : (s?.expiresApprox ?? null),
      relay: s?.relay ?? relay ?? null,
      usable,
      reason,
    };
  });
}

/**
 * A swarm_signIn request checked on its own, before anything is read: its
 * params (nonce, expirationTime, no other keys) and the asking page. Only
 * web origins (https, http on loopback) sign in: a server checks the
 * message's domain and URI against its own. signIn runs this first; the
 * chrome runs it before the storage prompts too.
 */
function checkSignInRequest(pageUrl, params) {
  const p = params || {};
  for (const key of Object.keys(p)) {
    if (key !== 'nonce' && key !== 'expirationTime') {
      return { ...invalid('unsupported_option', `unknown parameter "${key}"`), option: key };
    }
  }
  if (typeof p.nonce !== 'string' || !NONCE.test(p.nonce)) {
    return invalid('invalid_params', 'nonce must be at least 8 alphanumeric characters');
  }
  if (p.expirationTime !== undefined) {
    if (typeof p.expirationTime !== 'string' || !RFC3339.test(p.expirationTime)) {
      return invalid('invalid_params', 'expirationTime must be an RFC 3339 time');
    }
    if (Date.parse(p.expirationTime) <= Date.now()) {
      return invalid('invalid_params', 'expirationTime is in the past');
    }
  }
  let url;
  try {
    url = new URL(pageUrl);
  } catch {
    return invalid('unsupported_origin', 'Only web pages can sign in');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    return invalid('unsupported_origin', 'Only https pages can sign in');
  }
  return { ok: true, value: { url, nonce: p.nonce, expirationTime: p.expirationTime } };
}

/**
 * The sign-in message for `pageUrl`, signed with the storage-owner key.
 */
async function signIn(pageUrl, params) {
  const checked = checkSignInRequest(pageUrl, params);
  if (!checked.ok) return checked;
  const { url, nonce, expirationTime } = checked.value;
  // The owner check awaits the node; the key is read again after it, and
  // must be the same vault session's (epoch) and the same address the
  // message states (a re-unlock into another identity swaps the keys
  // without a lock in between).
  const epoch = currentVaultEpoch();
  const owner = await getStorageOwner();
  if (!owner.ok) return owner;
  const address = owner.value.owner;
  const keys = getDerivedKeys();
  if (epoch !== currentVaultEpoch() || !keys?.beeWallet?.privateKey) {
    return fail(-32603, 'vault_locked', VAULT_LOCKED_MESSAGE);
  }
  const signer = new Wallet(keys.beeWallet.privateKey);
  if (checksummed(keys.beeWallet.address) !== address || signer.address !== address) {
    return fail(4900, 'node-not-ready', NODE_KEY_MISMATCH_MESSAGE);
  }
  const message = buildSiweMessage({
    scheme: url.protocol === 'http:' ? 'http' : 'https',
    domain: url.host.toLowerCase(),
    address,
    statement: SIGN_IN_STATEMENT,
    uri: url.origin,
    version: '1',
    chainId: GNOSIS_CHAIN_ID,
    nonce,
    // Whole seconds, as in the SWIP's test vector.
    issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    expirationTime,
    resources: [SIGN_IN_RESOURCE],
  });
  const signature = await signer.signMessage(message);
  return { ok: true, value: { message, signature, address } };
}

module.exports = {
  GNOSIS_CHAIN_ID,
  POSTAGE_STAMP,
  MAX_STORAGE_BATCHES_PER_ORIGIN,
  SIGN_IN_STATEMENT,
  SIGN_IN_RESOURCE,
  getStorageOwner,
  validateRelay,
  normalizeBatchId,
  readBatch,
  checkAddBatchParams,
  describeAddBatch,
  connectBatch,
  storageStatus,
  checkSignInRequest,
  signIn,
};

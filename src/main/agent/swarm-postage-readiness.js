'use strict';

/**
 * Whether the postage batch an agent publication uses can stamp it yet, and
 * what the approval card shows about it.
 *
 * Its reads are the core's (freedom-core design 0015; the SWM-6 to SWM-9
 * plan's PR 8.4): the core's `swarm.stamps` for the batch list
 * (swarm-agent-core.js's choice) and for one batch (`{ id }`), and `GET
 * /batches/<id>` and `GET /chainstate` on the node's transport
 * (swarm-node-reads.js). The batch reads as `{ usable, amount,
 * ttlSeconds, remainingBytes }`.
 */

const crypto = require('crypto');
const { getAntApiUrl } = require('../service-registry');
const { hasUnconfirmedTtl, isExpiredStamp } = require('../swarm/swarm-service');

const SETTLEMENT_BLOCKS = 10;
const CHUNK_BYTES = 4096;
// Below this the approval card warns that the batch is close to expiry; the
// same thresholds as the Storage screen (stamp-manager.js).
const TTL_WARN_SECONDS = 7 * 86_400;
const TTL_CRITICAL_SECONDS = 86_400;

// Chunks an upload of `bytes` stamps: its data chunks, the intermediate
// chunks of the Swarm hash tree (128 references per chunk, 64 when each
// reference also carries a decryption key), and about one manifest chunk per
// file. An estimate for the approval card, not an exact count.
function estimateChunks(bytes, { encrypted = false, files = 1 } = {}) {
  const data = Math.max(1, Math.ceil(Math.max(0, bytes) / CHUNK_BYTES));
  const branching = encrypted ? 64 : 128;
  let intermediate = 0;
  for (let level = data; level > 1; level = Math.ceil(level / branching)) intermediate += Math.ceil(level / branching);
  return data + intermediate + Math.max(1, files);
}

// The core's duration, in seconds.
function durationSeconds(duration) {
  return Number.isFinite(duration) ? duration : 0;
}

function backendKey() {
  return crypto.createHash('sha256').update(getAntApiUrl() || '').digest('hex');
}

/**
 * The reads, on the core: the core's `swarm.stamps`
 * (swarm-agent-core.js), and `/batches` and `/chainstate` on the node's
 * transport (swarm-node-reads.js).
 */
function corePostage() {
  const core = () => require('./swarm-agent-core').agentSwarmCore();
  const node = () => require('./swarm-node-reads');
  return {
    selectBestBatch: (bytes) => core().selectBestBatch(bytes, { requireCapacity: true }),
    async stamp(batchId) {
      const local = await core().getStamp(batchId);
      // No confirmed countdown (Codex round 31): no time, said as unknown.
      const ttlKnown = !hasUnconfirmedTtl(local);
      return {
        usable: local.usable,
        // The node's own word that it expired, kept apart from a countdown it
        // can't confirm (round 34).
        expired: isExpiredStamp(local),
        amount: local.amount,
        ttlSeconds: ttlKnown ? durationSeconds(local.duration) : 0,
        ttlKnown,
        remainingBytes: local.remainingSize,
      };
    },
    globalBatch: (batchId) => node().getGlobalBatch(batchId),
    chainState: () => node().getChainState(),
  };
}

class SwarmPostageReadiness {
  /**
   * @param {object} [options]
   * @param {object} [options.postage] - the reads (`selectBestBatch`,
   *   `stamp`, `globalBatch`, `chainState`); the core's by default
   */
  constructor(options = {}) {
    this.postage = options.postage || corePostage();
    this.backendKey = options.backendKey || backendKey;
    this.operationStore = options.operationStore;
    // The batch this conversation bought through swarm_storage, if any
    // (swarm-storage-controller.js): `(ownerId) => batchId | null`.
    this.recentPurchase = options.recentPurchase || (() => null);
  }

  async select(ownerId, bytes) {
    const bought = this.recentPurchase(ownerId);
    if (typeof bought === 'string' && /^[a-f0-9]{64}$/.test(bought)) return bought;
    // A just-purchased batch may not yet pass local usability. Keep its exact
    // identity instead of silently selecting another batch during propagation.
    const purchase = this.operationStore?.listRecent(ownerId, 20).find(record =>
      record.service === 'ant' && record.request.method === 'POST' &&
      /^\/stamps\/\d+\/\d+(?:\?|$)/.test(record.request.path) &&
      record.response?.status === 201 && Date.now() - record.updatedAt < 60 * 60 * 1000);
    if (purchase) {
      try {
        const id = JSON.parse(purchase.response.body).batchID;
        if (/^[a-f0-9]{64}$/i.test(id)) return id.toLowerCase();
      } catch { /* A malformed receipt cannot identify a batch. */ }
    }
    return this.postage.selectBestBatch(bytes);
  }

  // What the approval card shows about postage before anything is uploaded:
  // the batch this publication will use, its remaining time, and the share of
  // its prepaid storage the upload is expected to take. Read-only; never buys.
  async preview(ownerId, bytes, options = {}) {
    const batchId = await this.select(ownerId, bytes);
    if (!batchId) return { status: 'none' };
    const local = await this.postage.stamp(batchId);
    // A countdown the node doesn't confirm is no time and no warning.
    const ttlKnown = local.ttlKnown !== false;
    const ttlSeconds = ttlKnown ? Math.max(0, Math.floor(local.ttlSeconds)) : 0;
    const chunks = estimateChunks(bytes, options);
    // `amount` is the batch's per-chunk balance in PLUR. Without it the card
    // shows the time left without a cost.
    const amount = String(local.amount ?? '');
    // A zero balance is Ant's placeholder (its chain read failed), no price
    // to estimate from (Codex round 32): no "≈ 0 xBZZ".
    const estimatedCostPlur = /^\d{1,40}$/.test(amount) && BigInt(amount) > 0n ? (BigInt(amount) * BigInt(chunks)).toString() : null;
    const { remainingBytes } = local;
    return {
      status: 'ready',
      batchId: String(batchId).toLowerCase(),
      usable: local.usable === true,
      ttlSeconds,
      estimatedChunks: chunks,
      ...(estimatedCostPlur !== null && { estimatedCostPlur }),
      ...(Number.isFinite(remainingBytes) && { remainingBytes }),
      expiry: !ttlKnown ? 'unknown' : ttlSeconds <= 0 ? 'expired' : ttlSeconds < TTL_CRITICAL_SECONDS ? 'critical'
        : ttlSeconds < TTL_WARN_SECONDS ? 'soon' : 'ok',
    };
  }

  async inspect(batchId, bytes, firstConfirmedBlock) {
    const [local, chainBatch, chain] = await Promise.all([
      this.postage.stamp(batchId), this.postage.globalBatch(batchId), this.postage.chainState(),
    ]);
    if (!Number.isSafeInteger(chain.block) || chain.block < 1) throw new Error('Chain height is unavailable');
    // Ant answers -1 when its price read failed (Codex round 32), whatever
    // the batch's state; the chain read's `value` can't tell, as Ant reports
    // the remaining balance plus the total outpayment there (round 33). So
    // the node's own read decides: usable, no confirmed countdown; its own
    // word that it expired, expired; neither (one still propagating, say),
    // indeterminate: waited on, never a permanent expiry (round 34). A TTL
    // of 0 is expired.
    const ttl = chainBatch.batchTTL;
    const unconfirmed = ttl < 0 && local.usable === true;
    const indeterminate = ttl < 0 && local.usable !== true && local.expired === false;
    if (!Number.isFinite(ttl) || (ttl <= 0 && !unconfirmed && !indeterminate)) {
      throw Object.assign(new Error('The selected postage batch has expired.'), { code: 'POSTAGE_SELECTION_UNUSABLE', permanent: true });
    }
    const remaining = local.remainingBytes;
    if (!Number.isFinite(remaining) || remaining < bytes * 1.5) {
      throw Object.assign(new Error(`The selected postage batch has less than 1.5× room for this upload: it needs about ${Math.ceil(bytes * 1.5)} bytes with that margin, and the batch has ${Number.isFinite(remaining) ? remaining : 'an unknown number of'} bytes.`), { code: 'POSTAGE_CAPACITY_INSUFFICIENT', permanent: true });
    }
    // Ant reports start=0. Count actual advancing blocks from our first
    // confirmed contract read rather than treating that placeholder as age.
    const base = Number.isSafeInteger(chainBatch.start) && chainBatch.start > 0
      ? chainBatch.start : firstConfirmedBlock ?? chain.block;
    // Usable decides readiness; an indeterminate batch is never usable, so
    // it waits (Codex round 35: no second check needed).
    return { firstConfirmedBlock: base, ready: local.usable === true && chain.block >= base + SETTLEMENT_BLOCKS,
      blocksRemaining: Math.max(0, base + SETTLEMENT_BLOCKS - chain.block) };
  }
}

module.exports = { SwarmPostageReadiness, SETTLEMENT_BLOCKS, TTL_CRITICAL_SECONDS, TTL_WARN_SECONDS, backendKey, estimateChunks };

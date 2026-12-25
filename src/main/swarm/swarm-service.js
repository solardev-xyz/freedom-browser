/**
 * Swarm Service: the postage-batch predicates freedom://publish's readiness
 * (publish-setup-service.js) and the Storage screen's batch list
 * (stamp-service.js) share, over the node's raw `/stamps` JSON and the
 * core's `swarm.stamps` batches alike. The core is the only Swarm backend:
 * main holds no Swarm client of its own.
 */

/**
 * Whether the node can stamp uploads with this batch. The one usable-stamp
 * check in Freedom, over the node's raw `/stamps` JSON; publish readiness
 * uses it.
 */
function isUsableStamp(batch) {
  return batch?.usable === true;
}

/**
 * Whether a batch the node does not let stamp yet is on its way to usable.
 * Ant v0.5.52+ says so outright: `propagating` is true while a batch this
 * node just bought is inside bee's ~70 s confirmation window, and false for
 * one waiting won't fix (storer peers rejected it, or the chain says it is
 * gone or expired). A node that sends no flag (older Ant, bee) is read by
 * bee's "exists, awaiting confirmations" shape instead, which cannot tell a
 * fresh batch from a rejected one.
 *
 * Takes the node's own `exists`, `propagating` and `batchTTL`: its raw
 * `/stamps` JSON, or a batch of the core's `swarm.stamps`, which carries
 * them beside its normalized fields.
 */
function isPendingStamp(batch) {
  if (!batch || batch.usable === true) return false;
  if (typeof batch.propagating === 'boolean') return batch.propagating;
  return batch.exists !== false && Number(batch.batchTTL) > 0;
}

/**
 * Whether uploads can use a not-yet-usable batch right away: Ant accepts a
 * propagating batch and holds each push until the network knows it. Only a
 * node that reports the flag promises that. Raw `/stamps` JSON, as above.
 */
function isPropagatingStamp(batch) {
  return batch?.usable !== true && batch?.propagating === true;
}

/**
 * Whether a batch's fullest bucket is full, of either kind, from the node's
 * raw `/stamps` JSON: `utilization` at `2^(depth - bucketDepth)`. An
 * immutable one then refuses a stamp; a mutable one takes it over an
 * earlier stamp in that bucket (other buckets may still have room). The
 * pinned core (cored-v0.46.0 stamps.rs) reports no room left for either,
 * and Freedom publishes with neither (canPublishWith).
 */
function isFullStamp(batch) {
  const { utilization, depth, bucketDepth } = batch ?? {};
  if (![utilization, depth, bucketDepth].every(Number.isInteger) || depth < bucketDepth) {
    return false;
  }
  return utilization >= 2 ** (depth - bucketDepth);
}

/**
 * The batch predicates, one each, for every surface (Codex round 27 on
 * #1571), over the node's raw `/stamps` JSON:
 *
 *   - canPublishWith: Freedom publishes with it: usable, and not full, of
 *     either kind. The pinned core (cored-v0.46.0 stamps.rs) needs room
 *     unless full mutable batches are explicitly allowed, and Publish and a
 *     site's uploads pass allow_full_mutable: false (Codex round 29).
 *     Readiness counts these.
 *   - takesNewStamps: it can take new stamps without overwriting any:
 *     usable and not full, of either kind. A move's destination, on the
 *     Storage screen and in main's check before the move starts.
 */
function canPublishWith(batch, { usage } = {}) {
  return isUsableStamp(batch) && !batchIsFull(batch, usage);
}
function takesNewStamps(batch, { usage } = {}) {
  return isUsableStamp(batch) && !batchIsFull(batch, usage);
}

/**
 * Whether a batch is full: by its own bucket figures when it has them
 * (isFullStamp), else by the usage the core reports beside it (`usage`, 0
 * to 1), when one is given.
 */
function batchIsFull(batch, usage = undefined) {
  const { utilization, depth, bucketDepth } = batch ?? {};
  if ([utilization, depth, bucketDepth].every(Number.isInteger)) return isFullStamp(batch);
  return typeof usage === 'number' && usage >= 1;
}

/**
 * Whether a batch has no confirmed countdown (Codex rounds 30 and 31 on
 * #1571), from the node's raw `/stamps` JSON or a core batch carrying it:
 *
 *   - Ant v0.5.81's placeholder: it starts a batch at 315,360,000 seconds
 *     (ten years) and keeps that, with amount zero, when its chain read
 *     fails;
 *   - a batch present on chain whose raw `batchTTL` is negative: Ant answers
 *     -1 when its price read failed (the price then reads zero), whatever the
 *     balance, and the core clamps its duration to 1 second.
 *
 * Neither is a lifetime: none is shown, warned about or ranked from it. A
 * batch gone from the chain (`exists: false`) or drained (a TTL of 0) is
 * not this: it is expired.
 */
const PLACEHOLDER_TTL_SECONDS = 315_360_000;
function hasUnconfirmedTtl(batch) {
  if (!batch || typeof batch !== 'object') return false;
  if (isPlaceholderStamp(batch)) return true;
  return batch.exists !== false && typeof batch.batchTTL === 'number' && batch.batchTTL < 0;
}

/**
 * Ant v0.5.81's placeholder alone (Codex round 36): amount zero with the
 * ten-year countdown, which a failed balance lookup leaves on a successful
 * list. Not even the batch's balance is known then, so it is no evidence
 * that the batch is live; a present batch with a positive balance and an
 * unconfirmed countdown is.
 */
function isPlaceholderStamp(batch) {
  if (!batch || typeof batch !== 'object') return false;
  const zero = batch.amount === 0 || batch.amount === '0';
  return zero && (batch.batchTTL === PLACEHOLDER_TTL_SECONDS || batch.duration === PLACEHOLDER_TTL_SECONDS);
}

/**
 * Whether the node's raw `/stamps` entry is expired or gone from the chain:
 * not usable, not on its way, and gone (`exists: false`) or drained (a TTL
 * of 0 or below with a confirmed countdown). Ant v0.5.81 can't top up such
 * a batch, so nothing is paid to extend it (Codex round 33); a present
 * batch with no confirmed countdown (hasUnconfirmedTtl) is not this.
 */
function isExpiredStamp(raw) {
  // A batch the node says is on its way isn't expired, whatever else it says.
  if (!raw || raw.usable === true || raw.propagating === true) return false;
  if (raw.exists === false) return true;
  // Present with no confirmed countdown (a failed price read): not expired.
  if (hasUnconfirmedTtl(raw)) return false;
  const ttl = Number(raw.batchTTL);
  return raw.batchTTL !== null && raw.batchTTL !== undefined && Number.isFinite(ttl) && ttl <= 0;
}

/**
 * The key a batch ID is compared by: lower-case hex without a `0x` prefix.
 * The node's raw JSON may carry either form, so every comparison of batch
 * IDs from different answers goes through this (restamp-service.js).
 */
function batchIdKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/^0x/i, '')
    .toLowerCase();
}

module.exports = {
  batchIdKey,
  isUsableStamp,
  isPendingStamp,
  isPropagatingStamp,
  hasUnconfirmedTtl,
  isPlaceholderStamp,
  isExpiredStamp,
  isFullStamp,
  batchIsFull,
  canPublishWith,
  takesNewStamps,
};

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
 * Whether an immutable batch has no room left, from the node's raw `/stamps`
 * JSON: its fullest bucket holds `2^(depth - bucketDepth)` chunks, and an
 * immutable batch refuses a stamp once it is reached. The core's normalized
 * batch reports its remainingSize as 0, so the core's batch choice
 * (fc-swarm-provider `stamps.rs` `select_best_batch`) never picks it;
 * readiness must not count it as storage either. A full *mutable* batch keeps
 * stamping by overwriting its oldest stamps (the same choice takes it), so
 * only the immutable kind is full here.
 */
function isFullImmutableStamp(batch) {
  return batch?.immutableFlag === true && isFullStamp(batch);
}

/**
 * Whether a batch's fullest bucket is full, of either kind, from the node's
 * raw `/stamps` JSON: `utilization` at `2^(depth - bucketDepth)`. An
 * immutable one then refuses a stamp; a mutable one takes it over an
 * earlier stamp in that bucket.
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
  isFullImmutableStamp,
  isFullStamp,
  batchIsFull,
  canPublishWith,
  takesNewStamps,
};

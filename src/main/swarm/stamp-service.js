/**
 * Stamp Service
 *
 * Lists the node's postage batches, normalized to the Freedom batch model
 * the renderer receives. Buying, extending and resizing batches, and the
 * chequebook deposit, go through the node's xDAI storage routes instead
 * (publish-setup-service.js), which price and pay for them in one step.
 *
 * **On the core** (freedom-core design 0015, "Methods main calls":
 * `swarm.stamps`; SWM-8, the SWM-6 to SWM-9 plan's PR 8.3; the core is the
 * only Swarm backend): `swarm:get-stamps` reads the batches through the
 * core's `swarm.stamps` (core/swarm-own-calls.js), one `/stamps` read whose
 * batches carry the core's normalized batch fields (sizes in bytes, the
 * duration in seconds) as plain numbers and strings beside the node's own
 * `exists`, `propagating` and `batchTTL`, and normalizes each
 * (`normalizeCoreBatch`).
 */

const { ipcMain } = require('electron');
const { isPendingStamp } = require('./swarm-service');
const { usableBytesForDepth } = require('./batch-sizes');
const log = require('electron-log');

/**
 * One of the core's batches in the Freedom batch model: its ID a string,
 * its sizes in bytes and its duration in seconds plain numbers, anything
 * else read as none.
 * `raw` is the same batch from the node's own `/stamps` JSON, when it could
 * be read; whether a batch is still on its way is read from there (its
 * `exists`, `propagating` and `batchTTL`). Its rough expiry is left null:
 * `normalizeCoreBatch` counts it from now.
 */
function normalizeBatch(batch, raw = null) {
  const plainNumber = (value) => (typeof value === 'number' ? value : 0);
  const usageRaw = plainNumber(batch.usage);
  // The size the storage plans quote for this depth (batch-sizes.js, #1257).
  // The core's own figures come from an older, smaller table, so a batch
  // bought as "up to 688 MB" would list as less. They stay the fallback for
  // a depth outside the table.
  const usableBytes = usableBytesForDepth(batch.depth);
  const sizeBytes = usableBytes ?? plainNumber(batch.size);
  const remainingBytes = usableBytes
    ? Math.ceil(usableBytes * (1 - usageRaw))
    : plainNumber(batch.remainingSize);
  const ttlSeconds = plainNumber(batch.duration);
  const batchId = typeof batch.batchID === 'string' ? batch.batchID : '';

  return {
    batchId,
    depth: Number.isInteger(batch.depth) ? batch.depth : null,
    usable: batch.usable === true,
    // A just-bought batch the network does not know yet (see isPendingStamp).
    pending: batch.usable !== true && isPendingStamp(raw),
    isMutable: batch.immutableFlag === false,
    sizeBytes,
    remainingBytes,
    usagePercent: Math.round(usageRaw * 100),
    ttlSeconds,
    expiresApprox: null,
  };
}

/**
 * One of the core's `swarm.stamps` batches (its normalized fields as numbers
 * and strings, with the node's `exists`, `propagating` and `batchTTL`) in
 * the Freedom batch model: the batch is its own raw `/stamps` entry, and its
 * rough expiry is `ttlSeconds` from `now`.
 */
function normalizeCoreBatch(batch, now = Date.now()) {
  const normalized = normalizeBatch(batch, batch);
  if (normalized.ttlSeconds > 0) {
    normalized.expiresApprox = new Date(now + normalized.ttlSeconds * 1000).toISOString();
  }
  return normalized;
}

/** The batches through the core's `swarm.stamps`, normalized. */
async function getStampsFromCore() {
  const batches = await require('../core/swarm-own-calls').swarmOwnCalls().stamps();
  if (!Array.isArray(batches)) throw new Error("The core's swarm.stamps answer is not a list");
  const now = Date.now();
  return batches.map((batch) => normalizeCoreBatch(batch, now));
}

/**
 * Register IPC handlers for stamp operations.
 */
function registerSwarmIpc() {
  ipcMain.handle('swarm:get-stamps', async () => {
    try {
      const stamps = await getStampsFromCore();
      return { success: true, stamps };
    } catch (err) {
      log.error('[StampService] Failed to get stamps:', err.message);
      return { success: false, error: err.message };
    }
  });

  log.info('[StampService] IPC handlers registered');
}

module.exports = {
  normalizeBatch,
  normalizeCoreBatch,
  registerSwarmIpc,
};

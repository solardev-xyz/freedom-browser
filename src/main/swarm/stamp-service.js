/**
 * Stamp Service
 *
 * Lists the node's postage batches via bee-js, plus the node's raw `/stamps`
 * for the fields bee-js drops. All bee-js types stay behind this boundary —
 * the renderer receives normalized Freedom batch model objects. Buying, extending and resizing batches, and the chequebook
 * deposit, go through the node's xDAI storage routes instead
 * (publish-setup-service.js), which price and pay for them in one step.
 *
 * Each batch also says which site funds it (`fundedBy`): the origin that
 * added it with swarm_addBatch (swarm-permissions.js), or null for one the
 * node bought itself. The Storage screen shows it (#1406); a site's own
 * storage status (storage-service.js storageStatus) never passes it on.
 */

const { ipcMain } = require('electron');
const { getBee, isPendingStamp, isPropagatingStamp, batchIdKey } = require('./swarm-service');
const antApi = require('./ant-storage-api');
const { usableBytesForDepth } = require('./batch-sizes');
const { findStorageBatchOrigin } = require('./swarm-permissions');
const log = require('electron-log');

/** Whether the node's raw `/stamps` entry is expired or gone from the chain. */
function isExpiredStamp(raw) {
  // A batch the node says is on its way isn't expired, whatever else it says.
  if (!raw || raw.usable === true || raw.propagating === true) return false;
  if (raw.exists === false) return true;
  const ttl = Number(raw.batchTTL);
  return raw.batchTTL !== null && raw.batchTTL !== undefined && Number.isFinite(ttl) && ttl <= 0;
}

/**
 * Normalize a bee-js PostageBatch to the Freedom batch model.
 * Uses public bee-js class methods (toBytes, toSeconds) rather than
 * private properties. `raw` is the same batch from the node's own `/stamps`
 * JSON, when it could be read: bee-js drops `exists` and `propagating` and
 * clamps an expired `batchTTL` to 1, so whether a batch is still on its way
 * is read from there.
 */
function normalizeBatch(batch, raw = null) {
  const usageRaw = typeof batch.usage === 'number' ? batch.usage : 0;

  // The size the storage plans quote for this depth (batch-sizes.js, #1257).
  // bee-js's own `size` comes from an older, smaller table, so a batch bought
  // as "up to 688 MB" would list as less. Its figures stay the fallback for
  // a depth outside the table.
  const usableBytes = usableBytesForDepth(batch.depth);
  let sizeBytes = 0;
  if (usableBytes) {
    sizeBytes = usableBytes;
  } else if (batch.size && typeof batch.size.toBytes === 'function') {
    sizeBytes = batch.size.toBytes();
  } else if (typeof batch.size === 'number') {
    sizeBytes = batch.size;
  }

  let remainingBytes = 0;
  if (usableBytes) {
    remainingBytes = Math.ceil(usableBytes * (1 - usageRaw));
  } else if (batch.remainingSize && typeof batch.remainingSize.toBytes === 'function') {
    remainingBytes = batch.remainingSize.toBytes();
  } else if (typeof batch.remainingSize === 'number') {
    remainingBytes = batch.remainingSize;
  }

  let ttlSeconds = 0;
  if (batch.duration && typeof batch.duration.toSeconds === 'function') {
    ttlSeconds = batch.duration.toSeconds();
  } else if (typeof batch.duration === 'number') {
    ttlSeconds = batch.duration;
  }

  const rawId = batch.batchID;
  const batchId = rawId && typeof rawId.toHex === 'function' ? rawId.toHex() : String(rawId || '');

  let expiresApprox = null;
  if (ttlSeconds > 0 && batch.duration && typeof batch.duration.toEndDate === 'function') {
    try {
      expiresApprox = batch.duration.toEndDate().toISOString();
    } catch {
      // Duration.toEndDate may fail for edge cases
    }
  }

  return {
    batchId,
    depth: Number.isInteger(batch.depth) ? batch.depth : null,
    usable: batch.usable === true,
    // A just-bought batch the network does not know yet (see isPendingStamp).
    pending: batch.usable !== true && isPendingStamp(raw),
    // The strict form: the node says outright that the batch is on its way
    // and takes uploads for it (Ant's `propagating`, see isPropagatingStamp).
    propagating: batch.usable !== true && isPropagatingStamp(raw),
    // The node reports the batch gone from the chain or out of balance. Read
    // from `raw`: bee-js clamps an expired batchTTL to 1, so ttlSeconds can't
    // say it. False when the raw JSON couldn't be read.
    expired: isExpiredStamp(raw),
    isMutable: batch.immutableFlag === false,
    sizeBytes,
    remainingBytes,
    usagePercent: Math.round(usageRaw * 100),
    ttlSeconds,
    expiresApprox,
    // The relay the node uploads this batch's chunks through (Ant's relay
    // upload mode, freedom-hq/ant#345), or null when it pushes them itself.
    relay: typeof raw?.relay === 'string' ? raw.relay : null,
    // How full the fullest collision bucket is, 0 to 1 (bee-js's `usage`).
    // An immutable batch takes no new chunks at 1, so this is how close it
    // is to full; a mutable one keeps taking them by overwriting the oldest
    // stamps in a full bucket. It overstates what was stored, up to
    // 2^bucketDepth times.
    fullness: Math.min(1, Math.max(0, usageRaw)),
    // How many chunks the node stamped with the batch, each once (Ant's
    // `stampedChunks`, freedom-hq/pinnow#17), or null when the node
    // doesn't say. A mutable batch undercounts once a bucket fills: the
    // bucket starts over at zero (freedom-hq/ant#367).
    stampedChunks:
      Number.isSafeInteger(raw?.stampedChunks) && raw.stampedChunks >= 0 ? raw.stampedChunks : null,
  };
}

/**
 * List all postage batches, normalized to the Freedom batch model.
 */
async function getStamps() {
  const bee = getBee();
  const [batches, rawRes] = await Promise.all([bee.stamp.getAll(), antApi.getStamps()]);
  const raw = new Map();
  if (rawRes.ok && Array.isArray(rawRes.data?.stamps)) {
    for (const entry of rawRes.data.stamps) {
      raw.set(batchIdKey(entry.batchID), entry);
    }
  }
  return batches.map((batch) => {
    const id = batch.batchID;
    const hex = id && typeof id.toHex === 'function' ? id.toHex() : String(id || '');
    const key = batchIdKey(hex);
    return {
      ...normalizeBatch(batch, raw.get(key) || null),
      fundedBy: findStorageBatchOrigin(key),
    };
  });
}

/**
 * Register IPC handlers for stamp operations.
 */
function registerSwarmIpc() {
  ipcMain.handle('swarm:get-stamps', async () => {
    try {
      const stamps = await getStamps();
      return { success: true, stamps };
    } catch (err) {
      log.error('[StampService] Failed to get stamps:', err.message);
      return { success: false, error: err.message };
    }
  });

  log.info('[StampService] IPC handlers registered');
}

module.exports = {
  getStamps,
  normalizeBatch,
  registerSwarmIpc,
};

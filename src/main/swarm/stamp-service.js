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
 * `exists`, `propagating`, `batchTTL`, `relay` and `stampedChunks`
 * (freedom-core #673), and normalizes each (`normalizeCoreBatch`).
 *
 * Each batch also says which site funds it (`fundedBy`): the origin that
 * added it with swarm_addBatch, or null for one the node bought itself. The
 * core answers it from its grant store and the parked claims (freedom-core
 * design 0012, "A page's storage grant"); the Storage screen shows it
 * (#1406), and a site's own storage status never passes it on.
 */

const { ipcMain } = require('electron');
const { isPendingStamp, isPropagatingStamp, batchIsFull, canPublishWith, takesNewStamps, hasUnconfirmedTtl, isExpiredStamp } = require('./swarm-service');
const { usableBytesForDepth } = require('./batch-sizes');
const log = require('electron-log');

/** A relay's host (http, https, ws or wss, a valid host name), or null. */
function relayHost(relay) {
  if (typeof relay !== 'string' || relay.length > 2048) return null;
  try {
    const url = new URL(relay);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
    return /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(url.host) ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * One of the core's batches in the Freedom batch model: its ID a string,
 * its sizes in bytes and its duration in seconds plain numbers, anything
 * else read as none.
 * `raw` is the same batch from the node's own `/stamps` JSON, when it could
 * be read; whether a batch is still on its way or expired is read from
 * there (its `exists`, `propagating` and `batchTTL`), and so are its relay
 * and stamped chunks. Its rough expiry is left null: `normalizeCoreBatch`
 * counts it from now.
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
  // No confirmed countdown (hasUnconfirmedTtl, Codex rounds 30 and 31):
  // Ant's ten-year placeholder, or a present batch whose raw TTL is negative
  // (a failed price read, the core's duration clamped to 1). Nothing is
  // shown, warned about or ranked from it, and `ttlKnown` says so.
  const ttlKnown = !hasUnconfirmedTtl(batch) && !hasUnconfirmedTtl(raw);
  const ttlSeconds = ttlKnown ? plainNumber(batch.duration) : 0;
  const batchId = typeof batch.batchID === 'string' ? batch.batchID : '';
  // The batch as the predicates read it: the node's own figures, with the
  // core's usability and kind. Whether it is full, can be published with or
  // can take new stamps is swarm-service.js's one answer each, never worked
  // out here or on a screen (Codex round 28).
  const facts = { ...(raw ?? {}), usable: batch.usable === true, immutableFlag: batch.immutableFlag };
  const full = batchIsFull(facts, usageRaw);

  return {
    batchId,
    depth: Number.isInteger(batch.depth) ? batch.depth : null,
    usable: batch.usable === true,
    // A just-bought batch the network does not know yet (see isPendingStamp).
    pending: batch.usable !== true && isPendingStamp(raw),
    // The strict form: the node says outright that the batch is on its way
    // and takes uploads for it (Ant's `propagating`, see isPropagatingStamp).
    propagating: batch.usable !== true && isPropagatingStamp(raw),
    // The node reports the batch gone from the chain or out of balance, read
    // from `raw` (its `exists` and `batchTTL`). False with no raw entry.
    expired: isExpiredStamp(raw),
    isMutable: batch.immutableFlag === false,
    sizeBytes,
    remainingBytes,
    usagePercent: Math.round(usageRaw * 100),
    ttlSeconds,
    ttlKnown,
    expiresApprox: null,
    // The relay the node uploads this batch's chunks through (Ant's relay
    // upload mode, freedom-hq/ant#345), or null when it pushes them itself.
    // Only its host, checked: never the string as given (#1571).
    relay: relayHost(raw?.relay),
    // How full the fullest collision bucket is, 0 to 1 (the batch's
    // `usage`). An immutable batch takes no new chunks at 1, so this is how
    // close it is to full; a mutable one keeps taking them by overwriting
    // the oldest stamps in a full bucket. It overstates what was stored, up
    // to 2^bucketDepth times.
    fullness: Math.min(1, Math.max(0, usageRaw)),
    // Whether its fullest bucket is full, by the node's own figures
    // (swarm-service.js isFullStamp; the core's usage without them), and
    // so whether it can take new stamps without overwriting any: the one
    // reading the card, its key, the move picker and main's move check
    // share (Codex round 27 on #1571).
    full,
    publishable: canPublishWith(facts, { usage: usageRaw }),
    takesNewStamps: takesNewStamps(facts, { usage: usageRaw }),
    // How many chunks the node stamped with the batch, each once (Ant's
    // `stampedChunks`, freedom-hq/pinnow#17), or null when the node
    // doesn't say. A mutable batch undercounts once a bucket fills: the
    // bucket starts over at zero (freedom-hq/ant#367).
    stampedChunks:
      Number.isSafeInteger(raw?.stampedChunks) && raw.stampedChunks >= 0 ? raw.stampedChunks : null,
  };
}

/**
 * One of the core's `swarm.stamps` batches (its normalized fields as numbers
 * and strings, with the node's `exists`, `propagating`, `batchTTL`, `relay`
 * and `stampedChunks`) in the Freedom batch model: the batch is its own raw
 * `/stamps` entry, its rough expiry is `ttlSeconds` from `now`, and
 * `fundedBy` is the core's (the origin that added it, else null).
 */
function normalizeCoreBatch(batch, now = Date.now()) {
  const normalized = normalizeBatch(batch, batch);
  if (normalized.ttlSeconds > 0) {
    normalized.expiresApprox = new Date(now + normalized.ttlSeconds * 1000).toISOString();
  }
  normalized.fundedBy = typeof batch.fundedBy === 'string' ? batch.fundedBy : null;
  return normalized;
}

// Who else in main reads what this list shows (Codex round 36): the setup
// service, which keeps batch evidence from every trusted reader, ordered by
// request. `{ begin() -> token, record(token, rawBatches | null) }`.
let listObserver = null;
function setListObserver(observer) {
  listObserver = observer && typeof observer.begin === 'function' && typeof observer.record === 'function' ? observer : null;
}

/** The batches through the core's `swarm.stamps`, normalized. */
async function getStampsFromCore() {
  const observer = listObserver;
  const token = observer ? observer.begin() : null;
  let batches;
  try {
    batches = await require('../core/swarm-own-calls').swarmOwnCalls().stamps();
  } catch (err) {
    observer?.record(token, null);
    throw err;
  }
  observer?.record(token, Array.isArray(batches) ? batches : null);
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
  setListObserver,
  getStampsFromCore,
};

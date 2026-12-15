/**
 * Restamp Service
 *
 * The uploads this node keeps on this device (its pins), which of its
 * batches pays for each, and moving them onto another batch, for the
 * Storage screen (#1406). Ant v0.5.81+ (freedom-hq/ant#348) does the work:
 * `GET /stewardship/{ref}/stamps` says which batches stamped an upload's
 * chunks, and `PUT /stewardship/{ref}` stamps them with another batch and
 * pushes them to Swarm again under the same reference.
 *
 * When Ant restarts it stops loading an expired batch's stamp records, and
 * drops the batch from `/stamps`, so its uploads read as stamped by none.
 * Until then it lists the batch as expired and still counts what it stamped.
 * The screen lists both kinds as no longer paid for. Freedom's publish
 * history names them, and says which batch each went out with.
 *
 * One move runs at a time, one upload after another. It lives here rather
 * than in the screen, so it outlives the screen, and a window that opens the
 * screen later shows its progress.
 *
 * Ant's counts show that a chunk was stamped, not that it was delivered: a
 * `PUT /stewardship` that failed part way (500 "N of M chunks not pushed",
 * a timeout, the app quitting) still leaves every chunk it stamped counted
 * on the new batch. Only a successful `PUT` proves delivery. So each upload
 * is marked unconfirmed on its target batch before its `PUT`, and the mark
 * is cleared only when that `PUT` succeeds. The list reports the marks
 * (`undelivered`), and the screen doesn't count those batches as keeping
 * the upload, so it keeps offering the move until one succeeds. The marks
 * are kept on disk, so a restart doesn't hide them.
 */

const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const log = require('electron-log');
const antApi = require('./ant-storage-api');
const { batchIdKey } = require('./swarm-service');
const { getEntries } = require('./publish-history');

// Pins read at once: each walks its upload's tree on the node.
const COVERAGE_CONCURRENCY = 4;
const REFERENCE = /^[0-9a-f]{64}(?:[0-9a-f]{64})?$/;
const BATCH_ID = /^[0-9a-f]{64}$/;
// The most uploads one move takes.
const MAX_MOVE = 1000;
// Answers that mean the batch can't take the stamps, or the node can't
// stamp at all (502: its issuer failed): the uploads after this one would
// fail the same way.
const STOPS_THE_MOVE = new Set([400, 402, 422, 502, 503]);
const UNCONFIRMED_FILE = 'swarm-unconfirmed-moves.json';

let job = null;
let jobCount = 0;
// reference -> Set of batch IDs a move stamped it with but never confirmed.
let unconfirmed = null;

function normalizeReference(value) {
  const ref = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return REFERENCE.test(ref) ? ref : null;
}

function unconfirmedPath() {
  try {
    return path.join(app.getPath('userData'), UNCONFIRMED_FILE);
  } catch {
    return null;
  }
}

function loadUnconfirmed() {
  if (unconfirmed) return unconfirmed;
  unconfirmed = new Map();
  const file = unconfirmedPath();
  if (!file) return unconfirmed;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('[RestampService] Cannot read', file, err.message);
    return unconfirmed;
  }
  try {
    const data = JSON.parse(raw);
    for (const [ref, ids] of Object.entries(data?.uploads || {})) {
      const reference = normalizeReference(ref);
      const batches = (Array.isArray(ids) ? ids : [])
        .map((id) => (typeof id === 'string' ? batchIdKey(id) : ''))
        .filter((id) => BATCH_ID.test(id));
      if (reference && batches.length) unconfirmed.set(reference, new Set(batches));
    }
  } catch (err) {
    // Keep the unreadable file aside rather than writing over it.
    log.warn('[RestampService] Unreadable', file, err.message);
    try {
      fs.renameSync(file, `${file}.corrupt`);
    } catch {
      // Written over on the next change, then.
    }
  }
  return unconfirmed;
}

function saveUnconfirmed() {
  const file = unconfirmedPath();
  if (!file) return;
  const uploads = {};
  for (const [ref, ids] of unconfirmed) uploads[ref] = [...ids];
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 1, uploads }), 'utf-8');
    fs.renameSync(temp, file);
  } catch (err) {
    log.warn('[RestampService] Cannot save', file, err.message);
  }
}

function markUnconfirmed(reference, batchId) {
  const map = loadUnconfirmed();
  const ids = map.get(reference) || new Set();
  if (ids.has(batchId)) return;
  ids.add(batchId);
  map.set(reference, ids);
  saveUnconfirmed();
}

function clearUnconfirmed(reference, batchId) {
  const map = loadUnconfirmed();
  const ids = map.get(reference);
  if (!ids?.delete(batchId)) return;
  if (ids.size === 0) map.delete(reference);
  saveUnconfirmed();
}

// Forget the marks of uploads that are no longer pinned.
function pruneUnconfirmed(pinned) {
  const map = loadUnconfirmed();
  let changed = false;
  for (const ref of [...map.keys()]) {
    if (!pinned.has(ref)) {
      map.delete(ref);
      changed = true;
    }
  }
  if (changed) saveUnconfirmed();
}

/** Each reference's latest finished publish in the history: its name and batch. */
function publishesByReference() {
  const byRef = new Map();
  let entries = [];
  try {
    entries = getEntries();
  } catch (err) {
    log.warn('[RestampService] Publish history unavailable:', err.message);
  }
  for (const entry of entries) {
    const ref = normalizeReference(entry?.reference);
    if (!ref || entry.status !== 'completed') continue;
    const seen = byRef.get(ref);
    if (!seen || String(entry.completedAt || '') > String(seen.completedAt || '')) {
      byRef.set(ref, entry);
    }
  }
  return byRef;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The node's pinned uploads, each with the batches that stamped its chunks:
 * `{ supported, uploads: [{ reference, name, publishedWith, publishedAt,
 * chunks, unstamped, batches: [{ batchId, chunks }], undelivered }] }`.
 * `supported` is false for a node without the stamp counts (Bee, Ant before
 * v0.5.81). An upload whose count failed has `chunks: null`. `undelivered`
 * lists the batches a move stamped it with but never confirmed: their counts
 * don't show the chunks are on Swarm.
 */
async function listPinnedUploads() {
  const pins = await antApi.getPins();
  if (!pins.ok) throw new Error(antApi.describeAntError(pins, 'Listing your uploads'));
  const refs = [
    ...new Set(
      (Array.isArray(pins.data?.references) ? pins.data.references : [])
        .map(normalizeReference)
        .filter(Boolean)
    ),
  ];
  const published = publishesByReference();
  // Not while a move runs: it marks what it is about to stamp.
  if (!job || job.finishedAt) pruneUnconfirmed(new Set(refs));
  const marks = loadUnconfirmed();
  let supported = true;
  const uploads = await mapLimit(refs, COVERAGE_CONCURRENCY, async (reference) => {
    const entry = published.get(reference);
    const upload = {
      reference,
      name: typeof entry?.name === 'string' && entry.name ? entry.name : null,
      publishedWith: entry?.batchIdUsed ? batchIdKey(entry.batchIdUsed) : null,
      publishedAt: entry?.completedAt || null,
      chunks: null,
      unstamped: null,
      batches: [],
      undelivered: [...(marks.get(reference) || [])],
    };
    if (!supported) return upload;
    const res = await antApi.getStampCoverage(reference);
    if (antApi.isStorageRouteMissing(res)) {
      supported = false;
      return upload;
    }
    const data = res.data;
    if (!res.ok || !Number.isSafeInteger(data?.chunks) || !Number.isSafeInteger(data?.unstamped)) {
      log.warn(
        `[RestampService] No stamp count for ${reference.slice(0, 8)}…:`,
        res.message || `HTTP ${res.status}`
      );
      return upload;
    }
    upload.chunks = data.chunks;
    upload.unstamped = data.unstamped;
    upload.batches = (Array.isArray(data.batches) ? data.batches : [])
      .filter(
        (b) => typeof b?.batchID === 'string' && Number.isSafeInteger(b.chunks) && b.chunks > 0
      )
      .map((b) => ({ batchId: batchIdKey(b.batchID), chunks: b.chunks }));
    return upload;
  });
  return { supported, uploads: supported ? uploads : [] };
}

/** A sentence for the user from a failed `PUT /stewardship`. */
function describeMoveError(res) {
  if (res.notSent || res.unreachable) return antApi.describeAntError(res);
  if (res.timedOut || res.status === 504) {
    return 'It took more than an hour. Move it again to finish; what was done is kept.';
  }
  switch (res.status) {
    case 400:
      return res.message
        ? `The batch's relay refused it: ${res.message}`
        : 'The Swarm node refused it.';
    case 402:
      return 'The batch is full, or its relay takes no more uploads.';
    case 422:
      return 'The Swarm node cannot stamp with this batch.';
    case 502:
      return 'The Swarm node could not stamp with this batch. Try again in a few minutes.';
    case 503:
      return 'The Swarm node cannot stamp yet. Try again in a few minutes.';
    default:
      return `Some of it was not stored again${res.message ? `: ${res.message}` : ` (HTTP ${res.status})`}. Try again.`;
  }
}

/** The move as the screen shows it: what it moves where, and how far it got. */
async function getMoveStatus() {
  if (!job) return null;
  const status = {
    id: job.id,
    batchId: job.batchId,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    items: job.items.map(({ reference, name, state, error }) => ({
      reference,
      name,
      state,
      error,
    })),
    progress: null,
  };
  if (!job.finishedAt && job.tagUid) {
    const tag = await antApi.getTag(job.tagUid);
    if (tag.ok && Number.isSafeInteger(tag.data?.split)) {
      status.progress = { split: tag.data.split, sent: Number(tag.data.sent) || 0 };
    }
  }
  return status;
}

async function runMove(current) {
  for (const item of current.items) {
    if (item.state !== 'waiting') continue;
    item.state = 'moving';
    // Before the PUT: it stamps chunks even when it fails part way.
    markUnconfirmed(item.reference, current.batchId);
    const tag = await antApi.createTag();
    current.tagUid = tag.ok && Number.isSafeInteger(tag.data?.uid) ? tag.data.uid : null;
    const res = await antApi.reuploadPinned({
      reference: item.reference,
      batchId: current.batchId,
      tagUid: current.tagUid,
    });
    current.tagUid = null;
    if (res.ok) {
      clearUnconfirmed(item.reference, current.batchId);
      item.state = 'done';
      continue;
    }
    item.state = 'failed';
    item.error = describeMoveError(res);
    log.warn(
      `[RestampService] Moving ${item.reference.slice(0, 8)}… failed:`,
      res.message || `HTTP ${res.status}`
    );
    if (STOPS_THE_MOVE.has(res.status) || res.notSent || res.unreachable) {
      for (const rest of current.items) {
        if (rest.state === 'waiting') {
          rest.state = 'failed';
          rest.error = item.error;
        }
      }
      break;
    }
  }
  current.finishedAt = Date.now();
}

/**
 * Start moving `references` (pins of this node) onto `batchId` (one of its
 * usable batches). Resolves at once with `{ ok, status }`, or `{ ok: false,
 * error }` when another move is running or the request doesn't hold.
 */
async function startMove({ references, batchId } = {}) {
  if (job && !job.finishedAt) return { ok: false, error: 'Another move is still running.' };
  const target = typeof batchId === 'string' ? batchIdKey(batchId) : '';
  if (!BATCH_ID.test(target)) return { ok: false, error: 'Pick a batch to move them to.' };
  const refs = [...new Set((Array.isArray(references) ? references : []).map(normalizeReference))];
  if (refs.length === 0 || refs.includes(null) || refs.length > MAX_MOVE) {
    return { ok: false, error: 'Nothing to move.' };
  }

  const [stamps, pins] = await Promise.all([antApi.getStamps(), antApi.getPins()]);
  if (!stamps.ok || !pins.ok) {
    return { ok: false, error: antApi.describeAntError(stamps.ok ? pins : stamps) };
  }
  const batch = (Array.isArray(stamps.data?.stamps) ? stamps.data.stamps : []).find(
    (entry) => batchIdKey(entry?.batchID) === target
  );
  if (!batch || batch.usable !== true) {
    return { ok: false, error: 'That batch is not usable. Pick another one.' };
  }
  const pinned = new Set(
    (Array.isArray(pins.data?.references) ? pins.data.references : []).map(normalizeReference)
  );
  if (!refs.every((ref) => pinned.has(ref))) {
    return { ok: false, error: 'Some of these uploads are no longer on this device.' };
  }
  // Checked again: another call may have started one while this one read.
  if (job && !job.finishedAt) return { ok: false, error: 'Another move is still running.' };

  const published = publishesByReference();
  job = {
    id: ++jobCount,
    batchId: target,
    startedAt: Date.now(),
    finishedAt: null,
    tagUid: null,
    items: refs.map((reference) => ({
      reference,
      name: published.get(reference)?.name || null,
      state: 'waiting',
      error: null,
    })),
  };
  const current = job;
  runMove(current).catch((err) => {
    log.error('[RestampService] Move stopped:', err.message);
    for (const item of current.items) {
      if (item.state === 'waiting' || item.state === 'moving') {
        item.state = 'failed';
        item.error = 'The move stopped unexpectedly.';
      }
    }
    current.finishedAt = Date.now();
  });
  return { ok: true, status: await getMoveStatus() };
}

/**
 * IPC for the Storage screen, which lives in the chrome: none of these
 * channels is in webview-preload.js, so ipc-sender-policy.js refuses them
 * from every tab and internal page.
 */
function registerRestampIpc() {
  ipcMain.handle('swarm:get-pinned-uploads', async () => {
    try {
      return { success: true, ...(await listPinnedUploads()) };
    } catch (err) {
      log.error('[RestampService] Failed to list pinned uploads:', err.message);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('swarm:move-uploads', async (_event, request) => {
    try {
      return await startMove(request || {});
    } catch (err) {
      log.error('[RestampService] Failed to start a move:', err.message);
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('swarm:get-move-status', async () => {
    try {
      return { success: true, status: await getMoveStatus() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  log.info('[RestampService] IPC handlers registered');
}

module.exports = {
  listPinnedUploads,
  startMove,
  getMoveStatus,
  describeMoveError,
  registerRestampIpc,
  _resetForTest: () => {
    job = null;
    unconfirmed = null;
  },
};

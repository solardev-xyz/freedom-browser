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
 *
 * The file is per profile, but a profile can point at another Swarm node
 * (an external Ant or Bee) and back. Each mark records the node it was
 * stamped on (its overlay, from `GET /addresses`), and only that node's
 * pins prune it or show it, and only a successful move on that node clears
 * it: another node not pinning the upload says nothing about it. A mark
 * whose node could not be read is shown on every node, pruned by none, and
 * cleared by the next successful move to its batch. A list that cannot read
 * the current node's overlay shows every mark and prunes none, rather than
 * hide a mark that may be this node's.
 */

const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const log = require('electron-log');
const antApi = require('./ant-storage-api');
const { batchIdKey, isUsableStamp, takesNewStamps, hasUnconfirmedTtl } = require('./swarm-service');
const listObserver = require('./list-observer');
// The publish history is the core's (design 0015, "Methods main calls").
const { coreOps: publishHistory } = require('./publish-history');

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
// Why a move didn't start: its mark couldn't go on disk (#1521). Each
// names what failed, so the advice fits it.
const RECORD_NOT_SAVED =
  "Freedom couldn't save a record of this move on this device, so it didn't start it. Make sure the disk has free space, then try again.";
const RECORD_NOT_READ_FOR_MOVE =
  "Freedom couldn't read its record of moves that didn't finish, so it didn't start this one. Try again.";
const RECORD_NO_FOLDER =
  "Freedom couldn't find the profile folder to keep a record of this move in, so it didn't start it. Try again.";

let job = null;
let jobCount = 0;
// reference -> Map of batch ID -> Set of the overlays of the nodes a move
// stamped it on (null for one it could not tell), for the batches it never
// confirmed.
let unconfirmed = null;
const OVERLAY = /^[0-9a-f]{64}$/;
// How long the node's overlay is read for, before a list or a move goes on
// without it.
const ADDRESSES_TIMEOUT_MS = 5_000;

function normalizeReference(value) {
  const ref = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return REFERENCE.test(ref) ? ref : null;
}

function normalizeOverlay(value) {
  const overlay = typeof value === 'string' ? value.trim().replace(/^0x/i, '').toLowerCase() : '';
  return OVERLAY.test(overlay) ? overlay : null;
}

/** The overlay of the node the API answers from, or null when unread. */
async function currentNodeOverlay() {
  try {
    const res = await antApi.getAddresses({ timeoutMs: ADDRESSES_TIMEOUT_MS });
    return res?.ok ? normalizeOverlay(res.data?.overlay) : null;
  } catch {
    return null;
  }
}

// Whether a mark stamped on `nodes` concerns the node `node`. A node whose
// overlay could not be read may be any of them, so it is shown every mark:
// hiding one would drop a failed move's retry offer while /addresses fails.
const onNode = (nodes, node) => node === null || nodes.has(null) || nodes.has(node);

function unconfirmedPath() {
  try {
    return path.join(app.getPath('userData'), UNCONFIRMED_FILE);
  } catch {
    return null;
  }
}

// The record couldn't be read (#1521): not the same as an empty one.
const RECORD_UNREADABLE =
  "Freedom couldn't read its record of moves that didn't finish. Try again.";

/**
 * The marks, read from the file once and kept. Only a missing file is an
 * empty record: another read error, a profile folder that can't be found,
 * or an unreadable file that can't be set aside throws, and nothing is kept,
 * so the next call reads the file again and no save writes over marks it
 * never read (#1521).
 */
function loadUnconfirmed() {
  if (unconfirmed) return unconfirmed;
  const marks = new Map();
  const file = unconfirmedPath();
  if (!file) {
    log.warn('[RestampService] Cannot find the profile folder for', UNCONFIRMED_FILE);
    throw new Error(RECORD_UNREADABLE);
  }
  sweepTempFiles(file);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return (unconfirmed = marks);
    log.warn('[RestampService] Cannot read', file, err.message);
    throw new Error(RECORD_UNREADABLE, { cause: err });
  }
  try {
    const data = JSON.parse(raw);
    for (const [ref, entries] of Object.entries(data?.uploads || {})) {
      const reference = normalizeReference(ref);
      const batches = new Map();
      for (const mark of Array.isArray(entries) ? entries : []) {
        // Version 1 kept bare batch IDs, with no node.
        const id = typeof mark === 'string' ? mark : mark?.batchId;
        const batchId = typeof id === 'string' ? batchIdKey(id) : '';
        if (!BATCH_ID.test(batchId)) continue;
        const nodes = Array.isArray(mark?.nodes) ? mark.nodes : [null];
        batches.set(batchId, new Set(nodes.map(normalizeOverlay)));
      }
      if (reference && batches.size) marks.set(reference, batches);
    }
  } catch (err) {
    // Keep the unreadable file aside rather than writing over it, under a
    // name of its own so a later one doesn't replace it. Until it is aside,
    // nothing is kept: a save would write over it.
    marks.clear();
    const aside = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, aside);
    } catch (renameErr) {
      log.warn(
        '[RestampService] Unreadable',
        file,
        err.message,
        '- and it could not be set aside:',
        renameErr.message
      );
      throw new Error(RECORD_UNREADABLE, { cause: renameErr });
    }
    log.warn('[RestampService] Unreadable', file, err.message, '- kept as', aside);
  }
  unconfirmed = marks;
  return unconfirmed;
}

// Remove the temp files a save cut off left behind (the app killed between
// the write and the rename). Saves are synchronous and this runs before
// the first one, so none is in flight; another pid's is a leftover.
function sweepTempFiles(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.`;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^\d+\.tmp$/.test(name.slice(prefix.length))) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('[RestampService] Cannot remove', name, err.message);
    }
  }
}

/**
 * Write the marks to the file; null when it took, else why it didn't, as a
 * message for the user. When it didn't, the marks kept in memory are
 * dropped, so the next call reads the file, which the failed save left as
 * it was, and no change it didn't hold counts as made (#1521).
 */
function saveUnconfirmed() {
  const file = unconfirmedPath();
  if (!file) {
    log.warn('[RestampService] Cannot find the profile folder for', UNCONFIRMED_FILE);
    unconfirmed = null;
    return RECORD_NO_FOLDER;
  }
  const uploads = {};
  for (const [ref, batches] of unconfirmed) {
    uploads[ref] = [...batches].map(([batchId, nodes]) => ({ batchId, nodes: [...nodes] }));
  }
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ version: 2, uploads }), 'utf-8');
    fs.renameSync(temp, file);
    return null;
  } catch (err) {
    log.warn('[RestampService] Cannot save', file, err.message);
    unconfirmed = null;
    try {
      fs.unlinkSync(temp);
    } catch {
      // Not written, or swept on the next start.
    }
    return RECORD_NOT_SAVED;
  }
}

/**
 * Mark an upload unconfirmed on a batch. Null once the mark is on disk,
 * else why it isn't: the record couldn't be read, or couldn't be saved.
 */
function markUnconfirmed(reference, batchId, node) {
  let map;
  try {
    map = loadUnconfirmed();
  } catch {
    return RECORD_NOT_READ_FOR_MOVE;
  }
  const ids = map.get(reference) || new Map();
  const nodes = ids.get(batchId) || new Set();
  nodes.add(node);
  ids.set(batchId, nodes);
  map.set(reference, ids);
  // Saved even when the mark was already kept: the file is what survives a
  // restart, and it may have gone since it was read.
  return saveUnconfirmed();
}

function clearUnconfirmed(reference, batchId, node) {
  let map;
  try {
    map = loadUnconfirmed();
  } catch {
    // The mark stays: the upload keeps its offer until a later move clears it.
    return;
  }
  const nodes = map.get(reference)?.get(batchId);
  if (!nodes) return;
  // A move that succeeds on one node doesn't deliver what another stamped;
  // it does settle a mark whose node was never told.
  const before = nodes.size;
  nodes.delete(node);
  nodes.delete(null);
  if (nodes.size === before) return;
  const ids = map.get(reference);
  if (nodes.size === 0) ids.delete(batchId);
  if (ids.size === 0) map.delete(reference);
  saveUnconfirmed();
}

// Forget the marks `node` holds for uploads it no longer pins. Marks made on
// another node, or on one whose overlay was unread, stay: these pins don't
// speak for them.
function pruneUnconfirmed(pinned, node) {
  if (!node) return;
  const map = loadUnconfirmed();
  let changed = false;
  for (const [ref, batches] of [...map]) {
    if (pinned.has(ref)) continue;
    for (const [batchId, nodes] of [...batches]) {
      if (!nodes.delete(node)) continue;
      changed = true;
      if (nodes.size === 0) batches.delete(batchId);
    }
    if (batches.size === 0) map.delete(ref);
  }
  if (changed) saveUnconfirmed();
}

/** Each reference's latest finished publish in the history: its name and batch. */
async function publishesByReference() {
  const byRef = new Map();
  let entries = [];
  try {
    entries = await publishHistory.getEntries();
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
 * The node's pin list from `GET /pins`: `{ refs, whole }`, `refs` the
 * references it reads, once each, `whole` false when an entry wasn't one.
 * Null when the answer isn't a pin list at all (no `references` array, or
 * no JSON): that is no answer, not "nothing pinned" (#1520).
 */
function readPinList(res) {
  const entries = res?.data?.references;
  if (!Array.isArray(entries)) return null;
  const refs = entries.map(normalizeReference);
  return { refs: [...new Set(refs.filter(Boolean))], whole: !refs.includes(null) };
}

const PIN_LIST_UNREADABLE = "The Swarm node's list of your uploads could not be read. Try again.";

/**
 * A sentence for a failed read of the node (its pins, its batches): what
 * the transport knows, or the status. Not describeAntError's, which reads
 * a status as the outcome of a purchase or a transaction (#1520).
 */
function describeReadError(res, what) {
  if (res?.notSent) return 'The Swarm node is not running.';
  if (res?.timedOut) return 'The Swarm node did not answer in time.';
  if (res?.unreachable || !res?.status) return 'Cannot reach the Swarm node.';
  // The node's own words are never shown on a storage screen (#1571).
  return `The Swarm node did not give ${what} (HTTP ${res.status}). Try again.`;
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
  // A move that runs while the pins are read marks uploads this list may
  // not show: only a list read with no move running or started prunes.
  const movesBefore = jobCount;
  const moveRunning = Boolean(job && !job.finishedAt);
  const [pins, node, published] = await Promise.all([
    antApi.getPins(),
    currentNodeOverlay(),
    publishesByReference(),
  ]);
  if (!pins.ok) throw new Error(describeReadError(pins, 'the list of your uploads'));
  const list = readPinList(pins);
  if (!list) throw new Error(PIN_LIST_UNREADABLE);
  const { refs } = list;
  // Not while a move runs, or ran since the pins were read: it marks what
  // it is about to stamp. Nor from a list with an entry it couldn't read:
  // that entry may be an upload a mark is for.
  if (!moveRunning && jobCount === movesBefore && list.whole) {
    pruneUnconfirmed(new Set(refs), node);
  }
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
      undelivered: [...(marks.get(reference) || [])]
        .filter(([, nodes]) => onNode(nodes, node))
        .map(([batchId]) => batchId),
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
    // The node's or relay's own words are never shown: they could name a
    // payment nobody has checked (#1571).
    case 400:
      return "The batch's relay or the Swarm node refused it (HTTP 400).";
    case 402:
      return 'The batch is full, or its relay takes no more uploads.';
    case 422:
      return 'The Swarm node cannot stamp with this batch.';
    case 502:
      return 'The Swarm node could not stamp with this batch. Try again in a few minutes.';
    case 503:
      return 'The Swarm node cannot stamp yet. Try again in a few minutes.';
    default:
    {
      // Only the counts of a partial re-upload are taken from the node's
      // answer, as numbers it validated: never its words.
      const partial = /\b(\d{1,9}) of (\d{1,9}) chunks not pushed\b/.exec(typeof res.message === 'string' ? res.message : '');
      if (partial && Number(partial[1]) <= Number(partial[2])) {
        return `${Number(partial[1])} of its ${Number(partial[2])} chunks were not stored again (HTTP ${res.status}). Try again.`;
      }
      return `Some of it was not stored again (HTTP ${res.status}). Try again.`;
    }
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
    // Before the PUT: it stamps chunks even when it fails part way. Without
    // the mark on disk, a PUT that failed part way would read as delivered
    // after a restart, so none goes (#1521), and the rest would fail the
    // same way.
    const notMarked = markUnconfirmed(item.reference, current.batchId, current.node);
    if (notMarked) {
      for (const rest of current.items) {
        if (rest.state === 'waiting' || rest === item) {
          rest.state = 'failed';
          rest.error = notMarked;
        }
      }
      break;
    }
    const tag = await antApi.createTag();
    current.tagUid = tag.ok && Number.isSafeInteger(tag.data?.uid) ? tag.data.uid : null;
    const res = await antApi.reuploadPinned({
      reference: item.reference,
      batchId: current.batchId,
      tagUid: current.tagUid,
    });
    current.tagUid = null;
    if (res.ok) {
      clearUnconfirmed(item.reference, current.batchId, current.node);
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
const STALE_LIST = 'This list is out of date. Cancel to see which uploads still need moving.';

async function startMove({ references, batchId, seenMove, fromBatchId = null } = {}) {
  if (job && !job.finishedAt) return { ok: false, error: 'Another move is still running.' };
  const target = typeof batchId === 'string' ? batchIdKey(batchId) : '';
  if (!BATCH_ID.test(target)) return { ok: false, error: 'Pick a batch to move them to.' };
  const refs = [...new Set((Array.isArray(references) ? references : []).map(normalizeReference))];
  if (refs.length > MAX_MOVE) {
    return { ok: false, error: `A move takes at most ${MAX_MOVE} uploads.` };
  }
  if (refs.length === 0 || refs.includes(null)) {
    return { ok: false, error: 'Nothing to move.' };
  }

  // The history is read here, with the node, so nothing waits between the
  // check below and the job's start.
  // The node's list goes to the setup service as it answers
  // (list-observer.js, Codex round 37).
  const listed = listObserver.beginRead();
  const [stamps, pins, node, published] = await Promise.all([
    antApi.getStamps().then((res) => {
      listObserver.recordList(listed, res?.ok && Array.isArray(res.data?.stamps) ? res.data.stamps : null);
      return res;
    }),
    antApi.getPins(),
    currentNodeOverlay(),
    publishesByReference(),
  ]);
  if (!stamps.ok || !pins.ok) {
    return {
      ok: false,
      error: stamps.ok
        ? describeReadError(pins, 'the list of your uploads')
        : describeReadError(stamps, 'its batches'),
    };
  }
  const batch = (Array.isArray(stamps.data?.stamps) ? stamps.data.stamps : []).find(
    (entry) => batchIdKey(entry?.batchID) === target
  );
  // Either way the screen's list is out of date: it reads it again
  // (`batchesChanged`, Codex round 28).
  if (!batch || !isUsableStamp(batch)) {
    return { ok: false, error: 'That batch is not usable. Pick another one.', batchesChanged: true };
  }
  // On this fresh read, by the picker's own rule: a full batch takes no new
  // stamp without overwriting (swarm-service.js takesNewStamps).
  if (!takesNewStamps(batch)) {
    return { ok: false, error: 'That batch has no room left. Pick another one.', batchesChanged: true };
  }
  // Nor one whose countdown the node no longer confirms on this read (Codex
  // round 31): the picker offers only batches that outlive their source.
  if (hasUnconfirmedTtl(batch)) {
    return { ok: false, error: "Your node can't confirm that batch's time remaining just now. Pick another one.", batchesChanged: true };
  }
  // Leaving an expiring batch: on this fresh read, the target must outlast
  // it, both lifetimes known (Codex round 32); the source extended since the
  // offer was drawn, it may not any more. A source no longer listed, or with
  // no confirmed countdown, has nothing to outlast.
  const from = typeof fromBatchId === 'string' ? batchIdKey(fromBatchId) : '';
  if (BATCH_ID.test(from)) {
    const source = stamps.data.stamps.find((entry) => batchIdKey(entry?.batchID) === from);
    const known = (entry) => entry && !hasUnconfirmedTtl(entry) && Number.isFinite(entry.batchTTL);
    if (known(source) && known(batch) && !(batch.batchTTL > source.batchTTL)) {
      return { ok: false, error: 'That batch no longer lasts longer than the one these uploads are on. Pick another one.', batchesChanged: true };
    }
  }
  const list = readPinList(pins);
  if (!list) return { ok: false, error: PIN_LIST_UNREADABLE };
  const pinned = new Set(list.refs);
  if (!refs.every((ref) => pinned.has(ref))) {
    return { ok: false, error: 'Some of these uploads are no longer on this device.' };
  }
  // Checked again: another call may have started one while this one read.
  if (job && !job.finishedAt) return { ok: false, error: 'Another move is still running.' };
  // `seenMove` is the last move the screen knew of when it read its
  // uploads. One started since (in another window, say) may have moved some
  // of these already, so the screen reads them again rather than send them
  // twice (#1522).
  if (seenMove !== undefined && seenMove !== jobCount) {
    return { ok: false, stale: true, error: STALE_LIST };
  }

  job = {
    id: ++jobCount,
    batchId: target,
    node,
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
      // The screen always says which move its list was read after; a
      // request that doesn't counts as out of date (#1522).
      const seenMove = Number.isSafeInteger(request?.seenMove) ? request.seenMove : -1;
      return await startMove({ ...(request || {}), seenMove });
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
    jobCount = 0;
    unconfirmed = null;
  },
};

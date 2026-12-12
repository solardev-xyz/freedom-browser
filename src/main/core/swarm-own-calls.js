'use strict';

/**
 * Main's own Swarm node methods on the core's backend (freedom-core design
 * 0015, "Methods main calls", D5 and D13; SWM-8, the SWM-6 to SWM-9 plan's
 * PR 8.3): `swarm.publish`, `swarm.stamps` and `swarm.upload_status`, sent
 * as `shell`, each opened in main's executor (core/swarm-shell.js) from its
 * `onSent` as page-swarm-core.js opens a page's `swarm.request`. Shared by
 * freedom://publish (swarm/publish-service.js, swarm/stamp-service.js) and,
 * from PR 8.4, the agent's publication controller and postage readiness;
 * `call()` takes any method with a grammar row (`swarm.feed`'s among them).
 *
 * - **The request:** `method` with main's own JSON params (design 0015,
 *   "Main's own node methods' params"), under its watchdog:
 *   `swarm.publish` is an idle method, sent with its idle watchdog
 *   (core-deadlines.js `idleWatchdogMs`), which the executor moves on with
 *   the request's progress (the asks naming it, main's answers, the frames
 *   of its streams; swarm-shell.js); the others carry the `swarm` deadline
 *   (300 s) and its hang watchdog. Its result is charged to the Swarm I/O
 *   pool until it is read (`{ pool }`).
 * - **The parent** (swarm-shell.js `open()`): its grammar row from the
 *   params (`rowFor`), the params, no key (main's own), the node's backend
 *   captured as it is sent (`antBackend()` on the default session, as
 *   ant-storage-api.js dials), the caller's signal, the `swarm` deadline
 *   (none for `swarm.publish`), and the source of each part the params
 *   name: a held buffer, or a picked file `{ path, bytes }` main opens
 *   when the core asks for it; a listed collection's entries beside them,
 *   which its grammar binds. A parent that can't be opened (main's own
 *   bug) ends the request: the core is told, and the call throws
 *   `internal`.
 * - **The answer** (D5): `{ result_typed }`, the service's result, or
 *   `{ error_typed: { message, code?, status?, capacity? } }`, what the
 *   reference's service threw as its callers read it, thrown here again
 *   as an Error with those members (`isNoUsableBatchError` reads `code`,
 *   the agent `status` and `capacity`), `capacity` only as the core writes
 *   it, exactly `{ uploadBytes, requiredBytes, largestRemainingBytes }`,
 *   each a finite number at least 0. Anything else is the core's
 *   fault, `CoreError` `internal`: so is a result of `swarm.publish`,
 *   `swarm.stamps` or `swarm.upload_status` that isn't exactly the shape
 *   the core gives (a member missing, one more, or one of another type).
 *   The protocol's own errors (`cancelled`, `busy`, `core_unavailable`,
 *   `not_moved`, …) stay the client's `CoreError`s.
 * - **The row's writes** (core PR K2, cored 0.34.0): a `swarm.publish`
 *   with `history` whose row the core couldn't insert (the insert, or the
 *   bound's trim that follows it, before any node call) answers the
 *   history's text with `code` `history_insert`, where the reference's
 *   `addEntry` threw before the handler's `try`: it is thrown as a
 *   `HistoryInsertError`, which freedom://publish's handlers let reject the
 *   invoke, as the reference's did. A later write of the row that fails
 *   after the core's one retry (`history-retry`) answers `code`
 *   `history_update`: an Error like any other, which the handlers answer
 *   `{ success: false, error }`. Where both of the reference's later writes
 *   threw, its invoke rejected instead: a named gap (design 0015's K2
 *   entry).
 *
 * **Parts** (`publish()`): `{ path?, bytes }` (held, a Uint8Array) or
 * `{ path?, file, size }` (a picked file's absolute path and the size main
 * gave it). A `data` part of at most 64 KiB goes inline (`{ bytes, base64
 * }`); every other part streams (`{ bytes, part }`, numbered in order), as
 * the vectors' `shell` cases send them. `walkDirectory()` gives a picked
 * folder's files as its parts.
 *
 * **A folder's list** (design 0015, "A folder's list"; the user's SWM U-4
 * (a), 2026-11-29: no file-count limit beyond the budgets that already
 * bound a publish): a collection published with `list: true` names its
 * entries in a part of its own instead of in `parts`, so its params stay
 * one small frame whatever the folder holds. The entries, `{ path, bytes,
 * part }` for parts `0..N-1` in order, each as JSON and a newline, in
 * UTF-8, are part `N`'s held bytes, and the params carry `list: { bytes,
 * part: N }` in `parts`' place; the core asks for that part first and
 * reads it whole. A list past 16 MiB, or an entry past 64 KiB with its
 * newline, which the core would refuse `invalid_argument`, is refused
 * here before anything is sent (`ListRefusedError`). freedom://publish's
 * picked folder goes as a list; data, a file and the agent's collections
 * (at most 100 files of paths up to 1,024 characters,
 * managed-workspace-source-reader.js) keep `parts`, which the core still
 * takes (the single-frame form).
 */

const fs = require('fs');
const nodePath = require('path');
const { CoreError } = require('./core-client');
const { SWARM_DEADLINE_MS, idleWatchdogMs, isIdleMethod, watchdogMs } = require('./core-deadlines');
const { rowFor } = require('./swarm-grammar');
const { INLINE_BYTES, TypedFormError, readPlain } = require('./swarm-typed');
const { swarmIoPool } = require('./swarm-io-pool');
const { isDwebNameHost, normalizeOrigin } = require('../../shared/origin-utils');

const SHELL = Object.freeze({ caller: 'shell' });
const HEX = /^[0-9a-f]+$/;

/**
 * The longest list the core reads (fc-swarm-provider `list.rs`
 * `LIST_MAX_BYTES`): 16 MiB of entries, some 200,000 files at 80 bytes an
 * entry.
 */
const LIST_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The longest entry the core reads, with its newline (`list.rs`
 * `ENTRY_MAX_BYTES`): 64 KiB, a path of more than 21,000 characters, past
 * what Linux and macOS open.
 */
const ENTRY_MAX_BYTES = 64 * 1024;

/** What freedom://publish answers for a folder whose list passes `LIST_MAX_BYTES`. */
const LIST_TOO_LARGE_MESSAGE =
  'This folder has too many files to publish: its list of files passes 16 MiB';

/** What freedom://publish answers for a folder with an entry past `ENTRY_MAX_BYTES`. */
const ENTRY_TOO_LARGE_MESSAGE = 'A file in this folder has a path too long to publish';

/**
 * A folder's list refused before anything is sent: past `LIST_MAX_BYTES`
 * (`code` `list_too_large`), or with an entry past `ENTRY_MAX_BYTES`
 * (`entry_too_large`). The core would refuse either `invalid_argument`.
 */
class ListRefusedError extends Error {
  constructor(code) {
    super(code === 'entry_too_large' ? ENTRY_TOO_LARGE_MESSAGE : LIST_TOO_LARGE_MESSAGE);
    this.name = 'ListRefusedError';
    this.code = code;
  }
}

/**
 * The core's text for a publish history it can't open, read or write
 * (freedom-cored `swarm/stores.rs` `HISTORY_FAILED`). `swarm.publish`
 * answers it as `{ error_typed: { message, code } }` where a write of its
 * row fails (fc-swarm-provider `shell_publish.rs`, core PR K2), the code
 * `HISTORY_INSERT` or `HISTORY_UPDATE`.
 */
const HISTORY_FAILED_MESSAGE = 'The publish history could not be read or written';

/**
 * `swarm.publish`'s codes for its row's writes (core PR K2):
 * `history_insert` where the insert, or the bound's trim right after it,
 * failed before any node call (where the reference's `addEntry` threw
 * before the handler's `try`); `history_update` where a later update of
 * the row failed after the core's one retry.
 */
const HISTORY_INSERT = 'history_insert';
const HISTORY_UPDATE = 'history_update';

/**
 * `swarm.publish`'s history row not inserted: the core answered
 * `HISTORY_INSERT`, before anything else of the publish ran. The
 * reference's `addEntry` threw before the handler's `try` there, so the
 * handlers let this reject the invoke.
 */
class HistoryInsertError extends Error {
  constructor(message = HISTORY_FAILED_MESSAGE) {
    super(message);
    this.code = HISTORY_INSERT;
  }
}

/** A part the params name, to the executor's source of it. */
function isHeld(part) {
  return part !== null && typeof part === 'object' && part.bytes instanceof Uint8Array;
}

function isPicked(part) {
  return (
    part !== null &&
    typeof part === 'object' &&
    typeof part.file === 'string' &&
    nodePath.isAbsolute(part.file) &&
    Number.isSafeInteger(part.size) &&
    part.size >= 0
  );
}

/**
 * A collection's list (design 0015, "A folder's list"): each entry as JSON
 * and a newline, in UTF-8, held as one buffer. Throws `ListRefusedError`
 * for an entry past `ENTRY_MAX_BYTES` with its newline, or a list past
 * `LIST_MAX_BYTES`, before the buffer is made.
 *
 * @param {Array<{path: string, bytes: number, part: number}>} entries
 * @returns {Uint8Array}
 */
function listBytes(entries) {
  const lines = new Array(entries.length);
  let total = 0;
  for (let i = 0; i < entries.length; i++) {
    const line = `${JSON.stringify(entries[i])}\n`;
    const length = Buffer.byteLength(line, 'utf8');
    if (length > ENTRY_MAX_BYTES) throw new ListRefusedError('entry_too_large');
    total += length;
    if (total > LIST_MAX_BYTES) throw new ListRefusedError('list_too_large');
    lines[i] = line;
  }
  return Buffer.from(lines.join(''), 'utf8');
}

/**
 * `swarm.publish`'s params (main's JSON, design 0015, "Main's own node
 * methods' params") and the sources of the parts they stream.
 *
 * @param {object} spec
 * @param {'data'|'file'|'collection'} spec.kind
 * @param {Array<object>} spec.parts - `{ path?, bytes }` or `{ path?, file, size }`
 * @param {boolean} [spec.list] - a collection's entries as its list
 *   (`list: { bytes, part }`), not in `parts`; each part then needs a path
 * @param {string} [spec.name] - a file's name (required for `file`)
 * @param {string} [spec.contentType]
 * @param {string} [spec.indexDocument] - a collection's
 * @param {boolean} [spec.encrypt]
 * @param {string} [spec.batch] - a given batch, 64 hex
 * @param {boolean} spec.deferred
 * @param {{type: 'data'|'file'|'directory', name: string}} [spec.history]
 *   - the freedom://publish row the core keeps around the upload
 * @returns {{ params: object, sources: Map<number, Uint8Array|{path: string, bytes: number}>,
 *   entries: Array<{path: string, bytes: number, part: number}>|null }} -
 *   `entries`, a listed collection's, as its list carries them (null
 *   without a list): the executor's grammar binds them, since the params
 *   no longer name them
 * @throws {ListRefusedError} for a list the core would refuse
 */
function publishParams({
  kind,
  parts,
  list = false,
  name,
  contentType,
  indexDocument,
  encrypt,
  batch,
  deferred,
  history,
}) {
  if (!['data', 'file', 'collection'].includes(kind)) throw new TypeError('no kind');
  if (!Array.isArray(parts)) throw new TypeError('parts is an array');
  if (typeof deferred !== 'boolean') throw new TypeError('deferred is a boolean');
  if (list !== false && (list !== true || kind !== 'collection')) {
    throw new TypeError('only a collection has a list');
  }
  if (list && !parts.every((part) => typeof part?.path === 'string')) {
    throw new TypeError("a listed collection's parts have paths");
  }
  const sources = new Map();
  const wire = parts.map((part) => {
    const out = {};
    if (part.path !== undefined) out.path = part.path;
    if (isHeld(part)) {
      out.bytes = part.bytes.byteLength;
      if (kind === 'data' && part.bytes.byteLength <= INLINE_BYTES) {
        out.base64 = Buffer.from(
          part.bytes.buffer,
          part.bytes.byteOffset,
          part.bytes.byteLength
        ).toString('base64');
        return out;
      }
      out.part = sources.size;
      sources.set(out.part, part.bytes);
      return out;
    }
    if (isPicked(part)) {
      out.bytes = part.size;
      out.part = sources.size;
      sources.set(out.part, { path: part.file, bytes: part.size });
      return out;
    }
    throw new TypeError('a part is held bytes or a picked file');
  });
  const params = { kind };
  let entries = null;
  if (list) {
    // Part N, after the entries' own 0..N-1.
    const bytes = listBytes(wire);
    params.list = { bytes: bytes.byteLength, part: sources.size };
    sources.set(params.list.part, bytes);
    entries = wire;
  } else {
    params.parts = wire;
  }
  if (name !== undefined) params.name = name;
  if (contentType !== undefined) params.content_type = contentType;
  if (indexDocument !== undefined) params.index_document = indexDocument;
  if (encrypt === true) params.encrypt = true;
  if (batch !== undefined && batch !== null) params.batch = batch;
  params.pin = true;
  params.deferred = deferred;
  if (history !== undefined) params.history = { type: history.type, name: history.name };
  return { params, sources, entries };
}

/**
 * A picked folder's files: each regular file under `dir` (a symlink, which
 * the folder's entry doesn't say is a file, is left out, as are sockets and
 * devices), in the order `opendir` gives, a subfolder's files ahead of
 * those found before it, each with its size from `stat`. Paths are joined
 * with `/` on every platform (the platform's separator would send
 * `sub\file` from Windows, as #1052 found for a page's files).
 *
 * @param {string} dir - the picked folder's absolute path
 * @returns {Promise<Array<{path: string, file: string, size: number}>>}
 */
async function walkDirectory(dir) {
  const walk = async (relative) => {
    const entries = await fs.promises.opendir(relative ? nodePath.join(dir, relative) : dir);
    let collection = [];
    for await (const entry of entries) {
      const file = nodePath.join(dir, relative, entry.name);
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        collection.push({ path, file, size: (await fs.promises.stat(file)).size });
      } else if (entry.isDirectory()) {
        collection = [...(await walk(path)), ...collection];
      }
    }
    return collection;
  };
  return walk('');
}

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** A malformed answer: the core's fault. */
function malformed(method, why) {
  return new CoreError('internal', `The core's ${method} answer is malformed: ${why}`);
}

/**
 * What a shell method threw (`{ message, code?, status?, capacity? }`), as
 * an Error with those members, its `capacity` exactly the core's
 * (`CAPACITY`); anything else is malformed.
 */
function thrownError(method, value) {
  if (!isPlainObject(value)) throw malformed(method, 'error_typed is not an object');
  const { message, code, status, capacity } = value;
  const extra = Object.keys(value).filter(
    (k) => !['message', 'code', 'status', 'capacity'].includes(k)
  );
  if (
    typeof message !== 'string' ||
    (Object.hasOwn(value, 'code') && typeof code !== 'string') ||
    (Object.hasOwn(value, 'status') && !Number.isSafeInteger(status)) ||
    (Object.hasOwn(value, 'capacity') && !shaped(capacity, CAPACITY, {})) ||
    extra.length > 0
  ) {
    throw malformed(method, 'error_typed is not { message, code?, status?, capacity? }');
  }
  const err = new Error(message);
  if (Object.hasOwn(value, 'code')) err.code = code;
  if (Object.hasOwn(value, 'status')) err.status = status;
  if (Object.hasOwn(value, 'capacity')) {
    err.capacity = {
      uploadBytes: capacity.uploadBytes,
      requiredBytes: capacity.requiredBytes,
      largestRemainingBytes: capacity.largestRemainingBytes,
    };
  }
  return err;
}

/** `swarm.publish`'s result read strictly: `{ reference, tag_uid, batch, bytes }`. */
function publishResult(method, value) {
  const ok =
    isPlainObject(value) &&
    Object.keys(value).length === 4 &&
    typeof value.reference === 'string' &&
    (value.reference.length === 64 || value.reference.length === 128) &&
    HEX.test(value.reference) &&
    (value.tag_uid === null ||
      (typeof value.tag_uid === 'number' && Number.isFinite(value.tag_uid))) &&
    typeof value.batch === 'string' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0;
  if (!ok) throw malformed(method, 'not { reference, tag_uid, batch, bytes }');
  return value;
}

const isNumber = (value) => typeof value === 'number';
const isBoolean = (value) => typeof value === 'boolean';
const isString = (value) => typeof value === 'string';
/** A batch's ID as the core writes it: 64 lowercase hex (`hex()`). */
const isBatchId = (value) => isString(value) && /^[0-9a-f]{64}$/.test(value);
/** `asNumberString(amount)`: an integer's decimal text. */
const isIntegerText = (value) => isString(value) && /^-?[0-9]+$/.test(value);
/** `normalizeTag`'s `reference`: 64 or 128 hex, in lower case. */
const isReference = (value) => isString(value) && /^[0-9a-f]{64}(?:[0-9a-f]{64})?$/.test(value);

/**
 * Whether `value` is an object with exactly the members `required` names,
 * each of its type, and of `optional`'s only those it names, each of its
 * type.
 */
function shaped(value, required, optional) {
  if (!isPlainObject(value)) return false;
  for (const [key, typed] of Object.entries(required)) {
    if (!Object.hasOwn(value, key) || !typed(value[key])) return false;
  }
  return Object.keys(value).every(
    (key) =>
      Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key](value[key]))
  );
}

/**
 * A site that funds a batch, as the core keeps a storage claim: the key of
 * the page that added it, a Swarm permission key (origin-utils.js
 * `normalizeOrigin` of its PageContext origin), already in that normal
 * form. A page's key is a serialized web origin (`http:` or `https:`,
 * exactly WHATWG URL's `origin`), a dweb name (ENS, Tezos), or a `bzz:`,
 * `ipfs:` or `ipns:` origin; main's #1416 lets any of them hold the storage
 * grant (only its sign-in is for web origins alone). Anything else (empty,
 * a path, another scheme, a name in capitals, text) is no key the core
 * keeps.
 */
function isFundingOrigin(value) {
  if (!isString(value) || value === '' || normalizeOrigin(value) !== value) return false;
  if (/^https?:\/\//.test(value)) {
    try {
      return new URL(value).origin === value;
    } catch {
      return false;
    }
  }
  if (/^(bzz|ipfs|ipns):\/\/[^/?#\s:@]+$/.test(value)) return true;
  return !/[\s/?#:@]/.test(value) && isDwebNameHost(value);
}

/**
 * A `swarm.stamps` batch (fc-swarm-provider `shell_stamps.rs`
 * `batch_value`): the core's normalized batch fields (sizes in bytes, the
 * duration in seconds), as numbers and strings, and the site that funds
 * it, `fundedBy`, always there (#1445's core half): a funding origin, or
 * null for a batch no site added. Then the node's own `exists`,
 * `propagating` and `batchTTL` where it sent them, its `relay` where a
 * string and its `stampedChunks` where a non-negative safe integer
 * (freedom-core #673). A batch without `fundedBy` is refused: read as
 * null, a site's batch would show as the node wallet's, with the controls
 * that pay for it.
 */
const BATCH = Object.freeze({
  batchID: isBatchId,
  utilization: isNumber,
  usable: isBoolean,
  label: isString,
  depth: isNumber,
  amount: isIntegerText,
  bucketDepth: isNumber,
  blockNumber: isNumber,
  immutableFlag: isBoolean,
  usage: isNumber,
  usageText: isString,
  size: isNumber,
  remainingSize: isNumber,
  theoreticalSize: isNumber,
  duration: isNumber,
  fundedBy: (value) => value === null || isFundingOrigin(value),
});
const BATCH_RAW = Object.freeze({
  exists: isBoolean,
  propagating: isBoolean,
  batchTTL: isNumber,
  relay: isString,
  stampedChunks: (value) => Number.isSafeInteger(value) && value >= 0,
});

/**
 * `swarm.upload_status`'s result (fc-swarm-provider `replies.rs`
 * `normalize_tag`): `normalizeTag`'s object, its `reference` only where
 * the tag's address is one.
 */
const TAG = Object.freeze({
  tagUid: isNumber,
  split: isNumber,
  seen: isNumber,
  stored: isNumber,
  sent: isNumber,
  synced: isNumber,
  progress: isNumber,
  done: isBoolean,
});
const TAG_REFERENCE = Object.freeze({ reference: isReference });

const isBatch = (value) => shaped(value, BATCH, BATCH_RAW);

/** A byte count `selectBestBatch` gives: a finite number, at least 0. */
const isByteCount = (value) => isNumber(value) && Number.isFinite(value) && value >= 0;

/**
 * A thrown `capacity` (fc-swarm-provider `stamps.rs` `Capacity`, written
 * by `machine/shell.rs` `ShellError::to_value`): `selectBestBatch`'s
 * refusal under `requireCapacity`, the upload's size, `Math.ceil` of 1.5
 * times it, and the largest room a usable batch has (a max over finite
 * values from 0), each an f64.
 */
const CAPACITY = Object.freeze({
  uploadBytes: isByteCount,
  requiredBytes: isByteCount,
  largestRemainingBytes: isByteCount,
});

/**
 * `swarm.stamps`' result read strictly: a list of batches, or, for an
 * `id`, the one batch.
 */
function stampsResult(method, value, params) {
  if (params !== null && typeof params === 'object' && Object.hasOwn(params, 'id')) {
    if (!isBatch(value)) throw malformed(method, 'not a batch');
    return value;
  }
  // Indexed, so a hole is no batch.
  const ok = Array.isArray(value) && Array.from(value, (batch) => isBatch(batch)).every(Boolean);
  if (!ok) throw malformed(method, 'not a list of batches');
  return value;
}

/** `swarm.upload_status`'s result read strictly: `normalizeTag`'s object. */
function uploadStatusResult(method, value) {
  if (!shaped(value, TAG, TAG_REFERENCE)) throw malformed(method, "not normalizeTag's object");
  return value;
}

/**
 * `method`'s answer read: its result, or what the service threw, thrown
 * again (`thrownError`). Throws `CoreError` `internal` for any other form,
 * and for a result of `swarm.publish`, `swarm.stamps` (by `params`: a
 * list, or one batch for an `id`) or `swarm.upload_status` that isn't
 * exactly the core's shape.
 *
 * @param {string} method
 * @param {*} answer - the request's result
 * @param {object} [params] - the params it was sent with
 * @returns {*}
 */
function readOwnAnswer(method, answer, params = {}) {
  if (!isPlainObject(answer)) throw malformed(method, 'not an object');
  const keys = Object.keys(answer);
  if (keys.length !== 1 || (keys[0] !== 'result_typed' && keys[0] !== 'error_typed')) {
    throw malformed(method, 'not { result_typed } or { error_typed }');
  }
  let value;
  try {
    value = readPlain(answer[keys[0]]);
  } catch (err) {
    if (err instanceof TypedFormError) throw malformed(method, err.message);
    throw err;
  }
  if (keys[0] === 'error_typed') throw thrownError(method, value);
  switch (method) {
    case 'swarm.publish':
      return publishResult(method, value);
    case 'swarm.stamps':
      return stampsResult(method, value, params);
    case 'swarm.upload_status':
      return uploadStatusResult(method, value);
    default:
      return value;
  }
}

/**
 * Whether `err`, what `readOwnAnswer` threw for a `swarm.publish` with
 * `history`, is its row's insert failing: the service's error with the
 * core's `HISTORY_INSERT` code (core PR K2).
 */
function isRowInsert(method, params, err) {
  return (
    method === 'swarm.publish' &&
    params?.history !== undefined &&
    !(err instanceof CoreError) &&
    err?.code === HISTORY_INSERT
  );
}

function defaultDependencies() {
  return {
    coreClient: () => require('./core-process').getCoreClient(),
    swarmShell: () => require('./core-process').getSwarmShell(),
    // The node's transport, captured as the request is sent: main's own
    // call, on the default session, as ant-storage-api.js dials.
    nodeBackend: () => require('../swarm/bzz-protocol').antBackend(),
    pool: swarmIoPool,
    now: () => Date.now(),
    log: require('../logger'),
  };
}

/**
 * The calls, over the running core (core-process.js) by default.
 *
 * @param {object} [deps] - test seams: `coreClient()`, `swarmShell()`,
 *   `nodeBackend()`, `pool`, `now()`, `log`
 */
function createSwarmOwnCalls(deps = {}) {
  const { coreClient, swarmShell, nodeBackend, pool, now, log } = {
    ...defaultDependencies(),
    ...deps,
  };
  const read = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };

  /**
   * One of main's own Swarm requests: `method` with `params` (main's
   * JSON), its parent opened in the executor with `sources` (each part the
   * params stream, by number) and a listed collection's `entries`
   * (`publishParams`'), cancelled by `signal`. Resolves with the service's
   * result, or rejects with what it threw or the protocol's error.
   *
   * @param {string} method
   * @param {object} params
   * @param {{ sources?: Map|null, entries?: Array|null, signal?: AbortSignal|null }} [options]
   */
  async function call(method, params, { sources = null, entries = null, signal = null } = {}) {
    const row = rowFor(method, params);
    if (row === null) throw new TypeError(`${method} has no grammar row`);
    const client = read(coreClient);
    const shell = read(swarmShell);
    if (!client || !shell)
      throw new CoreError('core_unavailable', 'The identity core is not running');
    const idle = isIdleMethod(method);
    // Ends the request if its parent can't be opened: the core is told.
    const own = new AbortController();
    const life = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
    let parent = null;
    let unheld = false;
    let reply;
    try {
      reply = await client.request(method, params, SHELL, {
        ...(idle ? { idleWatchdogMs: idleWatchdogMs(method) } : { watchdogMs: watchdogMs(method) }),
        signal: life,
        pool,
        onSent: (id, generation) => {
          try {
            parent = shell.open(
              { generation, id },
              {
                row,
                params,
                backend: nodeBackend(),
                signal: life,
                deadlineAt: idle ? null : now() + SWARM_DEADLINE_MS,
                parts: sources,
                entries,
              }
            );
          } catch (err) {
            unheld = true;
            log.warn('[Swarm] a request of main could not be opened for the core', {
              row,
              reason: err?.name || 'Error',
            });
            own.abort();
          }
        },
      });
    } catch (err) {
      if (unheld) {
        throw new CoreError(
          'internal',
          "The request couldn't be opened for the identity core's calls"
        );
      }
      throw err;
    } finally {
      parent?.close();
    }
    // Pooled, the result comes with its release (service-client.js): held
    // until it is read.
    const { result, release } = pool ? reply : { result: reply, release: () => {} };
    try {
      return readOwnAnswer(method, result, params);
    } catch (err) {
      if (isRowInsert(method, params, err)) throw new HistoryInsertError(err.message);
      throw err;
    } finally {
      release();
    }
  }

  return Object.freeze({
    call,
    /**
     * `swarm.publish` (`publishParams`' spec): `{ reference, tag_uid,
     * batch, bytes }`. A list the core would refuse rejects with
     * `ListRefusedError`, unsent.
     */
    async publish(spec, { signal = null } = {}) {
      const { params, sources, entries } = publishParams(spec);
      return call('swarm.publish', params, { sources, entries, signal });
    },
    /** `swarm.stamps`: the node's batches, or the one `id` names. */
    stamps({ id } = {}, { signal = null } = {}) {
      return call('swarm.stamps', id === undefined ? {} : { id }, { signal });
    },
    /** `swarm.upload_status`: `normalizeTag`'s object for `tagUid`. */
    uploadStatus(tagUid, { signal = null } = {}) {
      return call('swarm.upload_status', { tag_uid: tagUid }, { signal });
    },
  });
}

let shared = null;
/** The calls over the running core, made once. */
function swarmOwnCalls() {
  if (!shared) shared = createSwarmOwnCalls();
  return shared;
}

module.exports = {
  ENTRY_MAX_BYTES,
  ENTRY_TOO_LARGE_MESSAGE,
  HISTORY_FAILED_MESSAGE,
  HISTORY_INSERT,
  HISTORY_UPDATE,
  HistoryInsertError,
  LIST_MAX_BYTES,
  LIST_TOO_LARGE_MESSAGE,
  ListRefusedError,
  createSwarmOwnCalls,
  publishParams,
  readOwnAnswer,
  swarmOwnCalls,
  walkDirectory,
};

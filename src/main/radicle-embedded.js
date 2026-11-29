/**
 * Radicle's node, for main: the freedom-radicled service process that
 * radicle-manager.js runs (radicle/radicled-node.js; freedom-core design
 * 0008, "Main's side"), reached through radicle/radicle-service-backend.js.
 * Each export goes to the running generation of the node the manager names
 * (setServiceNodeSource):
 * - **`callStream`, `callBlob`, `callScoped`**, `collectionBudget` and
 *   `streamStats`: a head and a body stream for the handlers' reads and the
 *   raw endpoint's blobs, and a parsed value inside a scope for the closed
 *   list of collected results, whose callers use the value there (the
 *   manager's seed paths, the provider's `radicle_listSeededRepos`, the
 *   GitHub bridge's lookup and the quarantine's names);
 * - **`identity` and `status`** are collected and handed out, as 0008 lets
 *   a value under 4 KiB outlive its scope (a larger one is `too_large`);
 * - **the network operations**: `connectSeeds` is `rad.connect_seeds`,
 *   `cloneRepo` and `cloneRepoWithProgress` are `rad.clone`, whose
 *   `rad.progress` events reach the callback parsed, and `cancelClone(rid)`
 *   cancels the request of that RID's progress clone, which then settles
 *   `{ cancelled: true }` once it stops;
 * - **the writes** are `rad.write` and `rad.unseed` (0008, Writes):
 *   `createIssue`, `commentIssue`, `editIssueState` and `commentPatch`, and
 *   `unseedRepo`. Each picks the running generation when it is called,
 *   before it returns, and goes to no other; a write whose outcome main
 *   can't know fails `outcome_unknown`, and is never sent again;
 * - **the import** is radicle-manager.js's one-shot import process
 *   (setServiceImport);
 * - `isStarted` says whether a generation of the node serves.
 */

const log = require('./logger');
const { redactForLog } = require('./private/private-log-context');

// The service node radicle-manager.js runs (setServiceNodeSource), and the
// reads' backend on it, made at its first use.
let serviceNodeSource = () => null;
let serviceBackend = null;

/** radicle-manager.js names its service node: `source()` is the node
 * (radicle/radicled-node.js) while it starts, runs or restarts, or null. */
function setServiceNodeSource(source) {
  serviceNodeSource = typeof source === 'function' ? source : () => null;
}

function service() {
  if (!serviceBackend) {
    const { RadicleServiceBackend } = require('./radicle/radicle-service-backend');
    serviceBackend = new RadicleServiceBackend({ node: () => serviceNodeSource() });
  }
  return serviceBackend;
}

/** A collected `identity` or `status`, under 4 KiB, handed out of its
 * scope. */
const kept = (op) => service().keep(op, {});

/**
 * A read passed through (0008, "JSON results"): `{ head:
 * { content_type, bytes }, body }`, `body` a byte stream of the JSON. For
 * the handlers' reads. `signal`, or the body's `cancel()`, cancels it.
 * `admitted`: the caller's request holds a slot of main's dweb admission
 * (the `rad:` and `radapi:` handlers), so the read takes none of the other
 * callers' (radicle/radicle-service-backend.js).
 */
function callStream(op, args = {}, { signal = null, admitted = false } = {}) {
  try {
    return service().callStream(op, args, { signal, admitted });
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * A blob's raw bytes (0008, "The blob API"): `rad.blob {
 * rid, revision, path, range?, head_only? }`, `{ head: { oid, size, range,
 * length }, body }`, `body` a byte stream of `length` bytes, or null when
 * none follow. For the raw endpoint; `signal` and `admitted` as
 * callStream's.
 */
function callBlob(params, { signal = null, admitted = false } = {}) {
  try {
    return service().callBlob(params, { signal, admitted });
  } catch (err) {
    return Promise.reject(err);
  }
}

/**
 * A collected result, parsed in a scope: resolves to what
 * `scope(value, { signal, bytes })` resolves to, once the value is parsed;
 * main's collection budget holds it until the scope settles. The value
 * itself can't be what the scope resolves to: it is used there. Only the
 * closed list of small results (radicle/radicle-service-backend.js's
 * COLLECTED_CAPS). `admitted` is callStream's.
 */
function callScoped(op, args, scope, { signal = null, admitted = false } = {}) {
  try {
    return service().callScoped(op, args, scope, { signal, admitted });
  } catch (err) {
    return Promise.reject(err);
  }
}

/** Main's collection budget: `{ held, limit }`, in bytes. */
function collectionBudget() {
  return service().collectionBudget();
}

/** What main holds for the service's streams: `{ streams, buffered }`. */
function streamStats() {
  return service().streamStats();
}

/** A clone's progress callback for each event's JSON text, parsed. */
function parsedProgress(onProgress) {
  return (eventRaw) => {
    try {
      onProgress(JSON.parse(eventRaw));
    } catch (err) {
      // PRIVATE MODE GUARD (#1073): a private window's seed or sync gets
      // here in its log context, and JSON.parse's text quotes part of the
      // event, whose fetch errors can name the Radicle storage path.
      log.warn(
        '[RadicleEmbedded] Ignoring invalid clone progress event:',
        redactForLog(err.message)
      );
    }
  };
}

// The network operations (0008, Methods).
const connectSeeds = async (timeoutMs = 15000) => service().connectSeeds(timeoutMs);
const cloneRepo = async (rid, timeoutMs = 120000) => service().cloneRepo(rid, timeoutMs);
const cloneRepoWithProgress = async (rid, timeoutMs = 120000, onProgress = () => {}) =>
  service().cloneRepoWithProgress(rid, timeoutMs, parsedProgress(onProgress));
const cancelClone = async (rid) => service().cancelClone(rid);

// The writes (0008, Methods `rad.write` and `rad.unseed`), their arguments
// by name. Not async: each picks its generation before it returns, in its
// caller's run (cob-service.js checks that generation's identity just
// before).
const createIssue = (rid, title, description, labels = []) =>
  service().write('create_issue', { rid, title, description, labels });
const commentIssue = (rid, issueId, body, replyTo) =>
  service().write('comment_issue', { rid, issue_id: issueId, body, reply_to: replyTo ?? null });
const editIssueState = (rid, issueId, state) =>
  service().write('edit_issue_state', { rid, issue_id: issueId, state });
const commentPatch = (rid, revisionId, body) =>
  service().write('comment_patch', { rid, revision_id: revisionId, body });
const unseedRepo = (rid) => service().unseed(rid);

// The import (0010, D5; plan B14): radicle-manager.js's (setServiceImport),
// which stops the node, runs the one-shot import process on the working
// copy and starts the node again: `{ rid }`.
let serviceImport = null;

/** radicle-manager.js names its import on the service: `(repoPath, name,
 * description, defaultBranch) => Promise<{ rid }>`. */
function setServiceImport(run) {
  serviceImport = typeof run === 'function' ? run : null;
}

const importRepo = (repoPath, name, description, defaultBranch) =>
  serviceImport
    ? serviceImport(repoPath, name, description, defaultBranch)
    : Promise.reject(new Error('The Radicle import is not available'));

/** Whether the node runs: a generation whose `rad.start` succeeded serves. */
function isStarted() {
  const generation = serviceNodeSource()?.generation;
  return generation !== null && generation !== undefined;
}

module.exports = {
  // The routes, and the node they read from.
  setServiceNodeSource,
  setServiceImport,
  callStream,
  callBlob,
  callScoped,
  collectionBudget,
  streamStats,
  isStarted,
  // The network operations.
  connectSeeds,
  cloneRepo,
  cloneRepoWithProgress,
  cancelClone,
  // The writes: `rad.write` and `rad.unseed`.
  unseedRepo,
  createIssue,
  commentIssue,
  editIssueState,
  commentPatch,
  // The import: the one-shot import process.
  importRepo,
  // The collected results that may outlive their scope (0008, "JSON
  // results"); the others are read in callScoped, where their callers use
  // them.
  identity: () => kept('identity'),
  status: () => kept('status'),
};

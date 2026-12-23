'use strict';

/**
 * Main's other readers of the node's batch list hand what they read to the
 * setup service, which keeps every input a payment ask stands on (Codex
 * rounds 36, 37: one observation funnel). Storage's list through the core
 * (stamp-service.js), the agent's batch choice and single-batch inspection
 * (swarm-agent-core.js, swarm-postage-readiness.js) and the move check
 * (restamp-service.js) each take a handle when their read starts (its
 * request id and the node it asks) and record the answer the moment it
 * comes: a complete list (`recordList`), or one batch (`recordBatch`),
 * which says nothing of the others or of room.
 *
 * The setup service registers itself (publish-setup-service.js
 * getPublishSetupService); without it, nothing is kept.
 */

let observer = null;

function setListObserver(next) {
  observer =
    next && typeof next.begin === 'function' && typeof next.record === 'function' && typeof next.recordBatch === 'function'
      ? next
      : null;
}

/** A read about to start: its handle, or null with no observer. */
function beginRead() {
  return observer ? { observer, token: observer.begin() } : null;
}

/** A complete list as it answered (`stamps` null: the read failed). */
function recordList(handle, stamps) {
  if (!handle) return;
  try {
    handle.observer.record(handle.token, Array.isArray(stamps) ? stamps : null);
  } catch {
    // An observer's failure never breaks the reader.
  }
}

/** One batch `id` as it answered (`stamp` null: the read failed). */
function recordBatch(handle, id, stamp) {
  if (!handle) return;
  try {
    handle.observer.recordBatch(handle.token, id, stamp ?? null);
  } catch {
    // An observer's failure never breaks the reader.
  }
}

module.exports = { setListObserver, beginRead, recordList, recordBatch };

/**
 * Fair shares of freedom-radicled's read pool for `rad:` reads (#948;
 * freedom-core design 0008, Main's side, "Reads take admission and cancel").
 *
 * Any page can fetch `rad:` URLs, and each read holds one of the service's
 * 4 read threads (0008, "Pools and budgets") from its start until its body
 * is over: after the head, the service waits for main's credit on that
 * thread for as long as the page takes to read. Main's dweb admission (256
 * slots, shared with `bzz:`, `ipfs:` and `ipns:`) doesn't divide those
 * threads between pages. So without this gate, one tab with a few slow or
 * unread bodies could hold every thread and stall every other Radicle
 * read: other tabs', the viewer's and the browser's own.
 *
 * So a `rad:` read takes a slot here before it takes its dweb admission.
 * This ports main's round-robin admission (f513a7659, 246312331) to reads
 * that stream:
 *  - At most IN_FLIGHT run at once, across every window. That is one fewer
 *    than the service's read threads, so pages never hold them all and the
 *    browser's own reads (`radapi:`, the manager) always have one.
 *  - Each requester runs at most PER_REQUESTER_RUNNING at once, so a tab
 *    holding long reads keeps no more than its share. A requester is its
 *    tab within its session (rad-protocol.js's `requesterKey`).
 *  - Each requester may have at most PER_REQUESTER waiting, and no more
 *    than QUEUE_MAX wait in all. Past that a read is refused at once (503).
 *  - Each requester waits in its own FIFO, and a free slot goes to the
 *    requesters in turn (round-robin), skipping any at its running cap. A
 *    tab keeping its queue full gets one slot per turn, so another tab's
 *    read waits behind at most one read per requester ahead of it.
 *  - A read that waits longer than WAIT_MS for a slot is refused (503).
 *  - A read whose page goes away, or whose session closes, while it waits
 *    leaves the queue (its `signal`).
 *
 * A slot is held until its caller releases it, once the read is over, body
 * included (radicle-api-protocol.js's `serveAdmitted`). The service bounds
 * a read to its head (60 s). Main bounds a body's pulls (BODY_IDLE_MS), and
 * the pauses of a page's body (BODY_PAUSED_MS). So every slot comes back.
 */

const LIMITS = Object.freeze({
  IN_FLIGHT: 3,
  PER_REQUESTER_RUNNING: 2,
  PER_REQUESTER: 8,
  QUEUE_MAX: 32,
  WAIT_MS: 15 * 1000,
});

class RadReadRefused extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RadReadRefused';
    this.status = status;
  }
}

class RadReadAborted extends Error {
  constructor() {
    super('The page that asked for this read went away');
    this.name = 'AbortError';
  }
}

function createRadReadShares({
  limits = LIMITS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let runningTotal = 0;
  let waitingTotal = 0;
  // key -> how many of its reads hold a slot.
  const running = new Map();
  // key -> FIFO of { key, start, cleanup }. Map order is the rotation: the
  // first key not at its running cap is served next, then goes to the back
  // if it still has reads waiting. A key skipped at its cap keeps its place.
  const queues = new Map();

  const runningFor = (key) => running.get(key) || 0;
  const waitingFor = (key) => queues.get(key)?.length || 0;
  const canRun = (key) =>
    runningTotal < limits.IN_FLIGHT && runningFor(key) < limits.PER_REQUESTER_RUNNING;

  function enqueue(entry) {
    const queue = queues.get(entry.key);
    if (queue) queue.push(entry);
    else queues.set(entry.key, [entry]);
    waitingTotal += 1;
  }

  function dequeue(entry) {
    const queue = queues.get(entry.key);
    const index = queue ? queue.indexOf(entry) : -1;
    if (index === -1) return false;
    queue.splice(index, 1);
    if (queue.length === 0) queues.delete(entry.key);
    waitingTotal -= 1;
    entry.cleanup();
    return true;
  }

  // The next read to run: the first waiting key, in rotation order, that
  // isn't at its running cap. Null when every waiting key is.
  function takeNext() {
    for (const [key, queue] of queues) {
      if (runningFor(key) >= limits.PER_REQUESTER_RUNNING) continue;
      const entry = queue.shift();
      queues.delete(key);
      if (queue.length) queues.set(key, queue); // back of the rotation
      waitingTotal -= 1;
      return entry;
    }
    return null;
  }

  // Each slot's release, once: the slot's key loses one running read, and a
  // free slot goes to the next requester in turn.
  function hold(key) {
    runningTotal += 1;
    running.set(key, runningFor(key) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      runningTotal -= 1;
      const left = runningFor(key) - 1;
      if (left > 0) running.set(key, left);
      else running.delete(key);
      pump();
    };
  }

  function pump() {
    while (runningTotal < limits.IN_FLIGHT && waitingTotal > 0) {
      const entry = takeNext();
      if (!entry) return;
      entry.cleanup();
      entry.start();
    }
  }

  /**
   * Take a slot for one of `key`'s reads, once its turn comes.
   * @param {string} key - the requester (rad-protocol.js's `requesterKey`)
   * @param {AbortSignal|null|undefined} signal - aborts the wait: the page
   *   went away, or its session closed
   * @returns {Promise<() => void>} the slot's release, which the caller
   *   calls once the read is over (calling it again does nothing)
   * @throws {RadReadRefused} too many waiting, or waited too long (503)
   * @throws {RadReadAborted} `signal` aborted first
   */
  function acquire(key, signal) {
    if (signal?.aborted) return Promise.reject(new RadReadAborted());
    // Nothing of this key waits when it can run: every release pumps.
    if (canRun(key) && waitingFor(key) === 0) return Promise.resolve(hold(key));
    if (waitingFor(key) >= limits.PER_REQUESTER || waitingTotal >= limits.QUEUE_MAX) {
      return Promise.reject(new RadReadRefused(503, 'Too many Radicle reads waiting; try again'));
    }

    return new Promise((resolve, reject) => {
      let waitTimer = null;
      let onAbort = null;
      const entry = {
        key,
        start: () => resolve(hold(key)),
        cleanup: () => {
          clearTimer(waitTimer);
          if (onAbort) signal?.removeEventListener?.('abort', onAbort);
        },
      };
      onAbort = () => {
        if (dequeue(entry)) reject(new RadReadAborted());
      };
      waitTimer = setTimer(() => {
        if (dequeue(entry)) reject(new RadReadRefused(503, 'Radicle is busy; try again'));
      }, limits.WAIT_MS);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      enqueue(entry);
    });
  }

  return {
    acquire,
    stats: () => ({ running: runningTotal, waiting: waitingTotal }),
  };
}

module.exports = {
  LIMITS,
  RadReadRefused,
  RadReadAborted,
  createRadReadShares,
};

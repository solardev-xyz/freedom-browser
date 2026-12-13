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
 *  - A read without a tab (a worker's: its fetch passes no webRequest
 *    handler, so it is keyed on its origin or its session instead) can't
 *    be told apart from its page's own. So such reads run at most
 *    UNTABBED_RUNNING (1) at once in all, and while one runs it counts
 *    against every tab's share; one starts only while no tab would then be
 *    past its share. A page and its workers together run at most
 *    PER_REQUESTER_RUNNING, and leave the other slots to other pages.
 *  - Each requester may have at most PER_REQUESTER waiting, and no more
 *    than QUEUE_MAX wait in all. Past that a read is refused at once (503).
 *  - Each requester waits in its own FIFO, and a free slot goes to the
 *    requesters in turn (round-robin), skipping any that can't run. A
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
  UNTABBED_RUNNING: 1,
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
  // A tab's key -> how many of its reads hold a slot.
  const tabRunning = new Map();
  // How many reads without a tab hold a slot.
  let untabbedRunning = 0;
  // key -> FIFO of { key, untabbed, start, cleanup }. Map order is the
  // rotation: the first key that can run is served next, then goes to the
  // back if it still has reads waiting. A key skipped keeps its place.
  const queues = new Map();

  const waitingFor = (key) => queues.get(key)?.length || 0;
  const busiestTab = () => Math.max(0, ...tabRunning.values());
  // Whether one of `key`'s reads may take a slot now. Every tab's reads and
  // the reads without a tab together stay within PER_REQUESTER_RUNNING.
  function canRun(key, untabbed) {
    if (runningTotal >= limits.IN_FLIGHT) return false;
    if (untabbed) {
      return (
        untabbedRunning < limits.UNTABBED_RUNNING &&
        busiestTab() + untabbedRunning < limits.PER_REQUESTER_RUNNING
      );
    }
    return (tabRunning.get(key) || 0) + untabbedRunning < limits.PER_REQUESTER_RUNNING;
  }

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
  // can run. Null when none can.
  function takeNext() {
    for (const [key, queue] of queues) {
      if (!canRun(key, queue[0].untabbed)) continue;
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
  function hold(key, untabbed) {
    runningTotal += 1;
    if (untabbed) untabbedRunning += 1;
    else tabRunning.set(key, (tabRunning.get(key) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      runningTotal -= 1;
      if (untabbed) {
        untabbedRunning -= 1;
      } else {
        const left = tabRunning.get(key) - 1;
        if (left > 0) tabRunning.set(key, left);
        else tabRunning.delete(key);
      }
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
   * @param {object} [options]
   * @param {boolean} [options.untabbed] - the read has no tab, and `key` is
   *   its origin's or its session's; every read of a key has the same
   * @returns {Promise<() => void>} the slot's release, which the caller
   *   calls once the read is over (calling it again does nothing)
   * @throws {RadReadRefused} too many waiting, or waited too long (503)
   * @throws {RadReadAborted} `signal` aborted first
   */
  function acquire(key, signal, { untabbed = false } = {}) {
    if (signal?.aborted) return Promise.reject(new RadReadAborted());
    // Nothing that could run waits: every release pumps.
    if (canRun(key, untabbed) && waitingFor(key) === 0) {
      return Promise.resolve(hold(key, untabbed));
    }
    if (waitingFor(key) >= limits.PER_REQUESTER || waitingTotal >= limits.QUEUE_MAX) {
      return Promise.reject(new RadReadRefused(503, 'Too many Radicle reads waiting; try again'));
    }

    return new Promise((resolve, reject) => {
      let waitTimer = null;
      let onAbort = null;
      const entry = {
        key,
        untabbed,
        start: () => resolve(hold(key, untabbed)),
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

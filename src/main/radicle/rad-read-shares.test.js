const {
  createRadReadShares,
  LIMITS,
  RadReadRefused,
  RadReadAborted,
} = require('./rad-read-shares');

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

// Small limits, so each rule shows on its own.
const SMALL = Object.freeze({
  IN_FLIGHT: 3,
  PER_REQUESTER_RUNNING: 2,
  UNTABBED_RUNNING: 1,
  PER_REQUESTER: 3,
  QUEUE_MAX: 6,
  WAIT_MS: 1000,
});

/** `shares.acquire`, with what it settled to kept beside it. */
function take(shares, key, signal, options) {
  const taken = { key, release: null, error: null };
  taken.promise = shares.acquire(key, signal, options).then(
    (release) => {
      taken.release = release;
    },
    (err) => {
      taken.error = err;
    }
  );
  return taken;
}

describe('rad: read shares (#948)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('matches the documented limits', () => {
    expect(LIMITS).toEqual({
      IN_FLIGHT: 3,
      PER_REQUESTER_RUNNING: 2,
      UNTABBED_RUNNING: 1,
      PER_REQUESTER: 8,
      QUEUE_MAX: 32,
      WAIT_MS: 15000,
    });
  });

  test('runs at most IN_FLIGHT reads at once; the rest wait their turn', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const taken = ['a', 'b', 'c', 'd'].map((key) => take(shares, key));
    await flush();
    expect(taken.map((t) => Boolean(t.release))).toEqual([true, true, true, false]);
    expect(shares.stats()).toEqual({ running: 3, waiting: 1 });

    taken[0].release();
    await flush();
    expect(taken[3].release).toEqual(expect.any(Function));
    for (const t of taken.slice(1)) t.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('a requester runs at most its share, even while slots are free', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const greedy = [0, 1, 2].map(() => take(shares, 'greedy'));
    await flush();
    expect(greedy.map((t) => Boolean(t.release))).toEqual([true, true, false]);
    expect(shares.stats()).toEqual({ running: 2, waiting: 1 });

    // Another tab still runs at once, in the slot the greedy one can't take.
    const other = take(shares, 'other');
    await flush();
    expect(other.release).toEqual(expect.any(Function));

    // One of greedy's reads ends: its next one takes its place.
    greedy[0].release();
    await flush();
    expect(greedy[2].release).toEqual(expect.any(Function));
    for (const t of [greedy[1], greedy[2], other]) t.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('a release is given back once, however often it is called', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const a = take(shares, 'a');
    const b = take(shares, 'a');
    await flush();
    a.release();
    a.release();
    expect(shares.stats()).toEqual({ running: 1, waiting: 0 });
    b.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('one requester cannot fill the queue; others still get in', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const greedy = [];
    for (let i = 0; i < SMALL.PER_REQUESTER_RUNNING + SMALL.PER_REQUESTER; i += 1) {
      greedy.push(take(shares, 'greedy'));
    }
    const refused = take(shares, 'greedy');
    await flush();
    expect(refused.error).toBeInstanceOf(RadReadRefused);
    expect(refused.error.status).toBe(503);
    expect(shares.stats()).toEqual({ running: 2, waiting: SMALL.PER_REQUESTER });

    const other = take(shares, 'other');
    await flush();
    expect(other.release).toEqual(expect.any(Function));
  });

  test('the queue as a whole is bounded', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const taken = [];
    // Three tabs run their shares; three more wait, two each.
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) taken.push(take(shares, key));
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) taken.push(take(shares, key));
    await flush();
    expect(shares.stats()).toEqual({ running: 3, waiting: SMALL.QUEUE_MAX });
    const late = take(shares, 'late');
    await flush();
    expect(late.error).toBeInstanceOf(RadReadRefused);
    // d's, e's and f's second reads found the queue full too.
    expect(taken.filter((t) => t.error).map((t) => t.key)).toEqual(['d', 'e', 'f']);
  });

  test('a read that waits too long is refused, and never runs', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const running = ['a', 'b', 'c'].map((key) => take(shares, key));
    const waiting = take(shares, 'd');
    jest.advanceTimersByTime(SMALL.WAIT_MS);
    await flush();
    expect(waiting.error).toBeInstanceOf(RadReadRefused);
    expect(waiting.error.message).toBe('Radicle is busy; try again');
    for (const t of running) t.release();
    await flush();
    expect(waiting.release).toBeNull();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('a read whose page goes away leaves the queue, and never runs', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const running = ['a', 'b', 'c'].map((key) => take(shares, key));
    const controller = new AbortController();
    const waiting = take(shares, 'd', controller.signal);
    await flush();
    expect(shares.stats().waiting).toBe(1);

    controller.abort();
    await flush();
    expect(waiting.error).toBeInstanceOf(RadReadAborted);
    expect(waiting.error.name).toBe('AbortError');
    expect(shares.stats().waiting).toBe(0);
    for (const t of running) t.release();
    await flush();
    expect(waiting.release).toBeNull();
  });

  test('an already-aborted read never runs', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const controller = new AbortController();
    controller.abort();
    const gone = take(shares, 'a', controller.signal);
    await flush();
    expect(gone.error).toBeInstanceOf(RadReadAborted);
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('free slots go to requesters in turn, not to whoever queued first', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const order = [];
    const read = (label) => {
      const taken = take(shares, label[0]);
      taken.promise.then(() => taken.release && order.push(label));
      taken.label = label;
      return taken;
    };
    // 'a' runs two and queues three more before 'b' and 'c' arrive.
    const all = [];
    for (let i = 0; i < 5; i += 1) all.push(read(`a${i}`));
    all.push(read('b0'), read('b1'), read('b2'), read('c0'));
    await flush();
    expect(order).toEqual(['a0', 'a1', 'b0']);

    // End one running read at a time, oldest first, and watch who gets the
    // slot.
    for (let i = 0; i < 6; i += 1) {
      all.find((t) => order[i] === t.label).release();
      await flush();
    }
    expect(order).toEqual(['a0', 'a1', 'b0', 'a2', 'b1', 'c0', 'a3', 'b2', 'a4']);
    expect(shares.stats()).toEqual({ running: 3, waiting: 0 });
  });

  test('a requester at its share keeps its turn for when it is below it', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const a = [0, 1, 2].map(() => take(shares, 'a'));
    const b = take(shares, 'b');
    const c = take(shares, 'c');
    await flush();
    // a runs two, b one; a's third waits, ahead of c's.
    expect(shares.stats()).toEqual({ running: 3, waiting: 2 });
    // b's read ends: a is at its share, so the slot goes past a to c.
    b.release();
    await flush();
    expect(c.release).toEqual(expect.any(Function));
    expect(a[2].release).toBeNull();
    // One of a's reads ends: a's turn comes first.
    a[0].release();
    await flush();
    expect(a[2].release).toEqual(expect.any(Function));
    for (const t of [a[1], a[2], c]) t.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test("a read without a tab counts against every tab's share", async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const untabbed = { untabbed: true };
    const worker = take(shares, 'session|origin:x', null, untabbed);
    await flush();
    expect(worker.release).toEqual(expect.any(Function));
    // Each tab runs one beside it.
    const a = [take(shares, 'a'), take(shares, 'a')];
    const b = take(shares, 'b');
    await flush();
    expect([Boolean(a[0].release), Boolean(a[1].release), Boolean(b.release)]).toEqual([
      true,
      false,
      true,
    ]);
    // The worker's read ends: a's second runs.
    worker.release();
    await flush();
    expect(a[1].release).toEqual(expect.any(Function));
    for (const t of [...a, b]) t.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('reads without a tab run one at a time, and only while no tab runs its whole share', async () => {
    const shares = createRadReadShares({ limits: SMALL });
    const untabbed = { untabbed: true };
    const tab = [take(shares, 'a'), take(shares, 'a')];
    // The tab's share is full: neither its worker's read nor another's runs.
    const workers = [
      take(shares, 'session|origin:a', null, untabbed),
      take(shares, 'session|', null, untabbed),
    ];
    await flush();
    expect(workers.map((t) => Boolean(t.release))).toEqual([false, false]);
    // Another tab takes the last slot: one page holds at most its share.
    const other = take(shares, 'b');
    await flush();
    expect(other.release).toEqual(expect.any(Function));
    expect(shares.stats()).toEqual({ running: 3, waiting: 2 });
    // The tab drops to one: one worker's read runs, not two.
    tab[0].release();
    other.release();
    await flush();
    expect(workers.map((t) => Boolean(t.release))).toEqual([true, false]);
    expect(shares.stats()).toEqual({ running: 2, waiting: 1 });
    workers[0].release();
    await flush();
    expect(workers[1].release).toEqual(expect.any(Function));
    for (const t of [tab[1], workers[1]]) t.release();
    expect(shares.stats()).toEqual({ running: 0, waiting: 0 });
  });

  test('a tab holding reads that never end cannot keep another tab out', async () => {
    // The #948 starvation on freedom-radicled: a tab leaves bodies unread,
    // and each holds a read thread. Its share caps what it holds, so
    // another tab's read still runs at once.
    const shares = createRadReadShares();
    for (let i = 0; i < 10; i += 1) take(shares, 'greedy');
    await flush();
    expect(shares.stats()).toEqual({
      running: LIMITS.PER_REQUESTER_RUNNING,
      waiting: LIMITS.PER_REQUESTER,
    });
    const other = take(shares, 'other');
    await flush();
    expect(other.release).toEqual(expect.any(Function));
    expect(shares.stats().running).toBeLessThanOrEqual(LIMITS.IN_FLIGHT);
  });

  test('a tab that keeps its queue full of slow reads cannot push another tab past WAIT_MS', async () => {
    // Main's R1-M1 repro: two tabs keep their running and waiting reads
    // full, 4 s each, topping their queues up whenever one finishes, and
    // retrying a refusal 4 s later. Under one global FIFO a quick read from
    // 'other' waited behind the whole backlog and was refused at WAIT_MS;
    // round-robin serves it at the next free slot.
    const shares = createRadReadShares();
    const READ_MS = 4000;
    let stop = false;
    const refill = (key) => {
      if (stop) return;
      shares.acquire(key, null).then(
        (release) =>
          setTimeout(() => {
            release();
            refill(key);
          }, READ_MS),
        () => setTimeout(() => refill(key), READ_MS)
      );
    };
    for (let i = 0; i < LIMITS.PER_REQUESTER_RUNNING + LIMITS.PER_REQUESTER; i += 1) {
      refill('greedy');
      refill('greedy-too');
    }
    await flush();
    // 'greedy' runs two and 'greedy-too' one; each has a full queue, and
    // 'greedy-too' has one refused.
    expect(shares.stats()).toEqual({
      running: LIMITS.IN_FLIGHT,
      waiting: 2 * LIMITS.PER_REQUESTER,
    });

    // Let them churn for a while first, so their queues are steady.
    for (let t = 0; t < 3; t += 1) {
      jest.advanceTimersByTime(READ_MS);
      await flush();
    }

    let outcome = null;
    shares.acquire('other', null).then(
      (release) => {
        outcome = 'ran';
        release();
      },
      (err) => (outcome = err)
    );
    for (let t = 0; t < 2 && outcome === null; t += 1) {
      jest.advanceTimersByTime(READ_MS);
      await flush();
    }
    expect(outcome).toBe('ran');
    stop = true;
  });
});

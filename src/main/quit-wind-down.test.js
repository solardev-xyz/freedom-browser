const { runQuitWindDown } = require('./quit-wind-down');

// The quit's last save of the Swarm payment records (#1571): after the
// wind-down, on the watchdog's way out too, and a failed one is logged.
function world({ flush = () => true } = {}) {
  const order = [];
  const log = { warn: jest.fn(), error: jest.fn() };
  const flushPayments = jest.fn(() => {
    order.push('flush');
    return flush();
  });
  const deps = {
    flushPayments,
    drainLog: jest.fn(async () => order.push('drain')),
    flushLogSync: jest.fn(() => order.push('log-sync')),
    onWatchdog: jest.fn(() => order.push('quit')),
    watchdogMs: 20_000,
    log,
  };
  return { order, log, deps, flushPayments };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('the save comes after the wind-down, so what its node stop gave back is in it; then the log drains, and no watchdog fires', async () => {
  const { order, deps, flushPayments } = world();
  let finish;
  const windDown = jest.fn(() => new Promise((resolve) => (finish = resolve)));
  const running = runQuitWindDown({ ...deps, windDown });
  await jest.advanceTimersByTimeAsync(1000);
  expect(flushPayments).not.toHaveBeenCalled();
  // The node's stop (its chain bridge joined): a give-back lands, then the wind-down ends.
  order.push('give-back');
  finish();
  await running;
  expect(order).toEqual(['give-back', 'flush', 'drain']);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(deps.onWatchdog).not.toHaveBeenCalled();
});

test('a wind-down that fails still gets the save', async () => {
  const { order, deps, log } = world();
  await runQuitWindDown({
    ...deps,
    windDown: async () => {
      throw new Error('stuck');
    },
  });
  expect(order).toEqual(['flush', 'drain']);
  expect(log.error).toHaveBeenCalled();
});

test('the watchdog giving up on the wind-down saves the records before it quits, and the late end saves again', async () => {
  const { order, deps, flushPayments } = world();
  let finish;
  const running = runQuitWindDown({
    ...deps,
    windDown: () => new Promise((resolve) => (finish = resolve)),
  });
  await jest.advanceTimersByTimeAsync(20_000);
  expect(order).toEqual(['flush', 'log-sync', 'quit']);
  finish();
  await running;
  expect(flushPayments).toHaveBeenCalledTimes(2);
});

test.each([
  ['answers false', () => false],
  [
    'throws',
    () => {
      throw new Error('disk full');
    },
  ],
])('a save that %s is logged, on either way out, and the quit goes on', async (_label, flush) => {
  const normal = world({ flush });
  await runQuitWindDown({ ...normal.deps, windDown: async () => {} });
  expect(
    normal.log.warn.mock.calls.filter(([line]) =>
      /^\[App\] Could not save the Swarm payment records/.test(line)
    )
  ).toHaveLength(1);
  expect(normal.order).toContain('drain');
  const late = world({ flush });
  let finish;
  const running = runQuitWindDown({
    ...late.deps,
    windDown: () => new Promise((resolve) => (finish = resolve)),
  });
  await jest.advanceTimersByTimeAsync(20_000);
  expect(
    late.log.warn.mock.calls.filter(([line]) =>
      /Could not save the Swarm payment records/.test(line)
    )
  ).toHaveLength(1);
  expect(late.deps.onWatchdog).toHaveBeenCalledTimes(1);
  finish();
  await running;
});

/**
 * The decision table of scripts/ci/blacksmith-watchdog.js, the `ci.yml` job
 * that cancels a run whose Blacksmith macOS jobs never get a runner, so
 * auto-retry re-runs them on GitHub. What must hold: cancel only a watched job
 * queued on a Blacksmith label with no runner for 10 minutes; never cancel once
 * every watched job has started; never throw or fail on an API error.
 */
const {
  assess,
  parseWatchList,
  makeApi,
  watch,
  main,
  armHardStop,
  STUCK_AFTER_MS,
  HARD_STOP_MS,
} = require('./blacksmith-watchdog');

const MIN = 60 * 1000;
const T0 = Date.parse('2026-12-17T10:00:00Z');
const WATCHED = ['e2e-agent', 'e2e-desktop (macos-latest)'];

const job = (name, overrides = {}) => ({
  name,
  status: 'queued',
  runner_name: null,
  labels: ['blacksmith-6vcpu-macos-26'],
  created_at: new Date(T0).toISOString(),
  ...overrides,
});

/**
 * A fake clock and API. `timeline(t)` returns the jobs listed at time `t`
 * (ms since T0), or throws to simulate an API failure.
 */
const harness = (timeline) => {
  let t = T0;
  const calls = [];
  const api = jest.fn(async (method, route) => {
    calls.push(`${method} ${route.replace(/\?.*$/, '')}`);
    if (method === 'GET') return { jobs: timeline(t - T0) };
    return null;
  });
  return {
    api,
    calls,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
};

const run = (h, opts = {}) =>
  watch({
    api: h.api,
    runId: '42',
    attempt: '1',
    watched: WATCHED,
    now: h.now,
    sleep: h.sleep,
    pollMs: 30 * 1000,
    ...opts,
  });

const cancels = (h) => h.calls.filter((call) => call.startsWith('POST'));

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('assess', () => {
  it('counts a watched job not listed yet as pending, with no clock running', () => {
    expect(assess([], WATCHED, T0 + 60 * MIN)).toEqual({
      pending: WATCHED,
      waiting: [],
      stuck: [],
      done: [],
    });
  });

  it('is stuck only once queued with no runner for the full threshold', () => {
    const jobs = [job('e2e-agent')];
    expect(assess(jobs, ['e2e-agent'], T0 + STUCK_AFTER_MS - 1).waiting).toEqual(['e2e-agent']);
    expect(assess(jobs, ['e2e-agent'], T0 + STUCK_AFTER_MS).stuck).toEqual(['e2e-agent']);
  });

  it('treats a started, finished, assigned or non-Blacksmith job as done', () => {
    const late = T0 + 60 * MIN;
    for (const overrides of [
      { status: 'in_progress', runner_name: 'blacksmith-abc' },
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'skipped', labels: [] },
      { status: 'queued', runner_name: 'blacksmith-abc' },
      { status: 'queued', labels: ['macos-latest'] },
    ]) {
      expect(assess([job('e2e-agent', overrides)], ['e2e-agent'], late)).toEqual({
        pending: [],
        waiting: [],
        stuck: [],
        done: ['e2e-agent'],
      });
    }
  });

  it('ignores jobs it was not asked to watch', () => {
    const jobs = [job('native-addons (mac-x64)', { labels: ['blacksmith-6vcpu-macos-26'] })];
    expect(assess(jobs, [], T0 + 60 * MIN).stuck).toEqual([]);
  });
});

describe('watch', () => {
  it('exits as soon as every watched job has started, without cancelling', async () => {
    const h = harness((t) =>
      t < 2 * MIN
        ? [job('e2e-agent')]
        : [
            job('e2e-agent', { status: 'in_progress', runner_name: 'b1' }),
            job('e2e-desktop (macos-latest)', { status: 'in_progress', runner_name: 'b2' }),
          ]
    );
    await expect(run(h)).resolves.toEqual({ outcome: 'all-started' });
    expect(cancels(h)).toEqual([]);
    expect(h.now() - T0).toBeLessThanOrEqual(2 * MIN);
  });

  it('keeps waiting while a watched job is not listed yet, however long', async () => {
    // A job behind `needs` is absent from the API; absence is not "started".
    const h = harness(() => [job('e2e-agent', { status: 'in_progress', runner_name: 'b1' })]);
    await expect(run(h, { maxWaitMs: 16 * MIN })).resolves.toEqual({ outcome: 'deadline' });
    expect(cancels(h)).toEqual([]);
  });

  it('cancels the run when a watched job sits queued for 10 minutes', async () => {
    const h = harness((t) =>
      t < STUCK_AFTER_MS + 2 * MIN
        ? [
            job('e2e-agent', { status: 'in_progress', runner_name: 'b1' }),
            job('e2e-desktop (macos-latest)', {
              created_at: new Date(T0 + MIN).toISOString(),
            }),
          ]
        : [
            job('e2e-agent', { status: 'completed', conclusion: 'cancelled' }),
            job('e2e-desktop (macos-latest)', { status: 'completed', conclusion: 'cancelled' }),
          ]
    );
    await expect(run(h)).resolves.toEqual({
      outcome: 'cancelled',
      stuck: ['e2e-desktop (macos-latest)'],
    });
    expect(cancels(h)).toEqual(['POST actions/runs/42/cancel']);
    // Measured from the job's own created_at (T0 + 1 min), not the watch start.
    expect(h.now() - T0).toBeGreaterThanOrEqual(STUCK_AFTER_MS + MIN);
  });

  it('force-cancels when a plain cancel leaves the job queued', async () => {
    const h = harness(() => [job('e2e-agent'), job('e2e-desktop (macos-latest)')]);
    await run(h);
    expect(cancels(h)).toEqual([
      'POST actions/runs/42/cancel',
      'POST actions/runs/42/force-cancel',
    ]);
  });

  it('never cancels a run whose watched jobs all started, even a slow one', async () => {
    // Started after 9 minutes: under the threshold, so left alone.
    const h = harness((t) =>
      t < 9 * MIN
        ? [job('e2e-agent'), job('e2e-desktop (macos-latest)')]
        : [
            job('e2e-agent', { status: 'in_progress', runner_name: 'b1' }),
            job('e2e-desktop (macos-latest)', { status: 'in_progress', runner_name: 'b2' }),
          ]
    );
    await expect(run(h)).resolves.toEqual({ outcome: 'all-started' });
    expect(cancels(h)).toEqual([]);
  });

  it('logs and retries an API error instead of failing or cancelling', async () => {
    const h = harness((t) => {
      if (t < 3 * MIN) throw new Error('HTTP 502');
      return [
        job('e2e-agent', { status: 'in_progress', runner_name: 'b1' }),
        job('e2e-desktop (macos-latest)', { status: 'in_progress', runner_name: 'b2' }),
      ];
    });
    await expect(run(h)).resolves.toEqual({ outcome: 'all-started' });
    expect(cancels(h)).toEqual([]);
  });

  it('gives up quietly at the deadline when the API never answers', async () => {
    const h = harness(() => {
      throw new Error('HTTP 500');
    });
    await expect(run(h, { maxWaitMs: 16 * MIN })).resolves.toEqual({ outcome: 'deadline' });
    expect(cancels(h)).toEqual([]);
    expect(h.now() - T0).toBeLessThanOrEqual(16 * MIN + 30 * 1000);
  });
});

describe('main', () => {
  it('parses one job name per line', () => {
    expect(parseWatchList('e2e-agent\n  e2e-desktop (macos-latest)\n\n')).toEqual([
      'e2e-agent',
      'e2e-desktop (macos-latest)',
    ]);
  });

  it('has nothing to do with an empty watch list', async () => {
    await expect(main({ WATCH_JOBS: '' })).resolves.toEqual({ outcome: 'nothing-to-watch' });
  });

  it('turns an HTTP error into a rejection watch() catches', async () => {
    const api = makeApi({
      token: 't',
      repo: 'o/r',
      fetchImpl: async () => ({ ok: false, status: 502 }),
    });
    await expect(api('GET', 'actions/runs/1/attempts/1/jobs')).rejects.toThrow('HTTP 502');
  });

  // A request that never answers would otherwise hold the watch past its job
  // timeout (undici waits 300 s for headers), and a timed-out job reports
  // `cancelled`, which ci-ok reads as red.
  const hangingFetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      // No signal: hang for good, as a real stalled request would.
      if (signal) signal.addEventListener('abort', () => reject(signal.reason));
    });

  it('gives up on a request whose headers never arrive', async () => {
    const api = makeApi({ token: 't', repo: 'o/r', fetchImpl: hangingFetch, timeoutMs: 50 });
    await expect(api('GET', 'actions/runs/1/attempts/1/jobs')).rejects.toThrow();
  });

  it('gives up on a response body that never finishes, as an API error', async () => {
    const api = makeApi({
      token: 't',
      repo: 'o/r',
      timeoutMs: 50,
      fetchImpl: async (_url, { signal }) => ({
        ok: true,
        status: 200,
        json: () => hangingFetch(_url, { signal }),
      }),
    });
    await expect(api('GET', 'actions/runs/1/attempts/1/jobs')).rejects.toThrow('timed out');
  });

  it('lets watch() carry on past a hung request to its deadline', async () => {
    const api = makeApi({ token: 't', repo: 'o/r', fetchImpl: hangingFetch, timeoutMs: 20 });
    const result = await watch({
      api,
      runId: '1',
      attempt: '1',
      watched: ['e2e-agent'],
      maxWaitMs: 0,
      sleep: async () => {},
    });
    expect(result).toEqual({ outcome: 'deadline' });
  });

  it('arms a hard stop that exits with 0 and does not keep the process alive', () => {
    const exit = jest.fn();
    let fire;
    let delay;
    const unref = jest.fn();
    armHardStop({
      exit,
      setTimer: (fn, ms) => {
        fire = fn;
        delay = ms;
        return { unref };
      },
    });
    expect(delay).toBe(HARD_STOP_MS);
    expect(unref).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    fire();
    expect(exit).toHaveBeenCalledWith(0);
  });
});

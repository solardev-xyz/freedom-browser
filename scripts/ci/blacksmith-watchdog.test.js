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
  MAX_WAIT_MS,
  CANCEL_GRACE_MS,
  REQUEST_TIMEOUT_MS,
  SLOWEST_FORCE_CANCEL_MS,
  HARD_STOP_MS,
  hardStopFor,
  parseMaxWait,
  slowestForceCancelFor,
  unfinished,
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

  // R2-M1: the hard stop must not land before the force-cancel is asked for.
  // Every request takes its full timeout, bar the first list and the first
  // re-list after the cancel: each takes anywhere from 0 to 15 s, which shifts
  // the poll phase against the deadline and the re-list phase against the
  // grace. The job is queued at every 5 s from 5 to 7 minutes into the watch
  // (so it turns stuck around the deadline), and a plain cancel never moves
  // it.
  it('asks for the force-cancel before the hard stop, however slow the API', async () => {
    let latest = 0;
    const phases = [];
    for (let ms = 0; ms <= REQUEST_TIMEOUT_MS; ms += 1000) phases.push(ms);
    for (const [phase, relistPhase] of phases.flatMap((a) => phases.map((b) => [a, b]))) {
      for (let queuedAt = 5 * MIN; queuedAt <= 7 * MIN; queuedAt += 5000) {
        let t = T0;
        let first = true;
        let relists = -1; // -1 until the cancel, then the re-lists so far
        let forceAt = null;
        const api = async (method, route) => {
          if (relists >= 0 && method === 'GET') relists++;
          t += first ? phase : relists === 1 ? relistPhase : REQUEST_TIMEOUT_MS;
          first = false;
          if (route.endsWith('/cancel')) relists = 0;
          if (route.endsWith('/force-cancel')) forceAt = t - T0;
          if (method !== 'GET') return null;
          return {
            jobs:
              t - T0 < queuedAt
                ? []
                : [job('e2e-agent', { created_at: new Date(T0 + queuedAt).toISOString() })],
          };
        };
        const result = await watch({
          api,
          runId: '42',
          attempt: '1',
          watched: ['e2e-agent'],
          now: () => t,
          sleep: async (ms) => {
            t += ms;
          },
        });
        if (result.outcome !== 'cancelled') continue;
        expect(forceAt).not.toBeNull();
        latest = Math.max(latest, forceAt);
      }
    }
    // The sweep gets within a second of the slowest path the constant
    // describes, never past it, and the hard stop comes after it.
    expect(SLOWEST_FORCE_CANCEL_MS).toBe(MAX_WAIT_MS + CANCEL_GRACE_MS + 4 * REQUEST_TIMEOUT_MS);
    expect(latest).toBeLessThanOrEqual(SLOWEST_FORCE_CANCEL_MS);
    expect(latest).toBeGreaterThanOrEqual(SLOWEST_FORCE_CANCEL_MS - 1000);
    expect(latest).toBeLessThan(HARD_STOP_MS);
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

// release.yml's watchdog: `smoke-mac-arm64` may be stuck, but the run also
// builds and signs every other platform, so a cancel waits until the jobs
// named in WAIT_FOR_JOBS have all completed.
describe('watch with WAIT_FOR_JOBS', () => {
  const SMOKE = 'smoke-mac-arm64';
  const WAIT_FOR = ['linux', 'windows-x64', 'smoke-windows-x64'];
  const smoke = (overrides) => job(SMOKE, { labels: ['blacksmith-6vcpu-macos-15'], ...overrides });
  const done = (name) => job(name, { status: 'completed', runner_name: 'gh', labels: [] });
  const busy = (name) => job(name, { status: 'in_progress', runner_name: 'gh', labels: [] });
  const releaseRun = (h, opts = {}) =>
    run(h, { watched: [SMOKE], waitFor: WAIT_FOR, maxWaitMs: 240 * MIN, ...opts });

  it('matches a job by name or as a matrix leg, and counts an unlisted one as unfinished', () => {
    expect(unfinished([done('linux-x64'), done('linux-arm64')], ['linux'])).toEqual([]);
    expect(unfinished([done('linux-x64'), busy('linux-arm64')], ['linux'])).toEqual(['linux']);
    // `windows-x64` is not a leg of `linux`, and `smoke-windows-x64-…` is not
    // a leg of `windows-x64`'s prefix match the other way round.
    expect(unfinished([done('windows-x64')], ['windows-x64', 'smoke-windows-x64'])).toEqual([
      'smoke-windows-x64',
    ]);
    expect(unfinished([busy('smoke-windows-x64-installer')], ['windows-x64'])).toEqual([
      'windows-x64',
    ]);
    // A matrix job skipped before it expanded keeps its bare prefix.
    expect(
      unfinished([done('smoke-windows-x64-'), done('windows-x64')], ['smoke-windows-x64'])
    ).toEqual([]);
    expect(unfinished([], ['mac-arm64'])).toEqual(['mac-arm64']);
    expect(unfinished([done('smoke-mac-arm64')], ['mac-arm64'])).toEqual(['mac-arm64']);
  });

  it('keeps a stuck job queued while other builds run, then cancels once they finish', async () => {
    // Stuck from minute 10; Linux done at 30, Windows at 70, its smoke
    // jobs listed at 71 (after their `needs`) and done at 110.
    const h = harness((t) => [
      smoke(),
      t < 30 * MIN ? busy('linux-x64') : done('linux-x64'),
      t < 30 * MIN ? busy('linux-arm64') : done('linux-arm64'),
      t < 70 * MIN ? busy('windows-x64') : done('windows-x64'),
      ...(t < 71 * MIN
        ? []
        : t < 110 * MIN
          ? [busy('smoke-windows-x64-installer'), busy('smoke-windows-x64-portable')]
          : [done('smoke-windows-x64-installer'), done('smoke-windows-x64-portable')]),
    ]);
    let cancelledAt = null;
    const api = h.api;
    h.api = jest.fn(async (method, route) => {
      if (method === 'POST' && cancelledAt === null) cancelledAt = h.now() - T0;
      return api(method, route);
    });
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'cancelled', stuck: [SMOKE] });
    // Not while anything ran, and on the second poll that found it all done.
    expect(cancelledAt).toBeGreaterThanOrEqual(110 * MIN + 30 * 1000);
    expect(cancelledAt).toBeLessThan(112 * MIN);
    expect(cancels(h)[0]).toBe('POST actions/runs/42/cancel');
  });

  it('does not cancel on the gap between a build finishing and its smoke job being listed', async () => {
    // Windows finishes at 20 min; its smoke jobs only appear at 20.5 min.
    // A single poll in between sees every listed job complete, but
    // `smoke-windows-x64` is not listed yet, so it is still unfinished.
    const h = harness((t) => [
      smoke(),
      done('linux-x64'),
      t < 20 * MIN ? busy('windows-x64') : done('windows-x64'),
      ...(t < 20.5 * MIN ? [] : [busy('smoke-windows-x64-installer')]),
    ]);
    let cancelledAt = null;
    const api = h.api;
    h.api = jest.fn(async (method, route) => {
      if (method === 'POST' && cancelledAt === null) cancelledAt = h.now() - T0;
      return api(method, route);
    });
    // No cancel in the gap; only the deadline's own cancel, with the
    // Windows smoke job still running.
    await expect(releaseRun(h, { maxWaitMs: 60 * MIN })).resolves.toEqual({
      outcome: 'cancelled-at-deadline',
      stuck: [SMOKE],
      busy: ['smoke-windows-x64'],
    });
    expect(cancelledAt).toBe(60 * MIN);
  });

  it('cancels at once, as before, when the other jobs were already done', async () => {
    const h = harness(() => [
      smoke(),
      done('linux-x64'),
      done('windows-x64'),
      done('smoke-windows-x64-installer'),
    ]);
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'cancelled', stuck: [SMOKE] });
    // Stuck at 10 min; the others had settled long before.
    expect(h.now() - T0).toBeLessThan(10 * MIN + 30 * 1000 + CANCEL_GRACE_MS + 1);
  });

  it('exits without cancelling when the stuck job gets a runner while others run', async () => {
    const h = harness((t) => [
      t < 25 * MIN ? smoke() : smoke({ status: 'in_progress', runner_name: 'blacksmith-1' }),
      busy('linux-x64'),
      busy('windows-x64'),
    ]);
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'all-started' });
    expect(cancels(h)).toEqual([]);
    expect(h.now() - T0).toBeLessThan(26 * MIN);
  });

  it('exits at once on a healthy run, whatever else is still building', async () => {
    const h = harness(() => [
      smoke({ status: 'in_progress', runner_name: 'blacksmith-1' }),
      busy('linux-x64'),
      busy('windows-x64'),
    ]);
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'all-started' });
    expect(cancels(h)).toEqual([]);
    expect(h.now()).toBe(T0);
  });

  it('cancels anyway at its deadline when another job never finishes', async () => {
    // Left alone, the smoke job would sit queued for up to 24 hours and hold
    // `release`/`nightly` behind it; a cancel hands it to auto-retry.
    const h = harness(() => [smoke(), busy('linux-x64'), done('windows-x64')]);
    let cancelledAt = null;
    const api = h.api;
    h.api = jest.fn(async (method, route) => {
      if (method === 'POST' && cancelledAt === null) cancelledAt = h.now() - T0;
      return api(method, route);
    });
    const result = await releaseRun(h);
    expect(result).toMatchObject({ outcome: 'cancelled-at-deadline', stuck: [SMOKE] });
    expect(result.busy).toContain('linux');
    // Not one poll before the deadline.
    expect(cancelledAt).toBe(240 * MIN);
    expect(cancels(h)[0]).toBe('POST actions/runs/42/cancel');
  });

  it('exits quietly at its deadline when the watched job is waiting, not stuck', async () => {
    // Listed (queued) only from 235 min: under the 10-minute threshold at 240.
    const h = harness((t) => [
      ...(t < 235 * MIN ? [] : [smoke({ created_at: new Date(T0 + 235 * MIN).toISOString() })]),
      busy('linux-x64'),
    ]);
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'deadline' });
    expect(cancels(h)).toEqual([]);
  });

  it('does not cancel at the deadline on a stale listing when the last poll failed', async () => {
    const h = harness((t) => {
      if (t >= 239 * MIN) throw new Error('HTTP 502');
      return [smoke(), busy('linux-x64')];
    });
    await expect(releaseRun(h)).resolves.toEqual({ outcome: 'deadline' });
    expect(cancels(h)).toEqual([]);
  });

  it('needs two good listings in a row: an API error in between starts the count again', async () => {
    let calls = 0;
    const h = harness(() => {
      calls += 1;
      // Every second listing fails, so two good ones are never adjacent.
      if (calls % 2 === 0) throw new Error('HTTP 502');
      return [smoke(), done('linux-x64'), done('windows-x64'), done('smoke-windows-x64-a')];
    });
    // Every 30 s poll from minute 10 to the deadline, never a cancel before it.
    let cancelledAt = null;
    const api = h.api;
    h.api = jest.fn(async (method, route) => {
      if (method === 'POST' && cancelledAt === null) cancelledAt = h.now() - T0;
      return api(method, route);
    });
    // 61 polls (0 to 30 min); the 61st, at the deadline, is a good one. It
    // finds nothing else running, so this is a plain cancel, not one made
    // over running jobs.
    await expect(releaseRun(h, { maxWaitMs: 30 * MIN })).resolves.toEqual({
      outcome: 'cancelled',
      stuck: [SMOKE],
    });
    expect(cancelledAt).toBe(30 * MIN);
  });

  it('reports a plain cancel when the last other job completes on the deadline poll', async () => {
    // Linux runs until the deadline poll itself lists it completed: one good
    // listing with nothing busy, cut short of its confirming second poll.
    const h = harness((t) => [
      smoke(),
      t < 60 * MIN ? busy('linux-x64') : done('linux-x64'),
      done('windows-x64'),
      done('smoke-windows-x64-installer'),
    ]);
    const lines = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((line) => lines.push(line));
    try {
      await expect(releaseRun(h, { maxWaitMs: 60 * MIN })).resolves.toEqual({
        outcome: 'cancelled',
        stuck: [SMOKE],
      });
    } finally {
      spy.mockRestore();
    }
    expect(lines.join('\n')).not.toMatch(/still run/);
    expect(cancels(h)[0]).toBe('POST actions/runs/42/cancel');
  });
});

describe('MAX_WAIT_MINUTES', () => {
  it('reads a positive number of minutes and keeps the default otherwise', () => {
    expect(parseMaxWait('240')).toBe(240 * MIN);
    expect(parseMaxWait(' 30 ')).toBe(30 * MIN);
    for (const bad of [undefined, '', '0', '-5', 'soon', 'NaN']) {
      expect([bad, parseMaxWait(bad)]).toEqual([bad, MAX_WAIT_MS]);
    }
  });

  it('moves the slowest force-cancel and the hard stop with it', () => {
    expect(slowestForceCancelFor(MAX_WAIT_MS)).toBe(SLOWEST_FORCE_CANCEL_MS);
    expect(hardStopFor(MAX_WAIT_MS)).toBe(HARD_STOP_MS);
    const long = 240 * MIN;
    expect(slowestForceCancelFor(long)).toBe(long + CANCEL_GRACE_MS + 4 * REQUEST_TIMEOUT_MS);
    expect(hardStopFor(long)).toBeGreaterThan(slowestForceCancelFor(long));
  });
});

describe('main', () => {
  it('parses one job name per line', () => {
    expect(parseWatchList('e2e-agent\n  e2e-desktop (macos-latest)\n\n')).toEqual([
      'e2e-agent',
      'e2e-desktop (macos-latest)',
    ]);
  });

  it('writes a step summary on an unexpected error too', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
    const file = path.join(dir, 'summary.md');
    const before = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = file;
    try {
      const env = {
        get WATCH_JOBS() {
          throw new Error('boom');
        },
      };
      await expect(main(env)).resolves.toEqual({ outcome: 'error' });
      expect(fs.readFileSync(file, 'utf8')).toContain('Stopped on an unexpected error');
    } finally {
      if (before === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

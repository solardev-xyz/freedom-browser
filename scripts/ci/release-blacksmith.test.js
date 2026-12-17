/**
 * Guard for "release.yml's macOS smoke test runs on Blacksmith, with the same
 * fallback as ci.yml's macOS jobs" (https://github.com/solardev-xyz/freedom-browser/pull/1540
 * moved those; this pins the release half).
 *
 * 1. `smoke-mac-arm64` resolves to `blacksmith-6vcpu-macos-15` exactly on
 *    attempt 1 of the listed events with `MACOS_RUNNER` not `github`, and to
 *    `macos-15` otherwise; the listed events are exactly release.yml's own
 *    triggers, so a trigger added later lands on GitHub until someone lists it.
 * 2. It can go to a third-party runner because it holds no secret and asks for
 *    no environment; `mac-arm64` (the signed build) stays on a literal
 *    `macos-15`, and no other job in the file can name Blacksmith.
 * 3. The `blacksmith-watchdog` job starts with the smoke job, runs exactly
 *    where it can be on Blacksmith, watches only it, lets every job that does
 *    not need it finish before a cancel (WAIT_FOR_JOBS, derived here from the
 *    job graph), outlasts the slowest of those jobs, and can neither fail the
 *    run nor hold up `release`.
 */

const fs = require('fs');
const path = require('path');
const { hardStopFor, slowestForceCancelFor } = require('./blacksmith-watchdog');

const repoRoot = path.join(__dirname, '..', '..');
const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');
const withoutComments = workflow
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');

const BLACKSMITH_LABEL = 'blacksmith-6vcpu-macos-15';
const GITHUB_LABEL = 'macos-15';
const SMOKE = 'smoke-mac-arm64';
const WATCHDOG = 'blacksmith-watchdog';

/** Every job, mapped to its own block of the file. */
const jobs = (() => {
  const body = withoutComments.split(/^jobs:[ \t]*$/m)[1];
  const blocks = new Map();
  let current = null;
  for (const line of body.split('\n')) {
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):[ \t]*$/);
    if (header) {
      current = header[1];
      blocks.set(current, []);
      continue;
    }
    if (current) blocks.get(current).push(line);
  }
  return new Map([...blocks].map(([name, lines]) => [name, lines.join('\n')]));
})();

const field = (job, key) => {
  const found = jobs.get(job).match(new RegExp(`^ {4}${key}: (.*)$`, 'm'));
  return found ? found[1].trim() : null;
};

/** The job names a job waits on, inline (`needs: [a, b]`) or as a flow sequence. */
const needsOf = (job) => {
  const chunk = jobs.get(job).match(/^ {4}needs:[ \t]*([\s\S]*?)(?=^ {4}[A-Za-z]|$(?![\s\S]))/m);
  if (!chunk) return [];
  return chunk[1].match(/[A-Za-z0-9_-]+/g) || [];
};

/** A literal block-scalar env list (`KEY: |` then one item per line). */
const envList = (job, key) => {
  const list = jobs.get(job).match(new RegExp(`^ {10}${key}: \\|\\n((?: {12}.*\\n)+)`, 'm'));
  expect([key, Boolean(list)]).toEqual([key, true]);
  return list[1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
};

// The events release.yml has. Read off `on:`, so the allowlist below is
// checked against the real trigger set, not a restatement of it.
const TRIGGERS = (() => {
  const on = withoutComments.match(/^on:\n((?: {2}.*\n|\n)+)/m)[1];
  return [...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]);
})();

// Evaluates the subset of the Actions expression language these lines use
// (the same subset `scripts/ci/ci-gate.test.js` evaluates for ci.yml, plus
// `needs.plan.outputs.skip`), and throws on anything else rather than
// evaluating to something plausible.
const resolve = (value, { event, attempt = 1, macosRunner = '', skip = 'false' }) => {
  const expr = value.match(/^\$\{\{ (.*) \}\}$/);
  const source = expr ? expr[1] : value;
  const js = source
    .replace(/\bfromJSON\(('[^']*')\)/g, 'JSON.parse($1)')
    .replace(/\bgithub\.event_name\b/g, 'event')
    .replace(/\bgithub\.run_attempt\b/g, 'attempt')
    .replace(/\bvars\.MACOS_RUNNER\b/g, 'macosRunner')
    .replace(/\bneeds\.plan\.outputs\.skip\b/g, 'skip');
  const leftover = js
    .replace(/'[^']*'/g, '')
    .replace(/\b(JSON\.parse|contains|event|attempt|macosRunner|skip|\d+)\b/g, '')
    .replace(/&&|\|\||==|!=|[(),\s]/g, '');
  if (leftover) throw new Error(`unsupported expression: ${source}`);
  const contains = (list, item) => Array.isArray(list) && list.includes(item);
  return new Function('contains', 'event', 'attempt', 'macosRunner', 'skip', `return (${js});`)(
    contains,
    event,
    attempt,
    macosRunner,
    skip
  );
};

const EVENTS = [
  ...new Set([...TRIGGERS, 'merge_group', 'pull_request', 'pull_request_target', 'workflow_run']),
];
const ATTEMPTS = [1, 2, 3];
const MACOS_RUNNERS = ['', 'blacksmith', 'github'];
const onBlacksmith = ({ event, attempt, macosRunner }) =>
  TRIGGERS.includes(event) && attempt === 1 && macosRunner !== 'github';

const everyCase = () =>
  EVENTS.flatMap((event) =>
    ATTEMPTS.flatMap((attempt) =>
      MACOS_RUNNERS.map((macosRunner) => ({ event, attempt, macosRunner }))
    )
  );

describe("release.yml's smoke-mac-arm64 on Blacksmith", () => {
  it('reads the triggers it routes from the file', () => {
    expect(TRIGGERS.sort()).toEqual(['push', 'schedule', 'workflow_dispatch']);
  });

  it('lists exactly the triggers release.yml has, so a new one starts on GitHub', () => {
    const allow = field(SMOKE, 'runs-on').match(/fromJSON\('(\[[^']*\])'\)/);
    expect(allow).toBeTruthy();
    expect(JSON.parse(allow[1]).sort()).toEqual([...TRIGGERS].sort());
  });

  it('runs on Blacksmith on attempt 1 of a listed event, on macos-15 otherwise', () => {
    for (const c of everyCase()) {
      expect([c, resolve(field(SMOKE, 'runs-on'), c)]).toEqual([
        c,
        onBlacksmith(c) ? BLACKSMITH_LABEL : GITHUB_LABEL,
      ]);
    }
  });

  it('holds no secret and asks for no environment', () => {
    const block = jobs.get(SMOKE);
    expect(block).not.toMatch(/secrets\./);
    expect(block).not.toMatch(/secrets\[/);
    expect(block).not.toMatch(/^ {4}environment:/m);
  });

  it('leaves the signed mac-arm64 build on a literal macos-15', () => {
    expect(field('mac-arm64', 'runs-on')).toBe(GITHUB_LABEL);
  });

  it('is the only job in release.yml that can name a Blacksmith runner', () => {
    const naming = [...jobs.keys()].filter((job) =>
      /blacksmith-/.test(field(job, 'runs-on') ?? '')
    );
    expect(naming).toEqual([SMOKE]);
    expect(withoutComments.match(/blacksmith-\d+vcpu-[a-z0-9-]+/g)).toEqual([BLACKSMITH_LABEL]);
  });
});

describe("release.yml's blacksmith-watchdog", () => {
  const block = () => jobs.get(WATCHDOG);

  it('starts with the smoke job, under the same condition', () => {
    expect(needsOf(WATCHDOG)).toEqual(needsOf(SMOKE));
    // Its own condition is the smoke job's plus the Blacksmith routing, with
    // the same event list as the smoke job's runs-on.
    const condition = field(WATCHDOG, 'if');
    expect(condition.startsWith(`${field(SMOKE, 'if')} && `)).toBe(true);
    expect(condition).toContain(
      field(SMOKE, 'runs-on').match(/contains\(fromJSON\('[^']*'\), github\.event_name\)/)[0]
    );
    for (const skip of ['true', 'false']) {
      for (const c of everyCase()) {
        expect([skip, c, resolve(condition, { ...c, skip })]).toEqual([
          skip,
          c,
          skip !== 'true' && onBlacksmith(c),
        ]);
      }
    }
  });

  it('runs on a GitHub-hosted runner and holds no secret', () => {
    expect(field(WATCHDOG, 'runs-on')).toBe('ubuntu-latest');
    expect(block()).not.toMatch(/secrets\./);
    expect(block()).not.toMatch(/^ {4}environment:/m);
    expect(block()).toMatch(/^ {6}actions: write$/m);
    expect(block()).toMatch(/^ {8}run: node scripts\/ci\/blacksmith-watchdog\.js$/m);
  });

  it('watches the smoke job only, by its API name', () => {
    expect(field(SMOKE, 'name')).toBeNull();
    expect(envList(WATCHDOG, 'WATCH_JOBS')).toEqual([SMOKE]);
  });

  // Every job that needs the smoke job, directly or not, cannot finish before
  // it; waiting for one would never end. Everything else must be waited for.
  const dependents = (() => {
    const out = new Set([SMOKE]);
    for (let grew = true; grew;) {
      grew = false;
      for (const job of jobs.keys()) {
        if (!out.has(job) && needsOf(job).some((need) => out.has(need))) {
          out.add(job);
          grew = true;
        }
      }
    }
    out.delete(SMOKE);
    return out;
  })();

  it('waits for every job that does not need the smoke job, and none that does', () => {
    expect([...dependents].sort()).toEqual(['nightly', 'nightly-failed', 'release']);
    const expected = [...jobs.keys()].filter(
      (job) => job !== SMOKE && job !== WATCHDOG && !dependents.has(job)
    );
    expect(envList(WATCHDOG, 'WAIT_FOR_JOBS').sort()).toEqual(expected.sort());
  });

  it('can match every waited-for job by its API name', () => {
    // The script matches an entry by name, or as `<entry>-<leg>` for a matrix
    // job; a `name:` that does not start that way would never be matched and
    // the watchdog would wait until its deadline instead of cancelling.
    for (const job of envList(WATCHDOG, 'WAIT_FOR_JOBS')) {
      const name = field(job, 'name');
      // A matrix job with no `name:` is listed as `job (leg)`, which no entry
      // matches: the watchdog would wait to its deadline instead of cancelling.
      if (/^ {4}strategy:/m.test(jobs.get(job))) expect([job, name]).not.toEqual([job, null]);
      if (name !== null) expect([job, name.startsWith(`${job}-`)]).toEqual([job, true]);
    }
  });

  it('holds up nothing: no job needs it and it has no outputs', () => {
    for (const job of jobs.keys())
      expect([job, needsOf(job).includes(WATCHDOG)]).toEqual([job, false]);
    expect(block()).not.toMatch(/^ {4}outputs:/m);
  });

  it('waits long enough for the slowest chain of other jobs, and stops before its timeouts', () => {
    const waitFor = new Set(envList(WATCHDOG, 'WAIT_FOR_JOBS'));
    const minutes = (job) => Number(field(job, 'timeout-minutes'));
    // Longest path through the waited-for jobs, by timeout-minutes, from the
    // start of the run. The watchdog itself only starts after mac-arm64, so
    // this over-counts; that is the safe direction.
    const memo = new Map();
    const finish = (job) => {
      if (!memo.has(job)) {
        const before = needsOf(job).filter((need) => waitFor.has(need));
        memo.set(job, minutes(job) + Math.max(0, ...before.map(finish)));
      }
      return memo.get(job);
    };
    const slowest = Math.max(...[...waitFor].map(finish));
    expect(slowest).toBeGreaterThanOrEqual(200);

    const maxWait = Number(block().match(/^ {10}MAX_WAIT_MINUTES: '(\d+)'$/m)[1]);
    expect(maxWait).toBeGreaterThanOrEqual(slowest);

    // A failed step would fail the run and a timed-out one cancel it, so every
    // step is `continue-on-error` with its own timeout, the step timeouts add
    // up to less than the job's, and the script's hard stop comes before its
    // step's timeout and after its slowest path to a force-cancel.
    const jobTimeout = minutes(WATCHDOG);
    const steps = block()
      .split(/^ {6}- /m)
      .slice(1);
    expect(steps).toHaveLength(3);
    const stepTimeouts = steps.map((step) => {
      expect(step).toMatch(/^ {8}continue-on-error: true$/m);
      return Number(step.match(/^ {8}timeout-minutes: (\d+)$/m)[1]);
    });
    expect(stepTimeouts.reduce((a, b) => a + b, 0)).toBeLessThan(jobTimeout);
    const maxWaitMs = maxWait * 60 * 1000;
    expect(hardStopFor(maxWaitMs)).toBeGreaterThan(slowestForceCancelFor(maxWaitMs));
    expect(hardStopFor(maxWaitMs)).toBeLessThan(stepTimeouts[2] * 60 * 1000);
    // GitHub-hosted jobs stop at 6 hours whatever timeout-minutes says.
    expect(jobTimeout).toBeLessThanOrEqual(360);
  });
});

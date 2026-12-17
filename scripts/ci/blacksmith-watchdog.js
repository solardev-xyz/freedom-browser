#!/usr/bin/env node
//
// Cancel this CI run when a Blacksmith macOS job never gets a runner, so
// `auto-retry.yml` re-runs it on GitHub's own macOS runners.
//
// Blacksmith runner labels (`blacksmith-6vcpu-macos-26`) behave like
// self-hosted labels: when no Blacksmith machine picks a job up, GitHub does
// not fail it, it leaves it queued for up to 24 hours. The `runs-on` lines in
// `ci.yml` already fall back to the GitHub label on attempt 2 or later, and
// `auto-retry.yml` already re-runs a cancelled attempt 1 once, so all this has
// to do is turn "queued forever" into "cancelled". The `blacksmith-watchdog`
// jobs in `ci.yml` and `release.yml` run it on attempt 1 of a run that routes
// jobs to Blacksmith (in `release.yml`, only `smoke-mac-arm64`).
//
// The rules:
//
//   - Only the jobs named in WATCH_JOBS, and only while their labels name a
//     `blacksmith-` runner. A watched job that is not listed yet (it waits on
//     `needs`, or its matrix has not expanded) is pending, not started: its
//     clock has not started either, since it was not queued yet.
//   - Stuck = still `queued`, no runner assigned, and queued for
//     STUCK_AFTER_MS (10 minutes) by its own `created_at`. Blacksmith picked
//     jobs up in 21-37 s in the 2026-12-16 trial, so 10 minutes is far outside
//     a healthy wait.
//   - One stuck job cancels the whole run. GitHub has no API to cancel a single
//     job, and auto-retry re-runs every cancelled job anyway, on GitHub.
//   - Unless WAIT_FOR_JOBS names jobs to let finish first (`release.yml`, whose
//     other jobs build and sign every platform: cancelling the run would throw
//     that work away). Then a stuck job only cancels the run once every job
//     WAIT_FOR_JOBS names has completed, and that has held on two polls in a
//     row. An entry matches the job of that name and its matrix legs
//     (`linux` matches `linux-x64`); an entry the run does not list yet (a job
//     still waiting on `needs`) has not completed. A watched job that gets a
//     runner in the meantime ends the watch as usual, with no cancel. If the
//     deadline comes first, a job still stuck on that last poll cancels the
//     run anyway: queued for up to 24 hours, it would hold the release (or
//     nightly) back far longer than re-running the cancelled jobs takes.
//   - Exit as soon as every watched job has started (or finished, or was
//     skipped). Never cancel a run whose watched jobs have all started.
//   - Never fail. An API error is logged and the next poll tries again; the
//     deadline (MAX_WAIT_MS) ends the watch quietly when nothing is stuck. A
//     failed or timed-out watchdog would turn `ci-ok` red on a healthy run,
//     which is worse than the outage it guards against. So every API request
//     gives up after REQUEST_TIMEOUT_MS (undici's own defaults wait 300 s for
//     headers and 300 s between body chunks), and HARD_STOP_MS exits the
//     process with 0 whatever is still in flight, inside the step's and the
//     job's `timeout-minutes`.
//
// Env: GITHUB_TOKEN (`actions: write`), GITHUB_REPOSITORY, GITHUB_RUN_ID,
// GITHUB_RUN_ATTEMPT, WATCH_JOBS (one job name per line), and optionally
// WAIT_FOR_JOBS (one job name per line), MAX_WAIT_MINUTES (the watch's
// deadline, default 16; the hard stop moves with it, see hardStopFor),
// GITHUB_API_URL and GITHUB_STEP_SUMMARY.

const fs = require('fs');

const STUCK_AFTER_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 16 * 60 * 1000;
const POLL_MS = 30 * 1000;
// After a cancel, how long to wait for the stuck jobs to leave `queued` before
// asking for a force-cancel. The watchdog is normally cancelled with the run
// long before this runs out.
const CANCEL_GRACE_MS = 90 * 1000;
// One API request, headers and body, before it counts as an API error.
const REQUEST_TIMEOUT_MS = 15 * 1000;
// The latest the process may still be running, however the API behaves. The
// slowest path to a force-cancel, with every request taking its full timeout
// (a run lists well under 100 jobs, so one page per listing): the last poll
// starts just before the deadline (both sleeps are clamped so neither can
// carry the watch past its deadline or grace) and finds a job stuck, then the
// cancel POST, the grace, the re-list that starts just before the grace ends,
// and the force-cancel POST. That is MAX_WAIT_MS + CANCEL_GRACE_MS +
// 4 * REQUEST_TIMEOUT_MS = 18.5 min; another 30 s of slack on top: 19 min.
// `ci.yml`'s step timeout (21 min) and job timeout (30 min) sit above this.
// A longer MAX_WAIT_MINUTES (release.yml's) moves both by the same amount:
// waiting for WAIT_FOR_JOBS adds polls before the cancel, not requests after
// it.
const slowestForceCancelFor = (maxWaitMs) => maxWaitMs + CANCEL_GRACE_MS + 4 * REQUEST_TIMEOUT_MS;
const hardStopFor = (maxWaitMs) => slowestForceCancelFor(maxWaitMs) + 30 * 1000;
const SLOWEST_FORCE_CANCEL_MS = slowestForceCancelFor(MAX_WAIT_MS);
const HARD_STOP_MS = hardStopFor(MAX_WAIT_MS);
const BLACKSMITH_LABEL = /^blacksmith-/;

const log = (message) => console.log(`blacksmith-watchdog: ${message}`);

const parseWatchList = (text) =>
  String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** MAX_WAIT_MINUTES as milliseconds; anything but a positive number keeps the default. */
const parseMaxWait = (text) => {
  const minutes = Number(String(text ?? '').trim());
  return String(text ?? '').trim() !== '' && Number.isFinite(minutes) && minutes > 0
    ? minutes * 60 * 1000
    : MAX_WAIT_MS;
};

/** The job named `entry`, or one of its matrix legs (`linux` → `linux-x64`). */
const matchesEntry = (job, entry) => job.name === entry || job.name.startsWith(`${entry}-`);

/**
 * The WAIT_FOR_JOBS entries that have not completed yet: a matching job is not
 * `completed`, or no job matches yet (it still waits on `needs`).
 */
function unfinished(jobs, waitFor) {
  return waitFor.filter((entry) => {
    const matches = jobs.filter((job) => matchesEntry(job, entry));
    return matches.length === 0 || matches.some((job) => job.status !== 'completed');
  });
}

const onBlacksmith = (job) => (job.labels || []).some((label) => BLACKSMITH_LABEL.test(label));

/**
 * Sort the watched jobs into pending (not listed yet), waiting (queued on a
 * Blacksmith label, under the threshold), stuck (queued past it) and done
 * (started, finished, skipped, or not on Blacksmith at all).
 */
function assess(jobs, watched, now, stuckAfterMs = STUCK_AFTER_MS) {
  const result = { pending: [], waiting: [], stuck: [], done: [] };
  for (const name of watched) {
    const matches = jobs.filter((job) => job.name === name);
    if (matches.length === 0) {
      result.pending.push(name);
      continue;
    }
    for (const job of matches) {
      const queued =
        job.status === 'queued' || job.status === 'waiting' || job.status === 'pending';
      if (!queued || job.runner_name || !onBlacksmith(job)) {
        result.done.push(name);
        continue;
      }
      const created = Date.parse(job.created_at);
      const age = Number.isFinite(created) ? now - created : 0;
      (age >= stuckAfterMs ? result.stuck : result.waiting).push(name);
    }
  }
  return result;
}

function makeApi({
  token,
  repo,
  apiUrl = 'https://api.github.com',
  fetchImpl = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  return async (method, route) => {
    // The signal covers the body read too, so a stalled response body cannot
    // hang the watch either.
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(`${apiUrl}/repos/${repo}/${route}`, {
      method,
      signal,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!response.ok) throw new Error(`${method} ${route}: HTTP ${response.status}`);
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch (error) {
      // A timed-out body is an API error (the poll tries again); a body that
      // is merely not JSON, on a cancel, is not.
      if (signal.aborted)
        throw new Error(`${method} ${route}: timed out reading the body`, { cause: error });
      return null;
    }
  };
}

async function listJobs(api, runId, attempt) {
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const body = await api(
      'GET',
      `actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`
    );
    const batch = (body && body.jobs) || [];
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  return jobs;
}

const describe = (job) =>
  `${job.name} [${(job.labels || []).join(', ')}] queued since ${job.created_at}`;

async function watch({
  api,
  runId,
  attempt,
  watched,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitFor = [],
  stuckAfterMs = STUCK_AFTER_MS,
  maxWaitMs = MAX_WAIT_MS,
  pollMs = POLL_MS,
  cancelGraceMs = CANCEL_GRACE_MS,
}) {
  if (watched.length === 0) {
    log('no jobs to watch');
    return { outcome: 'nothing-to-watch' };
  }
  const deadline = now() + maxWaitMs;
  log(`watching ${watched.join(' | ')} on run ${runId} attempt ${attempt}`);
  if (waitFor.length > 0) log(`a cancel waits until these have completed: ${waitFor.join(' | ')}`);
  let last = null;
  // Polls in a row on which every WAIT_FOR_JOBS entry had completed.
  let othersDone = 0;
  let lastBusy = null;
  for (;;) {
    let jobs = null;
    try {
      jobs = await listJobs(api, runId, attempt);
    } catch (error) {
      log(`could not list jobs (${error.message}); trying again`);
      othersDone = 0;
    }
    if (jobs) {
      const state = assess(jobs, watched, now(), stuckAfterMs);
      last = state;
      const busy = waitFor.length > 0 ? unfinished(jobs, waitFor) : [];
      othersDone = busy.length === 0 ? othersDone + 1 : 0;
      // Two polls in a row, so one listing never decides alone: a job whose
      // `needs` completed between two polls is listed (and running) on the
      // second one.
      const othersSettled = waitFor.length === 0 || othersDone >= 2;
      // At the deadline a stuck job is cancelled even with others still
      // running: left alone it would sit queued for up to 24 hours and hold
      // `release`/`nightly` behind it, while a cancel lets auto-retry re-run
      // it, and every cancelled job, on GitHub.
      const atDeadline = now() >= deadline;
      if (state.stuck.length > 0 && !othersSettled && !atDeadline) {
        const key = busy.join(' | ');
        if (key !== lastBusy) {
          log(
            `no runner after ${stuckAfterMs / 60000} min for ${state.stuck.join(' | ')}, ` +
              (busy.length > 0
                ? `but not cancelling while these run: ${key}`
                : 'and every other job has completed; confirming on the next poll')
          );
          lastBusy = key;
        }
      } else if (state.stuck.length > 0) {
        const stuckJobs = jobs.filter(
          (job) => state.stuck.includes(job.name) && job.status !== 'completed' && !job.runner_name
        );
        for (const job of stuckJobs)
          log(`no runner after ${stuckAfterMs / 60000} min: ${describe(job)}`);
        // Overdue only when something named in WAIT_FOR_JOBS is really still
        // running. When the last of them completed on this very poll (the
        // deadline cut the second, confirming poll short), nothing else runs:
        // that is an ordinary cancel, not one made over running jobs.
        const overdue = busy.length > 0;
        if (overdue)
          log(
            `deadline (${maxWaitMs / 60000} min) reached while these still run: ` +
              `${busy.join(' | ')}; cancelling anyway, auto-retry re-runs them too`
          );
        log('cancelling the run so auto-retry re-runs these jobs on GitHub-hosted runners');
        await cancel(api, runId, attempt, state.stuck, { now, sleep, pollMs, cancelGraceMs });
        return overdue
          ? { outcome: 'cancelled-at-deadline', stuck: state.stuck, busy }
          : { outcome: 'cancelled', stuck: state.stuck };
      } else if (state.pending.length === 0 && state.waiting.length === 0) {
        log(`every watched job has a runner or did not need one: ${state.done.join(' | ')}`);
        return { outcome: 'all-started' };
      }
    }
    if (now() >= deadline) {
      log(
        `giving up after ${maxWaitMs / 60000} min without cancelling` +
          (last
            ? ` (pending: ${last.pending.join(' | ') || '-'}; waiting: ${last.waiting.join(' | ') || '-'}; stuck: ${last.stuck.join(' | ') || '-'})`
            : '')
      );
      return { outcome: 'deadline' };
    }
    // Never sleep past the deadline: the last poll starts no later than it.
    await sleep(Math.min(pollMs, deadline - now()));
  }
}

async function cancel(api, runId, attempt, stuck, { now, sleep, pollMs, cancelGraceMs }) {
  try {
    await api('POST', `actions/runs/${runId}/cancel`);
    log(`cancel requested for run ${runId}`);
  } catch (error) {
    log(`cancel failed (${error.message}); asking for a force-cancel`);
    return forceCancel(api, runId);
  }
  const until = now() + cancelGraceMs;
  while (now() < until) {
    // Never sleep past the grace: the last re-list starts no later than it.
    await sleep(Math.min(pollMs, until - now()));
    try {
      const jobs = await listJobs(api, runId, attempt);
      const still = jobs.filter(
        (job) => stuck.includes(job.name) && job.status !== 'completed' && !job.runner_name
      );
      if (still.length === 0) return;
    } catch (error) {
      log(`could not re-list jobs after cancel (${error.message})`);
    }
  }
  log('stuck jobs still queued after the cancel; asking for a force-cancel');
  return forceCancel(api, runId);
}

async function forceCancel(api, runId) {
  try {
    await api('POST', `actions/runs/${runId}/force-cancel`);
    log(`force-cancel requested for run ${runId}`);
  } catch (error) {
    log(`force-cancel failed (${error.message})`);
  }
}

function summarise(result) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const lines = {
    'all-started': 'Every Blacksmith job got a runner; nothing to do.',
    cancelled: `No Blacksmith runner for ${(result.stuck || []).join(', ')} after 10 minutes: cancelled the run so auto-retry re-runs it on GitHub-hosted runners.`,
    'cancelled-at-deadline': `No Blacksmith runner for ${(result.stuck || []).join(', ')}, and the watch deadline came while ${(result.busy || []).join(', ') || 'other jobs'} still ran: cancelled the run anyway so auto-retry re-runs every cancelled job on GitHub-hosted runners, instead of leaving the smoke job queued for up to 24 hours.`,
    deadline: 'Stopped watching at the deadline without cancelling anything.',
    error: 'Stopped on an unexpected error without cancelling anything.',
    'nothing-to-watch': 'No jobs to watch.',
  };
  try {
    fs.appendFileSync(
      file,
      `### Blacksmith watchdog\n\n${lines[result.outcome] || result.outcome}\n`
    );
  } catch {
    // A summary is a nicety; never let it fail the job.
  }
}

async function main(env = process.env) {
  try {
    const api = makeApi({
      token: env.GITHUB_TOKEN,
      repo: env.GITHUB_REPOSITORY,
      apiUrl: env.GITHUB_API_URL || undefined,
    });
    const result = await watch({
      api,
      runId: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT || '1',
      watched: parseWatchList(env.WATCH_JOBS),
      waitFor: parseWatchList(env.WAIT_FOR_JOBS),
      maxWaitMs: parseMaxWait(env.MAX_WAIT_MINUTES),
    });
    summarise(result);
    return result;
  } catch (error) {
    log(`unexpected error, exiting without cancelling: ${error && error.stack}`);
    const result = { outcome: 'error' };
    summarise(result);
    return result;
  }
}

/**
 * Exit with 0 after `ms` whatever is still running, so a stalled request or a
 * slow cancel can never outlive the step and turn into a timed-out (cancelled)
 * job. Unref'd: it does not keep a finished watch alive.
 */
function armHardStop({
  ms = HARD_STOP_MS,
  exit = (code) => process.exit(code),
  setTimer = setTimeout,
} = {}) {
  const timer = setTimer(() => {
    log(`hard stop after ${Math.round(ms / 1000)} s; exiting without waiting further`);
    exit(0);
  }, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

if (require.main === module) {
  armHardStop({ ms: hardStopFor(parseMaxWait(process.env.MAX_WAIT_MINUTES)) });
  main().then(() => process.exit(0));
}

module.exports = {
  STUCK_AFTER_MS,
  CANCEL_GRACE_MS,
  MAX_WAIT_MS,
  REQUEST_TIMEOUT_MS,
  SLOWEST_FORCE_CANCEL_MS,
  HARD_STOP_MS,
  armHardStop,
  assess,
  parseWatchList,
  makeApi,
  watch,
  main,
  hardStopFor,
  parseMaxWait,
  slowestForceCancelFor,
  unfinished,
};

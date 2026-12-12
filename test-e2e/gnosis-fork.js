// The anvil fork of Gnosis behind the Safe E2E specs (safe-fixtures.js,
// safe-phone-fixtures.js), and the failover proxy anvil fetches through.
//
// Why this module (#536, #1101). A fork reads every account and storage
// slot it hasn't seen yet from its upstream, at the moment the app asks:
// the status card's first eth_getCode of a fresh Safe, the asset list's
// token calls, and the activation's eth_estimateGas, a chain of ~80 slot
// reads. The app gives each endpoint 5 s (quorum.timeoutMs), and both of its
// endpoints are this one anvil, so a read that takes longer leaves the card
// at "All chain sources failed for eth_… (quorum: … did not reach 2 matching
// responses; direct: All RPC endpoints failed)", with no retry. That is the
// failure CI hit on 2026-11-26 in three merge-queue runs, every attempt. Two
// things make a read that slow: an upstream reply that doesn't come (the
// failover proxy below), and a cold fork's long read chains holding up
// everything else (safe-fixtures.js's warm-up).
//
// anvil can't ride that out itself. Checked 2026-11-27 against anvil 1.8.3
// with a local upstream that never answers one request in five: with one
// --fork-url or three, and with --timeout 1500, the stalled read fails
// ("failed to get account for 0x…: … operation timed out") instead of being
// retried, so --retries and the multi-URL rotation don't cover a timeout.
//
// So anvil forks a local proxy instead, over the reachable public Gnosis
// RPCs, fastest first. A provider that errors (a JSON-RPC error counts: anvil
// only fetches raw chain state, which has no legitimate error reply) or
// hasn't answered within HEDGE_AFTER_MS has the read handed to the next one,
// the first good answer wins, and the provider sits at the back of the order
// for BENCH_MS, so a bad spell costs one hedge delay rather than one per read
// (the activation's gas estimate is one long chain of reads). The fork block
// is pinned a few blocks behind the head, so every provider has it.
//
// The proxy answers anvil's two extension methods itself, "method not found"
// as rpc.gnosischain.com does: anvil then reads accounts with the three
// standard calls. Forwarded, eth_getAccountInfo would be failed over until
// the one provider that has it answered, so its pauses would hold every
// account read.
//
// Every failover, with its reason, goes to the fixture's log.

const { spawnSync } = require('child_process');
const http = require('http');
const { startAnvilFork, teardown } = require('./anvil-fork');

// Three separate operators, so one having a bad spell leaves two (checked
// 2026-11-27): rpc.gnosischain.com (Tenderly) and gnosis.drpc.org serve
// state 20 000 blocks back; gnosis-rpc.publicnode.com prunes it after
// 100–300 blocks ("No state available for block …"), which still covers a
// test (a few minutes, ~60 blocks), and an error from it just moves the read
// on. rpc.gnosis.gateway.fm is left out: it runs on the same Tenderly backend
// as rpc.gnosischain.com (docs/ant-chain-bridge.md, and its x-tdly-* headers).
//
// FREEDOM_SAFE_E2E_FORK_UPSTREAMS (comma-separated URLs) replaces the list
// and fixes the order (no fastest-first sort), e.g. to put a fault-injecting
// proxy in front of the provider every read goes to first and replay the
// failover.
const FIXED_ORDER = Boolean(process.env.FREEDOM_SAFE_E2E_FORK_UPSTREAMS);
const GNOSIS_FORK_UPSTREAMS = process.env.FREEDOM_SAFE_E2E_FORK_UPSTREAMS
  ? process.env.FREEDOM_SAFE_E2E_FORK_UPSTREAMS.split(',')
      .map((url) => url.trim())
      .filter(Boolean)
  : ['https://rpc.gnosischain.com', 'https://gnosis.drpc.org', 'https://gnosis-rpc.publicnode.com'];

// Upstream replies measured 2026-11-27 take 70–800 ms at the 95th
// percentile (dRPC's free tier is the slow one); one that hasn't come after
// this long is likely stalled, and the next provider can still answer well
// inside the app's 5 s per endpoint.
const HEDGE_AFTER_MS = 1000;
// A read that took this long is logged with who answered it.
const SLOW_LOG_MS = 1500;
// How long a provider that stalled or errored goes to the back of the order.
const BENCH_MS = 30_000;
// What the proxy answers while refusing (a warm-up past its budget being
// stopped): an error anvil fails the read with at once, without retrying.
const REFUSED_REPLY = { status: 500, text: '' };
// anvil's own extension methods, answered "method not found" locally.
const LOCAL_ONLY_METHODS = new Set(['eth_getAccountInfo', 'anvil_nodeInfo']);
// A single attempt is dropped after this, so a request that every provider
// stalls on still gets an answer (an error) rather than hanging anvil.
const ATTEMPT_TIMEOUT_MS = 10_000;
// Blocks behind the head the fork starts at (≈25 s on Gnosis): providers
// behind a load balancer can lag the head by a block or two.
const FORK_BLOCK_OFFSET = 5;

const CHAIN_ID_BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';

const reachableCache = new Map();

/**
 * curl's output for the eth_chainId probe: the body, then `\n` and
 * `%{time_total}` from -w. The time is what follows the *last* newline:
 * a body can end in a newline of its own (publicnode's does, measured
 * 2026-11-27: `{...}\n\n0.0667`) or span several lines. A time that doesn't
 * parse sorts last, never first. Null when the body isn't a JSON-RPC answer.
 *
 * @returns {{chainId: number, ms: number} | null}
 */
function parseChainIdProbe(stdout) {
  const cut = stdout.lastIndexOf('\n');
  if (cut < 0) return null;
  const seconds = Number(stdout.slice(cut + 1).trim());
  let result;
  try {
    ({ result } = JSON.parse(stdout.slice(0, cut)));
  } catch {
    return null; // not a JSON-RPC answer: unreachable for our purposes
  }
  return {
    chainId: parseInt(result, 16),
    ms: Number.isFinite(seconds) && stdout.slice(cut + 1).trim() ? seconds * 1000 : Infinity,
  };
}

/**
 * Upstreams that answer eth_chainId = 100, fastest first (synchronous probe,
 * once per process: a provider can stall for the whole 10 s curl limit, and
 * the fixture's set-up has 30 s).
 */
function reachableGnosisUpstreams(urls = GNOSIS_FORK_UPSTREAMS) {
  const key = urls.join(',');
  if (!reachableCache.has(key)) {
    const timed = [];
    for (const url of urls) {
      const probe = spawnSync(
        'curl',
        [
          '-sf',
          '-m',
          '10',
          '-w',
          '\\n%{time_total}',
          '-X',
          'POST',
          url,
          '-H',
          'Content-Type: application/json',
          '-d',
          CHAIN_ID_BODY,
        ],
        { encoding: 'utf-8' }
      );
      if (probe.status !== 0) continue;
      const reply = parseChainIdProbe(probe.stdout);
      if (reply?.chainId === 100) timed.push({ url, ms: reply.ms });
    }
    if (!FIXED_ORDER) timed.sort((a, b) => (a.ms === b.ms ? 0 : a.ms < b.ms ? -1 : 1));
    reachableCache.set(
      key,
      timed.map(({ url }) => url)
    );
  }
  return reachableCache.get(key);
}

/**
 * Why the fork can't run here, or null when it can: anvil on PATH and at
 * least one upstream reachable. Hedging needs more than one to help, but one
 * is enough to run (a skip on a partial outage would hide the spec).
 */
function gnosisForkUnavailableReason() {
  if (spawnSync('anvil', ['--version']).status !== 0) return 'anvil (foundry) is not on PATH';
  if (!reachableGnosisUpstreams().length) {
    return `none of the fork RPCs is reachable (${GNOSIS_FORK_UPSTREAMS.join(', ')})`;
  }
  return null;
}

/** A reply anvil can use: HTTP 200, JSON, and no JSON-RPC error in it. */
function usableReply(status, text) {
  if (status !== 200) return `HTTP ${status}`;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return 'not JSON';
  }
  const replies = Array.isArray(body) ? body : [body];
  const failed = replies.find((reply) => !reply || typeof reply !== 'object' || reply.error);
  if (failed) return `JSON-RPC error ${JSON.stringify(failed?.error ?? failed).slice(0, 160)}`;
  return null;
}

function describeRequest(body) {
  try {
    const parsed = JSON.parse(body);
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    return calls.map((call) => call.method).join(',');
  } catch {
    return '?';
  }
}

/** The "method not found" reply for a request only anvil's extensions have, else null. */
function localReply(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const calls = Array.isArray(parsed) ? parsed : [parsed];
  if (!calls.length || !calls.every((call) => LOCAL_ONLY_METHODS.has(call?.method))) return null;
  const replies = calls.map((call) => ({
    jsonrpc: '2.0',
    id: call.id ?? null,
    error: { code: -32601, message: 'method not found' },
  }));
  return { status: 200, text: JSON.stringify(Array.isArray(parsed) ? replies : replies[0]) };
}

/**
 * Hedged JSON-RPC proxy on 127.0.0.1 (ephemeral port) over `upstreams`,
 * tried in the order given (fastest first) except for benched ones.
 *
 * @returns {Promise<{url: string, close: () => Promise<void>, refuse: () => () => void}>}
 */
function startForkUpstream(
  upstreams,
  {
    hedgeAfterMs = HEDGE_AFTER_MS,
    attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
    benchMs = BENCH_MS,
    log = () => {},
    fetchImpl = fetch,
    now = Date.now,
  } = {}
) {
  if (!upstreams.length) throw new Error('startForkUpstream: no upstream');
  const benchedUntil = new Map();
  const bench = (url) => benchedUntil.set(url, now() + benchMs);
  const isBenched = (url) => (benchedUntil.get(url) || 0) > now();
  const currentOrder = () => [
    ...upstreams.filter((url) => !isBenched(url)),
    ...upstreams.filter(isBenched).sort((a, b) => benchedUntil.get(a) - benchedUntil.get(b)),
  ];

  // refuse(): every pending and new read is answered REFUSED_REPLY at once,
  // until the function refuse() returned is called.
  let refusing = false;
  const pending = new Set();

  const forward = (body) =>
    new Promise((resolve) => {
      const local = localReply(body);
      if (local) {
        resolve(local);
        return;
      }
      if (refusing) {
        resolve(REFUSED_REPLY);
        return;
      }
      const order = currentOrder();
      const startedAt = now();
      const controllers = [];
      let launched = 0;
      let settled = 0;
      let done = false;
      let hedgeTimer = null;
      let lastFailure = null;

      const finish = (reply) => {
        if (done) return;
        done = true;
        pending.delete(finish);
        clearTimeout(hedgeTimer);
        controllers.forEach((controller) => controller.abort());
        resolve(reply);
      };
      pending.add(finish);
      const launch = () => {
        if (done || launched >= order.length) return;
        const url = order[launched++];
        const controller = new AbortController();
        controllers.push(controller);
        const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
        clearTimeout(hedgeTimer);
        hedgeTimer = setTimeout(() => {
          if (!done && launched < order.length) {
            log(`hedge ${describeRequest(body)}: ${url} silent for ${hedgeAfterMs}ms`);
            bench(url);
            launch();
          }
        }, hedgeAfterMs);
        fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
        })
          .then(async (res) => ({ status: res.status, text: await res.text() }))
          .then(
            ({ status, text }) => {
              const problem = usableReply(status, text);
              if (!problem) {
                const tookMs = now() - startedAt;
                if (tookMs >= SLOW_LOG_MS) {
                  log(`slow ${describeRequest(body)}: ${tookMs}ms, answered by ${url}`);
                }
                finish({ status, text });
                return;
              }
              lastFailure = { status, text };
              if (!done) {
                log(`failover ${describeRequest(body)}: ${url} gave ${problem}`);
                bench(url);
              }
            },
            (err) => {
              if (!done) {
                log(
                  `failover ${describeRequest(body)}: ${url} failed (${err.name}: ${err.message})`
                );
                bench(url);
              }
            }
          )
          .finally(() => {
            clearTimeout(timer);
            settled += 1;
            if (done) return;
            if (launched < order.length) launch();
            else if (settled === launched) {
              finish(lastFailure || { status: 502, text: '' });
            }
          });
      };
      launch();
    });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const { status, text } = await forward(Buffer.concat(chunks).toString('utf-8'));
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(text);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
        refuse: () => {
          refusing = true;
          [...pending].forEach((finish) => finish(REFUSED_REPLY));
          return () => {
            refusing = false;
          };
        },
      })
    );
  });
}

/**
 * The fork on `port`, through the failover proxy: anvil-fork.js's
 * `startAnvilFork` over it, whose `stop()` closes the proxy too. `log` hears
 * the fork's steps and every failover.
 */
async function startGnosisFork({ upstreams = reachableGnosisUpstreams(), args = [], log, ...fork }) {
  const upstream = await startForkUpstream(upstreams, { log });
  try {
    const started = await startAnvilFork({
      forkUrl: upstream.url,
      // `=`: a bare "-5" would read as a flag.
      args: [`--fork-block-number=-${FORK_BLOCK_OFFSET}`, ...args],
      log,
      ...fork,
    });
    return { ...started, stop: () => teardown(started.stop, upstream.close) };
  } catch (err) {
    await upstream.close();
    throw err;
  }
}

module.exports = {
  GNOSIS_FORK_UPSTREAMS,
  localReply,
  gnosisForkUnavailableReason,
  parseChainIdProbe,
  reachableGnosisUpstreams,
  startForkUpstream,
  startGnosisFork,
  usableReply,
};

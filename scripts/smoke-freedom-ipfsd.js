#!/usr/bin/env node

// Smoke test for the IPFS node (`npm run ipfsd:smoke`, run per shipped
// target by ci.yml's native-addons job): the production FreedomIpfsdNode on
// the freedom-ipfsd service binary (freedom-core design 0007).
//
// Hard failures (always exit 1): the binary isn't there or the target is the
// wrong one, the node doesn't start or isn't healthy, or the diagnostics
// snapshots aren't valid.
//
// The identity-CID leg asks the gateway for the empty identity CID
// `bafkqaaa`. Its (zero) bytes are inlined in the CID, but this leg is not
// local: freedom-ipfs has no inline path for identity CIDs yet, so the node
// looks the CID up through its delegated routers and fetches it from a
// provider, like any other block (upstream fix tracked in freedom-core #767).
// It makes one request (no retries) and decides on the head as soon as it
// arrives. Network weather, a ::warning:: unless strict mode is set: no head
// within the deadline (ours, or the service's own head deadline), or a 502/504
// without a freedom-ipfs error code whose body ends or stalls until the
// deadline (a read error on that body fails). Hard failures, at once and
// whatever the body later does: any freedom-ipfs error code, any other status
// than 200 (a 500, a 503 gateway_busy, a 4xx...), another request error, the
// node going unhealthy. A 200 must have an empty body: its first
// byte fails the run, and so does a body that doesn't end by the deadline.
//
// The live-network leg fetches an immutable, widely provided /ipfs/<cid> (no
// IPNS lookup) and retries the failures only the network can explain, with
// backoff inside a bounded budget. Each attempt decides on the head as soon
// as it arrives, as the identity-CID leg does. Network weather: no head within
// the attempt's deadline (ours, or the service's own head deadline); a 502/504
// without a freedom-ipfs error code, whose body ends or stalls until the
// deadline (a read error on that body fails); a 2xx/3xx whose body is still
// coming at the deadline (the node sends the head before every block of a
// page has come from the network). If the network still can't be reached, it
// prints a GitHub Actions ::warning:: annotation and passes, unless strict
// mode is set. Any other live-leg failure still fails the run: a status
// outside 200-399 (a 4xx, a 500, a 503 gateway_busy, a 502/504 with a
// freedom-ipfs error code), decided on the head alone, whatever its body
// later does; a read error on a 2xx/3xx body; an empty or wrong body; another
// request error; the node going unhealthy. A 2xx/3xx that carries an error
// code passes if its body matches. The issue #102 root page fetch goes through
// the same retry/warn logic; its gateway_busy fan-out assertions stay hard.
// See issue #747.
//
// Environment:
//   FREEDOM_IPFSD_PATH                   the binary; default freedom-ipfsd-bin/<os>-<arch>/.
//   FREEDOM_IPFSD_SMOKE_TARGET     expected `<platform>-<arch>`; fail on mismatch.
//   FREEDOM_IPFSD_SMOKE_IDENTITY   identity-CID leg mode: unset/`1`/`warn` (default) =
//                                        network failure is a warning; `strict` = it
//                                        fails the run. The leg always runs (no `0`): it
//                                        is the only request when the live leg is off.
//   FREEDOM_IPFSD_SMOKE_LIVE       live leg mode: unset/`1`/`warn` (default) =
//                                        network failure is a warning; `strict` = it
//                                        fails the run; `0`/`off` = skip the live leg.
//   FREEDOM_IPFSD_SMOKE_PATH       gateway path for the live leg
//                                        (default: DEFAULT_LIVE_PATH below).
//   FREEDOM_IPFSD_SMOKE_EXPECT     text the live body must contain (case-insensitive;
//                                        empty = only require a non-empty body). Defaults
//                                        to DEFAULT_LIVE_EXPECT when PATH is not overridden.
//   FREEDOM_IPFSD_SMOKE_ATTEMPTS   max live attempts (default 5).
//   FREEDOM_IPFSD_SMOKE_BUDGET_MS  total live-leg budget incl. backoff (default 180000).
//   FREEDOM_IPFSD_SMOKE_ISSUE_102  issue #102 high-fanout check: unset/`0`/`off` (default)
//                                        = skip; `1`/`warn` = run, network failure on its root
//                                        page is a warning; `strict` = it fails the run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { FreedomIpfsdNode } = require('../src/main/ipfs/freedom-ipfsd-node');

// A request that got no response headers in time: the service's
// `deadline` (freedom-ipfsd-node.js).
const REQUEST_TIMEOUT_CODES = new Set(['deadline']);

// The IPFS public-gateway-checker's test CID: immutable and pinned by many
// gateways and providers, so it needs no IPNS resolution (ipfs.tech's IPNS
// name timed out with HTTP 504 often enough to fail CI, see #747).
const DEFAULT_LIVE_PATH = '/ipfs/bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m/';
const DEFAULT_LIVE_EXPECT = 'Hello from IPFS Gateway Checker';
const DEFAULT_LIVE_ATTEMPTS = 5;
const DEFAULT_LIVE_BUDGET_MS = 180_000;
const LIVE_TIMEOUT_MS = 45_000;
const LIVE_BACKOFF_BASE_MS = 2_000;
const LIVE_BACKOFF_MAX_MS = 30_000;
// Don't start a retry with less than this left in the budget: it would almost
// certainly time out and only pad the warning with a meaningless failure.
const LIVE_MIN_ATTEMPT_MS = 10_000;
// After a head that already failed the live leg, how long its body may take to
// give the message some text.
const LIVE_DETAIL_WAIT_MS = 2_000;
// Statuses the node's gateway uses for a provider lookup or retrieval that
// failed or timed out (freedom-ipfs v0.4.6 gateway_error(): BadGateway/Unixfs
// -> 502, retrieval timeout -> 504), i.e. network weather. Its own faults use
// other statuses (500 Internal, 503 + `x-freedom-ipfs-error-code: gateway_busy`)
// and stay hard failures, as does a 502/504 carrying a freedom-ipfs error code.
// (Any other coded response fails the identity-CID leg; the live leg passes a
// 2xx/3xx with a code if its body matches.)
const LIVE_NETWORK_STATUSES = new Set([502, 504]);
// The empty identity CID, also the fingerprint the app's own IPFS gateway
// probes use. Its (zero) bytes are inlined in the CID itself, but freedom-ipfs
// (freedom-ipfsd 0.6.5) has no inline path for identity multihashes: a store
// miss goes to a provider lookup through the delegated routers
// (delegated-ipfs.dev, cid.contact) and an HTTP fetch from a provider, so this
// leg depends on the public network, and its network-only failures warn (see
// loadLocalContent). The upstream fix, answering identity CIDs from their
// digest before any routing, is tracked in freedom-core #767; once a release
// with it is pinned, this leg is local again. The LOCAL_* names predate this.
// Its content is empty, so a 200's first body byte is already wrong.
const LOCAL_PATH = '/ipfs/bafkqaaa';
// The leg's deadline, head and body together.
const LOCAL_TIMEOUT_MS = 30_000;
// After a head that already failed the leg, how long its body may take to
// give the message some text.
const LOCAL_DETAIL_WAIT_MS = 2_000;
// How much of a response body, and of an error code, a message quotes.
const BODY_SNIPPET_CHARS = 200;
const CODE_SNIPPET_CHARS = 100;
const ISSUE_102_PATH =
  '/ipfs/bafybeiccfclkdtucu6y4yc5cpr6y3yuinr67svmii46v5cfcrkp47ihehy/frontend/pages/QXBvbGxvIDEyIE1hZ2F6aW5lIDUwL1E=.html';
const ISSUE_102_CONCURRENCY = 48;
const ISSUE_102_MAX_ASSETS = 96;
const ISSUE_102_ASSET_TIMEOUT_MS = 30_000;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function parseJson(label, value) {
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(`${label} was not valid JSON: ${err.message}`, { cause: err });
  }
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractTitle(body) {
  const match = body.match(/<title[^>]*>(.*?)<\/title>/is);
  return match ? match[1].replace(/\s+/g, ' ').trim() : null;
}

function gatewayPathToIpfsUrl(gatewayPath) {
  const match = gatewayPath.match(/^\/(ipfs|ipns)\/([^/?#]+)([^?#]*)?(\?[^#]*)?(#.*)?$/);
  if (!match) return null;
  const [, protocol, host, pathname = '/', search = '', hash = ''] = match;
  return `${protocol}://${host}${pathname || '/'}${search}${hash}`;
}

function ipfsUrlToGatewayPath(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'ipfs:' && url.protocol !== 'ipns:') return null;
  return `/${url.protocol.slice(0, -1)}/${url.host}${url.pathname}${url.search}`;
}

function discoverIpfsSubresources(html, baseGatewayPath) {
  const baseUrl = gatewayPathToIpfsUrl(baseGatewayPath);
  if (!baseUrl) return [];

  const resources = new Set();
  const attrPattern = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = attrPattern.exec(html))) {
    const raw = match[1]?.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('data:') || raw.startsWith('javascript:')) {
      continue;
    }
    try {
      const resolved = new URL(raw, baseUrl).toString();
      const gatewayPath = ipfsUrlToGatewayPath(resolved);
      if (gatewayPath && gatewayPath !== baseGatewayPath) resources.add(gatewayPath);
    } catch {
      // Ignore malformed subresource references in live pages.
    }
  }

  return [...resources];
}

/**
 * The backend behind one surface: `request(init)`, the node's `request()` on
 * what it serves now; `stats()`, its gateway counters as of now (the
 * service's come in `ipfs.stats` replies, so a fresh one is asked for); and
 * `isHealthy()`.
 */
function smokeBackend(dataDir) {
  const node = new FreedomIpfsdNode({
    // As the app lays it out: the store's directory, and a lock directory
    // outside it.
    dataDir: path.join(dataDir, 'freedom-ipfs'),
    lockDir: path.join(dataDir, 'locks'),
    shellVersion: 'smoke',
  });
  return {
    node,
    label: 'freedom-ipfsd service',
    available: () => FreedomIpfsdNode.isAvailable(),
    request: (init) => node.request(node.capture(), init),
    isHealthy: () => node.isHealthy(),
    async stats(label) {
      await node.statsFlight;
      await node.refreshStats();
      return parseJson(label, node.nativeGatewayStatsJson());
    },
  };
}

// The head of a GET, as a `Response` whose body is still to be read.
function gatewayGet(node, gatewayPath, signal) {
  return node.request({
    method: 'GET',
    path: gatewayPath,
    headers: new Headers({
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    }),
    signal,
  });
}

function parseMode(name, defaultMode) {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (raw === '') return defaultMode;
  if (['1', 'on', 'true', 'yes', 'warn'].includes(raw)) return 'warn';
  if (['0', 'off', 'false', 'no'].includes(raw)) return 'off';
  if (raw === 'strict') return 'strict';
  throw new Error(`${name}=${JSON.stringify(raw)} is not one of warn, strict, 0`);
}

// The identity-CID leg has its own mode rather than FREEDOM_IPFSD_SMOKE_LIVE's:
// ci.yml's issue #102 step sets that to `0` to skip the live leg, which must
// not skip (or harden) this one.
function identityMode() {
  const mode = parseMode('FREEDOM_IPFSD_SMOKE_IDENTITY', 'warn');
  if (mode === 'off') {
    throw new Error(
      'FREEDOM_IPFSD_SMOKE_IDENTITY cannot skip the identity-CID leg: use warn or strict'
    );
  }
  return mode;
}

function liveMode() {
  return parseMode('FREEDOM_IPFSD_SMOKE_LIVE', 'warn');
}

function issue102Mode() {
  return parseMode('FREEDOM_IPFSD_SMOKE_ISSUE_102', 'off');
}

function liveRetryOptions() {
  return {
    attempts: parsePositiveInt(process.env.FREEDOM_IPFSD_SMOKE_ATTEMPTS, DEFAULT_LIVE_ATTEMPTS),
    budgetMs: parsePositiveInt(process.env.FREEDOM_IPFSD_SMOKE_BUDGET_MS, DEFAULT_LIVE_BUDGET_MS),
  };
}

// Escape per the GitHub Actions workflow-command format.
function annotationEscape(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

// A failure the network, not the node, can explain: the attempt timed out
// (our abort, or the service's own head deadline), or the gateway answered
// 502/504 with no freedom-ipfs error code. Both the live leg and the
// identity-CID leg (which goes through the routers too) raise it.
class LiveNetworkError extends Error {}

function isNetworkStatus(status, code) {
  return LIVE_NETWORK_STATUSES.has(status) && !code;
}

const STOPPED = Symbol('stopped');

// Reads `response`'s body until it ends, `maxBytes` have come, `signal`
// aborts or `waitMs` passes, whichever is first, then lets go of the rest.
// Never throws. Resolves `{ text, bytes, ended, stalled, error }`: `stalled`
// if the signal or the wait stopped it with the body still open, `error` if
// the read failed otherwise.
async function readBody(response, { signal, maxBytes, waitMs = null }) {
  const read = { text: '', bytes: 0, ended: false, stalled: false, error: null };
  if (!response.body) {
    read.ended = true;
    return read;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let timer = null;
  let onStop = null;
  const stop = new Promise((resolve) => {
    onStop = () => resolve(STOPPED);
    if (waitMs !== null) timer = setTimeout(onStop, waitMs);
    if (signal.aborted) onStop();
    else signal.addEventListener('abort', onStop, { once: true });
  });
  try {
    while (read.bytes < maxBytes) {
      const next = await Promise.race([reader.read(), stop]);
      if (next === STOPPED) {
        read.stalled = true;
        break;
      }
      if (next.done) {
        read.ended = true;
        break;
      }
      read.bytes += next.value.byteLength;
      read.text += decoder.decode(next.value, { stream: true });
    }
  } catch (err) {
    // Our abort errors the body too, and may reach the read first.
    if (signal.aborted) read.stalled = true;
    else read.error = err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onStop);
    if (!read.ended) reader.cancel().catch(() => {});
  }
  return read;
}

// `HTTP <status>`, with the error code if any, capped.
function describeHead(status, code) {
  if (!code) return `HTTP ${status}`;
  const shown =
    code.length > CODE_SNIPPET_CHARS
      ? `${code.slice(0, CODE_SNIPPET_CHARS)}... (${code.length} chars)`
      : code;
  return `HTTP ${status} (x-freedom-ipfs-error-code: ${shown})`;
}

// The start of what came of the body, and how the read ended.
function describeBody(read) {
  let text = JSON.stringify(read.text.slice(0, BODY_SNIPPET_CHARS));
  if (read.text.length > BODY_SNIPPET_CHARS) {
    text += ` (first ${BODY_SNIPPET_CHARS} of ${read.text.length}${read.ended ? '' : '+'} chars)`;
  }
  if (read.error) return `body ${text}, then a read error: ${read.error.message}`;
  if (read.stalled) return `body ${text}, then stalled`;
  if (!read.ended) return `body starting ${text}`;
  return `body ${text}`;
}

// One request for the identity CID, decided on its head as soon as it
// arrives (see the header): throws a LiveNetworkError for network weather,
// an Error for anything else.
async function identityAttempt(node, timeoutMs, detailWaitMs) {
  const label = `identity CID ${LOCAL_PATH}`;
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await gatewayGet(node, LOCAL_PATH, signal);
    } catch (err) {
      // No head yet: the lookup through the routers was still out.
      if (signal.aborted) {
        throw new LiveNetworkError(`${label} sent no head within ${timeoutMs}ms`, { cause: err });
      }
      if (REQUEST_TIMEOUT_CODES.has(err?.code)) {
        throw new LiveNetworkError(`${label}: ${err.message}`, { cause: err });
      }
      throw err;
    }
    const code = response.headers.get('x-freedom-ipfs-error-code');
    const head = `${label} returned ${describeHead(response.status, code)}`;
    const snippetBytes = 4 * BODY_SNIPPET_CHARS;
    if (isNetworkStatus(response.status, code)) {
      // Weather whether its body ends or stalls until the deadline: it is
      // read only to be quoted. A read error other than our abort fails.
      const read = await readBody(response, { signal, maxBytes: snippetBytes });
      const message = `${head}, ${describeBody(read)}`;
      if (read.error) throw new Error(message, { cause: read.error });
      throw new LiveNetworkError(message);
    }
    if (response.status !== 200 || code) {
      // A node fault, decided on the head alone: the body only gets a
      // moment to give the message some text.
      const read = await readBody(response, {
        signal,
        maxBytes: snippetBytes,
        waitMs: detailWaitMs,
      });
      throw new Error(`${head}, ${describeBody(read)}`);
    }
    // A 200. The content is empty, so its first byte fails the leg. And the
    // node sends the head only once it holds the block (a failed fetch is a
    // 502), so with the head in it has all there is to send, which is
    // nothing: a body that doesn't end by the deadline is the node's fault,
    // not the network's.
    const read = await readBody(response, { signal, maxBytes: 1 });
    if (read.ended && read.bytes === 0) return { status: 200, bytes: 0 };
    if (read.stalled && read.bytes === 0) {
      throw new Error(`${head}, but its empty body did not end within ${timeoutMs}ms`);
    }
    throw new Error(`${head}, ${describeBody(read)}, expected an empty body`);
  } finally {
    clearTimeout(timeout);
  }
}

// The identity-CID leg (see LOCAL_PATH): one request, no retries. Network
// weather warns in warn mode and fails in strict mode; anything else fails.
// `timeoutMs` and `detailWaitMs` are for tests.
async function loadLocalContent(
  node,
  { timeoutMs = LOCAL_TIMEOUT_MS, detailWaitMs = LOCAL_DETAIL_WAIT_MS } = {}
) {
  const mode = identityMode();
  try {
    const result = await identityAttempt(node, timeoutMs, detailWaitMs);
    return { path: LOCAL_PATH, mode, ...result };
  } catch (err) {
    if (!(err instanceof LiveNetworkError)) throw err;
    // A node that fell over while we waited is a real failure.
    assert(
      node.isHealthy(),
      `native node became unhealthy during the identity CID fetch (${err.message})`
    );
    reportNetworkSkip({
      title: 'freedom-ipfs identity-CID leg skipped',
      envName: 'FREEDOM_IPFSD_SMOKE_IDENTITY',
      mode,
      summary: `identity-CID leg failed: ${err.message}`,
      consequence:
        'freedom-ipfs has no inline path for identity CIDs yet, so this one goes through ' +
        'the delegated routers and a provider (freedom-core #767).',
    });
    return { path: LOCAL_PATH, mode, skipped: true, failure: err.message };
  }
}

// One request for the live page, decided on its head as soon as it arrives
// (see the header): throws a LiveNetworkError for network weather, an Error
// for anything else. `detailWaitMs` is for tests.
async function liveAttempt(
  node,
  smokePath,
  expectedText,
  timeoutMs,
  label,
  { detailWaitMs = LIVE_DETAIL_WAIT_MS } = {}
) {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await gatewayGet(node, smokePath, signal);
    } catch (err) {
      if (signal.aborted) {
        throw new LiveNetworkError(`${label} sent no head within ${timeoutMs}ms`, { cause: err });
      }
      if (REQUEST_TIMEOUT_CODES.has(err?.code)) {
        throw new LiveNetworkError(`${label}: ${err.message}`, { cause: err });
      }
      throw err;
    }
    const code = response.headers.get('x-freedom-ipfs-error-code');
    const head = `${label} returned ${describeHead(response.status, code)}`;
    const snippetBytes = 4 * BODY_SNIPPET_CHARS;
    if (isNetworkStatus(response.status, code)) {
      // Weather whether its body ends or stalls until the deadline: it is
      // read only to be quoted. A read error other than our abort fails.
      const read = await readBody(response, { signal, maxBytes: snippetBytes });
      const message = `${head}, ${describeBody(read)}`;
      if (read.error) throw new Error(message, { cause: read.error });
      throw new LiveNetworkError(message);
    }
    if (response.status < 200 || response.status >= 400) {
      // A node fault, decided on the head alone: the body only gets a
      // moment to give the message some text.
      const read = await readBody(response, {
        signal,
        maxBytes: snippetBytes,
        waitMs: detailWaitMs,
      });
      throw new Error(`${head}, ${describeBody(read)}`);
    }
    // A 2xx/3xx. The node sends the head once it has the page's first block,
    // so the rest of the body may still be coming from the network: one that
    // is still open at the deadline is weather. One whose read fails is not.
    const read = await readBody(response, { signal, maxBytes: Infinity });
    if (read.error) throw new Error(`${head}, ${describeBody(read)}`, { cause: read.error });
    if (read.stalled) {
      throw new LiveNetworkError(
        `${head}, but its body did not end within ${timeoutMs}ms (${read.bytes} bytes came)`
      );
    }
    const body = read.text;
    assert(body.length > 0, `${label} body is empty`);
    if (expectedText) {
      assert(
        body.toLowerCase().includes(expectedText.toLowerCase()),
        `${label} did not contain expected text: ${expectedText}`
      );
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

// Fetch `smokePath` with backoff retries on network-only failures inside
// `budgetMs`. Resolves `{ page }` on success, or `{ failures, summary }` once
// the budget or attempts run out on network failures alone; throws on
// anything else.
async function fetchLiveWithRetry(node, { smokePath, expectedText, label, attempts, budgetMs }) {
  const legStartedAt = Date.now();
  const deadline = legStartedAt + budgetMs;
  const failures = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = deadline - Date.now();
    // Attempt 1 always runs, with at least LIVE_MIN_ATTEMPT_MS, however small
    // the budget: a pass (or a warn-mode skip) must never rest on zero
    // requests. The budget only decides whether to retry.
    if (attempt > 1 && remaining <= 0) break;
    const startedAt = Date.now();
    try {
      const page = await liveAttempt(
        node,
        smokePath,
        expectedText,
        Math.min(LIVE_TIMEOUT_MS, Math.max(remaining, LIVE_MIN_ATTEMPT_MS)),
        label
      );
      return { page: { ...page, ms: Date.now() - startedAt, attempt } };
    } catch (err) {
      // Anything the network can't explain is the node's fault: fail now.
      if (!(err instanceof LiveNetworkError)) throw err;
      failures.push(`#${attempt}: ${err.message}`);
      // A node that fell over while we waited is a real failure too.
      assert(
        node.isHealthy(),
        `native node became unhealthy during the ${label} fetch (${err.message})`
      );
      const delayMs = Math.min(LIVE_BACKOFF_BASE_MS * 2 ** (attempt - 1), LIVE_BACKOFF_MAX_MS);
      // Only retry if a useful attempt window is left after the backoff.
      if (attempt < attempts && Date.now() + delayMs + LIVE_MIN_ATTEMPT_MS <= deadline) {
        console.warn(
          `[freedom-ipfsd-smoke] ${label} attempt ${attempt} failed (${err.message}); retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
      } else {
        break;
      }
    }
  }
  const summary =
    `could not fetch ${smokePath} after ${failures.length} attempt(s) ` +
    `in ${Date.now() - legStartedAt}ms: ${failures.join('; ')}`;
  return { failures, summary };
}

function reportNetworkSkip({ title, envName, mode, summary, consequence }) {
  if (mode === 'strict') {
    throw new Error(`${summary} (${envName}=strict)`);
  }
  console.log(
    `::warning title=${title}::${annotationEscape(
      `${summary}. ${consequence} Treating this as network weather (set ${envName}=strict to fail instead).`
    )}`
  );
}

async function loadLivePage(node) {
  const mode = liveMode();
  if (mode === 'off') return null;

  const customPath = process.env.FREEDOM_IPFSD_SMOKE_PATH;
  const smokePath = customPath || DEFAULT_LIVE_PATH;
  const expectedText =
    process.env.FREEDOM_IPFSD_SMOKE_EXPECT ?? (customPath ? '' : DEFAULT_LIVE_EXPECT);
  const result = await fetchLiveWithRetry(node, {
    smokePath,
    expectedText,
    label: 'live page',
    ...liveRetryOptions(),
  });
  if (result.page) {
    const { body, ...page } = result.page;
    return { path: smokePath, mode, ...page, bytes: body.length, title: extractTitle(body) };
  }

  reportNetworkSkip({
    title: 'freedom-ipfs live-network leg skipped',
    envName: 'FREEDOM_IPFSD_SMOKE_LIVE',
    mode,
    summary: `live-network leg ${result.summary}`,
    consequence: 'The node started and stayed healthy.',
  });
  return { path: smokePath, mode, skipped: true, failures: result.failures };
}

async function loadIssue102Fanout(node) {
  const mode = issue102Mode();
  if (mode === 'off') return null;

  const startedAt = Date.now();
  // The root page is a live-network fetch like the live leg: retry and, in
  // warn mode, skip with a warning on network weather. Everything after it
  // (subresource discovery, the gateway_busy fan-out checks) stays hard.
  const rootResult = await fetchLiveWithRetry(node, {
    smokePath: ISSUE_102_PATH,
    expectedText: '',
    label: 'issue #102 root',
    ...liveRetryOptions(),
  });
  if (!rootResult.page) {
    reportNetworkSkip({
      title: 'freedom-ipfs issue #102 check skipped',
      envName: 'FREEDOM_IPFSD_SMOKE_ISSUE_102',
      mode,
      summary: `issue #102 high-fanout check ${rootResult.summary}`,
      consequence: 'The fan-out (gateway_busy) checks did not run.',
    });
    return { path: ISSUE_102_PATH, mode, skipped: true, failures: rootResult.failures };
  }
  const root = rootResult.page;

  const assets = discoverIpfsSubresources(root.body, ISSUE_102_PATH).slice(0, ISSUE_102_MAX_ASSETS);
  assert(assets.length >= 40, `issue #102 expected many subresources, discovered ${assets.length}`);

  const beforeStats = await node.stats('native stats before issue #102 fanout');
  const results = [];
  let next = 0;

  async function worker() {
    while (next < assets.length) {
      const asset = assets[next++];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), ISSUE_102_ASSET_TIMEOUT_MS);
      try {
        const response = await node.request({
          method: 'GET',
          path: asset,
          headers: new Headers({ Accept: '*/*' }),
          signal: controller.signal,
        });
        await response.arrayBuffer();
        results.push({
          path: asset,
          status: response.status,
          errorCode: response.headers.get('x-freedom-ipfs-error-code') || null,
        });
      } catch (err) {
        results.push({
          path: asset,
          status: 0,
          errorCode: err.code || null,
          error: err.message,
        });
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(ISSUE_102_CONCURRENCY, assets.length) }, () => worker())
  );

  const afterStats = await node.stats('native stats after issue #102 fanout');
  const gatewayBusy = results.filter(
    (result) => result.status === 503 && result.errorCode === 'gateway_busy'
  );
  const busyDelta =
    (afterStats.total_gateway_busy_responses || 0) -
    (beforeStats.total_gateway_busy_responses || 0);

  assert(gatewayBusy.length === 0, `issue #102 saw ${gatewayBusy.length} gateway_busy responses`);
  assert(busyDelta === 0, `issue #102 gateway busy counter increased by ${busyDelta}`);

  return {
    path: ISSUE_102_PATH,
    mode,
    rootBytes: root.body.length,
    discoveredAssets: assets.length,
    fetchedAssets: results.length,
    non2xxAssets: results.filter((result) => result.status < 200 || result.status >= 400).length,
    gatewayBusyResponses: gatewayBusy.length,
    gatewayBusyDelta: busyDelta,
    ms: Date.now() - startedAt,
  };
}

async function main() {
  // Reject a bad mode value before starting anything.
  identityMode();
  liveMode();
  issue102Mode();
  const expectedTarget = process.env.FREEDOM_IPFSD_SMOKE_TARGET;
  const actualTarget = `${process.platform}-${process.arch}`;

  if (expectedTarget) {
    assert(
      actualTarget === expectedTarget,
      `native smoke target mismatch: expected ${expectedTarget}, got ${actualTarget}`
    );
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-ipfsd-smoke-'));
  const backend = smokeBackend(dataDir);
  const { node } = backend;
  assert(backend.available(), `${backend.label} is not available`);
  let started = false;

  try {
    started = await node.start();
    assert(started, 'native node failed to start');
    assert(node.isHealthy(), 'native node did not become healthy after start');
    // The service names its build in its handshake, so both are read once
    // the node has started.
    const version = node.version;
    assert(typeof version === 'string' && version.length > 0, 'native version is empty');
    const buildInfo = parseJson('native build info', node.buildInfoJson());

    const progress = parseJson('progress snapshot', node.progressSnapshotJson());
    const stats = await backend.stats('native gateway stats');
    const localContent = await loadLocalContent(backend);
    const livePage = await loadLivePage(backend);
    const issue102Fanout = await loadIssue102Fanout(backend);

    assert(progress && Array.isArray(progress.active), 'progress snapshot missing active list');
    assert(stats && typeof stats === 'object' && !Array.isArray(stats), 'stats must be an object');

    console.log(
      JSON.stringify(
        {
          target: actualTarget,
          version,
          buildInfo,
          dataDir,
          localContent,
          livePage,
          issue102Fanout,
          statsKeys: Object.keys(stats).sort(),
        },
        null,
        2
      )
    );
  } finally {
    if (started) {
      await node.stop();
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[freedom-ipfsd-smoke] ${err.stack || err.message}`);
    process.exit(1);
  });
}

module.exports = { fetchLiveWithRetry, liveAttempt, loadLocalContent, LiveNetworkError };

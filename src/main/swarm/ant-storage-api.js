/**
 * Ant storage API client (main process)
 *
 * The Swarm node routes the publish setup reads and writes:
 *
 *   - the Bee-compatible reads readiness is built from (`/health`, `/node`,
 *     `/readiness`, `/stamps`, `/addresses`, `/wallet`, `/chequebook/*`),
 *     and `/settlements` for the browsing credit (browsing-credit-service.js);
 *   - the node's `swap-enable` switch, `GET|PUT /v0/settlement/swap`, on Ant
 *     releases with freedom-hq/ant#126 (they also report it in `/node`'s
 *     `settlement` object; older ones lack both);
 *   - antd's xDAI storage routes: `GET /v0/storage/quote`,
 *     `POST /v0/storage/buy`, `POST /v0/storage/extend` and
 *     `GET|POST /v0/settlement/deposit`. The user sends plain xDAI to the node
 *     wallet; the node swaps it for xBZZ, buys or extends the batch and funds
 *     its chequebook.
 *
 * Every call resolves, never rejects, with `{ ok, status, data, message }`.
 * `status` is 0 when no HTTP response arrived; `notSent` then says whether
 * the request never left Freedom (no node URL), which matters for writes: a
 * write that timed out or lost its connection may still land on chain.
 * `antGet` is the exception, for a caller that reads a reply itself (the
 * ad-block list): it hands back the reply, or rejects.
 *
 * Each call is one dial on the node's transport (`antBackend()`,
 * bzz-protocol.js; freedom-core design 0015, The transport, which SWM-8
 * moves main's own reads onto, closing F-6 for them), never retried:
 *   - the bundled node, or any loopback one, with Node's `fetch` (undici),
 *     outside `session.webRequest`, as before; the three writes antd pays
 *     for with xDAI, which can take 17 minutes, with `untimedFetch`;
 *   - a remote node on the default session's stack (`net.request`), so its
 *     proxy, Tor and the onion gate apply (#360). A GET goes on that
 *     session, announced to the Ant API guard with its one method and exact
 *     URL for the dial's lifetime (ant-api-main-dials.js); a POST or PUT on
 *     a write session of its own (ant-write-sessions.js), on that session's
 *     proxy and a new connection, so Chromium sends it once, and it is
 *     never announced.
 * A call's timeout bounds the whole of it, its reply's body included, as
 * `AbortSignal.timeout` on `fetch` did. Redirects are answered as they come,
 * never followed (the transport's `redirect: 'manual'`).
 */

const http = require('http');
const https = require('https');
const { getAntApiUrl } = require('../service-registry');
const { OnionGateRefusal } = require('../ipfs/onion-gate');
const { AntNotDialled } = require('./ant-write-sessions');

const READ_TIMEOUT_MS = 10_000;
// A quote reads the price oracle, both wallet balances and the chequebook
// over RPC, each read bounded at 30 s by antd's RPC client since v0.5.80
// (freedom-hq/ant#343). This budget covers the whole quote, not one read: an
// extend quote is about seven reads one after another (ant v0.5.81
// `quote_extend`), and each can also wait up to 10 s for a slot in the chain
// bridge's queue (ant-chain-bridge.js). The Make Bigger and Keep Longer lists
// ask for 13 quotes at once, about 91 reads through the bridge's 8 slots,
// which at an assumed 2 s per read (not measured, as of Dec 2026) finishes
// near 23 s.
const QUOTE_TIMEOUT_MS = 30_000;
// antd caps its xDAI-funded writes at 17 minutes since v0.5.80
// (`FUNDING_TX_TIMEOUT`, crates/ant-gateway/src/chain.rs, freedom-hq/ant#343:
// a slow-but-answering RPC is no longer cut mid-flow); wait a little longer
// so its own 504 reaches us instead of a client-side abort.
const WRITE_TIMEOUT_MS = 17 * 60_000 + 30_000;
// The most of a write's answer kept: antd's are small JSON bodies.
const MAX_WRITE_ANSWER_BYTES = 1024 * 1024;

// Statuses whose response has no body (Fetch's null body status).
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/**
 * The writes' dial of a loopback node, over `node:http(s)` in place of Node's
 * own `fetch` (undici). That gives up on a response whose headers take more
 * than 300 s (`UND_ERR_HEADERS_TIMEOUT`, whatever the AbortSignal allows:
 * measured under Electron's Node 24.22), and antd answers a write only once
 * its last transaction is mined, up to 17 minutes later. Here only `signal`
 * bounds the wait. Resolves a `Response` with the body already read; rejects
 * like `fetch` (an `AbortError` on abort, the socket's error otherwise).
 */
function untimedFetch(url, { method = 'GET', headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const requestHeaders = Object.fromEntries(new Headers(headers ?? {}));
    if (body != null) requestHeaders['content-length'] = Buffer.byteLength(body);
    const req = transport.request(
      target,
      { method, headers: requestHeaders, signal, agent: false },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_WRITE_ANSWER_BYTES) {
            req.destroy(new Error('Ant answer too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode;
          resolve(
            new Response(NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks), { status })
          );
        });
      }
    );
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function hasNodeUrl() {
  const base = getAntApiUrl();
  return typeof base === 'string' && base.replace(/\/+$/, '') !== '';
}

/**
 * The node's transport, captured for one call. bzz-protocol.js is loaded on
 * the first call, not with this module: it brings the dweb handler's graph,
 * which this module's importers (readiness, the browsing credit, the agent)
 * don't otherwise load, and main has loaded it by then for `bzz:`.
 */
function nodeBackend(transport) {
  return require('./bzz-protocol').antBackend(transport);
}

/** The URL of the node a call would go to now, or null (a write binds to it: `expectUrl`). */
function currentNodeUrl() {
  try {
    return hasNodeUrl() ? nodeBackend({}).url || null : null;
  } catch {
    return null;
  }
}

/** `endpoint` with `query`'s set members, the path `request()` joins to the node's root. */
function buildPath(endpoint, query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const qs = params.toString();
  return `${endpoint}${qs ? `?${qs}` : ''}`;
}

// Errors (undici puts the socket's on `cause`) raised before a connection
// existed: the request bytes never left Freedom. A reset or a socket closed
// mid-request is not one of them; the node may have acted on it. The
// transport reads Chromium's refused connection and unresolved name as
// ECONNREFUSED and ENOTFOUND (bzz-protocol.js).
const CONNECT_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

// A lost route: before the request only when the socket's own `connect`
// failed with it. The same codes from a write or read on a connected socket
// may follow some or all of the request (Codex round 5 on #1369).
const ROUTE_FAILURE_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH']);

// The same failures on the session's stack (a remote node), as Chromium
// names them: undici's others (EADDRNOTAVAIL, a connect timeout,
// EAI_AGAIN), and a proxy the connection to the node had to go through
// refusing or failing it, before the request was written.
// Not `ERR_INTERNET_DISCONNECTED` or `ERR_ADDRESS_UNREACHABLE`: Chromium
// also ends a request it already wrote with them when the connection or the
// route is lost, so a write may have landed.
const CHROMIUM_CONNECT_FAILURES = new Set([
  'net::ERR_ADDRESS_INVALID',
  'net::ERR_CONNECTION_TIMED_OUT',
  'net::ERR_NAME_RESOLUTION_FAILED',
  'net::ERR_PROXY_CONNECTION_FAILED',
  'net::ERR_SOCKS_CONNECTION_FAILED',
  'net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
  'net::ERR_TUNNEL_CONNECTION_FAILED',
]);

/**
 * Main's own refusals before the request existed, whenever they came, the
 * call's deadline included: the onion gate's (onion-gate.js), and the
 * transport's `AntNotDialled` (ant-write-sessions.js): a write session that
 * couldn't be prepared, a write that ended while it waited for one or while
 * it was prepared, the cap on abandoned dials.
 */
function neverDialled(err) {
  return err instanceof OnionGateRefusal || err instanceof AntNotDialled;
}

// antd's chain errors quote the RPC URL a request failed on ("error sending
// request for url (…)"), and the URL Freedom gives antd is the chain
// bridge's per-start capability, `/ant-chain/<64 hex>` (ant-chain-bridge.js).
// The bridge redacts it from antd's log output; this keeps it out of the
// answers that reach the setup screen and main's log.
const CHAIN_BRIDGE_CAPABILITY = /\/ant-chain\/[0-9a-f]{64}/gi;

function redactChainBridgeCapability(text) {
  return text.replace(CHAIN_BRIDGE_CAPABILITY, '/ant-chain/[redacted]');
}

function isConnectFailure(err) {
  const causes = [err, err?.cause, err?.cause?.cause];
  return causes.some(
    (e) =>
      CONNECT_FAILURE_CODES.has(e?.code) ||
      (ROUTE_FAILURE_CODES.has(e?.code) && e?.syscall === 'connect') ||
      CHROMIUM_CONNECT_FAILURES.has(String(e?.message || '').trim())
  );
}

/**
 * The reply's body, read whole until `signal` aborts: then the body is
 * cancelled, so the transport lets its connection (and a write session) go,
 * and the read fails with the abort's reason. `admit(bytes, total)` sees
 * each piece as it comes, before it is kept: one that throws cancels the
 * body there and fails the read with its error, so nothing past it is held.
 *
 * @param {Response} response
 * @param {AbortSignal} [signal]
 * @param {(bytes: number, total: number) => void} [admit]
 * @returns {Promise<Buffer>}
 */
async function readBody(response, signal, admit = () => {}) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const onAbort = () => reader.cancel(signal.reason).catch(() => {});
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      let next;
      try {
        next = await reader.read();
      } catch (err) {
        throw signal?.aborted ? signal.reason : err;
      }
      if (signal?.aborted) throw signal.reason;
      if (next.done) break;
      total += next.value.byteLength;
      try {
        admit(next.value.byteLength, total);
      } catch (err) {
        reader.cancel(err).catch(() => {});
        throw err;
      }
      parts.push(next.value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(parts, total);
}

/** The reply's body as text (see readBody). */
async function readText(response, signal) {
  return new TextDecoder().decode(await readBody(response, signal));
}

/**
 * One GET of the node's API on its transport, for a caller that reads the
 * reply itself (the ad-block list's feed and its lists,
 * adblock/update-manager.js): one dial, as `antRequest`'s, a remote node's
 * announced to the Ant API guard for the dial. Resolves with the reply once
 * its headers are in, its body unread; rejects, undialled, without a node
 * URL (getBee's "Swarm node is not ready"), and with the transport's
 * failure. `signal` aborts the dial. The transport lets it go once the
 * headers are in, so from there the caller cancels the body: `readBody`
 * does, at the same signal. Redirects are answered, never followed.
 *
 * @param {string} endpoint - the path and query, from the node's root
 * @param {{ headers?: object, signal?: AbortSignal }} [options]
 * @returns {Promise<Response>}
 */
async function antGet(endpoint, { headers, signal } = {}) {
  const notReady = () => new Error('Swarm node is not ready');
  if (!hasNodeUrl()) throw notReady();
  const backend = nodeBackend({});
  if (!backend.url) throw notReady();
  // A boundary read (node-read-boundary.js: a batch as the chain holds it,
  // for the agent) is read whole here, and its answer recorded, before the
  // caller reads the same body.
  const boundary = require('./node-read-boundary');
  // A read of the list or a batch waits while a resize samples its own
  // (Codex round 58).
  const turn = boundary.gate({ method: 'GET', path: endpoint });
  if (turn) await turn;
  const read = boundary.begin({ method: 'GET', path: endpoint, backend });
  let response;
  try {
    response = await backend.request({
      path: endpoint,
      method: 'GET',
      headers,
      signal,
      // The caller's signal bounds it; the transport sets no deadline of its own.
      headersTimeoutMs: null,
    });
  } catch (err) {
    boundary.settle(read, {});
    throw err;
  }
  if (!read) return response;
  let text;
  try {
    text = await readText(response, signal);
  } catch (err) {
    boundary.settle(read, {});
    throw err;
  }
  const ok = response.status >= 200 && response.status <= 299;
  boundary.settle(read, { ok, status: response.status, data: boundary.parsedBody(text) });
  return new Response(NULL_BODY_STATUS.has(response.status) ? null : text, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * One call of the node's API, on its transport (see the file header).
 * `fetchImpl` is the loopback dial, in place of Node's `fetch`.
 */
async function antRequest(
  method,
  endpoint,
  { query, body, headers, timeoutMs = READ_TIMEOUT_MS, fetchImpl, signal: callerSignal, expectUrl } = {}
) {
  const notSent = { ok: false, status: 0, data: null, message: null, notSent: true };
  if (!hasNodeUrl()) return notSent;
  // Stopped by its caller before it went (the window that chose a purchase
  // closed): nothing is sent.
  if (callerSignal?.aborted) return notSent;

  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  let text;
  try {
    const backend = nodeBackend(fetchImpl ? { fetchImpl } : {});
    // The node went away since, or another one answers now than the caller
    // checked (`expectUrl`): nothing goes.
    if (!backend.url) return notSent;
    if (expectUrl !== undefined && backend.url !== expectUrl) return notSent;
    if (callerSignal?.aborted) return notSent;
    // The caller's stop reaches the transport as `beforeDial`: it stops a
    // remote write while its session is prepared, and nothing after its
    // request is made (bzz-protocol.js dialWrite). A request already made,
    // on any node, runs to its answer: the node goes on with it (a buy's
    // swap, then its batch), and its answer is still read.
    response = await backend.request({
      path: buildPath(endpoint, query),
      method,
      signal,
      ...(callerSignal && { beforeDial: callerSignal }),
      // The call's timeout bounds it; the transport sets no deadline of its own.
      headersTimeoutMs: null,
      ...(body === undefined
        ? headers
          ? { headers }
          : {}
        : {
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify(body)),
          }),
    });
    text = await readText(response, signal);
  } catch (err) {
    // The call's own deadline, never any abort: the session's stack fails a
    // reply the node cut off mid-body with an AbortError, which undici
    // reported as `terminated` (unreachable).
    const timedOut = signal.aborted || err?.name === 'TimeoutError';
    return {
      ok: false,
      status: 0,
      data: null,
      message: null,
      timedOut,
      unreachable: !timedOut,
      // No connection was ever made, so a write cannot have reached the node.
      refused: neverDialled(err) || (!timedOut && isConnectFailure(err)),
    };
  }

  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const message =
    typeof data?.message === 'string' && data.message
      ? redactChainBridgeCapability(data.message)
      : null;
  if (message) data.message = message;
  return { ok: response.ok, status: response.status, data, message };
}

const getHealth = (opts) => antRequest('GET', '/health', opts);
const getReadiness = (opts) => antRequest('GET', '/readiness', opts);
// The reads whose answers carry what a payment ask stands on (the batch
// list and batches, the wallet and chequebook, the prices) are the read
// boundary's (node-read-boundary.js, Codex round 38): it names them, and
// records each answer as it comes. These are its readers, under the names
// main has always called.
const boundaryRead =
  (name) =>
  (...args) =>
    require('./node-read-boundary').readers()[name](...args);
// The node's status names its settlement's chequebook (Codex round 48).
const getNode = boundaryRead('getNode');
const getStamps = boundaryRead('getStamps');
const getChainBatch = boundaryRead('getChainBatch');
const getStamp = boundaryRead('getStamp');
const getWallet = boundaryRead('getWallet');
const getChequebookAddress = boundaryRead('getChequebookAddress');
const getChequebookBalance = boundaryRead('getChequebookBalance');
const getStorageQuote = boundaryRead('getStorageQuote');
const getSettlementDeposit = boundaryRead('getSettlementDeposit');
const getAddresses = (opts) => antRequest('GET', '/addresses', opts);
const getSettlements = (opts) => antRequest('GET', '/settlements', opts);

// `maxXdaiWei` on the three xDAI-funded writes is the matching quote's
// `swapInputWei`: the most xDAI the node may swap. Ant v0.5.80+
// (freedom-hq/ant#332) refuses the write with a 400 without it, and with a
// 400 "get a new quote" when the pool price moved past it; older releases
// ignore it.
function buyStorage({ depth, amountPerChunk, immutable, maxXdaiWei }, opts = {}) {
  return antRequest('POST', '/v0/storage/buy', {
    timeoutMs: WRITE_TIMEOUT_MS,
    fetchImpl: untimedFetch,
    ...opts,
    query: {
      depth,
      amountPerChunk,
      maxXdaiWei,
      immutable: immutable === false ? 'false' : 'true',
    },
  });
}

function extendStorage({ batchId, amountPerChunk, depth, maxXdaiWei }, opts = {}) {
  return antRequest('POST', '/v0/storage/extend', {
    timeoutMs: WRITE_TIMEOUT_MS,
    fetchImpl: untimedFetch,
    ...opts,
    query: { batchId, amountPerChunk, depth, maxXdaiWei },
  });
}

/**
 * Top the chequebook deposit up to the node's target, or, with `amountPlur`
 * (a PLUR integer string), deposit that much more whatever the target,
 * swapping no more than `maxXdaiWei`. The publish setup service sends it only
 * to Ant v0.5.80 or newer (freedom-hq/ant#332), which reads both.
 */
function topUpSettlementDeposit({ amountPlur, maxXdaiWei } = {}, opts = {}) {
  return antRequest('POST', require('./node-read-boundary').PATHS.deposit, {
    timeoutMs: WRITE_TIMEOUT_MS,
    fetchImpl: untimedFetch,
    ...opts,
    query: { amount: amountPlur, maxXdaiWei },
  });
}

// Ant re-reads a batch whose owner reads as zero for a while before it
// answers (its `storage_connect`).
const CONNECT_TIMEOUT_MS = 60_000;

/**
 * Re-register one of the node's own batches from the chain: Ant's
 * `POST /v0/storage/connect` with no relay keeps the batch's binding, checks
 * its owner and balance, and registers it at its on-chain depth (raising an
 * existing registration's depth in place). Spends nothing (Codex round 50).
 */
function refreshBatchRegistration({ batchId } = {}, opts = {}) {
  return antRequest('POST', '/v0/storage/connect', {
    timeoutMs: CONNECT_TIMEOUT_MS,
    fetchImpl: untimedFetch,
    ...opts,
    body: { batchId },
  });
}

// antd waits up to 5 s for its node loop to apply the switch.
const SWAP_SWITCH_TIMEOUT_MS = 15_000;

/**
 * Flip the running node's `swap-enable` (`{ swapEnabled }`): downloads and
 * uploads alike, no restart. Answers the node's settlement state afterwards.
 * Not persisted by antd: ant-manager writes the setting into config.yaml for
 * the next start. Main-process fetches send no `Origin`, which the route's
 * web-page guard lets through.
 */
// Its answer, the node's settlement state, is recorded at the read
// boundary for the node it went to (Codex round 49).
function setSwapEnabled(enabled, opts = {}) {
  const nodeReads = require('./node-read-boundary');
  const handle = nodeReads.begin({ method: 'PUT', path: nodeReads.PATHS.settlementSwap, backend: currentNodeUrl() });
  return antRequest('PUT', nodeReads.PATHS.settlementSwap, {
    timeoutMs: SWAP_SWITCH_TIMEOUT_MS,
    ...opts,
    body: { swapEnabled: enabled === true },
  }).then(
    (res) => {
      nodeReads.settle(handle, res && typeof res === 'object' ? res : {});
      return res;
    },
    (err) => {
      nodeReads.settle(handle, {});
      throw err;
    }
  );
}

// `GET /stewardship/{ref}/stamps` walks the upload's tree, reading its
// interior and manifest chunks; for a pin they are on this device.
const STAMP_COVERAGE_TIMEOUT_MS = 60_000;
// antd bounds a whole `PUT /stewardship` at an hour (`REUPLOAD_TIMEOUT`,
// crates/ant-gateway/src/stewardship.rs, v0.5.81); wait a little longer so
// its own 504 reaches us instead of a client-side abort.
const REUPLOAD_TIMEOUT_MS = 60 * 60_000 + 30_000;

/** The root references pinned on this node: `{ references: [hex] }`. */
const getPins = (opts) => antRequest('GET', '/pins', opts);

/**
 * How many of a pinned upload's chunks each of the node's batches stamped,
 * and how many none of them did (Ant v0.5.81+, freedom-hq/ant#348):
 * `{ chunks, batches: [{ batchID, chunks }], unstamped }`. The counts come
 * from the node's own stamp records, and Ant stops loading an expired
 * batch's, so its chunks count as unstamped once it expires.
 */
function getStampCoverage(reference, opts = {}) {
  return antRequest('GET', `/stewardship/${reference}/stamps`, {
    timeoutMs: STAMP_COVERAGE_TIMEOUT_MS,
    ...opts,
  });
}

/** A new upload tag, to follow a re-upload: `{ uid, … }`. */
const createTag = (opts) => antRequest('POST', '/tags', opts);

/** An upload tag's counters: `{ uid, split, sent, synced, … }`. */
const getTag = (uid, opts) => antRequest('GET', `/tags/${uid}`, opts);

/**
 * Stamp a pinned upload's chunks with `batchId` and push them to Swarm again
 * (`PUT /stewardship/{reference}`, Ant v0.5.81+, freedom-hq/ant#348). The
 * upload keeps its reference. Answers once every chunk was pushed; a
 * `tagUid` counts them meanwhile (`split` once the walk is done, then
 * `sent`).
 */
function reuploadPinned({ reference, batchId, tagUid }, opts = {}) {
  return antRequest('PUT', `/stewardship/${reference}`, {
    timeoutMs: REUPLOAD_TIMEOUT_MS,
    fetchImpl: untimedFetch,
    ...opts,
    headers: {
      'swarm-postage-batch-id': batchId,
      ...(tagUid ? { 'swarm-tag': String(tagUid) } : {}),
    },
  });
}

/**
 * Whether a response says the node has no xDAI storage routes at all: Bee
 * answers an unknown route with a bare 404 "Not Found", an Ant release that
 * predates them with its fallback `501 "not implemented in ant"`. A 404 that
 * names what is missing ("batch not found on chain") comes from the route
 * itself; a 501 with any other message means the routes exist but the node
 * has no write-capable chain.
 */
function isStorageRouteMissing(res) {
  if (!res || res.ok) return false;
  if (res.status === 404) return !res.message || /^not found$/i.test(res.message.trim());
  if (res.status === 405) return true;
  return res.status === 501 && /not implemented/i.test(res.message || '');
}

/**
 * Whether a failed write may still land on chain: the node took the request
 * but its answer never arrived, or it gave up waiting for the receipt. A
 * refused connection (the node was down) never delivered the request.
 */
function isUncertainWrite(res) {
  if (!res || res.ok || res.notSent || res.refused) return false;
  return res.status === 504 || res.timedOut === true || res.unreachable === true;
}

/**
 * Whether an upload failed because storer peers do not know its postage batch
 * yet: antd's `pushsync: postage batch 0x… rejected by N peer(s) as not found
 * on-chain`. For a batch bought moments ago this means the peers have not
 * synced its creation; the node keeps probing and the batch becomes usable
 * again once they have, so the upload is worth retrying shortly.
 */
function isBatchNotYetKnownError(message) {
  return (
    typeof message === 'string' && /rejected by \d+ peer\(s\) as not found on-chain/i.test(message)
  );
}

const BATCH_NOT_YET_KNOWN_MESSAGE =
  'Your storage is still reaching the Swarm network. Try again in a minute.';

/**
 * A sentence for the user from a failed response. `action` names what was
 * attempted ("Buying storage") for the errors whose own message is technical.
 * 400 and 409 bodies are written for users by the node and pass through.
 */
function describeAntError(res, action = 'The request') {
  if (!res) return `${action} failed.`;
  if (res.notSent) return 'The Swarm node is not running.';
  if (res.timedOut) return 'The Swarm node did not answer in time.';
  if (res.unreachable) return 'Cannot reach the Swarm node.';
  if (isStorageRouteMissing(res)) {
    return 'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant.';
  }
  switch (res.status) {
    case 400:
    case 409:
      return res.message || `${action} was refused by the Swarm node.`;
    case 501:
      return 'The Swarm node cannot send transactions: it has no Gnosis Chain connection or no wallet key.';
    case 503:
      return 'The Swarm node is still connecting to Gnosis Chain. This can take a few minutes after it starts.';
    case 404:
      return `${action} failed: ${res.message || 'not found'}.`;
    case 504:
      return 'Gnosis Chain did not confirm the transaction in time. It may still go through.';
    case 502:
      return `${action} failed on Gnosis Chain${res.message ? `: ${res.message}` : '.'}`;
    default:
      return `${action} failed (HTTP ${res.status})${res.message ? `: ${res.message}` : '.'}`;
  }
}

module.exports = {
  antRequest,
  currentNodeUrl,
  antGet,
  readBody,
  getHealth,
  getNode,
  getReadiness,
  getStamps,
  getChainBatch,
  getStamp,
  getAddresses,
  getWallet,
  getChequebookAddress,
  getChequebookBalance,
  getSettlements,
  getStorageQuote,
  buyStorage,
  extendStorage,
  getSettlementDeposit,
  topUpSettlementDeposit,
  refreshBatchRegistration,
  setSwapEnabled,
  getPins,
  getStampCoverage,
  createTag,
  getTag,
  reuploadPinned,
  isStorageRouteMissing,
  isUncertainWrite,
  isBatchNotYetKnownError,
  BATCH_NOT_YET_KNOWN_MESSAGE,
  describeAntError,
  READ_TIMEOUT_MS,
  QUOTE_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  untimedFetch,
};

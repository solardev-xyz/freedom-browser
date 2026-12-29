const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { Transaction } = require('ethers');

const CHAIN_ID = 100;
const READ_METHODS = new Set([
  'eth_call',
  'eth_getBalance',
  'eth_getLogs',
  'eth_getTransactionReceipt',
  'eth_getTransactionCount',
  'eth_blockNumber',
  'eth_getCode',
]);
const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 16 * 1024 * 1024;
const MAX_ACTIVE = 8;
// How long a close waits for the answers the router still owes once their
// requests are aborted (it honours the abort, so normally none): bounded, so
// a router that never answers can't hold a stop.
const CLOSE_DRAIN_MS = 5000;
// Requests past MAX_ACTIVE wait here, first come first served, rather than
// being refused at once (#1587). Ant reads one quote's chain values one after
// another, about seven reads per quote (ant v0.5.81 `quote_extend`), so the
// Make Bigger and Keep Longer lists' 13 parallel quotes need about 13 slots
// for a moment, plus Ant's own background reads. A refusal reaches Ant as
// "unknown RPC error" and fails the whole quote, with no retry. The queue is
// bounded in length and in time so a runaway client still meets a refusal
// instead of piling up: the wait is well inside Ant's 30 s per-read timeout
// (`RPC_REQUEST_TIMEOUT`), leaving the read itself the rest of it. The
// tighter budget is Freedom's own: `QUOTE_TIMEOUT_MS` (30 s, in
// ant-storage-api.js) covers a whole quote, all seven reads, and each of them
// can wait here. 13 quotes are about 91 reads through 8 slots, so at an
// assumed 2 s per read (not measured, as of Dec 2026) the last quotes finish
// near 23 s; slower reads under load push them past 30 s.
const MAX_QUEUED = 16;
const QUEUE_WAIT_MS = 10000;
// Every request holds its own connection (each answer closes it), so the
// connection cap leaves room for the active and queued ones plus a few to
// carry refusals. Past it Node drops the socket with no answer at all.
const MAX_CONNECTIONS = MAX_ACTIVE + MAX_QUEUED + 8;
// Refusals are logged at most once per window, with a count, so a runaway
// client cannot flood main.log (#511).
const REFUSAL_LOG_INTERVAL_MS = 10000;
const MAX_LOG_LINE = 64 * 1024;
const MAX_ERROR_MESSAGE = 500;
// The reply to a broadcast that may have been sent. Ant v0.5.81 takes this
// JSON-RPC error as `RpcError::Rpc` and skips its receipt polling (tx.rs), so
// its gateway answers the write with a 502 carrying this text; the publish
// setup service reads that as sent but unconfirmed, never as a definite
// failure. Nothing is sent again here.
const BROADCAST_UNCERTAIN = 'Broadcast outcome uncertain; reconcile the signed transaction';

// Ant v0.5.80 `is_range_limit_error` (crates/ant-chain/src/discover.rs): its
// eth_getLogs scan shrinks the window only when the error message contains one
// of these needles and none of the rate-limit ones below, and aborts
// owned-batch/chequebook recovery otherwise. The needles are unchanged since
// v0.5.45; the rate-limit exclusion is new in v0.5.80 (a narrower window does
// not help against a throttle).
const ANT_LOG_SCAN_RATE_LIMIT_NEEDLES = Object.freeze([
  'rate limit',
  'rate-limit',
  'ratelimit',
  'rate limited',
  'too many requests',
  'request rate',
  'requests per',
  'per second',
  'request limit',
]);
const ANT_LOG_SCAN_SHRINK_NEEDLES = Object.freeze([
  'block range',
  'range',
  'more than',
  'exceed',
  'too large',
  '10000',
  'limit',
  'logs matched',
  'response size',
  'up to a',
  'query timeout',
  'too many results',
]);

function antShrinksLogScanOn(message) {
  if (typeof message !== 'string') return false;
  const lower = message.toLowerCase();
  if (ANT_LOG_SCAN_RATE_LIMIT_NEEDLES.some((needle) => lower.includes(needle))) return false;
  return ANT_LOG_SCAN_SHRINK_NEEDLES.some((needle) => lower.includes(needle));
}

// The ranks of the core's Ant profile (`ant_scan`, freedom-core design 0005,
// Logs), which ranks a log scan's errors this way to keep the most useful;
// the bridge reads the rank of the one that reaches Ant (antErrorReply).
const RANK = Object.freeze({ ENDPOINT: 0, HINT: 1, TIMEOUT: 2, REQUEST: 3 });
const TIMEOUT_TEXT = /time(?:d)?[\s-]?out/i;
// Ant's needles are broad ("limit", "exceed", "more than", "10000"), so a
// matching reply is not evidence of a range limit by itself: throttles such
// as Infura's -32005 "project ID request rate exceeded", and EIP-1474's
// ambiguous -32005 "limit exceeded", match them too, yet another endpoint may
// answer. Only these
// wordings, which name the query's size (its block range, result count or
// response size), rank as REQUEST and end the request; any other coded reply
// falls through to later endpoints like any endpoint-dependent failure. A bare
// "range" is not enough: "block range extends beyond current head block"
// (reth) names the range but describes how far the endpoint has synced.
const RANGE_SIZE_TEXT =
  /(?:max(?:imum)?|allowed|permitted) (?:block )?range|exceeds? (?:the )?(?:block )?range|(?:block )?range (?:is |of )?(?:too\b|larger|greater|wider|bigger|longer|more than|limit|exceed|limited|capped|size|span)|(?:limited to|up to) (?:an? )?[\w,.]+ (?:blocks? )?range/i;
const REQUEST_LIMIT_TEXT =
  /too many (?:results|logs|blocks)|response size|logs? matched|(?:returned )?more than [\d,]+ (?:results|logs|blocks)|(?:max(?:imum)?|too many) (?:number of )?(?:results|logs|blocks)|result(?:s| set)? (?:size |limit|too large|exceed)/i;
// Wordings that describe the endpoint, not the query, checked first so a
// throttle naming a range ("rate limit: 10 block-range requests per second")
// still falls through.
const ENDPOINT_LIMIT_TEXT =
  /\brate\b|rate[\s-]?limit|too many requests|\b429\b|quota|credits?\b|daily request|capacity|requests? (?:per|limit)|throttl/i;
// An endpoint behind the chain head (reth's "block range extends beyond
// current head block", Erigon's "requested block range [...] is beyond latest
// executed block N (node is still syncing)"): a synced endpoint may answer, so
// it never ends the request. Unlike a throttle its wording is not stripped:
// if it is all that reaches Ant, Ant reacts as it would against that RPC.
const ENDPOINT_STATE_TEXT =
  /beyond (?:the )?(?:current |latest )?(?:executed )?(?:head|latest|chain)|(?:still |is )syncing|not (?:yet )?synced|head block|latest executed block/i;

// How useful a failed eth_getLogs attempt is to Ant, as the core's Ant
// profile ranks it (its keep-the-most-useful-error rule):
// - REQUEST: an endpoint answered with a JSON-RPC error naming the query's
//   size (-32005 "query exceeds max block range 50000", "query returned more
//   than 10000 results", "response size exceeded"). It depends on the query,
//   so it ends the request and reaches Ant with its code and text intact.
// - TIMEOUT: a client, source or upstream timeout. Ant halves on it too, but
//   another endpoint or a longer retry may still answer.
// - HINT: any other coded reply whose text matches Ant's needles and names
//   neither a throttle nor a lagging endpoint ("query exceeds limit of 10000
//   logs", EIP-1474 "limit exceeded", "eth_getLogs is limited to a 10,000
//   blocks range"). It may be a range cap worded outside the lists above, so
//   it is kept over any endpoint failure and reaches Ant with its text intact
//   unless something better turns up, but, since it may also be a throttle,
//   later endpoints are still asked.
// - ENDPOINT: everything else (method not found, internal error, rate limits
//   and other throttles, HTTP errors, transport failures, a source that is not
//   ready, an endpoint behind the chain head). The core keeps going and
//   never lets it displace a better error. When a throttle is what finally
//   reaches Ant, the bridge strips Ant's needles from it (antErrorReply) so
//   Ant does not halve on it.
function rankLogScanError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (
    error?.failureKind === 'timeout' ||
    error?.name === 'AbortError' ||
    TIMEOUT_TEXT.test(message)
  ) {
    return RANK.TIMEOUT;
  }
  if (
    !Number.isSafeInteger(error?.code) ||
    ENDPOINT_LIMIT_TEXT.test(message) ||
    ENDPOINT_STATE_TEXT.test(message)
  ) {
    return RANK.ENDPOINT;
  }
  if (!antShrinksLogScanOn(message)) return RANK.ENDPOINT;
  return RANGE_SIZE_TEXT.test(message) || REQUEST_LIMIT_TEXT.test(message)
    ? RANK.REQUEST
    : RANK.HINT;
}

// Forward the upstream wording (Ant keys retry decisions on it, e.g. "query
// exceeds max block range 50000") without URLs, which may carry RPC API keys,
// control characters or unbounded length.
function sanitizeErrorMessage(message) {
  if (typeof message !== 'string') return '';
  return message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s;,)]+/gi, '[url]')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_MESSAGE);
}

// Ant's eth_getLogs (window-halving) scans go as the core's `ant_scan`
// profile (freedom-core design 0005, Logs). They follow the Gnosis read
// order like every other read, without Myotis and Colibri: Myotis serves no
// logs, and Colibri proves only the logs it returns, not that none are
// missing, and answers a range its RPC refuses ("Block range 32059916
// exceeds the maximum of 10000 blocks") with only the most recent blocks'
// logs, so Ant would read a whole-history scan as empty (#496).
//
// The RPC quorum verifies every span it can (each endpoint within its
// learned cap). A span m endpoints have answered stays the quorum's even
// when it fails (members disagreeing, down or hanging): Ant is refused and
// retries, as without Direct. A span no quorum is known to serve, a wallet's
// first scan or a catch-up after more than about 14 hours offline, goes to
// Direct (#596): one endpoint, in practice rpc.gnosischain.com, the only
// keyless Gnosis RPC that serves the full history in one query, so Ant reads
// it in seconds rather than window by window for most of an hour. That answer
// is unverified: a log the endpoint leaves out is the one failure Ant cannot
// detect (it re-reads every batch and chequebook it finds through verified
// reads, so an added one is caught). A read order without Direct keeps these
// scans verified, window by window.
const LOG_SCAN_PROFILE = 'ant_scan';

// Whether a failed log scan failed because the configuration leaves it no
// source at all (neither "quorum" nor "direct" in the read order, or a quorum
// short of distinct providers with no Direct after it), rather than because
// endpoints are down for now. Only the opening words of the core's texts are
// matched.
function logScanQuorumMissing(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return (
    /No chain source left for eth_getLogs/.test(message) ||
    (/RPC quorum needs \d+ endpoints/.test(message) && !/\bdirect: /.test(message))
  );
}

// The JSON-RPC error Ant receives for a failed routed request. This is the
// daemon's URL transport, not the FFI callback: real -32000 codes are
// preserved and no second fallback/rebroadcast occurs here.
function antErrorReply(method, error) {
  const code = Number.isSafeInteger(error?.code) ? error.code : -32002;
  const data =
    typeof error?.data === 'string' &&
    /^0x[0-9a-f]*$/i.test(error.data) &&
    error.data.length <= MAX_BODY
      ? error.data
      : undefined;
  let detail = sanitizeErrorMessage(error?.message);
  // A timeout Ant cannot recognise (a source deadline worded without "query
  // timeout") still has to make it halve its window rather than give up.
  if (
    method === 'eth_getLogs' &&
    rankLogScanError(error) === RANK.TIMEOUT &&
    !antShrinksLogScanOn(detail)
  ) {
    detail = `query timeout (${detail})`;
    // Since v0.5.80 a rate-limit wording anywhere in it stops Ant halving.
    if (!antShrinksLogScanOn(detail)) detail = 'query timeout';
  } else if (
    method === 'eth_getLogs' &&
    rankLogScanError(error) === RANK.ENDPOINT &&
    (!Number.isSafeInteger(error?.code) || ENDPOINT_LIMIT_TEXT.test(detail)) &&
    antShrinksLogScanOn(detail)
  ) {
    // A throttle (e.g. every RPC answered -32005 "rate limit exceeded") must
    // not read as a range limit to Ant, or it halves its window and repeats
    // the scan against the throttle. The code survives; the wording is
    // replaced with one that matches none of Ant's needles. Only a positively
    // identified throttle, or a failure no RPC answered (a source or transport
    // error has no JSON-RPC code), is rewritten: an unrecognised coded reply
    // ("query exceeds limit of 10000 logs", EIP-1474 "limit exceeded") may be
    // a real range cap, and Ant must still halve on it as it would against
    // the RPC directly.
    detail = 'endpoint unavailable';
  }
  const message =
    code === 3 ? 'Execution reverted' : `Chain request failed${detail ? `: ${detail}` : ''}`;
  return { code, message, data };
}

// How long a transaction's receipt lookups may fail and still reach Ant as
// "not mined yet". Ant v0.5.80's `wait_for_receipt` polls for 60 s with a
// backoff capped at 8 s (plus up to 10 s for a poll still open at its
// deadline), so past 40 s at least one more poll lands before its
// deadline and gets the real chain error, instead of Ant reporting a mined
// transaction as "never mined" after a lasting read outage. Measured from the
// first lookup of the hash, which is when Ant's own deadline starts.
const RECEIPT_GRACE_MS = 40000;
// A lookup this long after the previous answer for the same hash belongs to a
// new wait (well past Ant's 8 s backoff cap), and gets a new grace window.
const RECEIPT_WAIT_GAP_MS = 20000;
const RECEIPT_TRACK_MAX = 64;

// A receipt lookup failure that no later poll can clear: the request or the
// configuration is wrong, not the chain behind. Ant gets it at once.
function receiptFailureIsPermanent(error) {
  if (error?.code === -32602 || error?.code === -32601) return true;
  const message = typeof error?.message === 'string' ? error.message : '';
  return /^(No chain source left for |Unsupported (read method|chain ID):)/.test(message);
}

// Private daemon transport, not a renderer/dApp RPC endpoint. The URL capability
// is generated per start, passed only to our child, and never persisted.
async function startAntChainBridge({
  allowBroadcast = false,
  // Whether a signed transaction may go out (node-spend-policy.js `screen`):
  // `{ ok: true }`, or `{ ok: false, message }` and nothing is sent. With
  // broadcasts allowed and no screen, none goes out.
  screenBroadcast = null,
  router = require('../networks/chain-data'),
  log = require('../logger'),
  timeoutMs = 120000,
  receiptGraceMs = RECEIPT_GRACE_MS,
  queueWaitMs = QUEUE_WAIT_MS,
  now = Date.now,
  closeDrainMs = CLOSE_DRAIN_MS,
} = {}) {
  const token = randomBytes(32).toString('hex');
  const route = `/ant-chain/${token}`;
  const active = new Set();
  // Requests waiting for a slot, oldest first: { controller, admit }.
  const queue = [];
  // Refusals not yet logged, counted per reason so a window that mixes them
  // says how many failed for each; the first of a burst is logged at once,
  // the rest as one line with their counts when the window ends.
  let refusals = { count: 0, reasons: new Map(), loggedAt: -Infinity };
  let refusalTimer = null;
  function logRefusals() {
    refusalTimer = null;
    if (refusals.count === 0) return;
    const reasons =
      refusals.reasons.size === 1
        ? [...refusals.reasons.keys()][0]
        : [...refusals.reasons].map(([reason, n]) => `${n} ${reason}`).join(', ');
    log.warn(
      `[Ant chain] Refused ${refusals.count} request${refusals.count === 1 ? '' : 's'}: ` +
        `${reasons} (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`
    );
    refusals = { count: 0, reasons: new Map(), loggedAt: now() };
  }
  function noteRefusal(reason) {
    refusals.count += 1;
    refusals.reasons.set(reason, (refusals.reasons.get(reason) || 0) + 1);
    if (refusalTimer) return;
    const wait = refusals.loggedAt + REFUSAL_LOG_INTERVAL_MS - now();
    if (wait <= 0) {
      logRefusals();
      return;
    }
    refusalTimer = setTimeout(logRefusals, wait);
    refusalTimer.unref?.();
  }
  // Resolves true once the request holds one of the MAX_ACTIVE slots, false
  // when it must be refused (queue full, waited too long) or is gone
  // (client closed, bridge closing). A slot only frees once its work has
  // settled (the `finally` below), and is handed straight to the oldest
  // waiter, so a new arrival can never overtake the queue.
  function acquireSlot(controller) {
    if (active.size < MAX_ACTIVE && queue.length === 0) {
      active.add(controller);
      return Promise.resolve(true);
    }
    if (queue.length >= MAX_QUEUED) {
      noteRefusal('queue full');
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const entry = { controller, admit };
      const leave = (admitted) => {
        clearTimeout(waitTimer);
        controller.signal.removeEventListener('abort', onAbort);
        const at = queue.indexOf(entry);
        if (at >= 0) queue.splice(at, 1);
        resolve(admitted);
      };
      function admit() {
        active.add(controller);
        leave(true);
      }
      const onAbort = () => leave(false);
      const waitTimer = setTimeout(() => {
        noteRefusal(`waited ${queueWaitMs} ms for a slot`);
        leave(false);
      }, queueWaitMs);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
    });
  }
  function releaseSlot(controller) {
    if (!active.delete(controller)) return;
    if (!closed && queue.length > 0 && active.size < MAX_ACTIVE) queue[0].admit();
    // A close waits for the answers the router still owes (`close` below).
    if (closed && active.size === 0) drained?.();
  }
  let closed = false;
  let closePromise;
  // Resolves the close's wait once no request is left in flight.
  let drained = null;
  let warnedNoLogQuorum = false;
  let authority;
  // Transaction hash -> { first, last, inFlight }: when the current wait for
  // its receipt began, when Ant last asked or was last answered, and how many
  // of its lookups are still running. A wait with a lookup in flight is never
  // pruned: `last` only moves when that lookup answers, so a slow one would
  // otherwise look idle to a concurrent lookup of another hash and lose its
  // window, giving the next poll a fresh one past Ant's own deadline.
  const receiptWaits = new Map();
  function receiptAskedAt(hash) {
    const at = now();
    for (const [key, wait] of receiptWaits) {
      if (wait.inFlight === 0 && at - wait.last > RECEIPT_WAIT_GAP_MS) receiptWaits.delete(key);
    }
    let wait = receiptWaits.get(hash);
    if (!wait) {
      if (receiptWaits.size >= RECEIPT_TRACK_MAX) {
        let evict = null;
        for (const [key, tracked] of receiptWaits) {
          if (tracked.inFlight === 0) {
            evict = key;
            break;
          }
        }
        receiptWaits.delete(evict ?? receiptWaits.keys().next().value);
      }
      wait = { first: at, last: at, inFlight: 0 };
      receiptWaits.set(hash, wait);
    }
    wait.last = at;
    wait.inFlight += 1;
    return wait;
  }
  // Every answer closes its connection, so Ant never reuses one. Ant's HTTP
  // client keeps idle connections for 90 s and sends on them again; a request
  // it sends just as the server drops the idle connection is reset, and Ant
  // fails the whole funding step it was waiting on, after the step's
  // transaction was sent (#992). Its receipt poll after a 2 s sleep met the
  // 1 s keep-alive timeout plus Node's 1 s buffer on about one poll in six.
  // A new loopback connection per request costs next to nothing.
  function send(res, status, body) {
    sendText(res, status, JSON.stringify(body));
  }
  function sendText(res, status, text) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(text);
  }
  const server = http.createServer(async (req, res) => {
    // Host check prevents DNS rebinding; Origin/Sec-Fetch rejection and the
    // unguessable path prevent websites from using local node authority.
    if (
      closed ||
      req.headers.host !== authority ||
      req.url !== route ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined
    ) {
      send(res, 403, { error: 'Forbidden' });
      return;
    }
    if (
      req.method !== 'POST' ||
      !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')
    ) {
      send(res, 415, { error: 'JSON POST required' });
      return;
    }
    const controller = new AbortController();
    // Before waiting, so a client that gives up while queued leaves the queue.
    res.on('close', () => controller.abort());
    if (!(await acquireSlot(controller))) {
      if (!controller.signal.aborted) send(res, 503, { error: 'Chain bridge busy' });
      return;
    }
    if (closed || controller.signal.aborted) {
      releaseSlot(controller);
      return;
    }
    let id = null;
    let receiptHash = null;
    // The spend policy's admission of a broadcast, given back if it fails.
    let admitted = null;
    let receiptWait = null;
    let method;
    const fail = (code, message, data) =>
      send(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data === undefined ? {} : { data }) },
      });
    // A broadcast handed to the router whose outcome hasn't come back yet:
    // cut short (the bridge's own timeout, or its close), it may have gone
    // out, so its admission is marked uncertain, never left as if sent.
    let broadcasting = false;
    // Once: the timer, the abort it causes and a late answer each report it.
    let markedUncertain = false;
    const markUncertain = () => {
      if (markedUncertain) return;
      markedUncertain = true;
      try {
        admitted?.markUncertain?.();
      } catch {
        // Unmarked, it's still counted; only its confirmation is affected.
      }
    };
    const timer = setTimeout(() => {
      if (broadcasting) markUncertain();
      controller.abort();
      fail(
        -32002,
        method === 'eth_sendRawTransaction'
          ? BROADCAST_UNCERTAIN
          : 'Chain request failed: query timeout'
      );
      req.destroy();
    }, timeoutMs);
    controller.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        if (broadcasting) markUncertain();
      },
      { once: true }
    );
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_BODY) {
          fail(-32600, 'Request too large');
          return;
        }
        chunks.push(chunk);
      }
      let request;
      try {
        request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        fail(-32700, 'Invalid JSON');
        return;
      }
      if (
        !request ||
        Array.isArray(request) ||
        request.jsonrpc !== '2.0' ||
        !(
          (typeof request.id === 'string' && request.id.length <= 128) ||
          Number.isSafeInteger(request.id)
        ) ||
        !Array.isArray(request.params)
      ) {
        fail(-32600, 'Single JSON-RPC request with id and params required');
        return;
      }
      id = request.id;
      method = request.method;
      // The bridge serves one chain, so it answers the chain id itself. Ant
      // v0.5.58+ keys its saved wallet scan by it and asks first; a refusal
      // fails the scan before any log is read.
      if (method === 'eth_chainId') {
        send(res, 200, { jsonrpc: '2.0', id, result: `0x${CHAIN_ID.toString(16)}` });
        return;
      }
      if (!READ_METHODS.has(method) && !(allowBroadcast && method === 'eth_sendRawTransaction')) {
        fail(-32601, 'Method not available to Ant');
        return;
      }
      if (method === 'eth_sendRawTransaction') {
        let transaction;
        try {
          if (request.params.length !== 1 || typeof request.params[0] !== 'string')
            throw new Error();
          transaction = Transaction.from(request.params[0]);
          if (!transaction.isSigned() || transaction.chainId !== BigInt(CHAIN_ID))
            throw new Error();
        } catch {
          fail(-32602, 'Expected a signed Gnosis transaction');
          return;
        }
        // Only what the user approved spends the node wallet: refused here,
        // it is never sent, and Ant reports the refusal as an RPC error.
        // Admitted, it counts at once; a broadcast refused, or one that sent
        // nothing, gives it back (`verdict.release`).
        let verdict;
        try {
          verdict = screenBroadcast ? await screenBroadcast(transaction) : null;
        } catch {
          verdict = null;
        }
        if (verdict?.ok !== true) {
          const reason = typeof verdict?.message === 'string' ? verdict.message : 'Not approved';
          log.warn(`[Ant chain] eth_sendRawTransaction refused: ${reason}`);
          fail(-32003, `Freedom refused the transaction: ${reason}`);
          return;
        }
        admitted = verdict;
      }
      if (method === 'eth_getTransactionReceipt' && typeof request.params[0] === 'string') {
        receiptHash = request.params[0].toLowerCase();
        receiptWait = receiptAskedAt(receiptHash);
      }
      let answer;
      if (method === 'eth_sendRawTransaction') {
        try {
          controller.signal.throwIfAborted();
          broadcasting = true;
          answer = await router.broadcastRawTransaction(CHAIN_ID, request.params[0], {
            signal: controller.signal,
          });
          broadcasting = false;
          // Its outcome is in: uncertain is marked before anything else can
          // cut the request short; a definite send is told as such.
          if (answer?.outcome === 'uncertain') markUncertain();
          else if (answer?.result !== undefined && answer?.result !== null) admitted?.markSent?.();
        } catch (err) {
          broadcasting = false;
          // Refused by the chain, or never sent: nothing of it went out.
          try {
            admitted?.release?.();
          } catch {
            // The record keeps it: counting too much never spends more.
          }
          throw err;
        }
      }
      controller.signal.throwIfAborted();
      if (method !== 'eth_sendRawTransaction') answer = await router.request(CHAIN_ID, method, request.params, {
              signal: controller.signal,
              // Ant's polling must not queue ahead of wallet/app reads.
              background: true,
              ...(method === 'eth_getLogs' ? { profile: LOG_SCAN_PROFILE } : {}),
            });
      controller.signal.throwIfAborted();
      // Sent, but unconfirmed (a lost reply, an ambiguous node error): its
      // admission stays counted and is marked uncertain; Ant reports the
      // write as failed with this reply's text, which the setup service
      // takes as uncertain. A refusal or a broadcast that sent nothing throws below.
      if (method === 'eth_sendRawTransaction' && answer.outcome === 'uncertain') {
        fail(-32002, BROADCAST_UNCERTAIN);
        log.warn('[Ant chain] eth_sendRawTransaction outcome uncertain');
        return;
      }
      if (answer.result === undefined) throw new Error('Missing chain result');
      if (receiptHash && answer.result !== null && receiptWaits.get(receiptHash) === receiptWait)
        receiptWaits.delete(receiptHash);

      const body = JSON.stringify({ jsonrpc: '2.0', id, result: answer.result });
      if (Buffer.byteLength(body) > MAX_RESPONSE) {
        fail(-32002, 'Chain response exceeds bridge limit');
        return;
      }
      // No addresses, calldata, signed transactions, URLs or upstream messages.
      const source = ['myotis', 'colibri', 'quorum', 'direct'].includes(answer.source)
        ? answer.source
        : 'unknown';
      // One line per Ant chain read (hundreds during a startup scan): verbose
      // keeps it out of main.log (#511). Failures below stay at warn.
      log.verbose(`[Ant chain] ${method} via ${source}`);
      sendText(res, 200, body);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        receiptHash &&
        now() - receiptWait.first < receiptGraceMs &&
        !receiptFailureIsPermanent(error)
      ) {
        // Ant v0.5.80 `wait_for_receipt` (crates/ant-chain/src/tx.rs) polls on
        // through transport errors (freedom-hq/ant#342) but still gives up on
        // the first JSON-RPC error, even a passing one, and reports a
        // transaction it already sent as failed (#614: Colibri cannot prove a
        // receipt until the block after it exists). Null is "no receipt yet":
        // Ant polls again with its own backoff, and its one-shot receipt reads
        // treat null and an error alike. Only for RECEIPT_GRACE_MS from the
        // first lookup: after that the real error goes through (below), so a
        // lasting outage reaches the user as the chain error rather than as
        // Ant's "transaction never mined" for a transaction that was mined.
        // A failure no later poll can clear (receiptFailureIsPermanent) also
        // goes through at once.
        const { code } = antErrorReply(method, error);
        send(res, 200, { jsonrpc: '2.0', id, result: null });
        log.warn(
          `[Ant chain] eth_getTransactionReceipt failed (${code}), answered as not yet mined`
        );
      } else if (!controller.signal.aborted) {
        // Ant's wait gives up on this error, so the next lookup of the hash
        // starts a new wait with its own grace window.
        if (receiptHash && receiptWaits.get(receiptHash) === receiptWait)
          receiptWaits.delete(receiptHash);
        const { code, message, data } = antErrorReply(method, error);
        fail(code, message, data);
        if (method === 'eth_getLogs' && rankLogScanError(error) === RANK.REQUEST) {
          // A window wider than an endpoint (or, once its cap is learned,
          // the router) serves. Ant halves it and doubles the next one after
          // an answer, so a scan meets one of these per window: verbose, like
          // the reads they pace (#511, #596). A scan that fails anyway is
          // still logged by Ant itself ("rediscovery scan failed").
          log.verbose(`[Ant chain] eth_getLogs window too wide (${code}), Ant narrows it`);
        } else {
          log.warn(
            `[Ant chain] ${
              READ_METHODS.has(method) || method === 'eth_sendRawTransaction' ? method : 'request'
            } failed (${code})`
          );
        }
        if (method === 'eth_getLogs' && !warnedNoLogQuorum && logScanQuorumMissing(error)) {
          // Ant only sees an error it does not halve on, ends the scan and
          // retries later, forever: say once why its batches and chequebook
          // are not being found.
          warnedNoLogQuorum = true;
          log.warn(
            '[Ant chain] eth_getLogs has no source for Gnosis: keep "direct", or "quorum" with ' +
              'RPC endpoints at at least the quorum size (m) of distinct providers (URLs at one ' +
              'provider count once), in the read order, or Ant cannot find its postage batches ' +
              'or chequebook'
          );
        }
      }
    } finally {
      clearTimeout(timer);
      releaseSlot(controller);
      // The gap to Ant's next poll counts from this answer, not from the ask:
      // a slow lookup must not make the next poll look like a new wait.
      if (receiptWait) {
        receiptWait.inFlight -= 1;
        receiptWait.last = now();
      }
    }
  });
  server.requestTimeout = timeoutMs;
  server.headersTimeout = Math.min(10000, timeoutMs);
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      authority = `127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  server.on('error', () => log.warn('[Ant chain] Local transport error'));
  // A connection past MAX_CONNECTIONS is closed unanswered; say so, throttled.
  server.on('drop', () => noteRefusal('too many connections'));
  return {
    url: `http://${authority}${route}`,
    // Buffer child output by line before redacting, so chunk boundaries cannot
    // split a capability across log calls. An oversized line is redacted, then
    // cut to its first MAX_LOG_LINE characters with a truncation marker, so a
    // long single-line panic still reaches the log.
    pipeLog(stream, write) {
      const redact = (text) => text.split(token).join('[redacted]');
      let line = '';
      let head = null;
      let droppedChars = 0;
      const flush = () => {
        if (head !== null) write(`${head}… [truncated ${droppedChars + line.length} chars]`);
        else write(redact(line));
        line = '';
        head = null;
        droppedChars = 0;
      };
      stream.on('data', (chunk) => {
        for (const part of String(chunk).split(/(\n)/)) {
          if (part === '\n') {
            flush();
            continue;
          }
          line += part;
          if (head === null && line.length >= MAX_LOG_LINE + token.length) {
            // Cut at MAX_LOG_LINE, extended to the end of a capability that
            // straddles the cut, so no partial capability survives redaction.
            const straddling = line.indexOf(token, MAX_LOG_LINE - token.length + 1);
            const cut =
              straddling >= 0 && straddling < MAX_LOG_LINE
                ? straddling + token.length
                : MAX_LOG_LINE;
            head = redact(line.slice(0, cut));
            line = line.slice(cut);
          }
          if (head !== null) {
            droppedChars += line.length;
            line = '';
          }
        }
      });
      stream.on('end', () => {
        if (line || head !== null) flush();
      });
    },
    close() {
      if (!closePromise) {
        closed = true;
        for (const controller of active) controller.abort();
        // Waiters leave the queue on abort; copy, since that empties it.
        for (const { controller } of [...queue]) controller.abort();
        if (refusalTimer) {
          clearTimeout(refusalTimer);
          logRefusals();
        }
        // What the router still owes a request it had (a broadcast refused
        // or never sent hands its payment back to the spend policy) comes
        // in before the close resolves, so a save after it (the quit's
        // last, quit-wind-down.js) sees each one.
        const settled = new Promise((resolve) => {
          if (active.size === 0) {
            resolve();
            return;
          }
          drained = resolve;
          setTimeout(resolve, closeDrainMs).unref?.();
        });
        const stopped = new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        });
        closePromise = Promise.all([stopped, settled]).then(() => undefined);
      }
      return closePromise;
    },
  };
}

module.exports = {
  startAntChainBridge,
  MAX_ACTIVE,
  MAX_QUEUED,
  MAX_CONNECTIONS,
  antShrinksLogScanOn,
  rankLogScanError,
  antErrorReply,
  LOG_SCAN_PROFILE,
  LOG_SCAN_ERROR_RANK: RANK,
  ANT_LOG_SCAN_SHRINK_NEEDLES,
};

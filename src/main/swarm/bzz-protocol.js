/**
 * bzz:// protocol handler
 *
 * Registers a main-process handler for the `bzz:` scheme (standard, secure,
 * streaming, CORS-enabled; see `registerSchemesAsPrivileged` in index.js).
 * Every `bzz://<hash>/<path>` request — top-level navigation, sub-resource,
 * `fetch`, media `Range`, CSS `url(...)`, service worker — flows through
 * this handler instead of Chromium going directly to the Ant gateway.
 *
 * The core plans each request (freedom-core design 0006, `dweb.open`): it
 * parses the URL, resolves a name host, applies the header allowlist (O-2,
 * #429) and Swarm's retrieval hints, refuses other methods (405) and encoded
 * separators (400), and fixes the retry schedule (~50 s of back-off on 500,
 * 502, 503 and 504; 404 is final, so SPAs that feature-detect missing
 * endpoints render fast) and the 30 s per-attempt deadline. Main checks the
 * plan and executes it (`dweb/dweb-handler.js`): this file is the Ant
 * transport the plan's `ant` node maps to.
 *
 * Why this lives here and not as a `webRequest` redirect: cold Ant nodes
 * produce transient 5xx responses on first contact with a chunk even when the
 * content is healthy, and the webRequest session API has no primitive for
 * "retry this request". Moving the transport here lets us retry transient
 * failures transparently, stream the response back, and preserve Range
 * semantics without injecting any script into the page.
 *
 * Single-range reads are a kept contract (#169): `Range: bytes=a-b`,
 * `bytes=a-` and `bytes=-n` reach the node verbatim, and its 206
 * (`Content-Range: bytes a-b/<total>`, exact `Content-Length`, the slice)
 * reaches the page unmodified, cold or cached; a range running past the end
 * comes back clamped, one starting at or past it as 416 with an
 * unsatisfied-range `Content-Range` (`bytes` star slash total), never
 * retried. A 200 HEAD always carries `Accept-Ranges: bytes` (see
 * `withHeadAcceptRanges`). Multi-range is passed through as the node answers
 * it and is not part of the contract. See docs/protocols/swarm.md, "Byte
 * ranges on `bzz://`".
 */

const log = require('../logger');
const { MODE, getAntApiUrl, getService } = require('../service-registry');
const { handleDwebRequest } = require('../dweb/dweb-handler');
const { dwebVerifier } = require('../core/dweb-verify');
const { loadsOnlyVerifiedContent } = require('../dweb/strict-mode');
const { getActiveProfile } = require('../profile-resolver');
const { isLoopbackGatewayUrl, netGatewayFetch } = require('../ipfs/gateway-transport');
const { announceMainProcessAntDial } = require('./ant-api-main-dials');
const { leaseWriteSession, AntNotDialled } = require('./ant-write-sessions');
const { uploadOnLoopback } = require('./loopback-upload');
const { unlessAborted } = require('../lib/unless-aborted');
const { isPrivateLogContext, runWithPrivateLogContext } = require('../private/private-log-context');
const { serveLabelled } = require('../dweb/content-trust');

// Chromium's network errors, read as the codes undici gives the same
// failures, so a remote Ant that refuses a connection is still "bee gateway
// unreachable" (503) once it is dialled on the session's stack.
const CHROMIUM_ERROR_CODES = new Map([
  ['net::ERR_CONNECTION_REFUSED', 'ECONNREFUSED'],
  ['net::ERR_CONNECTION_RESET', 'ECONNRESET'],
  ['net::ERR_NAME_NOT_RESOLVED', 'ENOTFOUND'],
]);

function withChromiumCode(err) {
  const code = CHROMIUM_ERROR_CODES.get(String(err?.message || '').trim());
  if (code && err && typeof err === 'object' && !err.code) err.code = code;
  return err;
}

// Remote Ant dials abandoned while their transport hadn't returned (a session
// proxy lookup that ignores the abort): past this many, new ones fail at
// once, as naming's abandoned hops do.
const MAX_ABANDONED_DIALS = 64;
let abandonedDials = 0;

/**
 * Dials the Ant once.
 *
 * - A loopback Ant, bundled or external, with Node's `fetch` (undici): it
 *   needs no proxy, and the dial stays outside the session's `webRequest`. A
 *   stream body goes on Node's `http` client instead (`loopback-upload.js`):
 *   chunked, pulled as the socket takes it, no second copy of it held, and
 *   a node's 3xx answered as itself, never followed.
 * - A non-loopback Ant (deviation `transport`, #360) with `net.request`
 *   (`ipfs/gateway-transport.js`): manual redirects, the onion refusal
 *   before dialling when the session would resolve the host DIRECT,
 *   credentials omitted and no HTTP cache, and a stream body written as it
 *   is pulled.
 *   - A read (GET or HEAD) goes on the request's session. That dial passes
 *     the session's `webRequest` with no frame, where `ant-api-guard.js`
 *     cancels anything on the node's origin, so this exact URL and the one
 *     method the dial sends are announced to the guard
 *     (`ant-api-main-dials.js`) and released once the dial settles.
 *     Chromium may send a read again when a reused connection closes before
 *     its headers, which is idempotent.
 *   - A write (POST, or ant-storage-api's PUT) goes on a write session of
 *     its own, on the request session's proxy, with no connection open
 *     before it, whose own guard admits that write and nothing else
 *     (`ant-write-sessions.js`, which refuses any other method undialled):
 *     Chromium sends it once, whole or streamed, and it fails when the node
 *     hangs up (freedom-core design 0015, point 6; #1344). It holds that
 *     session until its reply is over.
 *
 * The remote dial is waited on only while the attempt lives: its header
 * deadline, the page's abort or the session's close ends the wait at once,
 * even while the session's proxy lookup ignores it. That work is abandoned:
 * the transport refuses to dial an aborted request once the lookup returns,
 * anything it still brings is discarded, and it is counted until it settles.
 * A write that ends so before its request exists was never sent, and never
 * will be: it fails with an `AntNotDialled`, its cause the abort, so a caller
 * can tell. Its request exists from the moment the transport makes it
 * (`netGatewayFetch`'s `onRequest`), the one point a byte of it can leave;
 * every wait before (for a write session, the session's preparation, the
 * onion gate's lookup) is undialled.
 */
async function dialAnt(url, init, { session, fetchImpl }) {
  if (isLoopbackGatewayUrl(url) && isStreamBody(init.body)) return uploadOnLoopback(url, init);
  // `[name, value]` pairs (swarm-shell.js's, in the row's order) as the
  // Headers the other transports take, which undici sends in that order.
  if (Array.isArray(init.headers)) init = { ...init, headers: new Headers(init.headers) };
  if (init.beforeDial) {
    // Only a remote write session waits before it dials; elsewhere the
    // request goes at once, and nothing cuts it off once made.
    if (init.beforeDial.aborted && (isLoopbackGatewayUrl(url) || init.method === 'GET' || init.method === 'HEAD')) {
      throw new AntNotDialled('stopped before it was dialled: not dialled');
    }
    if (isLoopbackGatewayUrl(url) || init.method === 'GET' || init.method === 'HEAD') {
      const { beforeDial: _beforeDial, ...rest } = init;
      init = rest;
    }
  }
  if (isLoopbackGatewayUrl(url)) return fetchImpl(url, init);
  if (abandonedDials >= MAX_ABANDONED_DIALS) {
    const err = new AntNotDialled('too many abandoned Ant dials');
    if (isStreamBody(init.body)) init.body.cancel(err).catch(() => {});
    throw err;
  }
  const write = init.method !== 'GET' && init.method !== 'HEAD';
  const release = write ? () => {} : announceMainProcessAntDial(url, init.method);
  // A write's stage: `dialled` once the transport makes its request.
  const stage = { dialled: false };
  const dialling = Promise.resolve().then(() =>
    write
      ? dialWrite(url, init, session, stage)
      : netGatewayFetch(url, init, session ? { session } : {})
  );
  try {
    return await unlessAborted(dialling, init.signal);
  } catch (err) {
    if (init.signal.aborted) {
      abandonedDials += 1;
      dialling
        .then(
          (late) => late?.body?.cancel().catch(() => {}),
          () => {}
        )
        .finally(() => {
          abandonedDials -= 1;
        });
      // No request yet, and none to come: the transport makes none for an
      // aborted signal.
      if (write && !stage.dialled && !(err instanceof AntNotDialled)) {
        throw new AntNotDialled('a write ended before it was dialled: not dialled', {
          cause: err,
        });
      }
    }
    throw withChromiumCode(err);
  } finally {
    release();
  }
}

/**
 * A write to a remote Ant, on a write session leased for it
 * (`ant-write-sessions.js`) and handed back once its reply is over: its
 * body's end, failure or cancel, or the dial's failure. A stream body is
 * cancelled when no session could be prepared, since nothing will pull it.
 * `stage.dialled` is set as the transport makes its request.
 */
async function dialWrite(url, rawInit, source, stage) {
  const { beforeDial = null, ...init } = rawInit;
  let lease;
  try {
    lease = await leaseWriteSession(source, url, init.method, beforeDial ? AbortSignal.any([init.signal, beforeDial]) : init.signal);
  } catch (err) {
    // Stopped by its caller while it waited for a session: no request was
    // made, and none will be.
    const stopped = beforeDial?.aborted && !(err instanceof AntNotDialled)
      ? new AntNotDialled('stopped while it waited for a write session: not dialled', { cause: err })
      : err;
    if (isStreamBody(init.body)) init.body.cancel(stopped).catch(() => {});
    throw stopped;
  }
  // Ended while its session was prepared: given back, and never dialled.
  if (init.signal.aborted || beforeDial?.aborted) {
    lease.release();
    const err = new AntNotDialled('a write ended before it was dialled: not dialled', {
      cause: init.signal.reason,
    });
    if (isStreamBody(init.body)) init.body.cancel(err).catch(() => {});
    throw err;
  }
  try {
    const response = await netGatewayFetch(url, init, {
      session: lease.session,
      onRequest: () => {
        stage.dialled = true;
      },
    });
    return endingWith(response, lease.release);
  } catch (err) {
    lease.release();
    throw err;
  }
}

// A web `ReadableStream` request body (an upload streamed from the core).
function isStreamBody(body) {
  return typeof body?.getReader === 'function';
}

/**
 * The request body `request()` takes: none, bytes, or a `ReadableStream` of
 * bytes, and none on a GET or HEAD. Refused before any dial or announcement.
 */
function checkBody(method, body) {
  if (body == null) return;
  if (method === 'GET' || method === 'HEAD') {
    throw new TypeError(`a ${method} request cannot carry a body`);
  }
  if (!(body instanceof Uint8Array) && !isStreamBody(body)) {
    throw new TypeError('an Ant request body is bytes or a stream');
  }
}

/**
 * `response` with a body that runs `end` once it is over: its end, its
 * failure (at once, read or not) or its cancel. A reply without a body runs
 * it at once.
 */
function endingWith(response, end) {
  if (!response.body) {
    end();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream(
    {
      start(controller) {
        reader.closed.then(
          () => {},
          (err) => {
            end(err);
            try {
              controller.error(err);
            } catch {
              // Already closed or failed.
            }
          }
        );
      },
      async pull(controller) {
        let next;
        try {
          next = await reader.read();
        } catch (err) {
          end(err);
          controller.error(err);
          return;
        }
        if (next.done) {
          end();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      },
      cancel(reason) {
        end(reason);
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * One attempt of the plan's fetch, with its own AbortController: linked to
 * the page's signal, so a cancellation still aborts the dial, and with the
 * plan's per-attempt deadline, so an Ant that accepts the connection and then
 * stalls (crash mid-response, paused worker) can't hang the retry loop.
 * Once the headers are in, the page's signal is unhooked: after that, a
 * cancel of the body is what stops the transfer. A `headersTimeoutMs` of
 * null, or none, sets no deadline (main's Swarm calls: `ant-api-call.js`).
 */
async function fetchOnce(
  url,
  { method = 'GET', headers, body = null, signal, headersTimeoutMs = null, beforeDial = null },
  transport
) {
  checkBody(method, body);
  const attemptCtl = new AbortController();
  const relayAbort = () => attemptCtl.abort();
  if (signal) {
    if (signal.aborted) attemptCtl.abort();
    else signal.addEventListener('abort', relayAbort, { once: true });
  }
  let timedOut = false;
  const timer =
    headersTimeoutMs === null
      ? null
      : setTimeout(() => {
          timedOut = true;
          attemptCtl.abort();
        }, headersTimeoutMs);
  try {
    return await dialAnt(
      url,
      {
        method,
        headers,
        ...(body !== null && { body }),
        signal: attemptCtl.signal,
        redirect: 'manual',
        // Stops a remote write until its request is made, never after
        // (dialWrite): a request already made runs to its answer.
        ...(beforeDial && { beforeDial }),
      },
      transport
    );
  } catch (err) {
    // Our own deadline with the page still waiting: a transient error the
    // retry loop tries again, not the raw AbortError.
    if (timedOut && !signal?.aborted) {
      const timeout = new Error(`bee fetch timed out after ${headersTimeoutMs}ms`);
      timeout.code = 'ATTEMPT_TIMEOUT';
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relayAbort);
  }
}

/**
 * "Verify content from this node" for the profile's Swarm node
 * (freedom-core design 0009, Modes): kept with the node's endpoint in the
 * profile (`nodes.bee`, the Swarm slot's key), on unless the profile turned
 * it off.
 */
function verifiesExternalAnt() {
  return getActiveProfile()?.metadata?.nodes?.bee?.verify !== false;
}

/**
 * The Ant serving `bzz:` now, captured when a request is admitted and kept
 * for it, retries included, so a settings change mid-request can't redirect
 * the fetch (design 0006, Binding). The core learns only its mode and
 * whether it is up, never its URL.
 *
 * Its verification is captured with it (freedom-core design 0009, Verify
 * plans): an external Ant, a reused one among them, carries `verify: true`
 * while the profile's setting is on. Ant has no probe: Bee's API, which Ant
 * follows, always serves `/chunks` and `/bytes`. The profile's strict mode
 * is captured with it too: an external Ant carries `strict: true` while
 * "Load only verified content from external nodes" is on, its verification
 * on or off (`dweb/strict-mode.js`). The bundled Ant, and an external one
 * with both settings off, keep the two-key reference, as does every Ant
 * while the core's verifier isn't attached: the core can't serve a verify
 * plan or know strict mode then.
 *
 * `request({ path, method, headers, body, signal, headersTimeoutMs })` is
 * one dial of `path` on this node, with no retry: the dweb plan's executor
 * retries around it, and main's Swarm executor never does
 * (`ant-api-call.js`). `body` is bytes or a `ReadableStream` of bytes (a
 * POST's or a PUT's; design 0015, The transport), pulled only as the node
 * takes it. A remote node's POST or PUT goes on a write session (`dialAnt`),
 * so it is sent once. Main's own calls (`ant-storage-api.js`) use it too.
 *
 * `url` is the node's root without a trailing slash, which `request()` joins
 * `path` to (`ant-manager.js` registers none; ant-storage-api always dropped
 * one).
 *
 * @param {object} [transport]
 * @param {Electron.Session} [transport.session] - the request's session
 * @param {typeof fetch} [transport.fetchImpl] - the loopback dial, but a
 *   stream body's (`loopback-upload.js`)
 */
function antBackend({ session = null, fetchImpl = fetch } = {}) {
  const api = getAntApiUrl();
  const url = (typeof api === 'string' && api.replace(/\/+$/, '')) || null;
  const mode = getService('ant')?.mode === MODE.BUNDLED ? 'bundled' : 'external';
  // An external Ant, against a core whose verifier is attached.
  const attached = mode === 'external' && dwebVerifier() !== null;
  const verify = attached && verifiesExternalAnt();
  const strict = attached && loadsOnlyVerifiedContent();
  return {
    ref: {
      ant: mode,
      up: Boolean(url),
      ...(verify && { verify: true }),
      ...(strict && { strict: true }),
    },
    url,
    request: ({ path, ...init }) => fetchOnce(`${url}${path}`, init, { session, fetchImpl }),
  };
}

// Ant answers a `bzz:` HEAD with the file's `Content-Length` but no
// `Accept-Ranges` (observed on antd v0.5.77, 2026-11-11), although the GET it
// describes honours a single `Range` and says so, and the core's verifier
// answers as Ant does. A reader that sizes a file with HEAD and looks for
// `Accept-Ranges: bytes` before reading it lazily would then fall back to
// fetching the whole object, so a successful HEAD gets the header the GET
// would have carried. Only a 200 HEAD: redirects, 304s and errors describe no
// byte-addressable file. A node that already sends the header streams through
// untouched.
function withHeadAcceptRanges(response, method) {
  if (method !== 'HEAD' || response.status !== 200) return response;
  if (response.headers.has('accept-ranges')) return response;
  const headers = new Headers(response.headers);
  headers.set('accept-ranges', 'bytes');
  return new Response(null, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Serves one `bzz:` request. Exported for in-process callers
 * (`permission-manifests.js`), which pass the session and private context
 * explicitly, and for tests.
 *
 * @param {Request} request
 * @param {object} [options]
 * @param {Electron.Session} [options.session] - the session the request is
 *   on; a remote Ant is dialled on its network stack
 * @param {string|null} [options.partition] - a private session's partition
 * @param {boolean} [options.isPrivate] - a private window's request
 * @param {typeof fetch} [options.fetchImpl] - the loopback Ant dial
 * @param {(trust: object) => void} [options.onTrust] - the content's trust
 *   (dweb-handler.js), for the trust panel
 */
function handleBzzRequest(
  request,
  {
    session = null,
    partition = null,
    isPrivate = isPrivateLogContext(),
    fetchImpl = (...args) => fetch(...args),
    onTrust,
  } = {}
) {
  return runWithPrivateLogContext(isPrivate, async () =>
    withHeadAcceptRanges(
      await handleDwebRequest(request, {
        backend: antBackend({ session, fetchImpl }),
        partition,
        tag: '[bzz-protocol]',
        onTrust,
      }),
      // As the core reads it (design 0006): `get` and none are GET.
      (request.method || 'GET').toUpperCase()
    )
  );
}

/**
 * Register the `bzz:` protocol handler on the given session.
 * Call after `app.whenReady()`. The `bzz` scheme must already have been
 * registered privileged via `protocol.registerSchemesAsPrivileged` before
 * `app.ready` — see `main/index.js`.
 */
function registerBzzProtocol(targetSession, { privatePartition = null } = {}) {
  if (!targetSession?.protocol?.handle) {
    log.warn('[bzz-protocol] session.protocol.handle unavailable — skipping');
    return;
  }
  // PRIVATE MODE GUARD (request logging): this handler is registered once
  // per session, so a private window's session gets its own registration —
  // the one place where private-ness is known for every request it serves.
  // Marking the whole handler redacts the URL and gateway log lines here
  // AND marks its plan private for the core (see private-log-context.js).
  const isPrivate = !!privatePartition;
  try {
    // Each response carries its content label for the trust panel
    // (dweb/content-trust.js), which the session takes off before any page
    // can read it.
    targetSession.protocol.handle('bzz', (request) =>
      serveLabelled((onTrust) =>
        handleBzzRequest(request, {
          session: targetSession,
          partition: privatePartition,
          isPrivate,
          onTrust,
        })
      )
    );
    log.info('[bzz-protocol] handler registered');
  } catch (err) {
    log.error('[bzz-protocol] failed to register handler:', err);
  }
}

module.exports = {
  registerBzzProtocol,
  handleBzzRequest,
  antBackend,
  abandonedAntDials: () => abandonedDials,
  MAX_ABANDONED_DIALS,
};

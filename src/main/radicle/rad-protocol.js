/**
 * rad:// protocol handler
 *
 * Registers a main-process handler for the `rad:` scheme so any page —
 * including dweb pages served from `bzz://` — can `fetch()` public Radicle
 * repo data through the profile's Radicle node. Both URL forms are
 * supported: `rad://<rid>/<path>` and the canonical URN form
 * `rad:<rid>/<path>`.
 *
 * Unlike `bzz:`/`ipfs:`, the `rad` scheme is registered WITHOUT
 * `standard: true` (see `registerSchemesAsPrivileged` in index.js).
 * Standard schemes get their host lowercased by Chromium's URL
 * canonicalization, which would destroy the case-sensitive base58 RID.
 * IPFS escapes this by re-encoding CIDs to case-insensitive base32; no
 * such re-encoding exists for RIDs. Non-standard schemes are opaque to
 * the canonicalizer, so `request.url` arrives verbatim and is parsed here
 * by hand.
 *
 * Contract:
 *  - GET / HEAD only. Writes (issues, patches, seeding) go through the consented
 *    provider API, never through this handler.
 *  - Only the per-repo surface `/api/v1/repos/rad:<rid>/...` is reachable.
 *    Node-level endpoints (repo listing, node info, sessions) are private
 *    to the user and must not be exposed to arbitrary pages. Path segments
 *    are validated against traversal so a page cannot climb out of its
 *    repo scope.
 *  - Responses stream through with `Access-Control-Allow-Origin: *` so
 *    cross-origin dweb pages (the primary consumer) can read them. Repo
 *    data is public P2P content; the sensitive surface is excluded above.
 *  - Gated on the active profile's Radicle node mode (403 when disabled),
 *    checked per-request like every other Radicle consumer in main.
 *  - Bounded (freedom-core design 0008, "Reads take admission and cancel",
 *    deviations `rad-admission`, `read-deadline` and `size-caps`): reads
 *    take main's dweb admission (radicle-api-protocol.js's `serveAdmitted`),
 *    for the request's whole life, its streamed body included. The page
 *    going away (the handoff token's abort, below) or its session closing
 *    sends the service `cancel`, before the head or during the body. The
 *    service bounds each read (60 s to its head, its caps).
 *  - Shared fairly (#948; main's f513a7659 and 246312331): before its dweb
 *    admission, a read takes its requester's share of freedom-radicled's
 *    read pool (rad-read-shares.js), a requester being its tab in its
 *    session (`requesterKey`). Tabs take turns, no tab runs more than its
 *    share, and pages never hold every one of the service's read threads.
 *    A read without a tab (a worker's) counts against every tab's share,
 *    so a page can't add its workers' reads to its tab's.
 *    A body that goes 60 s without a pull (BODY_PAUSED_MS) fails, so a page
 *    can't keep a thread by leaving a body unread.
 *  - Raw files (0008, "The raw endpoint"):
 *    `rad://<rid>/raw/<commit>/<path>` serves a blob's bytes, with one
 *    `bytes=` Range, under `nosniff` and `Content-Security-Policy:
 *    sandbox`, typed by an allowlist of inert types
 *    (radicle-api-protocol.js's `rawContentType`).
 */

const { randomUUID } = require('node:crypto');
const log = require('../logger');
const {
  runWithPrivateLogContext,
  redactForLog,
  redactUrlForLog,
  redactedFailure,
} = require('../private/private-log-context');
const { isDisabledForProfile } = require('../radicle-manager');
const {
  decodeRepoApiPath,
  serveRepoApi,
  serveAdmitted,
  isRawRepoPath,
  rawAnswer,
  BODY_PAUSED_MS,
} = require('../radicle-api-protocol');
const { registerWebRequestHandler } = require('../webrequest-dispatcher');
const { createRadReadShares } = require('./rad-read-shares');

// Every `rad:` read's share of freedom-radicled's read pool, across every
// session: there is one service.
const shares = createRadReadShares();

// Each request's webRequest id and tab, handed to the protocol handler.
//
// The handler gets neither: Electron passes it no request id or tab, and
// the referrer is at most the page's origin (empty from a dweb page). URL
// order can't stand in for
// them, since requests for the same URL reach the handler in a different
// order from their webRequest events (#948 round 1: 70 wrong tabs in 600
// reads across two tabs). So onBeforeSendHeaders gives every `rad:` request
// a random token in HANDOFF_HEADER, replacing any value the page set, and
// keeps the request's id and tab under it, per session. The handler reads
// the token back from its Request: on Electron 45 the header arrives there
// (probed for #948 with two sessions and 600 concurrent same-URL reads:
// every token reached its own handler).
//
// The token also carries cancellation. Chromium cancels a `rad:` request
// when its page navigates away or its tab or window closes, but Electron
// does not abort the Request's AbortSignal for a `protocol.handle` handler
// (Electron 45, probed for #947). webRequest reports it, under the
// request's id: onErrorOccurred with net::ERR_ABORTED, which aborts that
// read's own signal.
//
// Do not "simplify" this to `request.signal`, or to the URL order: see
// above. Revisit only once Electron aborts the signal, with a test in a
// real Electron process.
const HANDOFF_HEADER = 'x-freedom-rad-req';
// Electron session -> { byToken: token -> entry, byId: webRequest id -> token }
const handoffs = new WeakMap();

function handoffsFor(webSession) {
  let table = handoffs.get(webSession);
  if (!table) {
    table = { byToken: new Map(), byId: new Map() };
    handoffs.set(webSession, table);
  }
  return table;
}

function forget(table, token) {
  const entry = table.byToken.get(token);
  if (!entry) return;
  table.byToken.delete(token);
  if (table.byId.get(entry.id) === token) table.byId.delete(entry.id);
}

/** onBeforeSendHeaders: tag a `rad:` request with its handoff token. */
function tagRadRequest(details, { session: webSession } = {}) {
  if (!details?.url?.startsWith('rad:') || !webSession) return null;
  const table = handoffsFor(webSession);
  // A request that comes this way again (a redirect) gets a fresh token.
  const previous = table.byId.get(details.id);
  if (previous) forget(table, previous);
  const token = randomUUID();
  table.byToken.set(token, {
    id: details.id,
    webContentsId: details.webContentsId ?? null,
    initiatorOrigin: details.initiatorOrigin ?? null,
    controller: new AbortController(),
  });
  table.byId.set(details.id, token);
  const requestHeaders = {};
  for (const [name, value] of Object.entries(details.requestHeaders || {})) {
    if (name.toLowerCase() !== HANDOFF_HEADER) requestHeaders[name] = value;
  }
  requestHeaders[HANDOFF_HEADER] = token;
  return { requestHeaders };
}

/** onCompleted / onErrorOccurred: the request is over; abort its read if
 * its page went away. */
function endRadRequest(details, { session: webSession } = {}) {
  if (!details?.url?.startsWith('rad:') || !webSession) return;
  const table = handoffs.get(webSession);
  const token = table?.byId.get(details.id);
  if (!token) return;
  const entry = table.byToken.get(token);
  forget(table, token);
  if (entry && details.error === 'net::ERR_ABORTED') entry.controller.abort();
}

// This read's signal, aborted when its page goes away, its tab and its
// initiator's origin. `ended` when its token is one this session issued
// and has forgotten: the request ended before the handler ran, so nothing
// is read. A request without a token (a session the tracker isn't attached
// to) falls back to its own signal and an untabbed requester.
function claimRead(request, webSession) {
  const token = request.headers?.get?.(HANDOFF_HEADER);
  if (!token || !webSession) {
    return {
      signal: request.signal,
      webContentsId: null,
      initiatorOrigin: null,
      release: () => {},
    };
  }
  const table = handoffs.get(webSession);
  const entry = table?.byToken.get(token);
  if (!entry) return { ended: true };
  return {
    signal: entry.controller.signal,
    webContentsId: entry.webContentsId,
    initiatorOrigin: entry.initiatorOrigin,
    // The read is over: an abort can no longer matter.
    release: () => forget(table, token),
  };
}

// Who a read is counted against: its tab, within its session (each private
// window has its own session). Without a tab, its origin; failing that, one
// bucket for the session (fails closed: a full bucket refuses, never admits).
//
// What a read without a tab carries (Electron 45, probed for main's #948 R3
// with a page, a dedicated worker, a shared worker and a service worker):
// - a tagged read: webRequest's `initiatorOrigin`, which Chromium sets and a
//   page can't choose. A page's own fetch always has its tab, so this only
//   covers a request webRequest saw without one.
// - an untagged read: a dedicated or shared worker's fetch reaches the
//   handler without passing webRequest at all (no token, no tab, no
//   origin), so only its Request's referrer is left. That is the page's
//   origin for an http(s) page, which can blank it (`no-referrer`) but not
//   name another origin; it is empty for a dweb page (bzz:, ipfs:, ...), so
//   workers on dweb pages share the session bucket. Nothing else in the
//   Request tells them apart (headers are Accept and User-Agent only).
// - a service worker's `rad:` fetch fails before the handler.
function requesterKey(request, session, { webContentsId, initiatorOrigin } = {}) {
  if (webContentsId !== null && webContentsId !== undefined)
    return `${session}|tab:${webContentsId}`;
  if (initiatorOrigin && initiatorOrigin !== 'null') return `${session}|origin:${initiatorOrigin}`;
  let origin = '';
  try {
    const referrer = new URL(request.referrer);
    origin = referrer.host ? `${referrer.protocol}//${referrer.host}` : referrer.protocol;
  } catch {
    // No referrer
  }
  return origin ? `${session}|origin:${origin}` : `${session}|`;
}

// Same RID shape the request-rewriter enforces: z + base58btc.
const RID_RE = /^z[1-9A-HJ-NP-Za-km-z]{20,60}$/;

const ALLOWED_METHODS = new Set(['GET', 'HEAD']);

/**
 * Validate a repo-relative path (leading slash included) against segment
 * tricks that would let `fetch`'s URL normalization climb out of the
 * `/api/v1/repos/rad:<rid>` scope. Returns true when safe to forward.
 */
function isSafeRepoPath(path) {
  return decodeRepoApiPath(path) !== null;
}

/**
 * Split `rad://<rid>/<path>?<q>` (or `rad:<rid>/<path>?<q>`) into its RID,
 * its repository path (leading slash included, or '') and its query, none
 * of them checked; null for a URL that isn't `rad:`.
 */
function splitRadUrl(radUrl) {
  if (typeof radUrl !== 'string' || !radUrl.startsWith('rad:')) return null;
  const remainder = radUrl.startsWith('rad://') ? radUrl.slice(6) : radUrl.slice(4);

  // Fragments are never sent by Chromium; split off the query untouched.
  const queryIndex = remainder.indexOf('?');
  const withoutQuery = queryIndex === -1 ? remainder : remainder.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : remainder.slice(queryIndex);

  const slashIndex = withoutQuery.indexOf('/');
  const rid = slashIndex === -1 ? withoutQuery : withoutQuery.slice(0, slashIndex);
  const path = slashIndex === -1 ? '' : withoutQuery.slice(slashIndex);
  return { rid, path, search };
}

/** Whether a `rad:` URL is the raw endpoint's, `rad://<rid>/raw/…`, read
 * from its path alone, before any check (radicle-api-protocol.js's
 * `isRawRepoPath`). */
function isRawRadUrl(radUrl) {
  const parts = splitRadUrl(radUrl);
  return Boolean(parts) && isRawRepoPath(parts.path);
}

/**
 * Parse and validate `rad://<rid>/<path>?<q>` (or `rad:<rid>/<path>?<q>`).
 *
 * Returns one of:
 *  - `{ ok: true, rid, path }`         — safe native repository reference.
 *  - `{ ok: false, status, message, logMessage }` — semantic failure (403
 *    disabled). Neither names the requested repo, but
 *    both go through `redactedFailure` so the log site's fail-closed
 *    contract (see `handleRadRequest`) holds for any failure added later.
 *  - `null`                           — malformed input. Caller emits 400.
 */
function buildRadReference(radUrl) {
  if (isDisabledForProfile()) {
    return redactedFailure(403, () => 'Radicle is disabled for this profile');
  }

  const parts = splitRadUrl(radUrl);
  if (!parts) return null;
  const { rid, path, search } = parts;

  if (!RID_RE.test(rid)) return null;
  if (!isSafeRepoPath(path)) return null;

  return {
    ok: true,
    rid: `rad:${rid}`,
    path,
    search,
  };
}

// JSON error body shaped like the bzz handler's so dweb error surfaces
// don't see schema drift between transports.
function jsonErrorResponse(status, message) {
  return new Response(JSON.stringify({ code: status, message }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

/**
 * Core handler, exported for testability. `partition` is a private
 * session's partition (null for the default session), whose dweb admission
 * the read takes.
 *
 * Whether the request is a raw one (`/raw/`) is decided first, from its URL
 * alone: every answer to it, the method's, the reference's, the profile
 * gate's and admission's refusals included, is then a raw answer
 * (radicle-api-protocol.js's `rawAnswer`).
 */
async function handleRadRequest(request, options = {}) {
  const method = (request.method || 'GET').toUpperCase();
  const raw = isRawRadUrl(request.url);
  const answer = await answerRadRequest(request, method, options);
  return raw ? rawAnswer(answer, { method, cors: true }) : answer;
}

/** handleRadRequest's answer, before a raw request's is made a raw answer. */
async function answerRadRequest(
  request,
  method,
  { webSession = null, partition = null } = {}
) {
  if (!ALLOWED_METHODS.has(method)) {
    return jsonErrorResponse(405, 'method not allowed');
  }

  const built = buildRadReference(request.url);
  if (!built) {
    return jsonErrorResponse(400, 'invalid rad reference');
  }
  if (!built.ok) {
    // Fail closed: only a failure's own log variant may reach the
    // persistent log — `message` is page-facing and may name the request.
    log.info(
      `[rad-protocol] ${built.status} for ${redactUrlForLog(request.url)}: ` +
        `${built.logMessage ?? redactForLog(built.message)}`
    );
    return jsonErrorResponse(built.status, built.message);
  }

  const claim = claimRead(request, webSession);
  if (claim.ended) return jsonErrorResponse(503, 'request cancelled');
  const { signal, webContentsId, initiatorOrigin, release } = claim;
  const key = requesterKey(request, partition || 'default', { webContentsId, initiatorOrigin });
  // The read's abort matters until its body is over, so its token is kept
  // until then (`onEnd`), not just until the answer is made. So is its
  // share (#948).
  try {
    return await serveAdmitted(
      {
        partition,
        signal,
        onEnd: release,
        share: (life) =>
          shares.acquire(key, life, {
            untabbed: webContentsId === null || webContentsId === undefined,
          }),
        pausedMs: BODY_PAUSED_MS,
      },
      (admitted) =>
        serveRepoApi(built.rid, built.path, {
          method,
          search: built.search,
          admitted,
          // `/raw/` reads one `bytes=` range (0008, Ranges).
          range: request.headers?.get?.('range') ?? null,
        }),
      jsonErrorResponse
    );
  } catch (err) {
    // The page is gone; nobody reads this.
    if (err?.name === 'AbortError') return jsonErrorResponse(503, 'request cancelled');
    throw err;
  }
}

let trackerRegistered = false;

/**
 * Register the `rad:` protocol handler on the given session.
 * Call after `app.whenReady()`. The `rad` scheme must already have been
 * registered privileged (non-standard, supportFetchAPI) via
 * `protocol.registerSchemesAsPrivileged` before `app.ready` — see
 * `main/index.js`.
 */
function registerRadProtocol(targetSession, { privatePartition = null } = {}) {
  if (!targetSession?.protocol?.handle) {
    log.warn('[rad-protocol] session.protocol.handle unavailable — skipping');
    return;
  }
  // PRIVATE MODE GUARD (request logging): see registerBzzProtocol — one
  // registration per session, so the private session's handler marks every
  // request it serves as private for the duration.
  const isPrivate = !!privatePartition;
  // Process-wide, like radapi's guard: every session that attaches the
  // dispatcher afterwards sees it (src/main/index.js orders it so).
  if (!trackerRegistered) {
    registerWebRequestHandler('onBeforeSendHeaders', 'rad-read-tracker', tagRadRequest);
    registerWebRequestHandler('onCompleted', 'rad-read-tracker', endRadRequest);
    registerWebRequestHandler('onErrorOccurred', 'rad-read-tracker', endRadRequest);
    trackerRegistered = true;
  }
  try {
    targetSession.protocol.handle('rad', (request) =>
      runWithPrivateLogContext(isPrivate, () =>
        handleRadRequest(request, {
          webSession: targetSession,
          partition: privatePartition,
        })
      )
    );
    log.info('[rad-protocol] handler registered');
  } catch (err) {
    log.error('[rad-protocol] failed to register handler:', err);
  }
}

module.exports = {
  registerRadProtocol,
  handleRadRequest,
  buildRadReference,
  tagRadRequest,
  endRadRequest,
  HANDOFF_HEADER,
  // For tests: the shares taken and waiting.
  radReadStats: () => shares.stats(),
};

/**
 * Radicle API serving — the repository-viewer API that Freedom consumes,
 * backed by the profile's Radicle node, the freedom-radicled service.
 *
 * Two consumers share `serveRepoApi`:
 *  - the `radapi:` scheme registered here, fetched by the internal
 *    rad-browser.html page (its `base` param becomes `radapi://local`);
 *  - the `rad:` scheme handler (radicle/rad-protocol.js), which serves
 *    dweb pages through the same serving core.
 *
 * The two have deliberately different reach: `rad:` is public repo data
 * for any page, `radapi:` adds node-level endpoints and private repos and
 * is restricted to the internal viewer by an onBeforeRequest frame check
 * (guardRadicleApiRequest — see the note there on why the request itself
 * carries nothing trustworthy).
 *
 * Served repo endpoints:
 *   /                   → node health/version
 *   /api/v1/stats       → node summary used by the Nodes panel
 *   /api/v1/repos       → locally seeded repositories
 *   (root)              → repo metadata used by the viewer
 *   /tree/SHA[/path]    → tree entries at the requested commit
 *   /blob/SHA/path      → blob content at the requested commit
 *   /raw/SHA/path       → the blob's bytes, with Range
 *   /readme/SHA         → root readme blob
 *   /commits?parent=SHA → paginated commit history
 *   /commits/SHA        → commit metadata and structured diff
 *   /stats/tree/SHA     → commit, branch, and contributor counts
 *   /remotes            → signed remote branch heads
 *   /issues[/ID]        → collaborative issue reads
 *   /patches[/ID]       → collaborative patch reads
 *
 * Revisions are full commit object IDs only. Refs and arbitrary revspecs
 * are deliberately rejected at this boundary.
 *
 * **The service's reads** (freedom-core design 0008, Main's side, "Reads
 * take admission and cancel", and "JSON results"):
 * - **Admission:** each request takes a slot of main's dweb admission
 *   (dweb/fetch-admission.js: 256 active and 512 waiting, across sessions),
 *   fenced to its session, and holds it until its body is over: read to its
 *   end, failed, cancelled, idle past 60 s with a pull waiting, or its
 *   session closed. A full admission is a 503 at once (deviation
 *   `rad-admission`). `rad:` takes it too, after its requester's share of
 *   the service's read pool (radicle/rad-read-shares.js, #948), and a
 *   `rad:` body also ends once it has gone 60 s without a pull.
 * - **Streaming:** each endpoint is one `rad.read` (`serviceRoute`), passed
 *   through `callStream`: the response is built from its head and its body
 *   stream, so main holds one 128 KiB ring for it and nothing more. The
 *   request's abort, or its session's close, sends `cancel`, before the
 *   head or during the body. A `HEAD` cancels the body once the head has
 *   come. The node endpoints read collected values in a scope: `/` the
 *   `status`, `/api/v1/stats` the composed `node_info`; `rad:`'s
 *   visibility check reads `repo_info` the same way.
 * - **Statuses** (0008, Errors): 404 for `not_found`, 400 for
 *   `invalid_argument`, 413 for `too_large` (deviation `size-caps`), 503
 *   for `busy`, `stopped` and `quarantined`, 504 for `deadline` (deviation
 *   `read-deadline`); any other failure is 404 or 500 by today's message
 *   test. The listing's and the node endpoints' failures keep today's 500
 *   and 503. On `rad:`, a failure to read a repository's visibility is an
 *   absent repository's 404 (`REPO_BLIND_CODES`).
 * - **Texts:** `rad:` answers main's fixed text for each failure, never the
 *   service's message (#1050); `radapi:` keeps the message for the
 *   internal viewer. Logs redact the RID, the path and the message.
 * - **The raw endpoint** (0008, "The blob API", "Ranges" and "The raw
 *   endpoint"; deviation `blob-api`): `/raw/<commit>/<path>` is one
 *   `rad.blob`, on `rad:` for pages and on `radapi:` for the viewer, after
 *   the same checks as every other path. One `bytes=` range is sent as
 *   `range`; several, or one that doesn't parse, are ignored, and the whole
 *   blob is served. A `HEAD` sends `head_only` and answers as its `GET`
 *   would, with no body, its failures included: whether a request is a raw
 *   one is decided from its path before any check (`isRawRepoPath`), and
 *   every answer to it, refusals and failures included, goes through
 *   `rawAnswer`, which gives it the raw security headers and drops a HEAD's
 *   body. The answer is 200, 206 with
 *   `Content-Range`, or 416 with a `Content-Range` that gives the blob's
 *   size; a blob over 64 MiB is 413 (deviation `size-caps`). Its bytes are
 *   served under `nosniff` and `Content-Security-Policy: sandbox`, typed
 *   from the path's extension by an allowlist of inert types
 *   (RAW_MEDIA_TYPES and RAW_TEXT_EXTENSIONS), anything else
 *   `application/octet-stream`: never HTML, SVG, XML or JavaScript.
 */

const log = require('./logger');
const embedded = require('./radicle-embedded');
const { isDisabledForProfile } = require('./radicle-manager');
const { acquireDwebFetch, fenceDwebSession, AdmissionFull } = require('./dweb/fetch-admission');
const { idleBoundBody } = require('./dweb/plan-executor');
const { RadReadRefused } = require('./radicle/rad-read-shares');
const { registerWebRequestHandler } = require('./webrequest-dispatcher');
const { runWithPrivateLogContext, redactForLog } = require('./private/private-log-context');
const { internalPageFileForUrl } = require('./ipc-sender-policy');

const RID_RE = /^rad:z[1-9A-HJ-NP-Za-km-z]{20,60}$/;
const REVISION_RE = /^[0-9a-f]{40}$/;
const MISSING_RE = /not found|does not exist|NotFound/i;
// What `rad:` answers for a repository it will not serve, private or absent.
const REPO_NOT_FOUND = Object.freeze({ error: 'repository not found' });
const ALLOWED_METHODS = new Set(['GET', 'HEAD']);

// What `rad:` answers for any other read error: a fixed text for its
// category, never the node's own. libradicle's text for a repository that
// isn't stored names its storage path, `<radicle home>/storage/<rid>`, under
// the user's profile, and its storage and git errors can name files there
// too (#1050). The texts are freedom-radicled's where it has one (`not
// found`, `the read failed`).
const PUBLIC_READ_ERRORS = Object.freeze({
  missing: Object.freeze({ error: 'not found' }),
  tooLarge: Object.freeze({ error: 'repository data too large to serve here' }),
  cancelled: Object.freeze({ error: 'request cancelled' }),
  failed: Object.freeze({ error: 'the read failed' }),
});
// libradicle's texts for a read past one of its bounds (`TooLarge`,
// `TooDeep`), and for a cancelled one (`Cancelled`, or `clone cancelled`).
const TOO_LARGE_RE =
  /^(?:\d+ bytes is over the limit of \d+|the tree is nested deeper than \d+ levels)$/;
const CANCELLED_RE = /^(?:clone )?cancelled$/;

function publicReadError(message, missing) {
  if (missing) return PUBLIC_READ_ERRORS.missing;
  if (TOO_LARGE_RE.test(message)) return PUBLIC_READ_ERRORS.tooLarge;
  if (CANCELLED_RE.test(message)) return PUBLIC_READ_ERRORS.cancelled;
  return PUBLIC_READ_ERRORS.failed;
}

// The one page allowed to reach `radapi:`. Unlike `rad:` — public repo
// data any dweb page may read — this scheme exposes node-level endpoints
// (health, peer counts, the full seeded-repo list) and repo reads that
// include PRIVATE repositories, so it is browser-internal surface.
//
// It cannot be gated on anything in the request: Chromium sends no
// `Origin` header to `protocol.handle` for a custom scheme, and does not
// enforce the CORS response headers we set on one either — a plain
// `fetch('radapi://local/api/v1/repos')` from any page reads the body.
// The initiating frame's URL, taken from the network layer before the
// handler runs, is the only value the main process can trust here.
//
// The match is ipc-sender-policy's exact one: the frame's resolved file
// path must sit directly in this checkout's (or this app.asar's)
// `renderer/pages` directory, never a suffix test. A local file saved as
// `…/src/renderer/pages/rad-browser.html` anywhere else on disk and opened
// as file:// is not the viewer (#662).
const INTERNAL_PAGE_FILE = 'rad-browser.html';

function isInternalPageUrl(rawUrl) {
  return internalPageFileForUrl(rawUrl) === INTERNAL_PAGE_FILE;
}

/**
 * onBeforeRequest guard: drop every `radapi:` request that was not made
 * by the internal repository viewer. Fails closed — a request with no
 * attributable frame (a popup, a service worker, main-frame navigation
 * typed into the address bar) is not the viewer and is cancelled.
 */
function guardRadicleApiRequest(details) {
  if (!details?.url?.startsWith('radapi:')) return null;
  if (isInternalPageUrl(details.frame?.url)) return null;
  log.warn('[radapi] Blocked a request from a frame that is not the internal repository viewer');
  return { cancel: true };
}

function json(body, status = 200, { cors = true } = {}) {
  return jsonText(JSON.stringify(body), status, { cors });
}

function jsonHeaders(cors) {
  const headers = { 'Content-Type': 'application/json' };
  if (cors) headers['Access-Control-Allow-Origin'] = '*';
  return headers;
}

// `text` is JSON already, passed through as is.
function jsonText(text, status = 200, { cors = true } = {}) {
  return new Response(text, {
    status,
    headers: jsonHeaders(cors),
  });
}

function withoutBody(response) {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function decodeRepoApiPath(apiPath) {
  if (!apiPath) return [];
  if (!apiPath.startsWith('/') || apiPath.includes('\\')) return null;

  const raw = apiPath.slice(1).split('/');
  const decoded = [];
  for (let index = 0; index < raw.length; index += 1) {
    const segment = raw[index];
    if (segment === '') {
      if (index === raw.length - 1) continue;
      return null;
    }
    let value;
    try {
      value = decodeURIComponent(segment);
    } catch {
      return null;
    }
    // Encoded separators are separators too; accepting them would bypass
    // segment-level traversal validation after decoding.
    // eslint-disable-next-line no-control-regex
    if (value === '.' || value === '..' || /[\\/\u0000-\u001f\u007f]/.test(value)) {
      return null;
    }
    decoded.push(value);
  }
  return decoded;
}

function pageParams(searchParams) {
  const params =
    searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams || '');
  return {
    page: Math.min(
      1_000_000,
      Math.max(0, Number.parseInt(params.get('page') || '0', 10) || 0)
    ),
    perPage: Math.min(
      100,
      Math.max(1, Number.parseInt(params.get('perPage') || '30', 10) || 30)
    ),
  };
}

/**
 * Serve one repo-scoped API path from the node.
 * @param {string} rid - Full RID with rad: prefix (validated here)
 * @param {string} apiPath - Path under the repo root, e.g. '' or
 *   '/tree/<sha>/src' or '/blob/<sha>/README.md' (URL-encoded segments ok)
 * @param {object} [options]
 * @param {string|null} [options.partition] - a private session's
 *   partition, whose admission the read takes
 * @param {object|null} [options.admitted] - the request's admission
 *   (`serveAdmitted`'s `{ signal, stream }`), when its handler took it;
 *   without it, the read takes its own
 * @param {string|null} [options.range] - the request's Range header, which
 *   `/raw/` reads
 * @returns {Promise<Response>}
 */
async function serveRepoApi(rid, apiPath, options = {}) {
  // Decided before anything else is: every answer to a raw request is a raw
  // answer, its refusals and failures included.
  const raw = isRawRepoPath(apiPath);
  const answer = await serveRepoAnswer(rid, apiPath, options);
  if (!raw) return answer;
  return rawAnswer(answer, { method: options.method ?? 'GET', cors: !options.allowPrivate });
}

/** serveRepoApi's answer, before a raw request's is made a raw answer. */
async function serveRepoAnswer(
  rid,
  apiPath,
  {
    method = 'GET',
    search = '',
    allowPrivate = false,
    signal = null,
    partition = null,
    admitted = null,
    range = null,
  } = {}
) {
  // The service streams what it serves, and caps it itself (deviation
  // `size-caps`).
  const serve = (life) =>
    serveServiceRepoApi(rid, apiPath, { method, search, allowPrivate, range, ...life });
  if (admitted) return serve(admitted);
  return serveAdmitted({ partition, signal }, serve, (status, message) =>
    json({ error: message }, status, { cors: !allowPrivate })
  );
}

// ---- the service's reads (freedom-core design 0008) ----

/** How long a pull on a service body may wait for bytes before the body
 * fails as truncated (0008, Main's side: "the blob and JSON bodies are
 * 0007's pull-driven streams, with idle bounds"; 0006's body idle). */
const BODY_IDLE_MS = 60_000;

/** How long a `rad:` page's body may go without a pull before it fails as
 * truncated (#948; 0008, Main's side). A paused body keeps the service
 * waiting for credit on one of its 4 read threads, and pages must not hold
 * them for good. A `radapi:` body (the viewer's: the user's own downloads
 * and media) has no such bound. */
const BODY_PAUSED_MS = 60_000;

const NO_README = 'no readme';
const REQUEST_CANCELLED = 'request cancelled';
const RADICLE_BUSY = 'Radicle is busy; try again';
const NODE_NOT_RUNNING = 'the Radicle node is not running';
const READ_TIMED_OUT = 'Radicle read timed out';

// The service's own texts for `stopped` (freedom-radicled's reads and
// pools): fixed, naming nothing a request didn't, so `rad:` may answer with
// them as main's own. Any other `stopped` text is answered NODE_NOT_RUNNING.
const SERVICE_STOPPED_TEXTS = new Set([
  'the repository is being repaired',
  "a write to the repository is under way, and its outcome isn't proven yet",
  NODE_NOT_RUNNING,
  'the Radicle service is stopping',
]);

/** What `rad:` answers for a read refused or failed on the service, by its
 * code: main's fixed texts (#1050). */
const SERVICE_PUBLIC_ERRORS = Object.freeze({
  invalid: Object.freeze({ error: 'invalid request' }),
  busy: Object.freeze({ error: RADICLE_BUSY }),
  notRunning: Object.freeze({ error: NODE_NOT_RUNNING }),
  quarantined: Object.freeze({
    error: "the repository is quarantined: Radicle couldn't repair it",
  }),
  timedOut: Object.freeze({ error: READ_TIMED_OUT }),
  unsatisfiable: Object.freeze({ error: 'range not satisfiable' }),
});

/**
 * One `rad:` or `radapi:` request's admission on the service (0008, Main's
 * side: "Reads take admission and cancel"; deviation `rad-admission`).
 *
 * The request is fenced to its session. A `rad:` page's read then takes its
 * requester's share of the service's read pool (`share`, from
 * radicle/rad-read-shares.js: #948), waiting there and holding nothing
 * else. Then it takes a slot of main's dweb admission
 * (dweb/fetch-admission.js), the one the `bzz:`, `ipfs:` and `ipns:`
 * fetches take. `serve({ signal, stream })` then answers it: `signal`
 * aborts with the request (`signal`) or its session's close, and cancels
 * the reads it is given to; `stream(body)` hands a service body to the
 * response, bounded by BODY_IDLE_MS while a pull waits, by `pausedMs` while
 * none does (a `rad:` page's: BODY_PAUSED_MS), and failed when the session
 * closes. The share, the slot and the fence are held until the body is over
 * (read to its end, failed, cancelled, idle, paused or stopped), or, for an
 * answer without one, until it is made. `onEnd` runs once then.
 *
 * A full admission, or a share refused (too many waiting, or waited too
 * long), is `refuse(503, …)`; a request whose session has closed, or that
 * is aborted while it waits, `refuse(503, 'request cancelled')`, for nobody.
 *
 * @param {object} options
 * @param {(signal: AbortSignal) => Promise<() => void>} [options.share] -
 *   takes the read's share, and resolves to its release
 * @param {number|null} [options.pausedMs] - idleBoundBody's `pausedMs`
 */
async function serveAdmitted(
  { partition = null, signal = null, onEnd = null, share = null, pausedMs = null } = {},
  serve,
  refuse
) {
  let fence;
  try {
    fence = fenceDwebSession(partition);
  } catch {
    onEnd?.();
    return refuse(503, REQUEST_CANCELLED);
  }
  const life = signal ? AbortSignal.any([signal, fence.signal]) : fence.signal;
  let releaseShare = () => {};
  if (share) {
    try {
      releaseShare = await share(life);
    } catch (err) {
      fence.dispose();
      onEnd?.();
      return refuse(503, err instanceof RadReadRefused ? RADICLE_BUSY : REQUEST_CANCELLED);
    }
  }
  let slot;
  try {
    slot = await acquireDwebFetch({ partition, signal: life });
  } catch (err) {
    releaseShare();
    fence.dispose();
    onEnd?.();
    return refuse(503, err instanceof AdmissionFull ? RADICLE_BUSY : REQUEST_CANCELLED);
  }
  let over = false;
  const finish = () => {
    if (over) return;
    over = true;
    slot.release();
    releaseShare();
    fence.dispose();
    onEnd?.();
  };
  let streamed = null;
  const stream = (body) => {
    streamed = idleBoundBody(body, BODY_IDLE_MS, fence.signal, () => finish(), { pausedMs });
    return streamed;
  };
  try {
    const response = await serve({ signal: life, stream });
    if (!streamed) finish();
    return response;
  } catch (err) {
    streamed?.cancel().catch(() => {});
    finish();
    throw err;
  }
}

/**
 * The `rad.read` behind a repository path (0008, "JSON results": every
 * export's route): `{ op, args }`; for `/raw/`, the `rad.blob` target, `{ blob: { rid,
 * revision, path } }`; or the refusal main answers itself, `{ refusal: {
 * status, body }, early }` (`early`: answered as is, even to a HEAD, as
 * today).
 */
function serviceRoute(rid, parts, search) {
  const section = parts[0] || null;
  const revision = parts[1];
  const refuse = (error, status = 400, early = false) => ({
    refusal: { status, body: { error } },
    early,
  });
  const params = () =>
    search instanceof URLSearchParams ? search : new URLSearchParams(search || '');
  // The page ops' `status`, `page` and `per_page`: the raw query strings,
  // or null, which the service reads as main's `paginate` does.
  const page = () => {
    const query = params();
    return { status: query.get('status'), page: query.get('page'), per_page: query.get('perPage') };
  };
  if (!section) return { op: 'repo_meta', args: { rid } };
  switch (section) {
    case 'tree':
      return REVISION_RE.test(revision || '')
        ? { op: 'tree_at', args: { rid, revision, path: parts.slice(2).join('/') } }
        : refuse('missing revision');
    case 'blob': {
      const blobPath = parts.slice(2).join('/');
      return REVISION_RE.test(revision || '') && blobPath
        ? { op: 'blob_at', args: { rid, revision, path: blobPath } }
        : refuse('missing path');
    }
    case 'raw': {
      const blobPath = parts.slice(2).join('/');
      return REVISION_RE.test(revision || '') && blobPath
        ? { blob: { rid, revision, path: blobPath } }
        : refuse('missing path');
    }
    case 'readme':
      return REVISION_RE.test(revision || '')
        ? { op: 'readme_at', args: { rid, revision } }
        : refuse('missing revision');
    case 'commits': {
      if (parts.length > 2) return refuse('invalid commit path', 400, true);
      if (revision) {
        return REVISION_RE.test(revision)
          ? { op: 'commit', args: { rid, revision } }
          : refuse('invalid revision');
      }
      const query = params();
      const parent = query.get('parent');
      if (!REVISION_RE.test(parent || '')) return refuse('missing parent revision');
      const { page: number, perPage } = pageParams(query);
      return { op: 'commits', args: { rid, parent, page: number, per_page: perPage } };
    }
    case 'stats':
      return parts[1] === 'tree' && REVISION_RE.test(parts[2] || '')
        ? { op: 'repo_stats', args: { rid, revision: parts[2] } }
        : refuse('invalid stats path');
    case 'remotes':
      return { op: 'remotes', args: { rid } };
    case 'issues':
      if (parts.length > 2) return refuse('invalid issue path', 400, true);
      return parts[1]
        ? { op: 'issue', args: { rid, issue_id: parts[1] } }
        : { op: 'issues_page', args: { rid, ...page() } };
    case 'patches':
      if (parts.length > 2) return refuse('invalid patch path', 400, true);
      return parts[1]
        ? { op: 'patch', args: { rid, patch_id: parts[1] } }
        : { op: 'patches_page', args: { rid, ...page() } };
    default:
      return refuse(`unsupported endpoint: ${section}`, 404);
  }
}

/**
 * The HTTP status for a read the service refused or failed (0008, Errors):
 * by its code, and otherwise by today's message test. Besides the
 * service's codes: `radicle_unavailable` and `stale_generation`, the
 * service not there to read from or its generation ended under the read
 * (radicled-client.js), are 503; `timeout`, main's watchdog past the read's
 * deadline to its head (0008, Deadlines), is 504. `rad.blob`'s
 * `range_not_satisfiable` is 416 (0008, Ranges).
 */
function serviceStatus(err) {
  switch (err?.code) {
    case 'not_found':
      return 404;
    case 'invalid_argument':
      return 400;
    case 'too_large':
      return 413;
    case 'range_not_satisfiable':
      return 416;
    case 'busy':
    case 'stopped':
    case 'quarantined':
    case 'cancelled':
    case 'radicle_unavailable':
    case 'stale_generation':
      return 503;
    case 'deadline':
    case 'timeout':
      return 504;
    default:
      return MISSING_RE.test(String(err?.message ?? '')) ? 404 : 500;
  }
}

/**
 * The failures of `repo_info` that say nothing about the repository: the
 * request's, the read's or the service's own, which a RID this node doesn't
 * hold meets too. Any other is an absent repository's 404 on `rad:`. A
 * stored private repository that is quarantined, or whose identity document
 * can't be read, would otherwise answer apart from an absent one (R-2). Only
 * the answer is made equal, not its timing.
 */
const REPO_BLIND_CODES = new Set([
  'invalid_argument',
  'busy',
  'stopped',
  'cancelled',
  'radicle_unavailable',
  'stale_generation',
  'deadline',
  'timeout',
]);

/** What `rad:` answers for `err` with `status`: main's fixed text, never
 * the service's (see SERVICE_PUBLIC_ERRORS). */
function servicePublicError(err, status, op) {
  const message = String(err?.message ?? '');
  switch (status) {
    case 400:
      return SERVICE_PUBLIC_ERRORS.invalid;
    case 404:
      // readme_at's own not-found: the text main answered itself.
      return op === 'readme_at' && message === NO_README
        ? { error: NO_README }
        : PUBLIC_READ_ERRORS.missing;
    case 413:
      return PUBLIC_READ_ERRORS.tooLarge;
    case 416:
      return SERVICE_PUBLIC_ERRORS.unsatisfiable;
    case 503:
      if (err?.code === 'busy') return SERVICE_PUBLIC_ERRORS.busy;
      if (err?.code === 'cancelled') return PUBLIC_READ_ERRORS.cancelled;
      if (err?.code === 'quarantined') return SERVICE_PUBLIC_ERRORS.quarantined;
      if (err?.code === 'stopped' && SERVICE_STOPPED_TEXTS.has(message)) return { error: message };
      return SERVICE_PUBLIC_ERRORS.notRunning;
    case 504:
      return SERVICE_PUBLIC_ERRORS.timedOut;
    default:
      return publicReadError(message, false);
  }
}

/** serveRepoApi on the service: one `rad.read`, streamed, or for `/raw/`
 * one `rad.blob` (see the module's doc). `signal` and `stream` are the
 * request's admission's. */
async function serveServiceRepoApi(
  rid,
  apiPath,
  { method, search, allowPrivate, range = null, signal, stream }
) {
  const cors = !allowPrivate;
  const reply = (payload, status = 200, headers = {}) => {
    const response = json(payload, status, { cors });
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    return response;
  };
  if (!RID_RE.test(rid)) return reply({ error: 'invalid RID' }, 400);
  const parts = decodeRepoApiPath(apiPath);
  if (!parts) return reply({ error: 'invalid repository path' }, 400);
  const route = serviceRoute(rid, parts, search);
  const read = { signal, admitted: true };
  // The op being read, for its failure's text.
  let reading = 'repo_info';
  try {
    if (!allowPrivate) {
      // A private repository answers exactly as one that isn't stored (R-2).
      let visible;
      try {
        visible = await embedded.callScoped(
          'repo_info',
          { rid },
          async (info) => info?.visibility?.type === 'public',
          read
        );
      } catch (err) {
        if (REPO_BLIND_CODES.has(err?.code)) throw err;
        if (serviceStatus(err) !== 404) {
          // PRIVATE MODE GUARD: as the shared log site below.
          log.warn(
            '[radapi]',
            redactForLog(rid),
            redactForLog(apiPath),
            '→',
            redactForLog(err?.message)
          );
        }
        return reply(REPO_NOT_FOUND, 404);
      }
      if (!visible) return reply(REPO_NOT_FOUND, 404);
    }
    if (route.refusal) {
      const refused = reply(route.refusal.body, route.refusal.status);
      return method === 'HEAD' && !route.early ? withoutBody(refused) : refused;
    }
    if (route.blob) {
      reading = 'rad.blob';
      return await serveServiceRaw(route.blob, { method, range, cors, signal, stream, reply });
    }
    reading = route.op;
    const { body } = await embedded.callStream(route.op, route.args, read);
    // The page has gone, or its session closed, as the head came.
    if (signal?.aborted || method === 'HEAD') {
      body.cancel().catch(() => {});
      if (signal?.aborted) return reply(PUBLIC_READ_ERRORS.cancelled, 503);
      return new Response(null, { status: 200, headers: jsonHeaders(cors) });
    }
    return new Response(stream(body), { status: 200, headers: jsonHeaders(cors) });
  } catch (err) {
    const status = serviceStatus(err);
    // A range past the blob is the page's to ask, not a failure to log.
    if (status !== 404 && status !== 416 && err?.code !== 'cancelled') {
      // PRIVATE MODE GUARD: the RID, the repo path and the error text never
      // reach main.log for a private window.
      log.warn(
        '[radapi]',
        redactForLog(rid),
        redactForLog(apiPath),
        '→',
        redactForLog(err?.message)
      );
    }
    // `radapi:` keeps the service's text, for the internal viewer only;
    // `rad:` replies to any page. A cancelled read's answer goes to nobody.
    let body;
    if (err?.code === 'cancelled') body = PUBLIC_READ_ERRORS.cancelled;
    else if (allowPrivate) body = { error: err?.message };
    else body = servicePublicError(err, status, reading);
    // 0008, Ranges: an unsatisfiable range names the blob's size.
    const size = err?.data?.size;
    const unsatisfiable =
      status === 416 && Number.isSafeInteger(size) && size >= 0
        ? { 'Content-Range': `bytes */${size}` }
        : {};
    return reply(body, status, unsatisfiable);
  }
}

/**
 * The inert media types the raw endpoint serves as themselves, by
 * extension (0008, "The raw endpoint"): PNG, JPEG, GIF, WebP, AVIF and ICO
 * images, and MP4, WebM and Ogg media.
 */
const RAW_MEDIA_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  webm: 'video/webm',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  ogv: 'video/ogg',
});

/**
 * The extensions the raw endpoint serves as `text/plain; charset=utf-8`:
 * those the viewer highlights (rad-browser.js's `getLanguage`), and `txt`,
 * which it shows as text. HTML, SVG, XML and JavaScript among them are
 * served as plain text, never as themselves.
 */
const RAW_TEXT_EXTENSIONS = new Set([
  'txt',
  'rs',
  'js',
  'ts',
  'jsx',
  'tsx',
  'py',
  'rb',
  'go',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'java',
  'kt',
  'swift',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'html',
  'htm',
  'xml',
  'svg',
  'css',
  'scss',
  'less',
  'sass',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'md',
  'markdown',
  'sql',
  'graphql',
  'gql',
  'dockerfile',
  'makefile',
  'r',
  'lua',
  'perl',
  'pl',
  'php',
  'ex',
  'exs',
  'erl',
  'hs',
  'ml',
  'mli',
  'clj',
  'vim',
  'diff',
  'patch',
  'tf',
  'nix',
  'zig',
  'proto',
  'cmake',
]);

const RAW_TEXT_TYPE = 'text/plain; charset=utf-8';
const RAW_OTHER_TYPE = 'application/octet-stream';

/** A raw blob's Content-Type, from its file name's extension as the viewer
 * reads it (the text after the last dot, or the whole name). */
function rawContentType(blobPath) {
  const extension = String(blobPath).split('/').pop().split('.').pop().toLowerCase();
  if (Object.hasOwn(RAW_MEDIA_TYPES, extension)) return RAW_MEDIA_TYPES[extension];
  return RAW_TEXT_EXTENSIONS.has(extension) ? RAW_TEXT_TYPE : RAW_OTHER_TYPE;
}

const RANGE_HEADER_RE = /^bytes=([0-9]*)-([0-9]*)$/i;
const MAX_POSITION = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * `rad.blob`'s `range` for a Range header (0008, Ranges): one `bytes=`
 * range, `{ start, end }`, `{ start }` or `{ suffix }`, or null for none,
 * several, or one that doesn't parse (`bytes=5-2` among them), which are
 * ignored and served as the whole blob. A position past 2^53 - 1 is
 * clamped to it: no blob is that long, so the answer is the same.
 */
function rangeParam(header) {
  if (typeof header !== 'string') return null;
  const match = RANGE_HEADER_RE.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  const position = (digits) => {
    const value = BigInt(digits);
    return Number(value > MAX_POSITION ? MAX_POSITION : value);
  };
  if (first === '') return last === '' ? null : { suffix: position(last) };
  if (last === '') return { start: position(first) };
  if (BigInt(first) > BigInt(last)) return null;
  return { start: position(first), end: position(last) };
}

/**
 * Whether a repository path is the raw endpoint's: its first segment,
 * decoded as the route decodes it, is `raw`. Read from the path alone,
 * before any check, so that whatever answers the request, a refusal
 * included, can be a raw answer (`rawAnswer`). Leading slashes are skipped
 * here though the route refuses them: a path that only looks raw is
 * answered as one.
 */
function isRawRepoPath(apiPath) {
  const first = String(apiPath ?? '')
    .replace(/^\/+/, '')
    .split('/')[0];
  try {
    return decodeURIComponent(first) === 'raw';
  } catch {
    return false;
  }
}

/**
 * What every raw answer carries, a refusal's or a failure's too (0008, "The
 * raw endpoint"): nosniff and a sandbox, so that no answer to a raw request
 * is ever run as a document; on `rad:`, the range headers readable by pages.
 */
function rawSecurityHeaders(cors) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': 'sandbox',
  };
  if (cors) headers['Access-Control-Expose-Headers'] = 'Accept-Ranges, Content-Range, ETag';
  return headers;
}

/**
 * Makes `response`, any answer to a raw request, a raw answer: the raw
 * security headers set on it, and for a HEAD its body dropped (cancelled if
 * it streams), so that a HEAD answers as its GET would, status and headers,
 * on every path. Setting them again on an answer that has them changes
 * nothing, so an answer may pass through here more than once.
 */
function rawAnswer(response, { method, cors }) {
  for (const [name, value] of Object.entries(rawSecurityHeaders(cors))) {
    response.headers.set(name, value);
  }
  if (method !== 'HEAD' || response.body === null) return response;
  response.body.cancel().catch(() => {});
  return withoutBody(response);
}

/** The raw endpoint's headers for a `rad.blob` head (0008, "The raw
 * endpoint"); `rad:`'s are readable by any page, as its other answers. */
function rawHeaders(head, blobPath, cors) {
  const headers = {
    'Content-Type': rawContentType(blobPath),
    'Content-Length': String(head.length),
    'Accept-Ranges': 'bytes',
    ETag: `"${head.oid}"`,
    // The URL pins a commit, so its bytes never change.
    'Cache-Control': 'public, max-age=31536000, immutable',
    ...rawSecurityHeaders(cors),
  };
  if (head.range) {
    headers['Content-Range'] = `bytes ${head.range.start}-${head.range.end}/${head.size}`;
  }
  if (cors) headers['Access-Control-Allow-Origin'] = '*';
  return headers;
}

/**
 * `/raw/<commit>/<path>` on the service: one `rad.blob` for `target`, its
 * range from the request's Range header, `head_only` for a HEAD; 200, or
 * 206 for a range, with the blob's bytes (see the module's doc). Its
 * failures are serveServiceRepoApi's to answer.
 */
async function serveServiceRaw(target, { method, range, cors, signal, stream, reply }) {
  const params = { ...target, range: rangeParam(range), head_only: method === 'HEAD' };
  const { head, body } = await embedded.callBlob(params, { signal, admitted: true });
  // The page has gone, or its session closed, as the head came.
  if (signal?.aborted) {
    body?.cancel().catch(() => {});
    return reply(PUBLIC_READ_ERRORS.cancelled, 503);
  }
  return new Response(body ? stream(body) : null, {
    status: head.range ? 206 : 200,
    headers: rawHeaders(head, target.path, cors),
  });
}

/** The node endpoints: `/` from the collected `status`, and
 * `/api/v1/stats` from the composed `node_info` (0008, "JSON results"),
 * each used in its scope. A failure is a 503, as today, with its text: only
 * the internal viewer reads `radapi:`. */
async function serveNodeApi(pathname, { signal = null } = {}) {
  const read = { signal, admitted: true };
  const failed = (message) => {
    // PRIVATE MODE GUARD: a private session's registration marks this, and
    // the node's text can name its storage path (#1050).
    log.warn('[radapi] node status failed:', redactForLog(message));
    return json({ error: message }, 503, { cors: false });
  };
  try {
    if (pathname === '/') {
      const version = await embedded.callScoped(
        'status',
        {},
        async (status) => status?.version || 'embedded',
        read
      );
      return json({ version, mode: 'embedded' }, 200, { cors: false });
    }
    // `repos_total` is null when the service couldn't list the
    // repositories, with why in `repos_error`: the endpoint needs the count.
    const counts = await embedded.callScoped(
      'node_info',
      {},
      async (info) => ({
        total: Number.isSafeInteger(info?.repos_total) ? info.repos_total : null,
        error:
          typeof info?.repos_error === 'string'
            ? info.repos_error
            : 'the repository count is missing',
        connected: info?.connected_peers ?? 0,
      }),
      read
    );
    if (counts.total === null) return failed(counts.error);
    return json({ repos: { total: counts.total }, peers: { connected: counts.connected } }, 200, {
      cors: false,
    });
  } catch (err) {
    return failed(err?.message);
  }
}

/** The statuses the listing answers as they are; any other failure fails
 * it 500, as today. */
const LISTING_REFUSALS = new Set([413, 503, 504]);

/** The `/api/v1/repos` listing on the service: the composed `repos_meta`,
 * streamed. Its failure is today's 500 with the text, unless the service
 * refused it (413, 503, 504). */
async function serveServiceRepoList({ method, signal, stream }) {
  try {
    const { body } = await embedded.callStream('repos_meta', {}, { signal, admitted: true });
    if (signal?.aborted || method === 'HEAD') {
      body.cancel().catch(() => {});
      if (signal?.aborted) return json(PUBLIC_READ_ERRORS.cancelled, 503, { cors: false });
      return new Response(null, { status: 200, headers: jsonHeaders(false) });
    }
    return new Response(stream(body), { status: 200, headers: jsonHeaders(false) });
  } catch (err) {
    const status = serviceStatus(err);
    if (err?.code !== 'cancelled') {
      // PRIVATE MODE GUARD: the text can name a RID.
      log.warn('[radapi] repository listing failed:', redactForLog(err?.message));
    }
    const body = err?.code === 'cancelled' ? PUBLIC_READ_ERRORS.cancelled : { error: err?.message };
    return json(body, LISTING_REFUSALS.has(status) ? status : 500, { cors: false });
  }
}

/**
 * Handles one `radapi:` request. `partition` is a private session's: on the
 * service, its reads take that session's admission.
 */
async function handleRadicleApiRequest(request, { partition = null } = {}) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return json({ error: 'invalid URL' }, 400, { cors: false });
  }
  const method = (request.method || 'GET').toUpperCase();
  // Decided before any other check: every answer to a raw request, the
  // gates' and admission's refusals included, is a raw answer.
  const raw = isRawApiUrl(url);
  const answer = await answerRadicleApiRequest(request, url, method, { partition });
  return raw ? rawAnswer(answer, { method, cors: false }) : answer;
}

/** Whether a `radapi:` URL is the raw endpoint's:
 * `/api/v1/repos/<rid>/raw/…`, its segments split as the handler splits
 * them. */
function isRawApiUrl(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'v1' || parts[2] !== 'repos') return false;
  return parts.length > 4 && isRawRepoPath(`/${parts.slice(4).join('/')}`);
}

/** handleRadicleApiRequest's answer for `url`, before a raw request's is
 * made a raw answer. */
async function answerRadicleApiRequest(request, url, method, { partition }) {
  if (isDisabledForProfile()) {
    return json({ error: 'Radicle is disabled for this profile' }, 403, { cors: false });
  }
  if (!ALLOWED_METHODS.has(method)) {
    return json({ error: 'method not allowed' }, 405, { cors: false });
  }
  // Second layer behind guardRadicleApiRequest, which is what actually
  // keeps web content out. Chromium attributes some requests with a
  // referrer and some with nothing at all (the internal viewer's own
  // fetches carry none — referrers from `file:` origins are suppressed),
  // so an absent referrer cannot be a rejection; a referrer naming some
  // other document can be, and is.
  const referrer = request.referrer;
  if (referrer && referrer !== 'about:client' && !isInternalPageUrl(referrer)) {
    return json({ error: 'radapi is restricted to internal pages' }, 403, { cors: false });
  }

  // Each read takes the request's admission, for its whole life (see the
  // module's doc).
  const signal = request.signal ?? null;
  const admit = (serve) =>
    serveAdmitted({ partition, signal }, serve, (status, message) =>
      json({ error: message }, status, { cors: false })
    );

  if (url.pathname === '/' || url.pathname === '/api/v1/stats') {
    return admit(async (life) => {
      const response = await serveNodeApi(url.pathname, life);
      return method === 'HEAD' ? withoutBody(response) : response;
    });
  }

  // radapi://local/api/v1/repos/<rid>[/section...]
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'v1' || parts[2] !== 'repos') {
    return json({ error: 'not found' }, 404, { cors: false });
  }
  if (!parts[3]) {
    return admit((life) => serveServiceRepoList({ method, ...life }));
  }
  let rid;
  try {
    rid = decodeURIComponent(parts[3]);
  } catch {
    return json({ error: 'invalid RID encoding' }, 400, { cors: false });
  }
  const apiPath = parts.length > 4 ? `/${parts.slice(4).join('/')}` : '';
  return serveRepoApi(rid, apiPath, {
    method,
    search: url.searchParams,
    allowPrivate: true,
    signal,
    partition,
    range: request.headers?.get?.('range') ?? null,
  });
}

let guardRegistered = false;

/**
 * Register the radapi: handler on the given session. The scheme must have
 * been declared in `protocol.registerSchemesAsPrivileged` at startup.
 *
 * Also installs the frame guard, once — the dispatcher's handler registry
 * is process-wide, and every session that attaches the dispatcher picks it
 * up. Must therefore run before `attachWebRequestDispatcher()` for the
 * session, which is how src/main/index.js orders it.
 */
function registerRadicleApiProtocol(targetSession, { privatePartition = null } = {}) {
  if (!targetSession?.protocol?.handle) {
    log.warn('[radapi] session.protocol.handle unavailable — skipping');
    return;
  }
  if (!guardRegistered) {
    registerWebRequestHandler('onBeforeRequest', 'radapi-guard', guardRadicleApiRequest, {
      failClosed: true,
    });
    guardRegistered = true;
  }
  // PRIVATE MODE GUARD (request logging): same contract as registerRadProtocol
  // — one registration per session, so the private session's handler marks
  // every request it serves as private and the shared `serveRepoApi` log
  // sites redact the RID and repo path they would otherwise persist.
  const isPrivate = !!privatePartition;
  targetSession.protocol.handle('radapi', (request) =>
    runWithPrivateLogContext(isPrivate, () =>
      handleRadicleApiRequest(request, { partition: privatePartition })
    )
  );
  log.info('[radapi] Protocol handler registered');
}

module.exports = {
  registerRadicleApiProtocol,
  handleRadicleApiRequest,
  guardRadicleApiRequest,
  serveRepoApi,
  decodeRepoApiPath,
  serveAdmitted,
  serviceRoute,
  BODY_IDLE_MS,
  BODY_PAUSED_MS,
  // The raw endpoint's.
  isRawRepoPath,
  rawAnswer,
  rangeParam,
  rawContentType,
  RAW_MEDIA_TYPES,
  RAW_TEXT_EXTENSIONS,
};

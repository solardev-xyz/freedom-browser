/**
 * Main's side of bzz-hosted Swarm permission manifests, on the core's store
 * (freedom-core design 0015, D3, D6 and D17; the SWM-6 to SWM-9 plan's PR
 * 6.3, its points 5 and 6, and row 9.3).
 *
 * The renderer receives only display data and an opaque, short-lived token.
 * The store, its decisions and its projections onto the Swarm grants are the
 * identity core's `swarm.manifest`: main opens no
 * swarm-manifest-grants.json, no backup and no temporary file of it, and has
 * no writer of its own to fall back to.
 * - the page path (page/page-swarm.js) runs `check`, `decide` and
 *   `release`: `checkPageManifest` makes the window checks (the window read
 *   when the check comes in, then again once the site's lock is free) and
 *   sends `check`; `decidePageManifest`, under the site's lock too, reads
 *   the guard (`recheck()`, then `holds()`) just before it sends `decide`
 *   with its answer as `live`, and keeps the lock until main's mirror has
 *   read an allowed decision's grant back; `releasePageManifest` sends
 *   `release`;
 * - the chrome's three handlers send `get`, `use-individual` and
 *   `disconnect`, as `shell` (the core's callers), under the site's lock;
 * - every site key goes as its permission key (`normalizeOrigin`): the core
 *   keys the store by the keys main gives it;
 * - a check's manifest is still main's fetch: the core asks
 *   `shell.swarm_manifest { for, url }` (core/swarm-shell.js registers
 *   `answerManifestAsk`), and main fetches it on the asking window's
 *   session, or answers `{ failed: true }`;
 * - the core detaches a projection the user changed (D17) and replays its
 *   own journal;
 * - an op the core answers `storage` (cored 0.48.0, freedom-core #701: a
 *   store it can't read, with `data.store` or, from a manifest step's own
 *   error, without) may still have changed the site's grant (a Disconnect
 *   already waiting can revoke access before it answers), so the grant is
 *   read back into main's mirror before the error goes on, and nothing is
 *   sent again (`readBackAfterStorage`); a refusal that wrote nothing
 *   rejects in main's words (core/grants.js `refusedChange`).
 */

const { ipcMain } = require('electron');
const IPC = require('../../shared/ipc-channels');
const { normalizeOrigin } = require('../../shared/origin-utils');
const { handleBzzRequest } = require('./bzz-protocol');
const permissions = require('./swarm-permissions');
const { withOriginLock } = require('./origin-mutation-lock');
const { watchdogMs } = require('../core/core-deadlines');

// The most of a manifest main fetches for the core: 8 KiB.
const MAX_BYTES = 8 * 1024;
// The per-attempt fetch timeout in the `bzz:` handler is cleared the moment
// response headers arrive, and its body idle bound (60 s, freedom-core design
// 0006) is far longer than a check can wait: the site's Swarm requests queue
// behind it. Each read of a manifest the core asked for gets its own, tighter
// inactivity deadline: a slow-but-steady body keeps going, a stalled one is
// cancelled and answered `{ failed: true }`, which the core reads as
// unresolved.
const BODY_IDLE_TIMEOUT_MS = 15_000;
// How long an allowed decide on the core's store waits for main's mirror to
// read the site's grant back: a grant read's own watchdog, past which the
// core is taken for hung.
const GRANT_READ_BACK_MS = watchdogMs('approval.grants');

/** The core's `swarm.manifest` op `op`, main's own (core/swarm-stores.js). */
function coreManifest(op, members, options) {
  return require('../core/swarm-stores').manifest(op, members, options);
}

// Resolves with `promise`, or rejects once `timeoutMs` passes with no answer.
// Applied per read, so the deadline is an inactivity one: every chunk that
// arrives restarts it.
function withIdleDeadline(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('manifest body read stalled')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

// The manifest goes through the bzz: handler in process, on the session of
// the window that asked and with its private context (freedom-core design
// 0006, "Other callers"): a private window's lookup is private to the core
// and redacted in the log, its fetch stops with the window, and a remote Ant
// is dialled on that session's network stack.
//
// The window is read when the check comes in, before it queues behind the
// origin's lock: by the time the lock is free the window may be gone, and
// what it was must not be guessed then. A sender that is gone, or one known
// to be private whose partition can't be named, gets no context: its check
// is refused, never fetched on the default session.
function privateWindows() {
  return require('../private/private-windows');
}

function manifestFetchContext(sender) {
  if (typeof sender?.isDestroyed !== 'function' || sender.isDestroyed()) return null;
  const { session } = require('electron');
  const { getPartitionForWebContents, isPrivateWebContents } = privateWindows();
  const partition = getPartitionForWebContents(sender);
  const isPrivate = Boolean(partition) || isPrivateWebContents(sender);
  if (isPrivate && !partition) return null;
  return {
    session: partition ? session.fromPartition(partition) : session.defaultSession,
    partition,
    isPrivate,
  };
}

// Whether the window a queued check was taken from is still there, on the
// same partition: a check that outlived its window fetches nothing.
function stillAsking(sender, fetchContext) {
  return (
    !sender.isDestroyed() &&
    privateWindows().getPartitionForWebContents(sender) === fetchContext.partition
  );
}

// Where a site declares its manifest, newest name first (#1160):
// `swarm-manifest.json`, the name the Swarm provider SWIP uses, and
// Freedom's original `freedom-manifest.json`. The core reads them in turn
// (freedom-core #672), one fetch at a time.
const MANIFEST_FILES = Object.freeze(['swarm-manifest.json', 'freedom-manifest.json']);

/**
 * Where a committed URL's manifest may be: `bzz://<host>/swarm-manifest.json`
 * and `bzz://<host>/freedom-manifest.json`, or an empty list for a URL that
 * doesn't parse or isn't `bzz:` (`unsupported`).
 */
function manifestUrlsOf(committedUrl) {
  let url;
  try {
    url = new URL(committedUrl);
  } catch {
    return [];
  }
  if (url.protocol !== 'bzz:') return [];
  return MANIFEST_FILES.map((file) => `bzz://${url.host}/${file}`);
}

/**
 * A page's request is done with its consent (decided, refused, or closed
 * some other way: its document gone, its deadline, its window): the core's
 * `release`, which never fails its caller. Idempotent.
 */
function releasePageManifest(token) {
  return Promise.resolve()
    .then(() => coreManifest('release', { token }))
    .then(
      () => undefined,
      () => undefined
    );
}

/**
 * The manifest check for a page's request through main (freedom-core design
 * 0011, PRQ-7b): for the requester's attested key and its own committed URL,
 * fetched on the guest's own session, under the key's lock. Nothing here is
 * the chrome's: main names the site and the URL. A consent answer's token
 * stays in main, which shows the sheet as its own prompt
 * (`swarm.manifest`) and decides it (`decidePageManifest`).
 *
 * @param {{ key: string, url: string, guest: object, eager?: boolean }} request
 * @returns {Promise<{ kind: string, token?: string, model?: object }>}
 */
function checkPageManifest({ key, url, guest, eager = false }) {
  const fetchContext = manifestFetchContext(guest);
  if (!fetchContext) return Promise.resolve({ kind: 'unresolved' });
  return withOriginLock(key, () => {
    if (!stillAsking(guest, fetchContext)) return { kind: 'unresolved' };
    return checkThroughCore({ key, url, eager }, { guest, fetchContext });
  });
}

/**
 * The checks main has sent the core, while each runs (design 0015, D6):
 * `${generation}:${id}`, the check's envelope ID in the process it went to,
 * to `{ guest, fetchContext, url }`, the window that asked, what it was
 * when its check came in, and its committed URL. The core's
 * `shell.swarm_manifest` names the check as `for`; main fetches for that
 * window only, and only that URL's manifest. One entry per check in
 * flight, gone once it is answered, so at most the core's outstanding
 * requests.
 */
const manifestAsks = new Map();
const askKey = (generation, id) => `${generation}:${id}`;

/**
 * The core's `check` for a page (design 0015, D6), after main's window
 * checks: the site's key normalized, the window that asked kept for the
 * fetch the core asks for it while the check runs.
 */
async function checkThroughCore({ key, url, eager }, { guest, fetchContext }) {
  let sent = null;
  try {
    return await coreManifest(
      'check',
      { key: normalizeOrigin(key), url, eager: Boolean(eager) },
      {
        onSent: (id, generation) => {
          sent = askKey(generation, id);
          manifestAsks.set(sent, { guest, fetchContext, url });
        },
      }
    );
  } finally {
    if (sent !== null) manifestAsks.delete(sent);
  }
}

/** `shell.swarm_manifest`'s failure: the check reads it as unresolved. */
const ASK_FAILED = Object.freeze({ failed: true });
/** The most of a manifest's body main reads and sends: 8 KiB and a byte. */
const ASK_MOST = MAX_BYTES + 1;

/**
 * What main holds for an answer whose body is `n` bytes, the reply's room
 * of design 0015's D6 (`n + 2 × b64(n) + 16 KiB`): the body, its base64
 * and the reply that carries it. About 45 KiB for the most it reads.
 */
function askCharge(n) {
  return n + 2 * 4 * Math.ceil(n / 3) + 16 * 1024;
}

/** `{ for, url }` exactly, `for` an envelope ID and `url` a string; else null. */
function readManifestAsk(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return null;
  const keys = Object.keys(params);
  if (keys.length !== 2 || !Object.hasOwn(params, 'for') || !Object.hasOwn(params, 'url')) {
    return null;
  }
  if (!Number.isSafeInteger(params.for) || params.for < 1 || typeof params.url !== 'string') {
    return null;
  }
  return { for: params.for, url: params.url };
}

/**
 * A 2xx manifest's body, read in pieces (each read under
 * the 15 s idle bound), but kept, not refused, past 8 KiB: at most 8 KiB
 * and a byte, which the core refuses as `invalid`, as the reference refuses
 * the body. A read that fails, stalls or is cancelled (`signal`) throws.
 */
async function readAskedBody(response, signal, idleTimeoutMs = BODY_IDLE_TIMEOUT_MS) {
  // The capped bytes go into storage of exactly the cap that main owns, so
  // nothing larger than the charge stays reachable from the answer (a short
  // view of a copied 64 KiB piece would keep the whole piece alive).
  const body = Buffer.alloc(ASK_MOST);
  const reader = response.body?.getReader?.();
  if (!reader) {
    const whole = new Uint8Array(await withIdleDeadline(response.arrayBuffer(), idleTimeoutMs));
    const take = Math.min(whole.length, ASK_MOST);
    body.set(whole.subarray(0, take));
    return body.subarray(0, take);
  }
  const stop = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', stop, { once: true });
  try {
    let length = 0;
    while (length < ASK_MOST) {
      if (signal?.aborted) throw new Error('manifest fetch cancelled');
      let chunk;
      try {
        chunk = await withIdleDeadline(reader.read(), idleTimeoutMs);
      } catch (err) {
        await stop();
        throw err;
      }
      if (chunk.done) break;
      const value = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value);
      const take = Math.min(value.length, ASK_MOST - length);
      body.set(value.subarray(0, take), length);
      length += take;
    }
    if (signal?.aborted) throw new Error('manifest fetch cancelled');
    if (length >= ASK_MOST) await stop();
    return body.subarray(0, length);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Main's answer to the core's `shell.swarm_manifest { for, url }` (design
 * 0015, D6; the SWM-6 to SWM-9 plan, point 6), its handler's context the
 * service client's (`signal`, `charge`, `shrink` on the Swarm I/O pool,
 * `generation`). `for` must name a check main sent that is still running
 * (`manifestAsks`) and `url` one of that check's two manifest files, the
 * `bzz:` addresses `manifestUrlsOf` names: anything else, a non-`bzz:` URL
 * among it, is fetched never, and answered `{ failed: true }`, as is a check whose
 * window has gone or moved partition since. Otherwise main fetches it:
 * `handleBzzRequest` on that window's session with its private context,
 * its 2xx body read under the 15 s idle bound to at most 8 KiB and a byte
 * (another status's body unread), answered `{ status, body_base64 }`; a
 * fetch that throws, a body that breaks or stalls, is `{ failed: true }`.
 * The reply's room (`askCharge`, about 45 KiB) is charged before the
 * fetch, `{ failed: true }` without it, and shrunk to the body read.
 */
async function answerManifestAsk(params, context = {}) {
  const { signal = null, charge = () => true, shrink = () => {}, generation = null } = context;
  const ask = readManifestAsk(params);
  if (!ask) {
    console.warn('[PermissionManifests] A malformed manifest ask was answered failed');
    return ASK_FAILED;
  }
  const entry = manifestAsks.get(askKey(generation, ask.for));
  // No check of main's running under that ID: nothing to fetch for.
  if (!entry) return ASK_FAILED;
  // Only the check's own manifest files, at their `bzz:` addresses.
  if (!manifestUrlsOf(entry.url).includes(ask.url)) {
    console.warn('[PermissionManifests] A manifest ask for another address was answered failed');
    return ASK_FAILED;
  }
  if (!stillAsking(entry.guest, entry.fetchContext)) return ASK_FAILED;
  if (!charge(askCharge(ASK_MOST))) return ASK_FAILED;
  const failed = () => {
    shrink(0);
    return ASK_FAILED;
  };
  let response;
  try {
    response = await handleBzzRequest(
      new Request(ask.url, signal ? { signal } : {}),
      entry.fetchContext
    );
  } catch {
    return failed();
  }
  const status = response?.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) return failed();
  let body = Buffer.alloc(0);
  if (status >= 200 && status <= 299) {
    try {
      body = await readAskedBody(response, signal);
    } catch {
      return failed();
    }
  } else {
    try {
      response.body?.cancel?.()?.catch?.(() => {});
    } catch {
      // Nothing more to read.
    }
  }
  shrink(askCharge(body.length));
  return { status, body_base64: body.toString('base64') };
}

/**
 * Decide a consent main showed for a page (PRQ-7b): the core's `decide`
 * (`decideThroughCore`), under the key's lock. Resolves `{ refused: true }`
 * with nothing written, or the decision.
 */
function decidePageManifest(key, token, outcome, { recheck, holds }) {
  return decideThroughCore(key, token, outcome, { recheck, holds });
}

/**
 * The core's `decide` for a page (design 0015, D6), under the key's lock,
 * as the reference decides: inside it, the guard read just before the
 * decide is sent, `recheck()` and then, if it passed, `holds()`, sent as
 * `live` with the site's key normalized, and, for an allowed decision, the
 * site's grant read back (`grantReadBack`) before the lock goes. The core
 * checks the consent is the key's (else `Manifest consent expired`, as main
 * answers for no token at all, unsent), spends it on `live: false`
 * (`{ refused: true }`), and makes the decision's writes itself. The lock
 * orders them with main's own: a page's write queued behind the decision
 * reads the grant it made, so another document's Connect ("connect if not
 * already connected") finds the site connected and never sends the connect
 * that would replace the rules the decision set.
 *
 * Nothing here takes the lock again: the guard, the core's `decide` and the
 * read back take no lock of main's. Nor does the wait close a loop: the
 * core's decide waits for an earlier check of its site, and every check
 * main sends holds this lock until the core has answered it
 * (`checkPageManifest`), so the decide is sent only once main's earlier
 * checks of the site have their answers, and a check still running in the
 * core asks main only for its manifest (`answerManifestAsk`), under no lock.
 */
async function decideThroughCore(key, token, outcome, { recheck, holds }) {
  // No token is no consent of the core's, as no page consent is the key's.
  if (typeof token !== 'string') throw new Error('Manifest consent expired');
  const origin = normalizeOrigin(key);
  return withOriginLock(key, async () => {
    const live = Boolean(await recheck()) && Boolean(holds());
    const decided = await readBackAfterStorage(origin, () =>
      coreManifest('decide', { key: origin, token, outcome, live })
    );
    if (decided?.allowed) await grantReadBack(origin);
    return decided;
  });
}

/**
 * `op()`, a manifest op for `origin`'s record, under the site's lock: one
 * the core answers `storage` (freedom-core #701), with or without
 * `data.store`, has the site's grant read back into main's mirror
 * (`permissions.readBack`, bounded as `grantReadBack` is) before its error
 * goes on, for the op may have changed the grant before the core refused
 * it; nothing is sent again. A refusal that wrote nothing goes on in main's
 * words (core/grants.js `refusedChange`).
 */
async function readBackAfterStorage(origin, op) {
  try {
    return await op();
  } catch (err) {
    if (err?.code === 'storage') {
      let timer = null;
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), GRANT_READ_BACK_MS);
      });
      try {
        await Promise.race([permissions.readBack(origin).catch(() => false), late]);
      } finally {
        clearTimeout(timer);
      }
    }
    throw require('../core/grants').refusedChange(err) ?? err;
  }
}

/**
 * After an allowed decide, the site's grant as the core now holds it, in
 * main's mirror (swarm-permissions.js `readBack`). The core writes the
 * decision's projection, the connection among it, inside the decide, and
 * main's mirror would read the key again only at the core's
 * `approval.changed`, a moment later: a caller reading the grant at once
 * (page-swarm.js's requestAccess, after the consent) would find none and
 * ask the user to connect a second time. As main's own grant writes
 * resolve once main has read the key back, so does the decide, still under
 * the site's lock, so a write queued behind it reads the grant. Bounded by
 * a grant read's own watchdog: a mirror that doesn't catch up, or a read
 * that fails, rejects, so nothing is asked again and no grant is assumed.
 */
async function grantReadBack(origin) {
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), GRANT_READ_BACK_MS);
  });
  try {
    if (!(await Promise.race([permissions.readBack(origin), late]))) {
      throw new Error("The permission manifest decision was saved, but main couldn't read the site's grant back");
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The chrome's request on the manifest store: the core's op `op` with the
 * site's key normalized, its grant read back after a `storage` answer
 * (`readBackAfterStorage`).
 */
function chromeRequest(op, origin, members) {
  const key = normalizeOrigin(origin);
  return readBackAfterStorage(key, () => coreManifest(op, { origin: key, ...members }));
}

function registerPermissionManifestIpc() {
  // No check or decide for the chrome (freedom-core design 0011, PRQ-7d):
  // main checks a page's manifest itself, for the document's own key and
  // URL, and decides the consent on its own prompt (checkPageManifest,
  // decidePageManifest). The chrome reads a site's record, and narrows it.
  ipcMain.handle(IPC.SWARM_MANIFEST_GET, (_event, origin) =>
    withOriginLock(origin, () => chromeRequest('get', origin, {}))
  );
  ipcMain.handle(IPC.SWARM_MANIFEST_USE_INDIVIDUAL, (_event, { origin, capability }) =>
    withOriginLock(origin, () => chromeRequest('use-individual', origin, { capability }))
  );
  ipcMain.handle(IPC.SWARM_MANIFEST_DISCONNECT, (_event, origin) =>
    withOriginLock(origin, () => chromeRequest('disconnect', origin, {}))
  );
  console.log('[PermissionManifests] IPC handlers registered');
}

function _resetForTests() {
  manifestAsks.clear();
}

module.exports = {
  BODY_IDLE_TIMEOUT_MS,
  checkPageManifest,
  decidePageManifest,
  releasePageManifest,
  answerManifestAsk,
  _manifestAskCountForTests: () => manifestAsks.size,
  _readAskedBodyForTests: readAskedBody,
  registerPermissionManifestIpc,
  _resetForTests,
};

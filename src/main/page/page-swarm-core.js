'use strict';

/**
 * window.swarm on the core's backend (freedom-core design 0015, "The
 * protocol", D5, D13, D16, "Results for pages", and the 2026-11-28
 * amendment; SWM-7, PR 7.2): the backend call page-swarm.js makes once its
 * own checks, prompts and grant writes are done (its `execute`), sent to
 * freedom-cored as `swarm.request` in place of the JS backend's
 * `executeSwarmMethod`.
 *
 * **The only Swarm backend:** page-swarm.js's default deps are this one's
 * (`swarmCoreDependencies`) in every build; the hello always names
 * `swarm_stores`.
 *
 *   - **The request** goes as `swarm.request { method, params, approval,
 *     approved_owner, deadline_ms }` under `page`, with the request's PageContext and, for a
 *     DNS name over IPNS, its `transport_key` (page-core-requests.js, as
 *     page-eip1193.js sends its requests), under which the core resolves the
 *     name itself at each of its checks. `method` and `params` are in the
 *     typed form (swarm-typed.js `writePageParams`); `approval` is how main
 *     approved it, `user` (its prompt) or `auto` (the site's rule), and none
 *     for a method without approval; `approved_owner`, with `user` only, the
 *     owner the prompt showed for the write's signer (freedom-core #756),
 *     which the core refuses another owner against (`signer_changed`);
 *     `deadline_ms` is the page's own timer
 *     for the method (page-methods.js: 60 s or 300 s), which the core's
 *     `swarm` deadline takes, and the request's hang watchdog is that plus
 *     the margin. A document whose key differs from a transport key no
 *     check can pass is answered keyless, unsent.
 *   - **The parent** (swarm-shell.js): from the request's `onSent`, before
 *     the core can ask anything for it, main opens it in the executor's
 *     registry with its grammar row (from the params), the params read back
 *     from the typed form main sent (`readTyped`), the page's key, the
 *     node's backend captured as it is sent (`antBackend()` on the guest's
 *     session), the request's signal and its deadline, the held parts of an
 *     upload (each part the page's own bytes, never copied there), and for
 *     `swarm_subscribe` the document its subscription is bound to and how
 *     its messages go there (`subscriber`, SWM-4's D16, which
 *     `shell.swarm_subscribe` opens it for). So a core's ask can name only
 *     that request's own parent, row, parts and node, never another
 *     document's. The parent ends with the request: its answer, its cancel,
 *     its deadline.
 *   - **Point 7:** the request is registered in main's one registry of
 *     running core requests from its `onSent` until it ends, so the core's
 *     `approval.recheck` for it is served by the one handler the EIP-1193
 *     relay serves (page-core-requests.js), live; the relay's own asks
 *     (`approval.request`, `eip1193.select_chain`) find it crossed.
 *   - **The answer** comes typed, `{ result_typed }` or `{ error_typed:
 *     { code, message, data? } }` (D5), and is decoded (`readPlain`) into the
 *     page's `{ result }` or `{ error }`; anything else is `-32603`. Its
 *     charge (the Swarm I/O pool, `{ pool }`: 7.1's release) is held until
 *     page-requests has handed the page's answer on (`whenAnswered`, then a
 *     turn), whatever page-swarm.js answered with it. A charge main has no
 *     room for is dropped, and the page gets `4900` `busy`, as the core's
 *     own admission answers. A successful write resets the vault's
 *     auto-lock timer, as the JS backend did (design 0015, What stays in
 *     main). A write the node refused for want of publishing set up comes
 *     back with its `4900` and setup reason, which page-swarm.js routes to
 *     the setup screen, as it did for the JS backend.
 *   - **Cancel:** the request goes with the page request's signal, aborted
 *     when main answers the page (its deadline, its document gone): the
 *     core is told, and the parent ends at once, every call of it
 *     (dialling, streaming a part or a body) with it. A signal already
 *     aborted sends nothing.
 *   - **`swarm_unsubscribe`** never reaches the core (D5): main ends one of
 *     the document's own subscriptions in the subscription registry, as the
 *     JS backend's `handleUnsubscribe` did, with its answers.
 *   - **`swarm.describe`** (cored 0.45.0, freedom-core #681): main's
 *     description of a page's `swarm_addBatch` before its prompt, sent as a
 *     request is, under `page` with the request's PageContext and its
 *     signal, with no `approval`; its parent takes the `swarm.describe` row
 *     with the add's params. `swarm_addBatch` and `swarm_signIn` always
 *     carry their `approval` (the core refuses either without one).
 *   - **A write's description** (freedom-core #783, design 0015's amendment
 *     "A feed write's publisher before its prompt"): `swarm.describe` of a
 *     `swarm_updateFeed` or `swarm_writeFeedEntry` (the write's refusal
 *     before any node call, or the publisher it signs with) and of a
 *     `swarm_signIn` (its params' refusal, or when its expiry brings it),
 *     sent as the params check is, as a call of its own with no parent
 *     (`describeWrite`).
 */

const defaultLog = require('../logger');
const { readPlain, readTyped, writePageParams } = require('../core/swarm-typed');
const { paramParts, rowFor } = require('../core/swarm-grammar');
const { watchdogMs } = require('../core/core-deadlines');
const { isStateUnknown } = require('../core/core-client');
const { swarmIoPool } = require('../core/swarm-io-pool');
const { methodRow } = require('./page-methods');
const { bindingOf, getCoreRequests, pageContextOf } = require('./page-core-requests');
const nodeReads = require('../swarm/node-read-boundary');

const METHOD = 'swarm.request';
// Main's description of a page's request before its prompt (#1416's add).
const DESCRIBE = 'swarm.describe';
// The core's `swarm` deadline when a method has no timer of its own.
const SWARM_DEADLINE_MS = 300_000;
const INTERNAL_ERROR_CODE = -32603;

const NOT_RUNNING = Object.freeze({ code: INTERNAL_ERROR_CODE, message: 'The identity core is not running' });
const NO_ANSWER = Object.freeze({ code: INTERNAL_ERROR_CODE, message: 'The identity core gave no answer for the page' });
const NOT_HELD = Object.freeze({
  code: INTERNAL_ERROR_CODE,
  message: "The request couldn't be opened for the identity core's calls",
});
// Params main can't write in the typed form, or read back from it: bytes
// past 64 KiB where no method reads bytes, which every method refuses.
const INVALID_PARAMS = Object.freeze({ code: -32602, message: 'Invalid parameters' });
// A request past one frame, which the client refuses unsent
// (service-client.js `send`), as `failure` answers that refusal.
const TOO_LARGE = Object.freeze({ code: INTERNAL_ERROR_CODE, message: 'Request too large' });
// The protocol errors with which the core says it couldn't make the params
// check (freedom-core #766): the grants not moved yet, a core without the
// check (or a malformed one), a caller it doesn't take. The request decides.
const CHECK_NOT_MADE = new Set(['not_moved', 'invalid_argument', 'forbidden']);
// As the core's admission answers a page's request it has no place for
// (D5), and as main answers one whose result it has no room to hold.
const BUSY = Object.freeze({ code: 4900, message: 'busy', data: Object.freeze({ reason: 'busy' }) });
const NO_ADDRESS = Object.freeze({
  code: 4100,
  message: 'This page has no address to connect from yet',
  data: Object.freeze({ reason: 'no_address' }),
});

// The writes whose success resets the vault's auto-lock timer, as
// swarm-provider-ipc.js's executeSwarmMethod does.
const VAULT_TIMER_METHODS = new Set([
  'swarm_publishData',
  'swarm_publishFiles',
  'swarm_publishChunk',
  'swarm_createFeed',
  'swarm_updateFeed',
  'swarm_writeFeedEntry',
  'swarm_writeSingleOwnerChunk',
  'swarm_publishSingleOwnerChunk',
  'swarm_getSigningIdentity',
  'swarm_getEncryptionKey',
  'swarm_deriveSharedSecrets',
  // The storage sign-in the vault signs with the Bee wallet (#1416).
  'swarm_signIn',
]);

// The writes the core describes before main's prompt (freedom-core #783):
// a fixed feed's update and entry, and a sign-in.
const DESCRIBED_WRITES = new Set(['swarm_updateFeed', 'swarm_writeFeedEntry', 'swarm_signIn']);
// Of those, the ones whose request main sends, once the user approved it,
// with the owner the prompt showed (`approved_owner`, freedom-core #756).
const PINNED_WRITES = new Set(['swarm_updateFeed', 'swarm_writeFeedEntry']);
// An `approved_owner` at its width (`0x` and 40 hex digits): what a
// user-approved pinned write carries, measured before the prompt.
const OWNER_WIDTH = `0x${'0'.repeat(40)}`;

// The methods whose request is only ever main's after its prompt or the
// site's rule (#1416): never sent without how main approved it, which the
// core refuses too (freedom-core #683, #684).
const APPROVAL_REQUIRED = new Set(['swarm_addBatch', 'swarm_signIn']);
const UNAPPROVED = Object.freeze({ code: INTERNAL_ERROR_CODE, message: 'Internal error' });
// An owner as `approved_owner` takes it: `0x` and 40 hex digits.
const APPROVED_OWNER = /^0x[0-9a-fA-F]{40}$/;

const error = (base) => ({ error: { ...base, ...(base.data ? { data: { ...base.data } } : {}) } });

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function failure(err) {
  if (err?.code === 'busy') return error(BUSY);
  const message = typeof err?.message === 'string' && err.message ? err.message : 'Internal error';
  // A change whose answer was too large for one frame (freedom-core #697):
  // it may have taken effect, and the site is told the outcome is unknown.
  if (isStateUnknown(err)) {
    return { error: { code: INTERNAL_ERROR_CODE, message, data: { outcome: 'unknown' } } };
  }
  return { error: { code: INTERNAL_ERROR_CODE, message } };
}

// The core's own words when its read of a batch on Gnosis failed.
const GNOSIS_READ_FAILED = 'Could not read the batch from Gnosis:';

/**
 * What the core's answer to a site's `swarm_addBatch` (its `swarm.describe`,
 * or the add itself) says of the batch asked about, for the read boundary
 * (node-read-boundary.js, Codex round 39), or null. The core reads that
 * batch on Gnosis itself: `batch_expired` (no balance left) and
 * `batch_not_found` say so, and its own 4900 when it couldn't read the batch
 * there; a description, or an add's answer that names the batch, gives its
 * depth there. Only an answer about the ID asked for
 * counts: never the page's parameter alone.
 */
function coreBatchAnswer(id, out) {
  const asked = typeof id === 'string' ? id.replace(/^0x/i, '').toLowerCase() : null;
  if (!asked) return null;
  const reason = out?.error?.data?.reason;
  if (reason === 'batch_expired') return { verdict: 'expired' };
  if (reason === 'batch_not_found') return { verdict: 'absent' };
  // The core couldn't read the batch on Gnosis (cored v0.46.0 add_batch.rs:
  // 4900, `node-not-ready`, this message's own prefix) before any node read:
  // that batch unconfirmed, never another 4900 (round 41).
  if (out?.error?.code === 4900 && reason === 'node-not-ready' && typeof out.error.message === 'string' && out.error.message.startsWith(GNOSIS_READ_FAILED)) {
    return { verdict: 'unreadable' };
  }
  const batch = isPlainObject(out?.result?.batch) ? out.result.batch : isPlainObject(out?.result) ? out.result : null;
  const named = typeof batch?.batchId === 'string' ? batch.batchId.replace(/^0x/i, '').toLowerCase() : null;
  if (named !== asked || !Number.isInteger(batch.depth)) return null;
  // Its expiry too, when it gives one (the core's clock plus 5 x
  // floor(balance / price) seconds, round 49), and an explicit null apart:
  // a description that read the balance and price and found no whole block
  // left (round 50). Missing or another value says nothing.
  // Only the description's (its own rounding): an add's nested batch comes
  // from the node's stamp status, whose seconds round otherwise (round 51).
  const described = batch === out.result;
  const expiresAt = described && (typeof batch.expiresAt === 'string' || batch.expiresAt === null) ? batch.expiresAt : undefined;
  return { verdict: 'live', depth: batch.depth, ...(expiresAt !== undefined ? { expiresAt } : {}) };
}

// As swarm-provider-ipc.js's invalidParams.
const invalidParams = (message, reason) => ({ error: { code: -32602, message, data: { reason } } });

/** The core's typed answer as the page gets it, or `-32603`. */
function pageAnswer(reply) {
  if (!isPlainObject(reply)) return error(NO_ANSWER);
  const keys = Object.keys(reply);
  if (keys.length !== 1 || (keys[0] !== 'result_typed' && keys[0] !== 'error_typed')) return error(NO_ANSWER);
  let value;
  try {
    value = readPlain(reply[keys[0]]);
  } catch {
    return error(NO_ANSWER);
  }
  if (keys[0] === 'result_typed') return { result: value };
  if (!isPlainObject(value) || !Object.keys(value).every((key) => ['code', 'message', 'data'].includes(key))) {
    return error(NO_ANSWER);
  }
  const { code, message } = value;
  if (!Number.isSafeInteger(code) || typeof message !== 'string') return error(NO_ANSWER);
  return { error: Object.hasOwn(value, 'data') ? { code, message, data: value.data } : { code, message } };
}

function defaultDependencies() {
  return {
    coreClient: () => require('../core/core-process').getCoreClient(),
    swarmShell: () => require('../core/core-process').getSwarmShell(),
    coreRequests: getCoreRequests(),
    pool: swarmIoPool,
    // The node's transport, captured as the request is sent: on the guest's
    // session, whose proxy and onion gate a remote node is reached through.
    nodeBackend: (context) => {
      let session;
      try {
        session = require('electron').webContents.fromId(context.requester.guest)?.session ?? null;
      } catch {
        session = null;
      }
      return require('../swarm/bzz-protocol').antBackend({ session });
    },
    resetVaultTimer: () => require('../vault-timer').resetVaultAutoLockTimer(),
    subscriptions: () => require('../swarm/subscription-registry'),
    now: () => Date.now(),
    // A turn after the page's answer is handed on: Electron has written the
    // reply by then, whatever chain of promises carried it.
    defer: (fn) => setImmediate(fn),
    log: defaultLog,
  };
}

/**
 * page-swarm.js's `execute` on the core's backend.
 *
 * @param {object} [deps] injected for tests; each defaults to main's own.
 * @returns {(method: string, params: *, key: string, meta?: object,
 *   request?: { context: object, approval?: 'user'|'auto'|null, approvedOwner?: string|null }) =>
 *   Promise<object>} the page's `{ result }` or `{ error }`
 */
function createSwarmCoreExecute(deps = {}) {
  const {
    coreClient,
    swarmShell,
    coreRequests,
    pool,
    nodeBackend,
    resetVaultTimer,
    subscriptions,
    now,
    defer,
    log,
  } = { ...defaultDependencies(), ...deps };

  const read = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };

  // The result's charge goes once page-requests has handed the page's
  // answer on (or found its document gone), and a turn after.
  function handOn(context, release) {
    let released = false;
    const go = () => {
      if (released) return;
      released = true;
      release();
    };
    let answered;
    try {
      answered = typeof context.whenAnswered === 'function' ? context.whenAnswered() : null;
    } catch {
      answered = null;
    }
    if (!answered || typeof answered.then !== 'function') {
      go();
      return;
    }
    answered.then(
      () => defer(go),
      () => defer(go)
    );
  }

  // One of the document's own subscriptions ended, as the JS backend's
  // handleUnsubscribe did for a page.
  function unsubscribe(params, meta) {
    if (!params || typeof params !== 'object') return invalidParams('params is required', 'invalid_params');
    const { subscriptionId } = params;
    if (typeof subscriptionId !== 'string' || subscriptionId.length === 0) {
      return invalidParams('subscriptionId is required', 'invalid_params');
    }
    const document = meta?.page?.document;
    if (typeof document !== 'string') return { error: { code: INTERNAL_ERROR_CODE, message: 'Internal error' } };
    try {
      subscriptions().unsubscribeDocument(document, subscriptionId);
      return { result: { unsubscribed: true } };
    } catch (err) {
      // Idempotent (#1157): an id that is closed, unknown or another
      // document's is already not this document's subscription.
      if (err?.reason === 'subscription_not_found') return { result: { unsubscribed: true } };
      return failure(err);
    }
  }

  /**
   * The parent's capture, checked before anything is sent: the row its
   * params give, those params read back, and the parts they name, each
   * with the bytes main holds for it. Null for a method with no row (the
   * core makes no call for it). Throws for params main can't read back.
   */
  function captureOf(method, encoded) {
    const params = readTyped(encoded.typed);
    const row = rowFor(method, params);
    if (row === null) return null;
    // What `open()` builds, built here first: a part the params name with
    // no bytes, or bytes no part names, is main's bug, found unsent.
    const declared = paramParts(row, params);
    if (declared.size !== encoded.parts.size) throw new TypeError("the params' parts aren't main's");
    for (const [part, length] of declared) {
      if (encoded.parts.get(part)?.byteLength !== length) throw new TypeError(`part ${part} isn't main's`);
    }
    return { row, params };
  }

  /**
   * The page's params as the request carries them: written in the typed
   * form and read back as its parent holds them (`captureOf`). Throws
   * where the request can't carry them, which `send` answers
   * INVALID_PARAMS.
   */
  function encodeRequest(method, params, describe, { lengthsOnly = false } = {}) {
    const encoded = writePageParams(method, params, { lengthsOnly });
    const capture = captureOf(describe ? DESCRIBE : method, encoded);
    return { encoded, capture };
  }

  /**
   * One page request to the core: `swarm.request` for the page's method, or
   * `swarm.describe` (`describe`) for main's description of it before its
   * prompt, whose parent takes the `swarm.describe` row with the method's
   * params. Answers the page's `{ result }` or `{ error }`.
   */
  async function send(method, params, meta, { context, approval, approvedOwner = null, describe }) {
    const { requester } = context;
    // A key no name check can pass is never sent as bound (page-eip1193.js
    // answers such a document keyless too).
    if (bindingOf(requester) === false) return error(NO_ADDRESS);
    const client = read(coreClient);
    const shell = read(swarmShell);
    if (!client || !shell) return error(NOT_RUNNING);
    let encoded;
    let capture;
    try {
      ({ encoded, capture } = encodeRequest(method, params, describe));
    } catch (err) {
      log.warn('[Swarm] a page request the typed form refuses', { reason: err?.name || 'Error' });
      return error(INVALID_PARAMS);
    }
    if (encoded.copies > 0) meta?.page?.copied?.('typed-data');
    const page = pageContextOf(context);
    const deadlineMs = methodRow('swarm', method)?.timeoutMs ?? null;
    const body = { method: { string: method }, params: encoded.typed };
    // A description has no approval of its own (main describes before its
    // prompt); every request main approved carries how, and one the user
    // approved the owner its prompt showed for the signer (freedom-core
    // #756), which the core holds the write to.
    if (!describe && (approval === 'user' || approval === 'auto')) body.approval = approval;
    if (!describe && typeof approvedOwner === 'string') body.approved_owner = approvedOwner.toLowerCase();
    if (deadlineMs !== null) body.deadline_ms = deadlineMs;
    const subscriber =
      method === 'swarm_subscribe' && typeof meta?.page?.document === 'string' && typeof meta.page.deliverTo === 'function'
        ? { document: meta.page.document, deliverTo: meta.page.deliverTo }
        : null;
    // Ends the request if its parent can't be opened: the core is told.
    const own = new AbortController();
    const signal = AbortSignal.any([context.signal, own.signal]);
    const entry = { family: 'swarm', context, method, page };
    let remove = null;
    let parent = null;
    let unheld = false;
    let reply;
    const coreMethod = describe ? DESCRIBE : METHOD;
    // The core reads the batch of a site's add on Gnosis itself: what it
    // answers of that batch is recorded at the read boundary, by when this
    // was sent and for the node it was sent to (Codex round 39).
    const batchRead = method === 'swarm_addBatch' ? nodeReads.beginBatch({ id: params?.batchId, backend: nodeBackend(context) }) : null;
    try {
      reply = await client.request(coreMethod, body, { caller: 'page', page }, {
        watchdogMs: watchdogMs(coreMethod, deadlineMs ?? undefined),
        signal,
        pool,
        onSent: (id, generation) => {
          remove = coreRequests.add(generation, id, entry);
          if (!capture) return;
          try {
            parent = shell.open(
              { generation, id },
              {
                row: capture.row,
                params: capture.params,
                key: page.origin,
                backend: nodeBackend(context),
                // A status read answers at once, `node-not-ready` while the
                // node restarts; every other call waits for it (#988).
                recapture: method === 'swarm_getCapabilities' ? null : () => nodeBackend(context),
                signal,
                deadlineAt: now() + (deadlineMs ?? SWARM_DEADLINE_MS),
                parts: encoded.parts,
                subscriber,
              }
            );
          } catch (err) {
            unheld = true;
            log.warn('[Swarm] a page request could not be opened for the core', {
              row: capture.row,
              reason: err?.name || 'Error',
            });
            own.abort();
          }
        },
      });
    } catch (err) {
      return unheld ? error(NOT_HELD) : failure(err);
    } finally {
      remove?.();
      parent?.close();
    }
    // Pooled, the result comes with its release (service-client.js).
    const { result: answered, release } = pool ? reply : { result: reply, release: () => {} };
    const out = pageAnswer(answered);
    if (batchRead) {
      const said = coreBatchAnswer(params?.batchId, out);
      if (said) nodeReads.settle(batchRead, { ok: true, status: 200, data: said });
    }
    handOn(context, release);
    if (!describe && VAULT_TIMER_METHODS.has(method) && out.result) {
      try {
        resetVaultTimer();
      } catch {
        // The page has its answer either way.
      }
    }
    return out;
  }

  const execute = async function execute(
    method,
    params,
    key,
    meta,
    { context = null, approval = null, approvedOwner = null } = {}
  ) {
    if (method === 'swarm_unsubscribe') return unsubscribe(params, meta);
    if (!context) return { error: { code: INTERNAL_ERROR_CODE, message: 'Internal error' } };
    if (APPROVAL_REQUIRED.has(method) && approval !== 'user' && approval !== 'auto') return error(UNAPPROVED);
    // An owner main supplies goes as it is, with the user's approval, or the
    // request doesn't go: never dropped into an unpinned write.
    if (approvedOwner !== null && approvedOwner !== undefined) {
      if (approval !== 'user' || typeof approvedOwner !== 'string' || !APPROVED_OWNER.test(approvedOwner)) return error(UNAPPROVED);
    }
    return send(method, params, meta, { context, approval, approvedOwner, describe: false });
  };

  /**
   * Main's description of a page's request before its prompt (`swarm.describe`,
   * freedom-core #681): `swarm_addBatch`'s alone, the batch as the core read
   * it on Gnosis and its claim check, which the add's prompt shows. Answers
   * `{ result: <description> }`, or the page's `{ error }` for an add the
   * core would refuse, which then gets no prompt.
   */
  execute.describe = async function describe(method, params, key, { context = null } = {}) {
    if (method !== 'swarm_addBatch' || !context) return { error: { code: INTERNAL_ERROR_CODE, message: 'Internal error' } };
    return send(method, params, null, { context, approval: null, describe: true });
  };

  /**
   * The core's check of a page request's params before main asks the user
   * anything (freedom-core #766, cored 0.51.0: `swarm.describe { method,
   * params, deadline_ms, check: "params" }`), as a call of its own: the
   * request's typed params as `swarm.request` would carry them, bytes past
   * the inline bound as part descriptors whose declared lengths the size
   * checks read; its page, deadline and cancel. No parent is opened and no
   * part is served: the core asks for none, and the event loop answers the
   * check as it reads it. Resolves the request's own refusal (`{ code,
   * message, data? }`, exactly what `swarm.request` would answer for these
   * params), or null: the params pass, or the core answered that it
   * couldn't make the check (`CHECK_NOT_MADE`: `not_moved` before the
   * grants move, `invalid_argument` from a core without it), and the
   * request, which checks everything again, decides. `approved`: whether
   * the request goes with an approval (`user` or `auto`, the same length).
   *
   * Only an answer from the core leaves the request to decide. What keeps
   * main from asking, or from sending the request, is the request's own
   * answer here, before any consent the request couldn't use:
   * - main not running the core or its shell: NOT_RUNNING; a key no name
   *   check passes: NO_ADDRESS;
   * - params `send` can't carry (bytes past 64 KiB where no method reads
   *   data, which neither main's reader nor the core's takes):
   *   INVALID_PARAMS;
   * - a request no frame holds (`fitsOneFrame`, the client's own measure,
   *   with the approval it goes with but no approved owner): TOO_LARGE;
   * - a check the client didn't send (`busy` past its outstanding
   *   requests, the core gone, the page's request ended) or that got no
   *   answer once sent: `failure`'s answer, as the request's would be.
   * A check too large for its frame where its request isn't (its
   * `check` member past an unapproved request's size) can't be made: the
   * request decides.
   */
  /**
   * A `swarm.describe` of a page's request sent as a call of its own (the
   * params check's, `check`, and a write's description): the request's
   * typed params exactly as `swarm.request` would carry them, bytes past
   * the inline bound as part descriptors, with its page, deadline and
   * cancel; no parent and no part (the core asks for none). Resolves `{
   * reply }`, the core's answer as it came; `{ refused }`, the request's
   * own answer for one main couldn't send (NOT_RUNNING, NO_ADDRESS,
   * INVALID_PARAMS, TOO_LARGE with the approval it goes with, and with
   * `pinned` an `approved_owner` at its width, or the client's failure);
   * `{ unasked }` for a describe past its frame where the request fits; or
   * `{ failed, written }`, the client's error, and whether the call was
   * written.
   */
  async function askDescribe(method, params, context, { approved, pinned = false, check }) {
    if (bindingOf(context.requester) === false) return { refused: error(NO_ADDRESS).error };
    const client = read(coreClient);
    if (!client || !read(swarmShell)) return { refused: error(NOT_RUNNING).error };
    // The params as the request would carry them. The core reads no part of a
    // check or a description, so a string part is measured by its length
    // alone, and a large string entry's bytes are copied once, for its
    // request. Bytes are views and copy nothing. A `{ type: 'Buffer', data }`
    // is converted here too (a copy, reported), so its errors come before any
    // prompt. The inline bytes (64 KiB each, 256 KiB in all) are written, and
    // that copy reported.
    let typed;
    let copies;
    try {
      ({ typed, copies } = encodeRequest(method, params, false, { lengthsOnly: true }).encoded);
    } catch {
      return { refused: error(INVALID_PARAMS).error };
    }
    if (copies > 0) context.copied?.('typed-data');
    const deadlineMs = methodRow('swarm', method)?.timeoutMs ?? null;
    const requestContext = { caller: 'page', page: pageContextOf(context) };
    const sent = { method: { string: method }, params: typed };
    if (approved) sent.approval = 'user';
    if (approved && pinned) sent.approved_owner = OWNER_WIDTH;
    if (deadlineMs !== null) sent.deadline_ms = deadlineMs;
    if (!client.fitsOneFrame(METHOD, sent, requestContext)) return { refused: error(TOO_LARGE).error };
    const body = { method: { string: method }, params: typed };
    if (check) body.check = 'params';
    if (deadlineMs !== null) body.deadline_ms = deadlineMs;
    if (!client.fitsOneFrame(DESCRIBE, body, requestContext)) return { unasked: true };
    let written = false;
    try {
      const reply = await client.request(DESCRIBE, body, requestContext, {
        watchdogMs: watchdogMs(DESCRIBE, deadlineMs ?? undefined),
        signal: context.signal,
        onSent: () => {
          written = true;
        },
      });
      return { reply };
    } catch (err) {
      return { failed: err, written };
    }
  }

  execute.checkParams = async function checkParams(method, params, key, { context = null, approved = true } = {}) {
    if (!context?.requester) return null;
    const asked = await askDescribe(method, params, context, { approved, check: true });
    if (asked.refused) return asked.refused;
    if (asked.unasked) return null;
    if (asked.failed) {
      if (asked.written && CHECK_NOT_MADE.has(asked.failed?.code)) return null;
      return failure(asked.failed).error;
    }
    const { reply } = asked;
    if (!isPlainObject(reply) || !Object.hasOwn(reply, 'error_typed') || Object.keys(reply).length !== 1) return null;
    const answer = pageAnswer(reply);
    const refusal = answer.error;
    if (!refusal || (refusal.code === NO_ANSWER.code && refusal.message === NO_ANSWER.message)) return null;
    return refusal;
  };

  /**
   * The core's description of a page's write before main's prompt
   * (freedom-core #783, design 0015's amendment "A feed write's publisher
   * before its prompt": `swarm.describe { method, params, deadline_ms }`),
   * for the methods it describes so (`DESCRIBED_WRITES`), as a call of its
   * own (`askDescribe`). Answers the core's `{ result }` (an update's or
   * entry's `{ identityId, owner }`, a sign-in's `{ expiry }`) or `{ error
   * }`, the write's own refusal; or main's `{ error }` for a description
   * it couldn't get: the request's own answer for one it couldn't send,
   * the client's failure (a protocol error among them) for one the core
   * didn't answer. Main asks nothing without it. It is asked before the
   * user's prompt, so the request it measures against one frame is the one
   * that prompt would send: with the user's approval, and for an update or
   * entry the owner it shows (`approved_owner`, at its width). A request
   * the site's rule answers is sent with `approval: "auto"` (as wide as
   * "user") and no owner, as the params check measured it.
   *
   * The measure is the client's own, at the ID it would give a request
   * now (as the params check's, freedom-browser #1651), not the one the
   * write gets once approved: a write within a byte or so of one frame
   * whose ID gains a digit meanwhile (99 to 100) is still refused as too
   * large when it is sent, after its prompt and what that prompt wrote.
   */
  execute.describeWrite = async function describeWrite(method, params, key, { context = null } = {}) {
    if (!DESCRIBED_WRITES.has(method) || !context?.requester) return error(UNAPPROVED);
    const asked = await askDescribe(method, params, context, { approved: true, pinned: PINNED_WRITES.has(method), check: false });
    if (asked.refused) return { error: asked.refused };
    if (asked.unasked) return error(TOO_LARGE);
    if (asked.failed) return failure(asked.failed);
    return pageAnswer(asked.reply);
  };

  return execute;
}

/**
 * The deps page-swarm.js's `createSwarmDispatchers` takes on the core's
 * backend, which its default deps select (PR 7.4): `execute` here, and a
 * document's subscriptions ended in the subscription registry itself.
 *
 * @param {object} [deps] `createSwarmCoreExecute`'s
 */
function swarmCoreDependencies(deps = {}) {
  const subscriptions = deps.subscriptions || (() => require('../swarm/subscription-registry'));
  const execute = createSwarmCoreExecute(deps);
  return {
    execute,
    describeAddBatch: (params, key, request) => execute.describe('swarm_addBatch', params, key, request),
    checkParams: (method, params, key, request) => execute.checkParams(method, params, key, request),
    describeWrite: (method, params, key, request) => execute.describeWrite(method, params, key, request),
    endDocumentSubscriptions: (document) => subscriptions().cancelByDocument(document),
    endDocumentSubscription: (document, subscriptionId) => {
      try {
        subscriptions().unsubscribeDocument(document, subscriptionId);
      } catch {
        // Already gone.
      }
    },
  };
}

module.exports = {
  VAULT_TIMER_METHODS,
  createSwarmCoreExecute,
  swarmCoreDependencies,
  pageAnswer,
  coreBatchAnswer,
};

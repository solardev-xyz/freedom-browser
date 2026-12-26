/**
 * Main's executor for the naming core's verified operations (freedom-core
 * design 0004, Verified operations): `shell.verified` proves one call with
 * Myotis and replies with its outcome, without text:
 *
 * - `{ result_hex, optimistic_block_number }`;
 * - `{ revert }`, the revert data Myotis proves;
 * - `{ failure }`, one of a closed set of classes.
 *
 * The lookup around the calls is the core's own: the Universal Resolver,
 * CCIP-Read, what a revert means, and the checks that Myotis stayed ready
 * between two calls.
 *
 * Colibri runs no naming operation (#1076): Colibri 3.0.3 runs a lookup's
 * `eth_call` on contract code from one of its public RPCs, unchecked against
 * the proven code hash, and proves nothing for a call that reads no storage.
 * So `{ colibri: 'resolve' }` and `{ colibri: 'reverse' }` are refused, as
 * anything malformed is, and a core that still asks gets no answer to label
 * verified: its order moves on to the next method.
 */

const { ShellError } = require('./core-client');
const { runWithLogContext } = require('../private/private-log-context');
const { withDeadline, unlessAborted } = require('./naming-shell');
const { MAX_PAYLOAD } = require('./frame');
// `0x` and whole bytes, checked in constant stack: a large value can't
// exhaust a backtracking regexp's stack (see hex-data.js).
const { isHexData } = require('../lib/hex-data');

/** Operations running per verifier, counted until the verifier settles
 * (not when the core cancels): more are `unavailable` at once. Chain
 * data's operations share the count (design 0005), Colibri's among them. */
const MAX_PER_VERIFIER = 8;
/** A reply whose response can't fit one frame (1 MiB) is `too_large`
 * (deviation `verified-reply-size`): its envelope, with the largest ID,
 * counts too. */
const MAX_REPLY_BYTES = MAX_PAYLOAD;
const ENVELOPE_BYTES =
  Buffer.byteLength(
    JSON.stringify({ type: 'response', id: Number.MAX_SAFE_INTEGER, result: null })
  ) - 'null'.length;

const ADDRESS = /^0x[0-9a-f]{40}$/i;

/** The Myotis adapters' own MYOTIS_UNAVAILABLE rejections of a read, by
 * their texts: myotis-manager's verifiedRequest when Myotis' state changed
 * while the read ran, and myotis-process's when its queue was full or the
 * read ran out of time, in the queue (its 10 s) or once dispatched (the
 * caller's wait). Chain data's executor sends these as its classes. */
const MYOTIS_UNAVAILABLE_REASONS = new Map([
  ['Myotis state changed while the request was running', 'state_changed'],
  ['Myotis request queue is full', 'queue_full'],
  ['Myotis queue deadline exceeded', 'queue_deadline'],
  ['Myotis caller deadline exceeded', 'caller_deadline'],
]);

/** Why a Myotis adapter's MYOTIS_UNAVAILABLE rejection happened, or
 * undefined for any other error (or one of its other texts). */
function myotisUnavailableReason(err) {
  if (err?.code !== 'MYOTIS_UNAVAILABLE') return undefined;
  return MYOTIS_UNAVAILABLE_REASONS.get(err.message);
}

/** The reasons that are a read running out of time, not Myotis' state. */
const DEADLINES = new Set(['queue_deadline', 'caller_deadline']);

/** Myotis' error as a class: no text crosses. A read that ran out of time
 * is `timeout`. Every other MYOTIS_UNAVAILABLE keeps the `lifecycle`
 * class: Myotis' state changing or stopping under the read, and also a
 * full request queue. */
function failureClass(err) {
  if (err?.code === 'MYOTIS_UNAVAILABLE') {
    return DEADLINES.has(myotisUnavailableReason(err)) ? 'timeout' : 'lifecycle';
  }
  if (err?.code === 'TIMEOUT') return 'timeout';
  return 'error';
}

/** Myotis' manager, loaded when first used. */
function defaultAdapters() {
  const myotis = () => require('../myotis/myotis-manager');
  return {
    myotisCall: (params) => myotis().ethCall(params),
    myotisStatus: () => myotis().getStatus(),
  };
}

const refused = () => new ShellError('refused');

/**
 * The operation `params` names: its verifier, and how to run it with the
 * adapters. Anything malformed is refused, and so are any Colibri operation
 * (#1076) and an older core's `{ myotis: 'record' }`.
 */
function operation(params, adapters) {
  if (params.myotis === 'call') {
    const { to, data } = params;
    if (typeof to !== 'string' || !ADDRESS.test(to)) throw refused();
    if (!isHexData(data)) throw refused();
    return {
      verifier: 'myotis',
      // The optimistic block is read right after the call.
      run: async () => {
        const rec = await adapters.myotisCall({ to, data, block: 'latest' });
        if (!rec?.error && rec?.status === 'revert' && typeof rec.dataHex === 'string') {
          // Bytes as the core reads them, `0x` and whole bytes: anything
          // else (an odd digit, `0X`) has no byte form.
          return isHexData(rec.dataHex) ? { revert: rec.dataHex } : { failure: 'invalid_argument' };
        }
        if (rec?.error || rec?.status !== 'ok' || typeof rec.resultHex !== 'string') {
          return { failure: 'error' };
        }
        const status = adapters.myotisStatus() || {};
        return {
          result_hex: rec.resultHex,
          optimistic_block_number: status.optimisticBlockNumber ?? null,
        };
      },
    };
  }
  throw refused();
}

/**
 * PRIVATE MODE GUARD (Colibri store, #1058): runs a verified operation, a
 * Colibri one in the async context of the window it may serve. Colibri
 * keeps a private window's reads in memory instead of <userData>/colibri
 * when that context is private (ens/colibri-resolver.js), and refuses one
 * whose private session has ended. The core's request names the requests
 * of main's it serves (`serves`, freedom-core #285), and the client tells
 * from them, as `context.private` and `context.privateSession`
 * (service-client.js `privacyOf`): true when one of them was sent for a
 * private window, or when it names none main knows, and the session they
 * were sent in. Without `private`, the operation counts as private;
 * without a session, it is refused. The marker is set either way: the
 * handler may run in a context that says nothing about the request (the
 * one the core process was started from). Shared with chain data's
 * executor, whose Colibri reads are the only ones left: naming runs no
 * Colibri operation (#1076), so here it only ever runs a Myotis one as it
 * is.
 */
function runVerified(verifier, run, context) {
  if (verifier !== 'colibri') return run();
  const isPrivate = context?.private !== false;
  return runWithLogContext(isPrivate, run, isPrivate ? context?.privateSession : null);
}

/** The reply as it will be sent: one over the cap, or one JSON can't
 * carry, is a failure. */
function bounded(reply) {
  let json;
  try {
    json = JSON.stringify(reply);
  } catch {
    return { failure: 'error' };
  }
  if (json === undefined) return { failure: 'error' };
  return Buffer.byteLength(json, 'utf8') + ENVELOPE_BYTES > MAX_REPLY_BYTES
    ? { failure: 'too_large' }
    : reply;
}

/**
 * Registers `shell.verified` on `client`.
 *
 * @param {import('./core-client').CoreClient} client
 * @param {import('./naming-config').NamingConfig} config - the current
 *   generations
 * @param {object} [deps] - running: the operations running per verifier,
 *   shared with chain data's executor; test seam: adapters
 */
function registerNamingVerified(client, config, deps = {}) {
  const adapters = deps.adapters || defaultAdapters();
  const running = deps.running || { myotis: 0, colibri: 0 };

  client.handle('shell.verified', (params, context) => {
    const { signal } = context;
    const generation = params.generations?.lifecycle;
    if (!Number.isSafeInteger(generation) || generation < config.generations.lifecycle) {
      throw new ShellError('stale_generation');
    }
    const { verifier, run } = operation(params, adapters);
    if (running[verifier] >= MAX_PER_VERIFIER) return { failure: 'unavailable' };
    running[verifier] += 1;
    // The whole operation, which never rejects: it runs on to its end
    // whoever waits for it.
    const done = Promise.resolve()
      .then(() => runVerified(verifier, run, context))
      .then(bounded, (err) => ({ failure: failureClass(err) }))
      .finally(() => {
        running[verifier] -= 1;
      });
    return withDeadline(params, signal, (within) => unlessAborted(done, within));
  });

  return { running };
}

module.exports = {
  registerNamingVerified,
  runVerified,
  myotisUnavailableReason,
  MAX_PER_VERIFIER,
  MAX_REPLY_BYTES,
  ENVELOPE_BYTES,
};

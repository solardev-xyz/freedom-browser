/**
 * Main's executors for the chain thread's I/O (freedom-core design 0005,
 * Requests the core makes, Transport and Main's pool): `shell.rpc` with
 * `policy: "plain"`. Naming's requests share it; the chain thread's carry
 * one `generation`, where naming's carry `generations` (`isChainRequest`).
 *
 * - **`{ not_sent: true }`** answers a request main performed nothing for:
 *   its chain's generation is no longer current or its endpoint reference
 *   unknown, the core cancelled it before its exchange started, or its
 *   endpoint was refused before connecting (the endpoint policy, the onion
 *   gate). It proves no byte of the request left main, which the core's
 *   broadcast outcomes rely on, so nothing else is answered with it.
 * - **Errors** are the chain thread's closed set of transport failures,
 *   with no text and no `data`. Anything else closes the core, so every
 *   failure is mapped into the set (`chainHandler`).
 * - **Main's pool:** a body is charged as it is read; past the pool, the
 *   exchange is `busy`.
 * - **Main's broadcast record:** an exchange that sends a raw transaction
 *   marks the record of each broadcast of it in flight, as it starts
 *   (chain-broadcasts.js).
 */

const dns = require('node:dns');
const { JsonText, ShellError } = require('./core-client');
const { fetchLoop, makeHop, withDeadline, isOk, redirectAllowed } = require('./naming-shell');
const { validateRpcUrl } = require('../networks/network-registry');
const { boundLookups } = require('../networks/local-addresses');

/**
 * An exchange's reply, `{ status, body }` with the body as base64, written
 * as JSON once, around the body ({@link JsonText}): the same text
 * JSON.stringify of that object writes, since a status is an integer and
 * base64 needs no escape, without stringifying, measuring and re-encoding
 * a body of up to 18 MiB on main's thread.
 */
function bodyReply(status, body) {
  return new JsonText([
    `{"status":${JSON.stringify(status)},"body":"`,
    body.toString('base64'),
    '"}',
  ]);
}

/** The largest answer main reads for chain data (deviation
 * `response-caps`): an `html()` document at its 8 MiB limit, as hex in a
 * JSON-RPC answer, with room for envelopes. */
const ANSWER_BYTES = 18 * 1024 * 1024;
/** The chain thread's transport failures that main sends. The core also
 * takes `deadline`, which main never sends: its deadline is `timeout`. */
const CHAIN_FAILURES = new Set([
  'timeout',
  'network',
  'refused',
  'too_large',
  'busy',
  'cancelled',
  'stale_generation',
]);
/** Main performed nothing: no byte of the request left it. */
const NOT_SENT = Object.freeze({ not_sent: true });

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether one of the core's requests is the chain thread's: naming's
 * carry `generations`, one per scope (design 0004). */
function isChainRequest(params) {
  return !isObject(params.generations);
}

/** A failure as the chain thread takes it: a code of its set as it is;
 * otherwise `cancelled` once the core cancelled, or `network`, which may
 * have followed a send. */
function chainFailure(err, signal) {
  if (err instanceof ShellError && CHAIN_FAILURES.has(err.code)) return err;
  return new ShellError(signal.aborted ? 'cancelled' : 'network');
}

/** `handler`, with every failure in the chain thread's set. */
function chainHandler(handler) {
  return async (params, context) => {
    try {
      return await handler(params, context);
    } catch (err) {
      throw chainFailure(err, context.signal);
    }
  };
}

/** The cap the core asks an answer to keep (`max_bytes`), within main's
 * own; null when it names none. */
function answerCap(maxBytes, cap) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return null;
  return Math.min(maxBytes, cap);
}

// The E2E harness's stand-in for the network behind the chain thread's RPC
// exchanges (test-harness.js, only under FREEDOM_TEST_MODE), as naming's
// (naming-shell.js): inert until the harness enables it, and then used only
// while a spec has set a hop. A spec answers the core's own chain reads
// with it: from APB-4c the core prepares a page's send itself (its estimate
// and its fee quote), so a stand-in for main's quote no longer reaches it.
const testHooks = {};

/**
 * Test only: the E2E harness's hooks (test-harness.js, under
 * FREEDOM_TEST_MODE). `setHop` answers every RPC exchange in the network's
 * place, as `deps.hop` does in unit tests (null puts the network back).
 */
function enableChainShellTestHooks() {
  testHooks.enabled = true;
  return {
    setHop: (hop) => {
      testHooks.hop = typeof hop === 'function' ? hop : undefined;
    },
  };
}

/**
 * Registers the executors on `client`, for the chain thread's requests.
 *
 * @param {import('./core-client').CoreClient} client
 * @param {object} config - main's chain configuration: `endpoint(ref)`, the
 *   `{ url, chainId }` behind a reference it knows (each names one chain's
 *   endpoint), and `generation(chainId)`, the chain's current generation
 * @param {object} [deps] - broadcasts: main's broadcast record
 *   (chain-broadcasts.js); test seams: hop, lookup
 */
function registerChainShell(client, config, deps = {}) {
  const network = deps.hop || makeHop();
  const hop = (url, init) =>
    testHooks.enabled === true && typeof testHooks.hop === 'function'
      ? testHooks.hop(url, init)
      : network(url, init);
  const broadcasts = deps.broadcasts || null;
  // A redirect's DNS check: the lookups a cancel or a deadline left
  // running keep their slots until they settle.
  const lookup = boundLookups(deps.lookup || dns.promises.lookup);
  // The endpoint behind a request's reference while the request runs under
  // its chain's current generation (one main hasn't seen yet is newer,
  // never stale); null otherwise.
  const current = (params) => {
    const endpoint = config.endpoint(params.endpoint);
    if (!endpoint) return null;
    const generation = params.generation;
    if (!Number.isSafeInteger(generation) || generation < config.generation(endpoint.chainId)) {
      return null;
    }
    return endpoint;
  };

  // One exchange, as today's router makes it: no 429 back-off and no
  // repeated attempts; redirects as naming's (deviation `rpc-redirects`),
  // off the endpoint's origin never to this machine or its networks.
  client.handle(
    'shell.rpc',
    chainHandler(async (params, { signal, charge }) => {
      const endpoint = current(params);
      const url = endpoint?.url;
      if (!url || signal.aborted || validateRpcUrl(url) !== null) return NOT_SENT;
      const max = answerCap(params.max_bytes, ANSWER_BYTES);
      if (params.policy !== 'plain' || typeof params.body !== 'string' || max === null) {
        throw new ShellError('refused');
      }
      // From here the body may leave main.
      broadcasts?.exchanging(endpoint.chainId, params.body);
      const origin = new URL(url).origin;
      let hops = 0;
      try {
        const response = await withDeadline(params, signal, (within) =>
          fetchLoop(url, params.body, {
            hop: (target, options) => {
              hops += 1;
              return hop(target, options);
            },
            allowed: (location) => redirectAllowed(location, origin, { lookup, signal: within }),
            signal: within,
            plain: true,
            // A non-2xx answer is `HTTP <status>`, its body unread.
            read: isOk,
            max,
            // Only the bytes received count against `max`, as `main`'s
            // router reads an answer (#1650's `readBoundedJson`): failing
            // a declared length at the headers ends an answer sooner than
            // `main` does, which can change the endpoint a quorum hears.
            declared: false,
            charge,
          })
        );
        return bodyReply(response.status, response.body);
      } catch (err) {
        // The onion gate refused the first hop before its request existed.
        if (hops === 1 && err?.unsent) return NOT_SENT;
        throw err;
      }
    }),
    { when: isChainRequest }
  );
}

module.exports = {
  registerChainShell,
  enableChainShellTestHooks,
  bodyReply,
  isChainRequest,
  chainHandler,
  NOT_SENT,
  ANSWER_BYTES,
};

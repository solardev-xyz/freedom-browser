'use strict';

/**
 * The one read boundary (#1571, Codex round 38). It is the only place that
 * names the node endpoints whose answers carry what a payment ask stands on:
 *
 * - the batch list `/stamps` and one batch `/stamps/<id>`;
 * - a batch as the chain holds it, `/batches/<id>`;
 * - the wallet `/wallet` and the chequebook `/chequebook/address`,
 *   `/chequebook/balance`;
 * - the prices `/v0/storage/quote` and `/v0/settlement/deposit`.
 *
 * Every transport in main that can carry those reads goes through it:
 * - main's own reads (ant-storage-api.js) use `readers()`;
 * - the core's reads go through swarm-shell.js. These are Storage's list,
 *   a site's `swarm_getStorageStatus`, and the agent's batch choice and
 *   inspection.
 * - the agent's diagnostic GETs go through node-request-controller.js.
 *
 * The core also reads a batch on Gnosis itself for a site's
 * `swarm_addBatch` (its `swarm.describe` and the add's own recheck,
 * page-swarm-core.js): what it answers of the batch asked about goes
 * through here too (`beginBatch`, Codex round 39), never the page's
 * parameter alone, and never as inventory.
 *
 * Each read takes a handle when it is dispatched. The observer gives it its
 * request id and records which backend the read went to. The node's answer,
 * read whole and parsed as JSON, is then recorded the moment it comes, before
 * the caller does anything else with it. The boundary vouches for no more
 * than that: the observer checks each fact it takes from an answer (a
 * decimal balance, a batch's own ID, an integer depth) and takes nothing
 * else. The setup service is the observer
 * (publish-setup-service.js). It keeps only reads of the node it runs now.
 * A site's filtered subset or a page's own claim never reaches it: only the
 * node's own answer to main's request does. A replayed result is never
 * dispatched, so it is never recorded.
 *
 * node-read-boundary.scan.test.js fails if any other file in main names
 * these endpoints, or if a new module dials the node without going through
 * a known transport.
 */

// Loaded when first needed: the core's grammar names these paths, and loads
// this module long before anything is logged.
const log = { warn: (message) => require('../logger').warn(message) };

const PATHS = Object.freeze({
  stamps: '/stamps',
  stamp: (id) => `/stamps/${id}`,
  chainBatch: (id) => `/batches/${id}`,
  wallet: '/wallet',
  chequebookAddress: '/chequebook/address',
  chequebookBalance: '/chequebook/balance',
  quote: '/v0/storage/quote',
  deposit: '/v0/settlement/deposit',
  // The chain's postage price (`currentPrice`), the rate a buy's or a plain
  // extension's price is made of (Codex round 39).
  chainState: '/chainstate',
  // The node's status, and its settlement state on its own: each names the
  // chequebook the node's settlement runs on (Codex round 48).
  node: '/node',
  settlementSwap: '/v0/settlement/swap',
});

// Ant reads a batch ID with or without `0x`, in either case (round 40).
const BATCH_SEGMENT = /^(?:0[xX])?([0-9a-fA-F]{64})$/;
const INTEGER = /^\d{1,30}$/;
const DECIMAL = /^\d{1,78}$/;

/**
 * `path`'s query as Ant reads it (Codex rounds 39, 40): the `named` keys,
 * trimmed, each with one value; any other key is ignored, as Ant ignores it.
 * Null when a named key has two different values (which one Ant reads isn't
 * Freedom's to guess).
 */
function namedQuery(params, named, untrimmed = []) {
  const out = {};
  for (const key of named) {
    // Ant trims a number's value (never a batch ID's); the same value
    // repeated is one value (rounds 40, 41).
    const values = [...new Set(params.getAll(key).map((value) => (untrimmed.includes(key) ? value : value.trim())))];
    if (values.length > 1) return null;
    if (values.length === 1) out[key] = values[0];
  }
  return out;
}

/** A canonical non-negative integer string, or undefined (absent), or null (malformed). */
function canonicalInteger(value) {
  if (value === undefined) return undefined;
  return INTEGER.test(value) ? BigInt(value).toString() : null;
}

/**
 * The boundary read a request is, or null. A read of one batch, the wallet,
 * the chequebook or the chain's state answers the same whatever query it
 * carries (Ant reads none there), so a query changes nothing. A list read
 * with a query may be a subset on a node that reads one (`partial`): what it
 * shows counts, never what it leaves out. A price reads only its named
 * parameters; one whose named parameters are repeated or malformed names no
 * one purchase (`query: null`), though the payer's balances it carries
 * still count (Codex round 39).
 */
function routeOf(method, target) {
  if ((method !== 'GET' && method !== 'PUT') || typeof target !== 'string' || !target.startsWith('/')) return null;
  let url;
  try {
    url = new URL(target, 'http://node.invalid');
  } catch {
    return null;
  }
  const path = url.pathname;
  const params = url.searchParams;
  // The settlement switch's PUT answers the node's settlement state as it
  // runs after the change, the same body its GET gives (Ant v0.5.81
  // status.rs): read as one (Codex round 49). No other PUT is a read.
  if (method === 'PUT') return path === PATHS.settlementSwap ? { name: 'settlementSwap' } : null;
  if (path === PATHS.stamps) return params.size === 0 ? { name: 'stamps' } : { name: 'stamps', partial: true };
  const [, head, segment, extra] = path.split('/');
  if ((head === 'stamps' || head === 'batches') && segment !== undefined && extra === undefined) {
    const id = BATCH_SEGMENT.exec(segment)?.[1]?.toLowerCase();
    if (!id) return null;
    return { name: head === 'stamps' ? 'stamp' : 'chainBatch', id };
  }
  if (path === PATHS.wallet) return { name: 'wallet' };
  if (path === PATHS.chequebookAddress) return { name: 'chequebookAddress' };
  if (path === PATHS.chequebookBalance) return { name: 'chequebookBalance' };
  if (path === PATHS.chainState) return { name: 'chainState' };
  if (path === PATHS.node) return { name: 'node' };
  if (path === PATHS.settlementSwap) return { name: 'settlementSwap' };
  if (path === PATHS.quote) {
    const query = namedQuery(params, ['batchId', 'depth', 'days'], ['batchId']);
    const days = canonicalInteger(query?.days);
    const depth = canonicalInteger(query?.depth);
    const batchId = query?.batchId === undefined ? undefined : BATCH_SEGMENT.exec(query.batchId)?.[1]?.toLowerCase() ?? null;
    if (!query || days == null || depth === null || batchId === null || (batchId === undefined && depth === undefined)) return { name: 'quote', query: null };
    return { name: 'quote', query: { batchId: batchId ?? null, depth: depth ?? null, days } };
  }
  if (path === PATHS.deposit) {
    const query = namedQuery(params, ['amount']);
    if (!query || (query.amount !== undefined && !DECIMAL.test(query.amount))) return { name: 'deposit', query: null };
    return { name: 'deposit', query: { amount: query.amount === undefined ? null : BigInt(query.amount).toString() } };
  }
  return null;
}

let observer = null;

/**
 * The observer: `begin({ url })` returns a read's token (its request id and
 * the backend it went to); `record(token, route, answer)` keeps an answer.
 */
function setObserver(next) {
  observer = next && typeof next.begin === 'function' && typeof next.record === 'function' ? next : null;
}

/** Drops `which` if it is the observer still. */
function clearObserver(which) {
  if (observer === which) observer = null;
}

const backendUrl = (backend) => {
  const url = typeof backend === 'string' ? backend : backend?.url;
  return typeof url === 'string' && url ? url.replace(/\/+$/, '') : null;
};

/**
 * A read being dispatched to `backend` (its URL, or a transport carrying
 * one): its handle, or null if the read is no boundary read or nothing
 * observes. The request id is taken here, so the order is dispatch order.
 */
function begin({ method, path, backend }) {
  const route = routeOf(method, path);
  if (!route || !observer) return null;
  const by = observer;
  try {
    return { observer: by, route, token: by.begin({ url: backendUrl(backend) }) };
  } catch (err) {
    log.warn(`[NodeReads] a read couldn't be started: ${err.message}`);
    return null;
  }
}

/**
 * Waits, for a read of the batch list or of one batch, while the observer
 * samples the list itself (publish-setup-service.js, Codex round 58): a
 * resize's own list, price and checks run as one bounded sequence, and a
 * list another surface reads meanwhile is sampled once it is done. A
 * promise, or null to go at once (any other read, the observer's own, or
 * none observing).
 */
const LISTED = new Set(['stamps', 'stamp', 'chainBatch']);
function gate({ method, path }) {
  const route = routeOf(method, path);
  if (!route || !LISTED.has(route.name) || typeof observer?.gate !== 'function') return null;
  try {
    const wait = observer.gate();
    return wait ? Promise.resolve(wait).catch(() => {}) : null;
  } catch (err) {
    log.warn(`[NodeReads] a read's turn couldn't be checked: ${err.message}`);
    return null;
  }
}

/**
 * The core's own read of one batch (`swarm.describe` or the add's recheck
 * for `swarm_addBatch`), dispatched to `backend`: its handle, or null for an
 * ID that isn't one or with nothing observing. Its answer is settled with
 * `data` from `coreBatchAnswer` (page-swarm-core.js).
 */
function beginBatch({ id, backend }) {
  const batch = typeof id === 'string' ? BATCH_SEGMENT.exec(id)?.[1]?.toLowerCase() : null;
  if (!batch || !observer) return null;
  const by = observer;
  try {
    return { observer: by, route: { name: 'coreBatch', id: batch }, token: by.begin({ url: backendUrl(backend) }) };
  } catch (err) {
    log.warn(`[NodeReads] a read couldn't be started: ${err.message}`);
    return null;
  }
}

/**
 * The node's answer to a boundary read. `data` is the parsed JSON body, given
 * only when the whole body was read; `message` is the node's own error
 * message, if any. A read that failed in transport is
 * `{ ok: false, status: 0, data: null }`.
 */
function settle(handle, { ok = false, status = 0, data = null, message = null } = {}) {
  if (!handle) return;
  const body = data && typeof data === 'object' ? data : null;
  const said = typeof message === 'string' ? message : typeof body?.message === 'string' ? body.message : null;
  const answer = { ok: ok === true, status: Number.isInteger(status) ? status : 0, data: body, message: said };
  try {
    handle.observer.record(handle.token, handle.route, answer);
  } catch (err) {
    log.warn(`[NodeReads] a read's answer couldn't be recorded: ${err.message}`);
  }
}

/** JSON text as an object, or null. */
function parsedBody(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** The path and query a reader asks for, as ant-storage-api.js joins them. */
function withQuery(endpoint, query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `${endpoint}?${text}` : endpoint;
}

// Main's own readers, by name: the path each asks for, from its arguments.
const READS = {
  getNode: () => PATHS.node,
  getStamps: () => PATHS.stamps,
  getChainBatch: (id) => PATHS.chainBatch(id),
  getStamp: (id) => PATHS.stamp(id),
  getWallet: () => PATHS.wallet,
  getChequebookAddress: () => PATHS.chequebookAddress,
  getChequebookBalance: () => PATHS.chequebookBalance,
  getStorageQuote: ({ depth, days, batchId } = {}) => withQuery(PATHS.quote, { batchId, depth, days }),
  getSettlementDeposit: ({ amountPlur } = {}) => withQuery(PATHS.deposit, { amount: amountPlur }),
};

/**
 * `api` with its boundary reads observed: each of READS calls `api`'s own
 * function, and its answer is recorded before the caller sees it. The
 * answer the caller gets carries `read`, the token the observer gave it
 * (none when nothing observes). Production wraps ant-storage-api.js's raw
 * reads (`readers()`); a test wraps its fake node the same way.
 */
function over(api, { backend = () => (typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : null) } = {}) {
  const wrapped = Object.create(api);
  for (const [name, pathOf] of Object.entries(READS)) {
    if (typeof api[name] !== 'function') continue;
    wrapped[name] = (...args) => {
      const run = () => {
        const handle = begin({ method: 'GET', path: pathOf(...args), backend: backend() });
        let call;
        try {
          call = Promise.resolve(api[name](...args));
        } catch (err) {
          call = Promise.reject(err);
        }
        return call.then(
          (res) => {
            settle(handle, res && typeof res === 'object' ? res : {});
            return handle && res && typeof res === 'object' ? { ...res, read: handle.token } : res;
          },
          (err) => {
            settle(handle, {});
            throw err;
          }
        );
      };
      // A list read waits its turn (gate); the observer's own goes at once.
      const wait = gate({ method: 'GET', path: pathOf(...args) });
      return wait ? wait.then(run) : run();
    };
  }
  return wrapped;
}

let production = null;

/** Main's own boundary reads, over the node's transport (ant-storage-api.js). */
function readers() {
  if (!production) {
    const transport = require('./ant-storage-api');
    const { QUOTE_TIMEOUT_MS } = transport;
    const raw = {
      getNode: (opts) => transport.antRequest('GET', PATHS.node, opts),
      getStamps: (opts) => transport.antRequest('GET', PATHS.stamps, opts),
      // A batch as the chain has it (Bee's `/batches/{id}`): its depth there,
      // which the node's own list may not show yet after an unconfirmed resize.
      getChainBatch: (id, opts) => transport.antRequest('GET', PATHS.chainBatch(id), opts),
      // One of the node's batches as its list would show it (Ant's
      // `/stamps/{id}`): read on its own when the list left its balance out
      // (Codex round 64).
      getStamp: (id, opts) => transport.antRequest('GET', PATHS.stamp(id), opts),
      getWallet: (opts) => transport.antRequest('GET', PATHS.wallet, opts),
      getChequebookAddress: (opts) => transport.antRequest('GET', PATHS.chequebookAddress, opts),
      getChequebookBalance: (opts) => transport.antRequest('GET', PATHS.chequebookBalance, opts),
      // Price a new batch (`{ depth, days }`) or an extension of an existing
      // one (`{ batchId, days, depth? }`; a `depth` resizes the batch and
      // keeps its expiry, `days` adds time on top).
      getStorageQuote: ({ depth, days, batchId } = {}, opts = {}) =>
        transport.antRequest('GET', PATHS.quote, { timeoutMs: QUOTE_TIMEOUT_MS, ...opts, query: { batchId, depth, days } }),
      // The chequebook deposit: the target top-up's price, or with
      // `amountPlur` that chosen amount's (Ant v0.5.80+, freedom-hq/ant#332).
      getSettlementDeposit: ({ amountPlur, ...opts } = {}) =>
        transport.antRequest('GET', PATHS.deposit, { timeoutMs: QUOTE_TIMEOUT_MS, ...opts, query: { amount: amountPlur } }),
    };
    production = over(raw, { backend: () => transport.currentNodeUrl() });
  }
  return production;
}

module.exports = { PATHS, routeOf, setObserver, clearObserver, gate, begin, beginBatch, settle, parsedBody, over, readers, READS };

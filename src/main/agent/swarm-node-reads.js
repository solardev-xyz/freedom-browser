'use strict';

/**
 * The agent's reads of the Swarm node that no core method serves
 * (freedom-core design 0015; the SWM-6 to SWM-9 plan's point 12 and PR
 * 8.4), on the core's Swarm backend:
 *
 * - `getGlobalBatch(id)`: a batch as the chain holds it, `GET /batches/<id>`,
 *   and `getChainState()`: `GET /chainstate`, which
 *   swarm-postage-readiness.js reads;
 * - `verifyReachable(reference)`: the publication controller's retrieval
 *   check, `GET /bytes/<reference>`, its body read to the end and dropped.
 *
 * Each is one dial of the node's transport, ant-storage-api.js's `antGet`
 * (PR 8.1: undici on loopback, a remote node on the default session's stack
 * with its GET announced to the Ant API guard), never retried:
 *
 * - a reply outside 2xx throws its status text and body (`<status text>:
 *   <body>`, the body re-serialized when it is JSON, the status text alone
 *   when it is empty), with `status`;
 * - a failure before any reply throws `Request aborted` for an abort, else
 *   the error's message and its cause's;
 * - a 2xx reply is read as JSON (an empty body is null) and checked member
 *   by member: a reply that isn't an object, or one with a member missing or
 *   not of its type, throws one Error naming every member that failed. The
 *   values come back normalized: the batch's ID and owner as lowercase hex
 *   without 0x, its value kept as the integer string; the chain's
 *   `currentPrice` as a number at least 24,000, `minimumValidityBlocks` only
 *   when the node sent it; any other member dropped.
 *
 * Main holds at most 1 MiB of a JSON reply and 64 KiB of an error body;
 * these replies are a few hundred bytes.
 */

const READ_TIMEOUT_MS = 10_000;
// The controller's own bound on the retrieval check (its 30 s `observe`).
const VERIFY_TIMEOUT_MS = 30_000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

const REFERENCE = /^(?:0x)?(?:[0-9a-fA-F]{64}){1,2}$/;
const BATCH_ID = /^(?:0[xX])?[0-9a-fA-F]{64}$/;

const lowerHex = (text) => text.replace(/^0x/i, '').toLowerCase();

/** What a failure before any reply reads as. */
function transportError(err) {
  if (err?.name === 'AbortError') return new Error('Request aborted');
  const cause = err?.cause;
  return new Error(cause?.message ? `${err?.message}: ${cause.message}` : err?.message);
}

/**
 * The reply's body as text, at most `max` bytes of it: past that, the body
 * is cancelled and, with `cut`, the text is what came; without it, the read
 * fails.
 */
async function bodyText(response, signal, max, { cut = false } = {}) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const onAbort = () => reader.cancel(signal.reason).catch(() => {});
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      // A cancelled body ends as if it were done: the abort decides.
      if (signal?.aborted) throw signal.reason;
      if (next.done) break;
      const room = max - total;
      if (next.value.byteLength > room) {
        if (!cut) throw new Error('Swarm node reply too large');
        parts.push(next.value.subarray(0, room));
        total = max;
        reader.cancel().catch(() => {});
        break;
      }
      parts.push(next.value);
      total += next.value.byteLength;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(parts, total).toString('utf8');
}

/** A reply outside 2xx: its status text and body, with `status`. */
async function replyError(response, signal) {
  let raw;
  try {
    raw = await bodyText(response, signal, MAX_ERROR_BYTES, { cut: true });
  } catch {
    // A body that fails midway reads as none.
    raw = '';
  }
  let data;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }
  const bodyMsg = typeof data === 'string' ? data : JSON.stringify(data);
  const statusText = response.statusText ?? '';
  const err = new Error(bodyMsg ? `${statusText}: ${bodyMsg}` : statusText);
  err.status = response.status;
  err.statusText = statusText;
  return err;
}

/**
 * `GET <path>` on the node's transport, bounded by `timeoutMs` in all, its
 * reply read by `read(response, signal)` once it is 2xx.
 */
async function nodeGet(path, timeoutMs, read, { antGet } = {}) {
  const get = antGet || require('../swarm/ant-storage-api').antGet;
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await get(path, { signal });
  } catch (err) {
    throw transportError(err);
  }
  if (response.status < 200 || response.status > 299) throw await replyError(response, signal);
  try {
    return await read(response, signal);
  } catch (err) {
    throw transportError(err);
  }
}

/** A 2xx JSON reply, parsed (an empty body is null). */
async function jsonOf(response, signal) {
  const text = await bodyText(response, signal, MAX_JSON_BYTES);
  return text ? JSON.parse(text) : null;
}

/** The chain's price, at least 24,000; one that isn't an integer reads as 24,000. */
function normalizeCurrentPrice(currentPrice) {
  if (!Number.isInteger(currentPrice)) return 24000;
  if (currentPrice < 24000) return 24000;
  return currentPrice;
}

// Each member's reader: its value, or a TypeError saying what was expected.
function finiteNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError('expected a number');
  return value;
}

function boolean(value) {
  if (typeof value !== 'boolean') throw new TypeError('expected a boolean');
  return value;
}

function integerString(value) {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) throw new TypeError('expected an integer string');
  return value;
}

/** `bytes` bytes of hex, `0x` optional, any case: as lowercase hex without 0x. */
function hexBytes(bytes) {
  const pattern = new RegExp(`^(?:0[xX])?[0-9a-fA-F]{${bytes * 2}}$`);
  return (value) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError(`expected ${bytes} bytes of hex`);
    return lowerHex(value);
  };
}

function price(value) {
  if (typeof value !== 'string') throw new TypeError('expected a string');
  return normalizeCurrentPrice(Number(value));
}

/** A member the node may leave out: absent, it is left out of the value. */
const optional = (read) => Object.assign((value) => read(value), { optional: true });

/**
 * `data` read by `members` (name: reader), in their order, into a value of
 * those members alone; a reply that isn't an object, or any member that
 * fails, throws one Error naming each.
 */
function readMembers(data, members, what) {
  const outOfSchema = (issues) => new Error(`The Swarm node's ${what} reply is out of schema: ${issues}`);
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw outOfSchema('expected an object');
  const value = {};
  const issues = [];
  for (const [name, read] of Object.entries(members)) {
    const member = Object.hasOwn(data, name) ? data[name] : undefined;
    if (read.optional && member === undefined) continue;
    try {
      value[name] = read(member);
    } catch (err) {
      issues.push(`${name}: ${err.message}`);
    }
  }
  if (issues.length) throw outOfSchema(issues.join('; '));
  return value;
}

const GLOBAL_BATCH = {
  batchID: hexBytes(32),
  batchTTL: finiteNumber,
  bucketDepth: finiteNumber,
  depth: finiteNumber,
  immutable: boolean,
  owner: hexBytes(20),
  start: finiteNumber,
  value: integerString,
};

const CHAIN_STATE = {
  block: finiteNumber,
  chainTip: finiteNumber,
  totalAmount: integerString,
  currentPrice: price,
  minimumValidityBlocks: optional(finiteNumber),
};

/** A `/batches/<id>` reply: the batch, or the Error naming what is out of schema. */
function readGlobalBatch(data) {
  return readMembers(data, GLOBAL_BATCH, '/batches');
}

/** A `/chainstate` reply: the chain's state, or the Error naming what is out of schema. */
function readChainState(data) {
  return readMembers(data, CHAIN_STATE, require('../swarm/node-read-boundary').PATHS.chainState);
}

/**
 * The node's reads, over `deps.antGet` (ant-storage-api.js's by default).
 *
 * @param {{ antGet?: Function }} [deps]
 */
function createNodeReads(deps = {}) {
  return Object.freeze({
    /**
     * The batch `id` as the chain holds it, the ID 32 bytes of hex (`0x`
     * optional, any case): refused, undialled, for an ID that isn't one.
     */
    async getGlobalBatch(id) {
      if (typeof id !== 'string' || !BATCH_ID.test(id)) throw new TypeError('Invalid batch ID');
      // A boundary read (node-read-boundary.js): its answer is recorded for the
      // setup service as it comes, before it is read here.
      const data = await nodeGet(require('../swarm/node-read-boundary').PATHS.chainBatch(lowerHex(id)), READ_TIMEOUT_MS, jsonOf, deps);
      return readGlobalBatch(data);
    },

    /** The chain's state. */
    async getChainState() {
      // A boundary read (node-read-boundary.js): the raw postage rate it
      // carries is recorded for the setup service as it comes, before the
      // agent's floor is applied here (Codex round 39).
      return readChainState(await nodeGet(require('../swarm/node-read-boundary').PATHS.chainState, READ_TIMEOUT_MS, jsonOf, deps));
    },

    /**
     * Whether `reference` can be retrieved: true once the whole body has
     * come, each piece dropped as it comes; refused, undialled, for a
     * reference that isn't one.
     */
    async verifyReachable(reference) {
      if (typeof reference !== 'string' || !REFERENCE.test(reference)) {
        throw new TypeError('Invalid reference');
      }
      return nodeGet(`/bytes/${lowerHex(reference)}`, VERIFY_TIMEOUT_MS, async (response, signal) => {
        if (!response.body) return true;
        const reader = response.body.getReader();
        const onAbort = () => reader.cancel(signal.reason).catch(() => {});
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          for (;;) {
            const next = await reader.read();
            if (signal.aborted) throw signal.reason;
            if (next.done) return true;
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      }, deps);
    },
  });
}

const nodeReads = createNodeReads();

module.exports = {
  READ_TIMEOUT_MS,
  VERIFY_TIMEOUT_MS,
  createNodeReads,
  getGlobalBatch: nodeReads.getGlobalBatch,
  getChainState: nodeReads.getChainState,
  verifyReachable: nodeReads.verifyReachable,
  readGlobalBatch,
  readChainState,
};

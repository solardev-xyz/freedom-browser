/**
 * The built-in chains and tokens, which the identity core owns (freedom-core
 * design 0005, "Built-in chains and tokens"; freedom-core #784): one list
 * for every Freedom app, the union of what desktop, the iPhone app and the
 * Android app had built in. Main keeps a copy of the core's answer to
 * `builtins.list`, and the network and token registries take their
 * built-ins from it (network-registry.js, token-registry.js). What is
 * desktop's own stays in `src/shared/`: each chain's logo, short name and
 * routing policy (`chains.json`), and each token's logo and swap link
 * (`tokens.json`). The user's own chains and tokens stay in main's files
 * (design 0013, Q14).
 *
 * - **Each start of the core is read** (`attachCore`), and has a state of
 *   its own: `pending` while its read is under way, `ready` once it
 *   answered a valid list, `failed` when it can't:
 *   - a core whose hello doesn't name `builtins.list` is too old
 *     (`builtins_unsupported`), and isn't asked;
 *   - an answer that isn't a valid list is refused whole
 *     (`builtins_invalid`), and isn't asked again: the list is built into
 *     the core;
 *   - a read that fails otherwise is tried again, after 1, 2, 4, 8 and
 *     16 s; then the start fails (`builtins_unavailable`), logged, and one
 *     read goes on every 30 s on the same core, for everyone. One that
 *     answers makes the start ready, and tells `onChange`'s listeners,
 *     which configure what waited for it.
 * - **Nothing is configured from the registries without a valid list**:
 *   every chain snapshot, endpoint sync and availability change, the
 *   naming policy's with them, goes through one gate (`readyFor`, for the
 *   start it is sent to: a restart waits for its own read, whatever main
 *   holds), and the wallet's chain and token IPC and additions to the
 *   user's chains and tokens wait for the current start (`ready`). A
 *   failed start refuses them with its error.
 *   Until main holds a list the registries list no chain and no token, the
 *   user's own included, so nothing decides an amount or a destination
 *   without the core's list.
 * - **A valid list** names at least Ethereum, whose policy naming reads,
 *   and Gnosis Chain, which the core pins for Safes and Swarm, and each
 *   token's address in canonical EIP-55 form. Every chain's native
 *   currency has 18 decimals: the wallet formats every native amount with
 *   18 (balances, fees, approvals, the Agent's fee), and until it carries
 *   other native decimals end to end (freedom-browser #1665) a list that
 *   names others is refused whole, so no built-in native currency's units
 *   change under a prompt (Codex on freedom-browser #1663, D3). A refused
 *   answer never replaces main's copy.
 * - **A copy that changes** (the first list, or a core that answers
 *   another) tells `onChange`'s listeners: the registries drop their
 *   caches, the balance cache is dropped, and core-process.js refreshes
 *   what was configured from the registries and tells the windows.
 */

// Required when first used, so a module that only reads the copy (a
// registry, a test helper) loads no logger.
const log = {
  error: (...args) => require('../logger').error(...args),
};

const METHOD = 'builtins.list';
const LOG = '[core-builtins]';

/** A failed read's retries, in ms: then the start fails. */
const RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 16000]);
/** After them, one read on the same core this often, until one answers. */
const RETRY_LATER_MS = 30_000;

/** How long `ready` waits at most for a start's outcome (a core that
 * never starts): past it, it fails as unavailable. */
const READY_WAIT_MS = 60_000;

/** Decimals a `10 ** decimals` can still hold, as the core bounds them. */
const MAX_DECIMALS = 36;
const MAX_TEXT = 64;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** The chains a usable list names: Ethereum, whose policy naming reads,
 * and Gnosis Chain, which the core pins for Safes and Swarm (design 0005). */
const REQUIRED_CHAINS = Object.freeze(['1', '100']);

/** Answers that won't change if asked again. */
const PERMANENT_CODES = new Set(['unknown_method', 'forbidden', 'invalid_argument']);

const MESSAGES = Object.freeze({
  builtins_unsupported:
    "The identity core is too old: it doesn't list Freedom's built-in chains and tokens",
  builtins_invalid: "The identity core's list of built-in chains and tokens isn't valid",
  builtins_unavailable: "Freedom couldn't read its built-in chains and tokens from the identity core",
});

// Main's copy: { chains: { [chainId]: chain }, tokens: { [key]: token } }, or
// null before a first valid list. Replaced whole, never changed.
let copy = null;
// Its JSON text, to tell a changed answer from the same one.
let copyText = null;
// The current start of the core: { gen, status, error, attempt, timer }, or
// null between starts. `gen` is the client's generation it answers for.
let start = null;
// The waits for a start's outcome: each { resolve, reject, timer, state },
// `state` the start it waits for, or null for whichever is current.
let waiters = [];
const listeners = new Set();
let attachedCore = null;
// Whether the attached core has given up starting: no start is coming.
let gaveUp = false;
// Whether a start has failed since one was last ready, whichever start: the
// next that is ready tells the listeners, even with the same list, so what
// the failure left unconfigured is configured (a restart included).
let failedSinceReady = false;

function builtinsError(code) {
  return Object.assign(new Error(MESSAGES[code]), { code });
}

function text(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}

function decimals(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

// The only decimals a built-in chain's native currency may have (above).
const NATIVE_DECIMALS = 18;

function chainId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** An explorer's origin: `https`, no path, query, fragment or credentials. */
function explorer(value) {
  if (!text(value) || !value.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    return url.origin === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** An address in canonical EIP-55 form, as the core writes it. */
function checksummed(value) {
  if (typeof value !== 'string' || !ADDRESS.test(value)) return false;
  try {
    return require('ethers').getAddress(value) === value;
  } catch {
    return false;
  }
}

/** A token's key, as the registry writes it (token-registry.js getTokenKey). */
function tokenKey(id, address) {
  return address ? `${id}:${address.toLowerCase()}` : `${id}:native`;
}

/**
 * The core's answer as main's copy, or null when any of it isn't what the
 * core writes: chains keyed by ID, in the registry's network shape; tokens
 * keyed as the registry keys them, each chain's native currency included.
 */
function parse(answer) {
  if (!answer || !Array.isArray(answer.chains) || !Array.isArray(answer.tokens)) return null;
  const chains = {};
  const tokens = {};
  for (const entry of answer.chains) {
    const native = entry?.native;
    if (
      !chainId(entry?.chain_id) ||
      !text(entry.name) ||
      !text(native?.symbol) ||
      !text(native?.name) ||
      native?.decimals !== NATIVE_DECIMALS ||
      !explorer(entry.explorer)
    ) {
      return null;
    }
    const cid = String(entry.chain_id);
    if (Object.hasOwn(chains, cid)) return null;
    chains[cid] = {
      chainId: entry.chain_id,
      chainIdHex: `0x${entry.chain_id.toString(16)}`,
      name: entry.name,
      nativeSymbol: native.symbol,
      nativeCurrency: { name: native.name, symbol: native.symbol, decimals: native.decimals },
      blockExplorer: entry.explorer,
    };
    tokens[tokenKey(entry.chain_id, null)] = {
      chainId: entry.chain_id,
      address: null,
      symbol: native.symbol,
      name: native.name,
      decimals: native.decimals,
    };
  }
  if (!REQUIRED_CHAINS.every((cid) => Object.hasOwn(chains, cid))) return null;
  for (const entry of answer.tokens) {
    if (
      !chainId(entry?.chain_id) ||
      !Object.hasOwn(chains, String(entry.chain_id)) ||
      !checksummed(entry.address) ||
      !text(entry.symbol) ||
      !text(entry.name) ||
      !decimals(entry.decimals)
    ) {
      return null;
    }
    const key = tokenKey(entry.chain_id, entry.address);
    if (Object.hasOwn(tokens, key)) return null;
    tokens[key] = {
      chainId: entry.chain_id,
      address: entry.address,
      symbol: entry.symbol,
      name: entry.name,
      decimals: entry.decimals,
    };
  }
  return { chains, tokens };
}

function changed() {
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      log.error(`${LOG} a listener failed: ${err?.message || err}`);
    }
  }
}

/** The waits `matches` picks end: each resolves, or rejects with `error`. */
function settleWaiters(error = null, matches = () => true) {
  const ending = waiters.filter(matches);
  waiters = waiters.filter((waiter) => !ending.includes(waiter));
  for (const waiter of ending) {
    clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else waiter.resolve();
  }
}

/** `state`'s outcome, if it is still the current start: its waits end. */
function settle(state, status, code = null) {
  if (start !== state) return;
  state.status = status;
  state.error = code ? builtinsError(code) : null;
  if (status === 'failed') failedSinceReady = true;
  if (code) log.error(`${LOG} ${MESSAGES[code]} (${code}); chain data, naming and the wallet's chains stay off`);
  settleWaiters(state.error, (waiter) => waiter.state === state || waiter.state === null);
}

/** `answer` as main's copy: null when it isn't a valid list (the copy
 * stays), else whether the copy changed. */
function take(answer) {
  const next = parse(answer);
  if (!next) return null;
  const nextText = JSON.stringify(next);
  if (nextText === copyText) return false;
  copy = next;
  copyText = nextText;
  return true;
}

/**
 * The core's answer to `builtins.list` taken as main's copy: whether it is
 * a valid list. A valid one that differs from the copy replaces it and
 * tells the listeners; an invalid one leaves the copy as it was.
 */
function adopt(answer) {
  const taken = take(answer);
  if (taken) changed();
  return taken !== null;
}

/** The next read for `state` after a failure, or null when its retries are
 * spent (then one every RETRY_LATER_MS). */
function retryDelay(state) {
  const delay = RETRY_DELAYS_MS[state.attempt];
  state.attempt += 1;
  return delay ?? null;
}

/** One read for `state`, a start of `client`'s core; failures retried. */
async function read(client, state) {
  state.timer = null;
  let answer;
  try {
    answer = await client.request(METHOD, {}, { caller: 'shell' });
  } catch (err) {
    if (start !== state) return;
    if (PERMANENT_CODES.has(err?.code)) {
      settle(state, 'failed', 'builtins_unsupported');
      return;
    }
    const delay = retryDelay(state);
    if (delay === null && state.status === 'pending') settle(state, 'failed', 'builtins_unavailable');
    else if (delay !== null) {
      log.error(`${LOG} reading the built-in chains and tokens failed (${err?.code || 'error'}); trying again`);
    }
    state.timer = setTimeout(() => read(client, state), delay ?? RETRY_LATER_MS);
    state.timer.unref?.();
    return;
  }
  if (start !== state) return;
  const taken = take(answer);
  if (taken === null) {
    settle(state, 'failed', 'builtins_invalid');
    return;
  }
  const recovered = failedSinceReady;
  failedSinceReady = false;
  settle(state, 'ready');
  if (recovered) log.error(`${LOG} the built-in chains and tokens were read after a failure; chain data and naming go on`);
  // A list that changed, or one a failed start now has: what waited for it
  // is configured now.
  if (taken || recovered) changed();
}

/** A new start of the core, as its hello says. */
function begin(client, hello) {
  if (start) clearTimeout(start.timer);
  gaveUp = false;
  const state = { gen: client.current, status: 'pending', error: null, attempt: 0, timer: null };
  start = state;
  const capabilities = Array.isArray(hello?.capabilities) ? hello.capabilities : [];
  if (!capabilities.includes(METHOD)) {
    settle(state, 'failed', 'builtins_unsupported');
    return;
  }
  read(client, state);
}

/**
 * core-process.js: main's copy follows `client`, read at each of its
 * starts. One client at a time; the same one again is a no-op.
 */
function attachCore(client) {
  if (!client || typeof client.on !== 'function' || client === attachedCore) return;
  attachedCore = client;
  gaveUp = false;
  client.on('ready', (hello) => begin(client, hello ?? client.hello));
  // Between starts nothing is ready: the waits for whichever start is
  // current go on to the next; those for the start that ended fail.
  client.on('exit', () => {
    const ended = start;
    if (ended) clearTimeout(ended.timer);
    start = null;
    if (ended) settleWaiters(builtinsError('builtins_unavailable'), (waiter) => waiter.state === ended);
  });
  // A core that gives up has no next start.
  client.on('failed', () => {
    gaveUp = true;
    failedSinceReady = true;
    if (start) clearTimeout(start.timer);
    start = null;
    settleWaiters(builtinsError('builtins_unavailable'));
  });
}

/**
 * Resolves once the current start of the core has answered a valid list;
 * rejects with its error (`code`: `builtins_unsupported`,
 * `builtins_invalid`, `builtins_unavailable`) once it has failed. Between
 * starts it waits for the next, up to `timeoutMs`. Without a core attached
 * (tests, tools), main's copy decides.
 */
function ready({ timeoutMs = READY_WAIT_MS } = {}) {
  if (!attachedCore) {
    return copy ? Promise.resolve() : Promise.reject(builtinsError('builtins_unavailable'));
  }
  if (gaveUp) return Promise.reject(builtinsError('builtins_unavailable'));
  return outcomeOf(start, null, timeoutMs);
}

/**
 * The gate every chain snapshot, endpoint sync and availability change
 * goes through (chain-config.js, naming-config.js): resolves once the
 * start of the core with client generation `gen` has answered a valid
 * list, and rejects when it has failed, or has ended, or isn't the current
 * start. A restart waits for its own read, whatever main's copy holds.
 * Without a core attached (tests, tools), main's copy decides.
 */
function readyFor(gen, { timeoutMs = READY_WAIT_MS } = {}) {
  if (!attachedCore) {
    return copy ? Promise.resolve() : Promise.reject(builtinsError('builtins_unavailable'));
  }
  if (gaveUp || !start || start.gen !== gen) return Promise.reject(builtinsError('builtins_unavailable'));
  return outcomeOf(start, start, timeoutMs);
}

/** `state`'s outcome as a promise: at once when it has one, else a wait
 * for it (`bound`: that start, or null for whichever is current). */
function outcomeOf(state, bound, timeoutMs) {
  if (state?.status === 'ready') return Promise.resolve();
  if (state?.status === 'failed') return Promise.reject(state.error);
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null, state: bound };
    waiter.timer = setTimeout(() => {
      waiters = waiters.filter((w) => w !== waiter);
      reject(builtinsError('builtins_unavailable'));
    }, timeoutMs);
    waiter.timer.unref?.();
    waiters.push(waiter);
  });
}

/** Whether main holds a valid list. */
function hasList() {
  return copy !== null;
}

/** `listener()` after each change to main's copy. */
function onChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
}

/** The built-in chains by ID, in the registry's shape; none without a list. */
function chains() {
  return copy ? { ...copy.chains } : {};
}

/** The built-in tokens by key, each chain's native currency included; none without a list. */
function tokens() {
  return copy ? { ...copy.tokens } : {};
}

/** Tests: no copy and no client; nobody left waiting. The listeners stay:
 * the registries subscribe as they load. */
function _reset() {
  if (start) clearTimeout(start.timer);
  start = null;
  failedSinceReady = false;
  copy = null;
  copyText = null;
  settleWaiters(builtinsError('builtins_unavailable'));
  attachedCore = null;
  gaveUp = false;
}

module.exports = {
  METHOD,
  RETRY_DELAYS_MS,
  RETRY_LATER_MS,
  adopt,
  attachCore,
  ready,
  readyFor,
  hasList,
  onChange,
  chains,
  tokens,
  _reset,
};

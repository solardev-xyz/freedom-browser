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
 * - **Read at each start of the core** (`attachCore`): the list is built
 *   into the core, so every start answers the same one, and a read that
 *   fails leaves main's copy as it was. A copy that changes (the first
 *   read, or a core that answers another list) tells `onChange`'s
 *   listeners: the registries drop their caches, and core-process.js
 *   refreshes what was configured from them.
 * - **Until the first read answers** main has no built-in chain or token:
 *   the registries list only the user's own. What configures the core from
 *   them waits for it first (`whenRead`), bounded, so the core's chain data
 *   and naming don't start without the built-in chains; so do the wallet's
 *   and the chain settings' IPC, and the balance reads.
 * - **An answer is taken whole or not at all:** every chain and token is
 *   checked (IDs, a checksummed-form address, decimals, texts), and one bad
 *   entry or a key listed twice refuses the answer, logged.
 */

// Required when first used, so a module that only reads the copy (a
// registry, a test helper) loads no logger.
const log = {
  error: (...args) => require('../logger').error(...args),
};

const METHOD = 'builtins.list';
const LOG = '[core-builtins]';

/** How long `whenRead` waits for the first read at most: the client's
 * handshake timeout, plus a round trip. */
const READ_WAIT_MS = 12_000;

/** Decimals a `10 ** decimals` can still hold, as the core bounds them. */
const MAX_DECIMALS = 36;
const MAX_CHAIN_ID = Number.MAX_SAFE_INTEGER;
const MAX_TEXT = 64;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// Main's copy: { chains: { [chainId]: chain }, tokens: { [key]: token } }, or
// null before the first read answered. Replaced whole, never changed.
let copy = null;
// Its JSON text, to tell a changed answer from the same one.
let copyText = null;
// The waits for the next outcome of a read (`whenRead`).
let waiters = [];
const listeners = new Set();
let attachedCore = null;
// Whether the attached core has given up starting: no read is coming.
let gaveUp = false;

function text(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TEXT;
}

function decimals(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_DECIMALS;
}

function chainId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_CHAIN_ID;
}

/** An explorer's origin: `https`, no path, query or credentials. */
function explorer(value) {
  if (!text(value) || !value.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    return url.origin === value && !url.username && !url.password;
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
      !decimals(native?.decimals) ||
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
  for (const entry of answer.tokens) {
    if (
      !chainId(entry?.chain_id) ||
      !Object.hasOwn(chains, String(entry.chain_id)) ||
      typeof entry.address !== 'string' ||
      !ADDRESS.test(entry.address) ||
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

function settleWaiters() {
  for (const done of waiters.splice(0)) done();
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

/**
 * The core's answer to `builtins.list` taken as main's copy: whether the
 * copy changed. An answer that isn't one is refused, logged, and leaves the
 * copy as it was. Either way, the waits for a read end.
 */
function adopt(answer) {
  const next = parse(answer);
  if (!next) {
    log.error(`${LOG} the core's built-in chains and tokens aren't well formed; kept what main had`);
    settleWaiters();
    return false;
  }
  const nextText = JSON.stringify(next);
  if (nextText === copyText) {
    settleWaiters();
    return false;
  }
  copy = next;
  copyText = nextText;
  settleWaiters();
  changed();
  return true;
}

/** One read from `client`'s core. Never rejects. */
async function read(client) {
  try {
    adopt(await client.request(METHOD, {}, { caller: 'shell' }));
  } catch (err) {
    log.error(`${LOG} reading the built-in chains and tokens failed (${err?.code || 'error'})`);
    settleWaiters();
  }
}

/**
 * core-process.js: main's copy follows `client`, read at each of its
 * starts. One client at a time; the same one again is a no-op.
 */
function attachCore(client) {
  if (!client || typeof client.on !== 'function' || client === attachedCore) return;
  attachedCore = client;
  gaveUp = false;
  client.on('ready', () => {
    gaveUp = false;
    read(client);
  });
  // A core that gives up answers no read: nothing waits for one.
  client.on('failed', () => {
    gaveUp = true;
    settleWaiters();
  });
}

/**
 * Resolves once main holds the core's list, or once the read under way has
 * failed, or after `timeoutMs`: a caller goes on without built-ins rather
 * than wait for good, and `onChange` tells it when they come. At once when
 * no read can come: no core is attached (core-process.js attaches it as
 * main starts, before any window or IPC), or it has given up.
 */
function whenRead({ timeoutMs = READ_WAIT_MS } = {}) {
  if (copy || !attachedCore || gaveUp) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      waiters = waiters.filter((waiter) => waiter !== done);
      resolve();
    };
    timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    waiters.push(done);
  });
}

/** `listener()` after each change to main's copy. */
function onChange(listener) {
  if (typeof listener === 'function') listeners.add(listener);
}

/** The built-in chains by ID, in the registry's shape; none before the first read. */
function chains() {
  return copy ? { ...copy.chains } : {};
}

/** The built-in tokens by key, each chain's native currency included; none before the first read. */
function tokens() {
  return copy ? { ...copy.tokens } : {};
}

/** Tests: no copy and no client; nobody left waiting. The listeners stay:
 * the registries subscribe as they load. */
function _reset() {
  copy = null;
  copyText = null;
  settleWaiters();
  attachedCore = null;
  gaveUp = false;
}

module.exports = {
  METHOD,
  READ_WAIT_MS,
  adopt,
  attachCore,
  whenRead,
  onChange,
  chains,
  tokens,
  _reset,
};

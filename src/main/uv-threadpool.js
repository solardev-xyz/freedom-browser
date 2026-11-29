/**
 * Size of Node's libuv threadpool in the main process (#514).
 *
 * The pool runs every async `fs` call, `dns.lookup`, zlib and crypto job in
 * main, and native add-ons' async work (Myotis among them). The in-process
 * Radicle node, whose clones and seed connects each held a pool thread for
 * seconds to minutes, made the default of four too small; it now runs in
 * freedom-radicled, and the size stays.
 *
 * libuv reads UV_THREADPOOL_SIZE once, when the pool is first used, so this
 * must run before anything in main queues pool work — it is the first
 * statement in src/main/index.js. An explicit value in the environment
 * wins. Child processes inherit the variable; for them it only sizes a
 * pool that would otherwise default to four.
 */

const DEFAULT_THREADPOOL_SIZE = 16;

function applyThreadpoolSize(env = process.env) {
  if (!env.UV_THREADPOOL_SIZE || !env.UV_THREADPOOL_SIZE.trim()) {
    env.UV_THREADPOOL_SIZE = String(DEFAULT_THREADPOOL_SIZE);
  }
  return env.UV_THREADPOOL_SIZE;
}

module.exports = { applyThreadpoolSize, DEFAULT_THREADPOOL_SIZE };

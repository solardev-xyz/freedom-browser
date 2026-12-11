// The anvil Gnosis fork's lifecycle, shared by the Safe fixtures
// (safe-fixtures.js, safe-phone-fixtures.js) and the Safe fork suite
// (src/main/wallet/safe/__tests__/integration/safe-fork.test.js).
//
// Two things the fixtures got wrong, each failing a Safe spec's status card
// with "Freedom couldn't verify on Gnosis whether this account is activated":
//
// - **The first block.** A fresh fork's first mined block takes long:
//   anvil fetches from the public RPC while it mines it, and every read
//   waits behind it. On CI it was mined 6–8 s after it was due, and the
//   app's first reads, made as it started, waited the whole time, past the
//   core's deadline. Later blocks don't hold reads up. So the app starts
//   once the fork has mined its first block (`waitForFirstBlock`), and a
//   fork that mines none in time fails the fixture.
// - **The previous test's anvil.** A teardown that only sent SIGTERM left the
//   old anvil listening while the next test (a retry, in a new worker)
//   started its own: the old one answered the new fixture's readiness check,
//   then exited, and the app started on a port nobody served. Now the anvil
//   `startAnvilFork` spawns is stopped on every path, a failed start
//   included, and its stop returns only once the process has exited and its
//   port is free (`stopAnvil`); a start waits for the port to be free.
//
// Every wait here is bounded, each request too: a fork that accepts a
// connection and never answers fails the fixture at its deadline.

const net = require('net');
const { spawn } = require('child_process');

// Every anvil this process started and hasn't seen exit. A fixture set-up that
// times out (Playwright's 30 s) never reaches its teardown, and the worker
// then exits: an anvil left behind would keep the port, with its upstream
// proxy (gnosis-fork.js) gone with the worker.
const liveForks = new Set();
process.once('exit', () => {
  for (const proc of liveForks) proc.kill('SIGKILL');
});

function portAccepting(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (accepting) => {
      socket.destroy();
      resolve(accepting);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `promise` settles within `ms`. */
async function within(promise, ms) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** One JSON-RPC call to `url`, aborted after `timeoutMs`, the answer's body
 * included. */
async function jsonRpc(url, method, params = [], timeoutMs = 5_000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
  });
  const { result, error } = await res.json();
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

/** Waits until nothing accepts connections on `port`; false if something
 * still does after `timeoutMs`. */
async function waitForPortFree(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (await portAccepting(port)) {
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
  return true;
}

/**
 * Stops anvil and resolves once it has exited and nothing accepts
 * connections on `port`: SIGTERM, SIGKILL if it is still running after
 * `graceMs`. Throws if it hasn't exited `killWaitMs` after the SIGKILL, or
 * the port is still taken `portWaitMs` after it exited.
 */
async function stopAnvil(proc, port, { graceMs = 5_000, killWaitMs = 5_000, portWaitMs = 5_000 } = {}) {
  // No pid: the spawn itself failed, and there is no process to stop.
  if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
    const exited = new Promise((resolve) => proc.once('exit', resolve));
    proc.kill('SIGTERM');
    if (!(await within(exited, graceMs))) {
      proc.kill('SIGKILL');
      if (!(await within(exited, killWaitMs))) {
        throw new Error(`anvil pid ${proc.pid} hadn't exited ${killWaitMs} ms after SIGKILL`);
      }
    }
  }
  if (port && !(await waitForPortFree(port, portWaitMs))) {
    throw new Error(`port ${port} still accepts connections after anvil pid ${proc.pid} exited`);
  }
}

/**
 * Spawns `anvil --fork-url forkUrl --port port ...args` and resolves once it
 * answers chain 100, with `{ proc, url, forkBlock, stop }`: `forkBlock` its
 * block at start, `stop()` its `stopAnvil`. Waits first for the port to be
 * free. If it isn't ready within `readyTimeoutMs`, or anything else fails
 * after the spawn, anvil is stopped before the error is thrown.
 * `onSpawn(proc)` sees the process first (its output, its exit). `bin` and
 * `env` are for the unit tests' stand-in.
 */
async function startAnvilFork({
  forkUrl,
  port,
  args = [],
  log = () => {},
  onSpawn = () => {},
  readyTimeoutMs = 120_000,
  bin = 'anvil',
  env = process.env,
}) {
  // The previous test's anvil may still be exiting: wait, or its answers
  // would pass for this one's.
  if (await portAccepting(port)) {
    log(`port ${port} accepts connections before anvil starts: waiting for it to be free`);
    if (!(await waitForPortFree(port))) throw new Error(`port ${port} is still in use: anvil can't start`);
  }
  const proc = spawn(bin, ['--fork-url', forkUrl, '--port', String(port), ...args], { env });
  liveForks.add(proc);
  proc.once('exit', () => liveForks.delete(proc));
  let spawnError = null;
  proc.once('error', (err) => {
    spawnError = err;
  });
  log(`anvil spawned, pid ${proc.pid}`);
  const url = `http://127.0.0.1:${port}`;
  const stop = () => stopAnvil(proc, port);
  try {
    onSpawn(proc);
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      if (spawnError) throw spawnError;
      if (proc.exitCode !== null) throw new Error(`anvil exited with ${proc.exitCode}`);
      try {
        const chainId = await jsonRpc(url, 'eth_chainId', [], 2_000);
        if (parseInt(chainId, 16) !== 100) throw new Error(`unexpected chain id ${chainId}`);
        const forkBlock = parseInt(await jsonRpc(url, 'eth_blockNumber', [], 2_000), 16);
        log(`anvil answered eth_chainId 100, at block ${forkBlock}`);
        return { proc, url, forkBlock, stop };
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`anvil fork not ready: ${err.message}`, { cause: err });
        await sleep(500);
      }
    }
  } catch (err) {
    try {
      await stop();
    } catch (stopErr) {
      log(`stopping anvil after a failed start: ${stopErr.message}`);
    }
    throw err;
  }
}

/** Resolves with the first block the fork at `url` mines past `forkBlock`;
 * throws if it mines none within `timeoutMs`, each request bounded by what
 * is left of it. */
async function waitForFirstBlock(url, forkBlock, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const block = parseInt(await jsonRpc(url, 'eth_blockNumber', [], deadline - Date.now()), 16);
      if (block > forkBlock) return block;
    } catch (err) {
      last = err;
    }
    await sleep(250);
  }
  throw new Error(
    `the fork mined no block past ${forkBlock} in ${timeoutMs} ms` + (last ? ` (last: ${last.message})` : '')
  );
}

/** Runs every step, each even if one before it failed, then throws the
 * first failure: a fixture's teardown. */
async function teardown(...steps) {
  let first = null;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      first ??= err;
    }
  }
  if (first) throw first;
}

module.exports = { jsonRpc, portAccepting, waitForPortFree, stopAnvil, startAnvilFork, waitForFirstBlock, teardown };

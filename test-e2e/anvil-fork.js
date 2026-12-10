// The anvil Gnosis fork's lifecycle, shared by the Safe fixtures
// (safe-fixtures.js, safe-phone-fixtures.js).
//
// Two things the fixtures got wrong, each failing a Safe spec's status card
// with "Freedom couldn't verify on Gnosis whether this account is activated":
//
// - **The first block.** A fresh fork's first mined block takes long:
//   anvil fetches from the public RPC while it mines it, and every read
//   waits behind it. On CI it was mined 6–8 s after it was due, and the
//   app's first reads, made as it started, waited the whole time, past the
//   core's deadline. Later blocks don't hold reads up. So the app starts
//   once the fork has mined its first block (`waitForFirstBlock`).
// - **The previous test's anvil.** A teardown that only sent SIGTERM left the
//   old anvil listening while the next test (a retry, in a new worker)
//   started its own: the old one answered the new fixture's readiness check,
//   then exited, and the app started on a port nobody served. Now a teardown
//   waits for anvil to exit (`stopAnvil`), and a start waits for the port to
//   be free (`waitForPortFree`).

const net = require('net');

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

/** Stops anvil and resolves once it has exited: SIGTERM, then SIGKILL if it
 * is still running after `graceMs`. */
async function stopAnvil(proc, graceMs = 5_000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  const timer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
  await exited;
  clearTimeout(timer);
}

/** Resolves with the first block anvil mines past `forkBlock` (its block
 * number at start), or null if none is mined within `timeoutMs`. */
async function waitForFirstBlock(rpc, forkBlock, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const block = parseInt(await rpc('eth_blockNumber'), 16);
      if (block > forkBlock) return block;
    } catch {
      // Not answering yet: try again until the deadline.
    }
    await sleep(250);
  }
  return null;
}

module.exports = { portAccepting, waitForPortFree, stopAnvil, waitForFirstBlock };

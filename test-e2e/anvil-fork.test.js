// Unit coverage for the Safe fixtures' anvil lifecycle (anvil-fork.js), with
// a stand-in `anvil` on PATH and fake JSON-RPC servers: every wait bounded,
// the spawned process stopped on every path, its port free after.

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  jsonRpc,
  portAccepting,
  startAnvilFork,
  stopAnvil,
  teardown,
  waitForFirstBlock,
} = require('./anvil-fork');

// A stand-in for anvil: listens on --port; answers JSON-RPC as chain 100 at
// block 7 unless FAKE_ANVIL_SILENT is set, where it accepts and never
// answers. FAKE_ANVIL_IGNORE_TERM makes it ignore SIGTERM.
const FAKE_ANVIL = `#!/usr/bin/env node
const http = require('http');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
if (process.env.FAKE_ANVIL_IGNORE_TERM) process.on('SIGTERM', () => {});
http.createServer((req, res) => {
  if (process.env.FAKE_ANVIL_SILENT) return;
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { method } = JSON.parse(body);
    const result = method === 'eth_chainId' ? '0x64' : '0x7';
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
  });
}).listen(port, '127.0.0.1');
`;

let binDir;
let bin;

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-anvil-'));
  bin = path.join(binDir, 'anvil');
  fs.writeFileSync(bin, FAKE_ANVIL, { mode: 0o755 });
});

afterAll(() => {
  fs.rmSync(binDir, { recursive: true, force: true });
});

/** startAnvilFork on the stand-in, `env` setting its behaviour. */
const startFake = (options, env = {}) =>
  startAnvilFork({ forkUrl: 'http://127.0.0.1:9', bin, env: { ...process.env, ...env }, ...options });

/** A free loopback port. */
function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** A JSON-RPC server on a free port, `answer(method)` deciding each reply
 * (undefined: never answer). */
async function fakeRpc(answer) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const result = answer(JSON.parse(body).method);
      if (result !== undefined) res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('waitForFirstBlock', () => {
  test('a fork that accepts and never answers fails at the deadline', async () => {
    const rpc = await fakeRpc(() => undefined);
    try {
      const started = Date.now();
      await expect(waitForFirstBlock(rpc.url, 7, 400)).rejects.toThrow('the fork mined no block past 7 in 400 ms');
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await rpc.close();
    }
  });

  test('resolves with the first block past the fork block', async () => {
    let block = 7;
    const rpc = await fakeRpc(() => `0x${(block++).toString(16)}`);
    try {
      await expect(waitForFirstBlock(rpc.url, 7, 5_000)).resolves.toBe(8);
    } finally {
      await rpc.close();
    }
  });

  test('a fork that never mines past its block fails', async () => {
    const rpc = await fakeRpc(() => '0x7');
    try {
      await expect(waitForFirstBlock(rpc.url, 7, 600)).rejects.toThrow('mined no block past 7');
    } finally {
      await rpc.close();
    }
  });
});

describe('jsonRpc', () => {
  test('a request with no answer is aborted after its timeout', async () => {
    const rpc = await fakeRpc(() => undefined);
    try {
      await expect(jsonRpc(rpc.url, 'eth_chainId', [], 200)).rejects.toThrow();
    } finally {
      await rpc.close();
    }
  });
});

describe('startAnvilFork', () => {
  test('answers with the fork block once anvil answers chain 100, and stop frees the port', async () => {
    const port = await freePort();
    const fork = await startFake({ port, readyTimeoutMs: 10_000 });
    expect(fork.forkBlock).toBe(7);
    expect(await portAccepting(port)).toBe(true);
    await fork.stop();
    expect(fork.proc.exitCode !== null || fork.proc.signalCode !== null).toBe(true);
    expect(await portAccepting(port)).toBe(false);
  });

  test('an anvil that never answers is stopped, its port free, when the start gives up', async () => {
    const port = await freePort();
    let spawned = null;
    await expect(
      startFake({ port, readyTimeoutMs: 1_000, onSpawn: (proc) => (spawned = proc) }, { FAKE_ANVIL_SILENT: '1' })
    ).rejects.toThrow('anvil fork not ready');
    expect(spawned.exitCode !== null || spawned.signalCode !== null).toBe(true);
    expect(await portAccepting(port)).toBe(false);
  });

  test('a setup step that throws after the spawn still stops anvil', async () => {
    const port = await freePort();
    let spawned = null;
    await expect(
      startFake({
        port,
        onSpawn: (proc) => {
          spawned = proc;
          throw new Error('setup failed');
        },
      })
    ).rejects.toThrow('setup failed');
    expect(spawned.exitCode !== null || spawned.signalCode !== null).toBe(true);
    expect(await portAccepting(port)).toBe(false);
  });

  test('waits for the previous anvil to leave the port before it starts', async () => {
    const port = await freePort();
    const old = await startFake({ port });
    // The old one leaves 500 ms in: the new start waits for it.
    setTimeout(() => old.stop(), 500);
    const started = Date.now();
    const fork = await startFake({ port });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect(old.proc.exitCode !== null || old.proc.signalCode !== null).toBe(true);
    await fork.stop();
  }, 30_000);
});

describe('stopAnvil', () => {
  test('an anvil that ignores SIGTERM is killed after the grace period', async () => {
    const port = await freePort();
    const fork = await startFake({ port }, { FAKE_ANVIL_IGNORE_TERM: '1' });
    await stopAnvil(fork.proc, port, { graceMs: 300 });
    expect(fork.proc.signalCode).toBe('SIGKILL');
    expect(await portAccepting(port)).toBe(false);
  });

  test('a process that never exits, SIGKILL or not, fails the stop at its bound', async () => {
    const proc = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, kill: jest.fn() });
    await expect(stopAnvil(proc, null, { graceMs: 50, killWaitMs: 100 })).rejects.toThrow(
      "anvil pid 1 hadn't exited 100 ms after SIGKILL"
    );
    expect(proc.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });

  test('a port still taken after the exit fails the stop', async () => {
    const proc = Object.assign(new EventEmitter(), { pid: 1, exitCode: 0, signalCode: null, kill: jest.fn() });
    const server = net.createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      await expect(stopAnvil(proc, server.address().port, { portWaitMs: 300 })).rejects.toThrow(
        'still accepts connections after anvil pid 1 exited'
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('teardown', () => {
  test('runs every step even when one fails, then throws the first failure', async () => {
    const ran = [];
    await expect(
      teardown(
        () => ran.push('a'),
        () => {
          ran.push('b');
          throw new Error('b failed');
        },
        async () => {
          ran.push('c');
          throw new Error('c failed');
        },
        () => ran.push('d')
      )
    ).rejects.toThrow('b failed');
    expect(ran).toEqual(['a', 'b', 'c', 'd']);
  });
});

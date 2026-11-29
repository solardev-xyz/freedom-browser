/**
 * Main's copy of the pending Safe transactions (pending-store.js, design
 * 0013 PRF-6(d)) through the real CoreClient and vault-backend, over fake
 * core processes: the copy belongs to one process. A process that exits is
 * marked ended at once (ServiceClient's `onChildExit`), while the client
 * tells its `exit` only once its output has closed (or drained): from the
 * first, nothing reads the copy (Codex round 3 on #1298). Main writes
 * nothing to the store: the core's Safe steps do.
 */

const os = require('os');
const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');

const mockCore = { client: null };
jest.mock('../../core/core-process', () => ({
  getCoreClient: () => mockCore.client,
}));

const { CoreClient, RESTART_DELAYS_MS } = require('../../core/core-client');
const { encodeFrame, FrameDecoder, Reassembler } = require('../../core/frame');
const pendingStore = require('./pending-store');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const tick = () => new Promise(setImmediate);
const until = async (condition) => {
  for (let i = 0; i < 200 && !condition(); i += 1) await tick();
  expect(condition()).toBe(true);
};
const entry = (hash, signatures = []) => ({ safeTxHash: hash, threshold: 2, signatures });

/**
 * A fake freedom-cored process serving `store` (`{ [index]: entry }`) for
 * `safe_pending.*`, its hello echoing the build's stores. Like Node's
 * ChildProcess it emits 'exit', and 'close' only once `close()` is called.
 */
class FakeProcess extends EventEmitter {
  constructor(store) {
    super();
    this.pid = 4242;
    this.store = store;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.requests = [];
    const decoder = new FrameDecoder();
    const reassembler = new Reassembler();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        for (const frame of decoder.push(chunk)) {
          const delivery = reassembler.push(frame, () => false);
          if (delivery?.type === 'message') this.handle(delivery.message);
        }
        callback();
      },
    });
  }

  handle(message) {
    this.requests.push(message.method);
    const { index } = message.params || {};
    let result;
    switch (message.method) {
      case 'core.hello':
        result = {
          protocol: 2,
          core_version: '0.1.0',
          safe3: true,
          capabilities: ['streams'],
          store_moved: message.params.store_moved,
        };
        break;
      case 'safe_pending.list':
        result = { indices: Object.keys(this.store).map(Number) };
        break;
      case 'safe_pending.get':
        result = {
          entry: this.store[index] ? JSON.parse(JSON.stringify(this.store[index])) : null,
        };
        break;
      default:
        result = {};
    }
    this.stdout.write(encodeFrame({ type: 'response', id: message.id, result }));
    if (message.method === 'core.shutdown') setImmediate(() => this.end());
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.emit('exit', 0, null);
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.emit('close', 1, null);
  }

  kill() {
    setImmediate(() => this.end());
    return true;
  }
}

/** A CoreClient whose processes serve `stores` in turn, its timers run by hand. */
function makeCore(stores) {
  const processes = [];
  const timers = [];
  const client = new CoreClient({
    spawn: () => {
      const child = new FakeProcess(stores[Math.min(processes.length, stores.length - 1)]);
      processes.push(child);
      return child;
    },
    command: '/bin/freedom-cored',
    args: ['serve'],
    log: quietLog,
    shellVersion: 'jest',
    grantRoot: os.tmpdir(),
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
  });
  const runTimers = (ms) => {
    for (const timer of timers.splice(0)) {
      if (!timer.cleared && timer.ms === ms) timer.fn();
      else if (!timer.cleared) timers.push(timer);
    }
  };
  return { client, processes, runTimers };
}

const storeRequests = (child) =>
  child.requests.filter((method) => method.startsWith('safe_pending.'));

beforeEach(() => {
  pendingStore._reset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  jest.restoreAllMocks();
  await mockCore.client?.stop().catch(() => {});
  mockCore.client = null;
});

/**
 * The first process loaded; then it exits, its output still open: the
 * client has marked it ended, and hasn't told its `exit`.
 */
async function exitedWithOutputOpen(first, second) {
  const core = makeCore([first, second]);
  mockCore.client = core.client;
  pendingStore.attachCore(core.client);
  await core.client.start();
  await pendingStore.ready;
  const held = pendingStore.getPending(5);
  expect(held).toEqual(entry('0x05'));
  const told = jest.fn();
  core.client.on('exit', told);
  core.processes[0].emit('exit', 1, null);
  expect(told).not.toHaveBeenCalled();
  return { ...core, held, told };
}

/** Its output closes: the client tells its `exit`, then starts the next process. */
async function restart(core) {
  core.processes[0].close();
  await until(() => core.told.mock.calls.length === 1);
  core.runTimers(RESTART_DELAYS_MS[0]);
  await until(() => core.processes.length === 2 && core.client.state === 'ready');
}

test("from the process's exit, before the client tells it, nothing reads the copy", async () => {
  const core = await exitedWithOutputOpen({ 5: entry('0x05') }, { 5: entry('0x05') });
  expect(pendingStore.getPending(5)).toBeNull();
  expect(pendingStore.listPendingIndexes()).toEqual([]);
  await restart(core);
  await pendingStore.ready;
  // Confirmed as it was by the next process's load: the same object.
  expect(pendingStore.getPending(5)).toBe(core.held);
  // Each process is only read, by its own load.
  expect(storeRequests(core.processes[0])).toEqual(['safe_pending.list', 'safe_pending.get']);
  expect(storeRequests(core.processes[1])).toEqual(['safe_pending.list', 'safe_pending.get']);
});

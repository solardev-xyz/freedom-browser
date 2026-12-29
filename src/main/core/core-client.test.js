const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const path = require('path');
const fs = require('fs');
const os = require('os');
const childProcess = require('child_process');
const {
  CoreClient,
  CoreError,
  JsonParams,
  JsonText,
  ShellError,
  scrubbedEnv,
  SET_A_STORES,
  SWARM_STORES,
  STORES,
  STORE_MOVED,
  requiresStore,
  requiresSafe3,
  STATE_UNKNOWN,
  STATE_UNKNOWN_MESSAGE,
  isStateUnknown,
  _internal: coreInternal,
  RESTART_DELAYS_MS,
  MAX_PENDING,
  MAX_INCOMING,
  POOL_BYTES,
  POOL_EXEMPT_BYTES,
} = require('./core-client');
const { REQUIREMENT_UNMET, validConfinement, confinementLog } = require('./service-client');
const {
  STEP2_REPORT,
  STEP1_FALLBACKS,
  IPC_THROUGH_ACLS,
  NO_NETWORK_RULE,
} = require('../../../test/helpers/cored-windows-confinement');
const {
  encodeBegin,
  encodeCredit,
  encodeFrame,
  frameHeader,
  FrameDecoder,
  Reassembler,
  KIND_BEGIN,
  KIND_CREDIT,
  KIND_FRAGMENT,
  KIND_JSON,
  KIND_LAST,
  MAX_MESSAGE,
  MAX_PAYLOAD,
} = require('./frame');

const tick = () => new Promise(setImmediate);
const MIB = 1024 * 1024;

function rawFrame(kind, payload) {
  const bytes = Buffer.from(payload);
  return Buffer.concat([frameHeader(kind, bytes.length), bytes]);
}

/** `message` as a fragmented response: its begin, then `pieces` fragments,
 * the last of kind 0x11. */
function fragmentFrames(message, pieces = 2) {
  const payload = Buffer.from(JSON.stringify(message));
  const size = Math.ceil(payload.length / pieces);
  const frames = [encodeBegin(message.id, payload.length)];
  for (let offset = 0; offset < payload.length; offset += size) {
    const end = Math.min(payload.length, offset + size);
    frames.push(
      rawFrame(end === payload.length ? KIND_LAST : KIND_FRAGMENT, payload.subarray(offset, end))
    );
  }
  return frames;
}

/**
 * A fake freedom-cored child that answers through a handler. Like Node's
 * ChildProcess it emits 'exit' and then 'close'; `exit(…, { close: false })`
 * holds 'close' back (stdout still open after the process is gone).
 *
 * It reads main's frames as the core does: `requests` holds every message,
 * a fragmented reply once reassembled, `wire` the kind of every frame, and
 * `credits` the 0x13 frames main returned. It gives main's credit back after
 * each fragmented reply, unless `holdCredit` is set.
 */
class FakeCore extends EventEmitter {
  constructor(handler, options = {}) {
    super();
    this.pid = 'pid' in options ? options.pid : 4242;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = null;
    this.exitOnKill = options.exitOnKill ?? true;
    this.failKill = options.failKill ?? false; // kill emits 'error' synchronously
    this.killCalls = 0;
    this.stuck = false; // stdin accepts bytes but never completes writes
    this.held = []; // the write callbacks `stuck` holds back
    this.stallOn = null; // a frame kind whose write turns `stuck` on
    this.requests = [];
    this.wire = [];
    this.credits = 0;
    this.holdCredit = false;
    this.outstanding = new Set(); // the fake's own requests to main
    this.reassembler = new Reassembler();
    const decoder = new FrameDecoder();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        for (const frame of decoder.push(chunk)) {
          this.wire.push(frame.kind);
          if (frame.kind === this.stallOn) {
            this.stallOn = null;
            this.stuck = true;
          }
          const delivery = this.reassembler.push(frame, (id) => this.outstanding.has(id));
          if (delivery?.type === 'credit') this.credits += 1;
          if (delivery?.type !== 'message' && delivery?.type !== 'response') continue;
          const { message } = delivery;
          if (message?.type === 'response') this.outstanding.delete(message.id);
          this.requests.push(message);
          if (delivery.type === 'response' && !this.holdCredit) this.returnCredit();
          handler(message, this);
        }
        if (this.stuck) this.held.push(callback);
        else callback();
      },
      final: (callback) => {
        this.emit('stdin-closed');
        callback();
      },
    });
  }

  reply(message) {
    if (message?.type === 'request') this.outstanding.add(message.id);
    this.stdout.write(encodeFrame(message));
  }

  /** Sends `message`, a response, fragmented. */
  replyFragmented(message, pieces) {
    for (const frame of fragmentFrames(message, pieces)) this.stdout.write(frame);
  }

  /** Completes the writes `stuck` held back, and those after. */
  release() {
    this.stuck = false;
    for (const callback of this.held.splice(0)) callback();
  }

  /** Returns main's credit, as the core does once it has a reply. */
  returnCredit() {
    this.reassembler.grant();
    this.stdout.write(encodeCredit());
  }

  exit(code, signal = null, { close = true } = {}) {
    this.emit('exit', code, signal);
    if (close) setImmediate(() => this.close(code, signal));
  }

  close(code = null, signal = null) {
    this.stdout.end();
    this.emit('close', code, signal);
  }

  kill(signal) {
    this.killCalls += 1;
    if (this.failKill) {
      // Like Node's ChildProcess.kill on EPERM: 'error' before returning.
      this.emit('error', new Error('kill EPERM'));
      return false;
    }
    this.killed = signal;
    if (this.exitOnKill) setImmediate(() => this.exit(null, signal));
    return true;
  }
}

const quietLog = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });

function helloResult(extra = {}) {
  return {
    protocol: 2,
    core_version: '0.1.0',
    capabilities: ['vault.status', 'streams'],
    // The core took the hello's `safe3` (design 0016, C1), which main requires.
    safe3: true,
    ...extra,
  };
}

function helloHandler(extra = () => {}) {
  return (message, core) => {
    if (message.method === 'core.hello') {
      core.reply({ type: 'response', id: message.id, result: helloResult() });
    } else if (message.method === 'core.shutdown') {
      core.reply({ type: 'response', id: message.id, result: {} });
    } else {
      extra(message, core);
    }
  };
}

function makeClient(handlers, options = {}) {
  const children = [];
  let index = 0;
  const spawn = jest.fn(() => {
    const handler = handlers[Math.min(index, handlers.length - 1)];
    index += 1;
    const child = new FakeCore(handler, options.child);
    children.push(child);
    return child;
  });
  const timers = [];
  const log = options.log || quietLog();
  const client = new CoreClient({
    spawn,
    command: options.command ?? '/bin/freedom-cored',
    args: options.args ?? ['serve'],
    log,
    grantRoot: options.grantRoot ?? os.tmpdir(),
    userDataDir: options.userDataDir,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    now: options.now || (() => 0),
    poolBytes: options.poolBytes,
  });
  const runTimers = (ms) => {
    for (const timer of timers.splice(0)) {
      if (!timer.cleared && timer.ms === ms) timer.fn();
      else if (!timer.cleared) timers.push(timer);
    }
  };
  return { client, spawn, children, runTimers, timers, log };
}

/** Starts a client whose core holds every non-control request unanswered. */
async function readyWithHeldRequest(options = {}) {
  const made = makeClient([helloHandler()], options);
  await made.client.start();
  const pending = made.client.request('vault.status').catch((e) => e);
  await tick();
  const held = made.children[0].requests.find((r) => r.method === 'vault.status');
  return { ...made, pending, heldId: held.id };
}

describe('CoreClient', () => {
  test('handshake, request and typed errors', async () => {
    const { client, children, spawn } = makeClient([
      helloHandler((message, core) => {
        if (message.method === 'vault.status') {
          core.reply({ type: 'response', id: message.id, result: { exists: false } });
        } else {
          core.reply({
            type: 'response',
            id: message.id,
            error: { code: 'vault_locked', message: 'Vault is locked' },
          });
        }
      }),
    ]);
    const hello = await client.start();
    expect(hello).toEqual({
      ...helloResult(),
      node_recovery: null,
      store_moved: [],
      confinement: null,
      safe3: true,
    });
    const [command, args, options] = spawn.mock.calls[0];
    expect(command).toBe('/bin/freedom-cored');
    expect(args).toEqual(['serve', '--grant-root', path.resolve(os.tmpdir())]);
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(children[0].requests[0]).toMatchObject({
      type: 'request',
      method: 'core.hello',
      params: { protocol: 2, frames: ['fragment', 'stream'] },
      context: { caller: 'shell' },
    });

    await expect(client.request('vault.status')).resolves.toEqual({ exists: false });
    const error = await client.request('vault.unlock', { password_b64: 'eA==' }).catch((e) => e);
    expect(error).toBeInstanceOf(CoreError);
    expect(error.code).toBe('vault_locked');
    expect(error.message).toBe('Vault is locked');
  });

  // fitsOneFrame (Codex on freedom-browser #1651): the client's own measure
  // of a request it would write now, at the ID the next one takes; before
  // the core is ready, at the widest, as a request waiting for it is
  // measured. Exactly the bytes the request's frame holds.
  test('fitsOneFrame measures a request as it would be framed: the next ID once ready, the widest before', async () => {
    const { client, children } = makeClient([
      helloHandler((message, core) => core.reply({ type: 'response', id: message.id, result: { exists: false } })),
    ]);
    const context = { caller: 'chrome' };
    const framed = (id, text) =>
      Buffer.byteLength(JSON.stringify({ type: 'request', id, method: 'vault.status', params: { text }, context }));
    const fill = (id, under) => 'x'.repeat(MAX_PAYLOAD - framed(id, '') - under);
    // Not ready: the widest ID.
    expect(client.fitsOneFrame('vault.status', { text: fill(Number.MAX_SAFE_INTEGER, 0) }, context)).toBe(true);
    expect(client.fitsOneFrame('vault.status', { text: fill(Number.MAX_SAFE_INTEGER, -1) }, context)).toBe(false);
    await client.start();
    const id = client.current.nextId;
    const exact = fill(id, 0);
    expect(client.fitsOneFrame('vault.status', { text: exact }, context)).toBe(true);
    expect(client.fitsOneFrame('vault.status', { text: `${exact}x` }, context)).toBe(false);
    // What it passes is written whole, at that ID.
    await client.request('vault.status', { text: exact }, context);
    const written = children[0].requests.find((r) => r.method === 'vault.status');
    expect(written.id).toBe(id);
    expect(Buffer.byteLength(JSON.stringify(written))).toBe(MAX_PAYLOAD);
    // Params that can't be serialized don't fit.
    expect(client.fitsOneFrame('vault.status', { n: 1n }, context)).toBe(false);
  });

  // freedom-core #697 (cored 0.47.0): a change's success past one frame is
  // answered `{ reply_too_large: true, state: "unknown", reread }`, which
  // claims nothing about what the call changed. It is no result: the caller
  // gets `state_unknown`, the hints in its data, and the core goes on.
  test("a change's success too large for one frame fails state_unknown, with its reread hints", async () => {
    const reread = { index: 3, address: '0x' + 'ab'.repeat(20) };
    const { client, children } = makeClient([
      helloHandler((message, core) => {
        if (message.method === 'accounts.rename') {
          core.reply({
            type: 'response',
            id: message.id,
            result: { reply_too_large: true, state: 'unknown', reread },
          });
        } else if (message.method === 'approval.forget_account') {
          // Fragmented, as the core may send any reply main takes so.
          core.replyFragmented(
            { type: 'response', id: message.id, result: { reply_too_large: true, state: 'unknown' } },
            3
          );
        } else {
          core.reply({ type: 'response', id: message.id, result: { exists: true } });
        }
      }),
    ]);
    await client.start();
    const error = await client.request('accounts.rename', { index: 3, name: 'x' }).catch((e) => e);
    expect(error).toBeInstanceOf(CoreError);
    expect(error.code).toBe(STATE_UNKNOWN);
    expect(isStateUnknown(error)).toBe(true);
    expect(error.message).toBe(STATE_UNKNOWN_MESSAGE);
    expect(error.data).toEqual({ reason: 'reply_too_large', reread });
    // No hints is none in its data; fragments are taken the same way.
    const forgot = await client.request('approval.forget_account', { wallet_index: 3 }).catch((e) => e);
    expect(forgot.code).toBe(STATE_UNKNOWN);
    expect(forgot.data).toEqual({ reason: 'reply_too_large' });
    // The same connection serves on: nothing about it was a fault.
    await expect(client.request('vault.status')).resolves.toEqual({ exists: true });
    expect(children).toHaveLength(1);
    expect(client.state).toBe('ready');
  });

  test('stateUnknownError: any result with reply_too_large is no success; any other is', () => {
    const { stateUnknownError } = coreInternal;
    for (const result of [
      { reply_too_large: true, state: 'unknown', reread: { index: 1 } },
      { reply_too_large: true, state: 'unknown' },
      // A malformed one is never read as a success either.
      { reply_too_large: true },
      { reply_too_large: true, state: 'committed', grant: {} },
    ]) {
      const error = stateUnknownError(result);
      expect(error).toBeInstanceOf(CoreError);
      expect(error.code).toBe(STATE_UNKNOWN);
    }
    // Hints that aren't an object are left out.
    expect(stateUnknownError({ reply_too_large: true, reread: 'x' }).data).toEqual({
      reason: 'reply_too_large',
    });
    expect(stateUnknownError({ reply_too_large: true, reread: [1] }).data).toEqual({
      reason: 'reply_too_large',
    });
    for (const result of [
      null,
      'unknown',
      [],
      { exists: true },
      { reply_too_large: false, state: 'unknown' },
      { reply_too_large: 'true' },
      { state: 'unknown' },
    ]) {
      expect(stateUnknownError(result)).toBeNull();
    }
    expect(isStateUnknown(null)).toBe(false);
    expect(isStateUnknown(new CoreError('too_large', 'Too large'))).toBe(false);
  });

  // freedom-core design 0012, APR-3: the pinned core (0.51.0, as every core
  // from 0.14.0) requires `grant_root`, the permission files' directory; APB-2
  // moves the dApp file to the core and APB-3 Swarm's and Radicle's
  // (`grant_moved`): x402's too, from X402-2.
  test('the hello names grant_root, absolute and normalized, and the moved files in grant_moved', async () => {
    const profile = path.join(os.tmpdir(), 'freedom-profile');
    const given = `${profile}${path.sep}.${path.sep}x${path.sep}..${path.sep}`;
    const { client, children } = makeClient([helloHandler()], { grantRoot: given });
    expect(client.grantRoot).toBe(path.resolve(profile));
    await client.start();
    const hello = children[0].requests[0];
    expect(hello.method).toBe('core.hello');
    expect(hello.params.grant_root).toBe(path.resolve(profile));
    expect([...hello.params.grant_moved].sort()).toEqual(['dapp', 'radicle', 'swarm', 'x402']);
  });

  // freedom-core design 0013, PRF-8b-lite: the profile's directory, where the
  // core imports the legacy x402-receipts.json from (cored 0.24.0); an older
  // core ignores the member. A client given none names none.
  test('the hello names user_data_dir, absolute and normalized, only when given one', async () => {
    const profile = path.join(os.tmpdir(), 'freedom-user-data');
    const given = `${profile}${path.sep}.${path.sep}x${path.sep}..${path.sep}`;
    const root = path.join(profile, 'freedom');
    const { client, children } = makeClient([helloHandler()], {
      grantRoot: root,
      userDataDir: given,
    });
    expect(client.userDataDir).toBe(path.resolve(profile));
    await client.start();
    const { params } = children[0].requests[0];
    expect(params.user_data_dir).toBe(path.resolve(profile));
    expect(params.grant_root).toBe(path.resolve(root));

    const without = makeClient([helloHandler()]);
    expect(without.client.userDataDir).toBeNull();
    await without.client.start();
    expect(without.children[0].requests[0].params).not.toHaveProperty('user_data_dir');
  });

  // freedom-core design 0017, C1: a `serve` command gets the grant's
  // arguments from the client itself, the hello's own values, so the two
  // can't disagree; a confining core refuses a hello that differs from them.
  test("a serve command gets --grant-root and --user-data-dir, the hello's values", async () => {
    const profile = path.join(os.tmpdir(), 'freedom-user-data');
    const root = path.join(profile, 'freedom');
    const given = (dir) => `${dir}${path.sep}.${path.sep}x${path.sep}..${path.sep}`;
    const { client, children, spawn } = makeClient([helloHandler()], {
      grantRoot: given(root),
      userDataDir: given(profile),
    });
    await client.start();
    const { params } = children[0].requests[0];
    expect(spawn.mock.calls[0][1]).toEqual([
      'serve',
      '--grant-root',
      params.grant_root,
      '--user-data-dir',
      params.user_data_dir,
    ]);
    expect(params.grant_root).toBe(path.resolve(root));
    expect(params.user_data_dir).toBe(path.resolve(profile));
    expect(client.args).toEqual(spawn.mock.calls[0][1]);
  });

  test('without userDataDir, a serve command gets --grant-root alone, after its own arguments', () => {
    const client = new CoreClient({
      spawn: jest.fn(),
      command: '/bin/freedom-cored',
      args: ['serve', '--data-dir', '/p/identity', '--lock-dir', '/locks'],
      grantRoot: `${path.sep}p${path.sep}.${path.sep}`,
    });
    expect(client.args).toEqual([
      'serve',
      '--data-dir',
      '/p/identity',
      '--lock-dir',
      '/locks',
      '--grant-root',
      path.resolve(`${path.sep}p`),
    ]);
  });

  test('grantArgs: false leaves the arguments as given, for a core that knows none (0.22.0)', () => {
    const args = ['serve', '--data-dir', '/p/identity', '--lock-dir', '/locks'];
    const client = new CoreClient({
      spawn: jest.fn(),
      command: '/bin/freedom-cored',
      args,
      grantRoot: os.tmpdir(),
      userDataDir: os.tmpdir(),
      grantArgs: false,
    });
    expect(client.args).toEqual(args);
    // The hello still names both.
    const params = client.service.helloParams(client);
    expect(params.grant_root).toBe(path.resolve(os.tmpdir()));
    expect(params.user_data_dir).toBe(path.resolve(os.tmpdir()));
  });

  test("setArgs sets the next spawn's arguments, the grant's appended, and only between processes", async () => {
    const { client, spawn } = makeClient([helloHandler()]);
    client.setArgs(['serve', '--node-root', 'radicle=/r']);
    await client.start();
    expect(spawn.mock.calls[0][1]).toEqual([
      'serve',
      '--node-root',
      'radicle=/r',
      '--grant-root',
      path.resolve(os.tmpdir()),
    ]);
    expect(() => client.setArgs(['serve'])).toThrow('a freedom-cored process is running');

    const old = new CoreClient({
      spawn: jest.fn(),
      command: '/bin/freedom-cored',
      args: ['serve'],
      grantRoot: os.tmpdir(),
      grantArgs: false,
    });
    old.setArgs(['serve', '--data-dir', '/p']);
    expect(old.args).toEqual(['serve', '--data-dir', '/p']);
  });

  test("only serve gets the grant's arguments, and a caller can't pass them itself", () => {
    const options = { spawn: jest.fn(), command: '/bin/freedom-cored', grantRoot: os.tmpdir() };
    expect(new CoreClient({ ...options, args: ['hold-lock'] }).args).toEqual(['hold-lock']);
    expect(new CoreClient({ ...options, args: null }).args).toBeNull();
    for (const flag of ['--grant-root', '--user-data-dir']) {
      expect(() => new CoreClient({ ...options, args: ['serve', flag, os.tmpdir()] })).toThrow(
        'the core client passes --grant-root and --user-data-dir itself'
      );
    }
  });

  // freedom-core design 0017: the hello's answer carries the confinement the
  // core got, as design 0010 reports it for the services; a core before
  // 0.28.0 sends none.
  test('the hello keeps the confinement report, null when the core sends none', () => {
    const report = {
      mechanism: 'landlock-6+seccomp',
      files: 'enforced',
      exec: 'enforced',
      ipc: 'partial',
      network: 'enforced',
      gaps: ['signals'],
      reasons: {},
    };
    expect(coreInternal.validHello(helloResult({ confinement: report })).confinement).toEqual({
      ...report,
      resolution: null,
    });
    expect(coreInternal.validHello(helloResult()).confinement).toBeNull();
    expect(coreInternal.validHello(helloResult({ confinement: null })).confinement).toBeNull();
  });

  test.each([
    ['a string', 'enforced'],
    ['no mechanism', { files: 'enforced', exec: 'enforced', ipc: 'enforced', network: 'enforced' }],
    [
      'an unknown status',
      {
        mechanism: 'seatbelt',
        files: 'maybe',
        exec: 'enforced',
        ipc: 'enforced',
        network: 'enforced',
      },
    ],
  ])('a confinement report that is %s fails the hello', (_name, confinement) => {
    expect(coreInternal.validHello(helloResult({ confinement }))).toBeNull();
  });

  /**
   * A client on Windows, as core-process.js makes it there, over a core
   * whose hello (cored 0.39.0's) reports `confinement`: `serve` from the
   * resources' freedom-cored.exe, on main's absolute directories (0.39.0
   * refuses relative ones, exit 64).
   */
  const WIN_COMMAND = 'C:\\Program Files\\Freedom\\resources\\freedom-cored\\freedom-cored.exe';
  const WIN_IDENTITY = 'C:\\Users\\u\\AppData\\Roaming\\Freedom\\identity';
  const WIN_LOCKS = 'C:\\Users\\u\\AppData\\Roaming\\Freedom\\locks';
  function windowsClient(confinement) {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    return makeClient(
      [
        (message, core) => {
          if (message.method === 'core.hello') {
            // It exits once main has closed its stdin, as the core does.
            core.once('stdin-closed', () => core.exit(0));
            core.reply({
              type: 'response',
              id: message.id,
              result: helloResult({ core_version: '0.39.0', confinement }),
            });
          } else if (message.method === 'core.shutdown') {
            core.reply({ type: 'response', id: message.id, result: {} });
          }
        },
      ],
      {
        command: WIN_COMMAND,
        args: ['serve', '--data-dir', WIN_IDENTITY, '--lock-dir', WIN_LOCKS],
      }
    );
  }

  describe('on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    afterEach(() => Object.defineProperty(process, 'platform', platform));

    // WSB-9 (freedom-core design 0010, D4): from cored-v0.39.0, `serve`
    // relaunches itself under the restricted token. Main keeps the report's
    // public part, as for every OS's, and logs it.
    test('the step-2 report from cored-v0.39.0: the token and its gaps; no walk, mitigations or memory cap in the public part', async () => {
      const confinement = JSON.parse(STEP2_REPORT);
      // What the core sent besides the public part: the walk (for its own
      // log) and the mitigations.
      const { walk, mitigations, ...reported } = confinement;
      expect(walk).toEqual({
        changed: 5,
        skipped: 0,
        reparse_points: 0,
        linked_outside: 0,
        refused: 0,
        without_acls: 0,
        finished: true,
      });
      expect(mitigations).toEqual({
        dynamic_code: 'set',
        extension_points: 'set',
        image_load: 'set',
      });
      const kept = {
        mechanism: 'restricted-token+job',
        files: 'partial',
        exec: 'partial',
        ipc: 'unavailable',
        network: 'unavailable',
        gaps: ['acl_grants', 'attributes', 'parent_process'],
        reasons: { ipc: IPC_THROUGH_ACLS, network: NO_NETWORK_RULE },
        // Off Linux, no resolution; the core's job has no memory cap.
        resolution: null,
      };
      const valid = validConfinement(confinement);
      expect(valid).toEqual(kept);
      expect(valid).toEqual({ ...reported, resolution: null });
      for (const dropped of ['walk', 'mitigations', 'memory_cap']) {
        expect([dropped, Object.hasOwn(valid, dropped)]).toEqual([dropped, false]);
      }
      expect(confinementLog(valid)).toEqual({
        mechanism: 'restricted-token+job',
        files: 'partial',
        exec: 'partial',
        ipc: 'unavailable',
        network: 'unavailable',
        gaps: ['acl_grants', 'attributes', 'parent_process'],
        resolution: null,
      });
      // The hello, as main validates it.
      expect(
        coreInternal.validHello(helloResult({ core_version: '0.39.0', confinement })).confinement
      ).toEqual(kept);
      // Main's state for the core, on Windows: the hello it keeps names the
      // token.
      const { client, spawn } = windowsClient(confinement);
      await expect(client.start()).resolves.toMatchObject({
        core_version: '0.39.0',
        confinement: kept,
      });
      expect(client.hello.confinement).toEqual(kept);
      const [command, args] = spawn.mock.calls[0];
      expect(command).toBe(WIN_COMMAND);
      expect(args.slice(0, 5)).toEqual([
        'serve',
        '--data-dir',
        WIN_IDENTITY,
        '--lock-dir',
        WIN_LOCKS,
      ]);
      expect([WIN_IDENTITY, WIN_LOCKS].every((dir) => path.win32.isAbsolute(dir))).toBe(true);
      await client.stop();
    });

    // T12: a broker that can't relaunch serves on step 1 itself, and main
    // takes that report too.
    test.each(Object.entries(STEP1_FALLBACKS))(
      'the step-1 fallback from cored-v0.39.0 (%s) is still taken, and named as step 1: the job alone',
      async (_name, fallback) => {
        const { mitigations, ...reported } = fallback;
        expect(mitigations).toBeDefined();
        const valid = validConfinement(fallback);
        expect(valid).toEqual({ ...reported, resolution: null });
        expect(confinementLog(valid)).toEqual({
          mechanism: 'job',
          files: fallback.files,
          exec: 'partial',
          ipc: 'unavailable',
          network: 'unavailable',
          gaps: ['parent_process'],
          resolution: null,
        });
        const { client } = windowsClient(fallback);
        await expect(client.start()).resolves.toMatchObject({
          confinement: { mechanism: 'job', files: fallback.files },
        });
        expect(client.hello.confinement.reasons.files).toBe(fallback.reasons.files);
        await client.stop();
      }
    );
  });

  // freedom-core design 0013, "One writer per store": the build names
  // vault-meta.json's store (PRF-6(a)), the intent journal (PRF-6(b2)), the
  // payment history (PRF-6(c)), safe-pending.json's (PRF-6(d)) and the RPC
  // API keys (PRF-6(e)); the core echoes the names it took, and a core
  // before 0.23.0 answers none. The Swarm stores (design 0015, D3) are a
  // store name too, which every build's hello names: the core is the only
  // Swarm backend.
  test("the hello names the build's stores in store_moved, and an absent echo is none", async () => {
    expect(SET_A_STORES).toEqual([
      'vault_meta',
      'intents',
      'payments',
      'safe_pending',
      'rpc_api_keys',
    ]);
    expect(SWARM_STORES).toBe('swarm_stores');
    expect(STORES).toEqual([...SET_A_STORES, 'swarm_stores']);
    expect(Object.isFrozen(STORES)).toBe(true);
    expect(STORE_MOVED).toEqual([
      'vault_meta',
      'intents',
      'payments',
      'safe_pending',
      'rpc_api_keys',
      'swarm_stores',
    ]);
    expect(Object.isFrozen(STORE_MOVED)).toBe(true);
    const { client, children } = makeClient([helloHandler()]);
    const hello = await client.start();
    expect(children[0].requests[0].params.store_moved).toEqual([
      'vault_meta',
      'intents',
      'payments',
      'safe_pending',
      'rpc_api_keys',
      'swarm_stores',
    ]);
    expect(hello.store_moved).toEqual([]);
    expect(client.hello.store_moved).toEqual([]);
    for (const echo of [
      [],
      ['vault_meta'],
      ['payments'],
      ['safe_pending'],
      ['rpc_api_keys'],
      ['vault_meta', 'intents'],
      ['vault_meta', 'intents', 'payments', 'safe_pending', 'rpc_api_keys'],
    ]) {
      const echoed = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({ type: 'response', id: m.id, result: helloResult({ store_moved: echo }) }),
      ]);
      expect((await echoed.client.start()).store_moved).toEqual(echo);
    }
  });

  test('a service naming stores sends them and takes an echo of some or none', async () => {
    const echoes = [[], ['payments']];
    for (const echo of echoes) {
      const { client, children } = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({ type: 'response', id: m.id, result: helloResult({ store_moved: echo }) }),
      ]);
      client.service = coreInternal.coreService(['payments']);
      const hello = await client.start();
      expect(children[0].requests[0].params.store_moved).toEqual(['payments']);
      expect(hello.store_moved).toEqual(echo);
      expect(Object.isFrozen(hello.store_moved)).toBe(true);
    }
    const all = coreInternal.validHello(helloResult({ store_moved: [...STORES] }), STORES);
    expect(all.store_moved).toEqual(STORES);
  });

  test.each([
    ['a store not sent', ['payments'], ['vault_meta']],
    ['a store named twice', ['payments'], ['payments', 'payments']],
    ['a non-array', ['payments'], 'payments'],
    ['null', ['payments'], null],
    ['a non-string', ['payments'], [7]],
    ['an unknown name', [], ['history']],
    ['more names than stores', STORES, [...STORES, 'payments']],
  ])('an echo with %s fails the hello', async (_name, sent, echo) => {
    expect(coreInternal.validHello(helloResult({ store_moved: echo }), sent)).toBeNull();
    const { client, children, spawn } = makeClient([
      (m, core) =>
        m.method === 'core.hello' &&
        core.reply({ type: 'response', id: m.id, result: helloResult({ store_moved: echo }) }),
    ]);
    client.service = coreInternal.coreService(sent);
    const ready = jest.fn();
    client.on('ready', ready);
    client.start().catch(() => {});
    await tick();
    expect(children[0].killed).toBe('SIGKILL');
    await tick();
    await tick();
    expect(ready).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    await client.stop();
  });

  // The core is the only Swarm backend (design 0015, D3): every build's
  // hello names the Swarm stores, packaged or not, and main's store modules
  // send the core their every op.
  describe("every build's hello names swarm_stores", () => {
    function built(packaged) {
      let made;
      jest.isolateModules(() => {
        jest.doMock('electron', () => ({ app: { isPackaged: packaged } }), { virtual: true });
        const isolated = require('./core-client');
        const client = new isolated.CoreClient({
          spawn: jest.fn(),
          command: '/bin/freedom-cored',
          args: ['serve'],
          log: quietLog(),
          grantRoot: os.tmpdir(),
          shellVersion: 'jest',
        });
        made = { client, isolated };
        jest.dontMock('electron');
      });
      return made;
    }

    test.each([false, true])(
      "the build's hello names set A and swarm_stores, packaged: %s, and takes their echo",
      async (packaged) => {
        const { client, isolated } = built(packaged);
        const sent = client.service.helloParams(client).store_moved;
        expect(sent).toEqual([...SET_A_STORES, 'swarm_stores']);
        expect(isolated.swarmStoresNamed).toBeUndefined();
        // The core's echo of both is a valid hello; an echo without the Swarm
        // stores reads as their not being taken, and their requests fail
        // requirement_unmet in main.
        expect(client.service.validHello(helloResult({ store_moved: sent }))).not.toBeNull();
        const without = client.service.validHello(helloResult({ store_moved: [...SET_A_STORES] }));
        expect(without).not.toBeNull();
        expect(requiresStore('swarm_stores')(without)).toBe(false);
      }
    );

    test("a hello naming swarm_stores takes the core's echo of it, and holds the store's requests to it", async () => {
      const chosen = STORE_MOVED;
      for (const echo of [[], [...SET_A_STORES], [...chosen], ['swarm_stores']]) {
        const { client, children } = makeClient([
          (m, core) =>
            m.method === 'core.hello' &&
            core.reply({ type: 'response', id: m.id, result: helloResult({ store_moved: echo }) }),
        ]);
        client.service = coreInternal.coreService(chosen);
        const hello = await client.start();
        expect(children[0].requests[0].params.store_moved).toEqual([...chosen]);
        expect(hello.store_moved).toEqual(echo);
        expect(requiresStore('swarm_stores')(hello)).toBe(echo.includes('swarm_stores'));
      }
      // A hello without it (a test's choice) takes no echo of it: main never
      // sent it.
      expect(
        coreInternal.validHello(helloResult({ store_moved: ['swarm_stores'] }), SET_A_STORES)
      ).toBeNull();
    });
  });

  test('requiresStore refuses an unknown store and holds a request to a hello that echoed it', () => {
    for (const name of ['history', '', undefined, 'VAULT_META']) {
      expect(() => requiresStore(name)).toThrow(TypeError);
    }
    const requires = requiresStore('payments');
    expect(requires({ store_moved: ['payments'] })).toBe(true);
    expect(requires({ store_moved: ['vault_meta', 'payments'] })).toBe(true);
    expect(requires({ store_moved: [] })).toBe(false);
    expect(requires({ store_moved: ['vault_meta'] })).toBe(false);
    expect(requires({})).toBe(false);
    expect(requires(null)).toBe(false);
    expect(requires(undefined)).toBe(false);
    expect(requires({ store_moved: 'payments' })).toBe(false);
    for (const store of STORES) expect(requiresStore(store)({ store_moved: [store] })).toBe(true);
  });

  describe("SAFE-3's safe3 (freedom-core design 0016, C1)", () => {
    test.each([false, true])("the build's hello always declares safe3 (packaged: %s)", (packaged) => {
      jest.isolateModules(() => {
        jest.doMock('electron', () => ({ app: { isPackaged: packaged } }));
        try {
          const { CoreClient: Isolated } = require('./core-client');
          const client = new Isolated({
            spawn: jest.fn(),
            command: '/bin/freedom-cored',
            args: ['serve'],
            log: quietLog(),
            grantRoot: os.tmpdir(),
            shellVersion: 'jest',
          });
          const params = client.service.helloParams(client);
          expect(params.safe3).toBe(true);
          // Nothing else of the hello changes with it.
          const { safe3: _safe3, ...rest } = params;
          expect(Object.keys(rest)).toEqual([
            'protocol',
            'shell_version',
            'auto_lock_ms',
            'frames',
            'grant_root',
            'grant_moved',
            'store_moved',
          ]);
        } finally {
          jest.dontMock('electron');
        }
      });
    });

    test('the echo is required: true is taken; absent (a core before 0.32.0) or anything else fails the hello', () => {
      const valid = (result) => coreInternal.validHello(helloResult(result), STORE_MOVED);
      expect(valid({ safe3: true }).safe3).toBe(true);
      // A core before 0.32.0 ignores the field: with no Safe path left in
      // main, it is refused.
      const { safe3: _safe3, ...without } = helloResult();
      expect(coreInternal.validHello(without, STORE_MOVED)).toBeNull();
      for (const echo of [undefined, false, null, 'true', 1, {}]) {
        expect(valid({ safe3: echo })).toBeNull();
      }
    });

    test.each([
      ['absent (a core before 0.32.0)', false],
      ['false', true],
    ])('a core whose echo is %s fails the handshake: no request goes to it', async (_name, present) => {
      const log = quietLog();
      const { client, children } = makeClient(
        [
          (m, core) => {
            if (m.method !== 'core.hello') return;
            const { safe3: _safe3, ...without } = helloResult();
            core.reply({ type: 'response', id: m.id, result: present ? { ...without, safe3: false } : without });
          },
        ],
        { log }
      );
      client.service = coreInternal.coreService(STORE_MOVED);
      const started = client.start().then(
        () => 'started',
        () => 'refused'
      );
      for (let i = 0; i < 100 && log.error.mock.calls.length === 0; i += 1) await new Promise(setImmediate);
      expect(log.error).toHaveBeenCalledWith('[Core] invalid core.hello result');
      // A protocol fault: the process is killed, its hello never taken.
      expect(children[0].killed).toBeTruthy();
      expect(client.hello).toBeFalsy();
      expect(children[0].requests.map((r) => r.method)).toEqual(['core.hello']);
      await client.stop();
      expect(await started).toBe('refused');
    });

    test("the client takes a core that echoes it, and requiresSafe3 lets a request to it go", async () => {
      const { client, children } = makeClient([
        (m, core) => {
          if (m.method === 'core.hello') {
            core.reply({ type: 'response', id: m.id, result: helloResult({ safe3: true }) });
          } else {
            core.reply({ type: 'response', id: m.id, result: {} });
          }
        },
      ]);
      client.service = coreInternal.coreService(STORE_MOVED);
      const hello = await client.start();
      expect(children[0].requests[0].params.safe3).toBe(true);
      expect(hello.safe3).toBe(true);
      expect(requiresSafe3(hello)).toBe(true);
      const outcome = await client.request('safe.propose', {}, { caller: 'shell' }, { requires: requiresSafe3 });
      expect(outcome).toEqual({});
      expect(children[0].requests.map((r) => r.method)).toEqual(['core.hello', 'safe.propose']);
      expect(requiresSafe3({ safe3: true })).toBe(true);
      for (const hello of [{ safe3: false }, {}, null, undefined, { safe3: 'true' }]) {
        expect(requiresSafe3(hello)).toBe(false);
      }
    });
  });

  test('a store request with requires fails requirement_unmet on a hello without its echo', async () => {
    const { client, children } = makeClient([
      helloHandler((message, core) => {
        core.reply({ type: 'response', id: message.id, result: { count: 0 } });
      }),
    ]);
    await client.start();
    const options = { requires: requiresStore('payments') };
    const error = await client
      .request('payments.get_count', { filters: {} }, { caller: 'shell' }, options)
      .catch((e) => e);
    expect(error.code).toBe(REQUIREMENT_UNMET);
    expect(children[0].requests.map((r) => r.method)).toEqual(['core.hello']);
  });

  test('a client is never made without an absolute grantRoot', () => {
    const options = { spawn: jest.fn(), command: '/bin/freedom-cored', args: ['serve'] };
    for (const grantRoot of [undefined, null, '', 'profile', `.${path.sep}profile`, 7]) {
      expect(() => new CoreClient({ ...options, grantRoot })).toThrow(
        'the core client needs grantRoot, an absolute path'
      );
    }
  });

  test('a client takes userDataDir only as an absolute path', () => {
    const options = {
      spawn: jest.fn(),
      command: '/bin/freedom-cored',
      args: ['serve'],
      grantRoot: os.tmpdir(),
    };
    for (const userDataDir of [null, '', 'profile', `.${path.sep}profile`, 7]) {
      expect(() => new CoreClient({ ...options, userDataDir })).toThrow(
        'the core client takes userDataDir only as an absolute path'
      );
    }
    expect(new CoreClient({ ...options, userDataDir: undefined }).userDataDir).toBeNull();
  });

  test('scrubs the environment', () => {
    expect(
      scrubbedEnv({ PATH: '/bin', NODE_OPTIONS: '--inspect', SECRET: 'x', HOME: '/h' })
    ).toEqual({
      PATH: '/bin',
      HOME: '/h',
    });
  });

  test('a crash rejects pending requests and restarts with backoff', async () => {
    const { client, children, runTimers, pending } = await readyWithHeldRequest();
    children[0].exit(1);
    expect((await pending).code).toBe('core_unavailable');
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    expect(children).toHaveLength(2);
  });

  test('a late reply from a retired child is ignored', async () => {
    const { client, children, runTimers } = makeClient([helloHandler(), helloHandler()]);
    await client.start();
    children[0].exit(1);
    await tick();
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    children[0].reply({ type: 'response', id: 1, result: {} });
    await tick();
    expect(children[1].killed).toBeNull();
    expect(client.state).toBe('ready');
  });

  test('requestTo reaches only the process it names, and never waits', async () => {
    const answer = (message, core) =>
      core.reply({ type: 'response', id: message.id, result: { ok: true } });
    const { client, children, runTimers } = makeClient([
      helloHandler(answer),
      helloHandler(answer),
    ]);
    await client.start();
    const first = client.current;
    expect(await client.requestTo(first, 'vault.status')).toEqual({ ok: true });
    // Exited, not yet retired: request() would wait for the next process,
    // requestTo fails at once.
    expect(client.serves(first)).toBe(true);
    children[0].exit(1, null, { close: false });
    expect(client.serves(first)).toBe(false);
    await expect(client.requestTo(first, 'naming.configure')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
    children[0].close(1);
    await tick();
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    await expect(client.requestTo(first, 'naming.configure')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
    await expect(client.requestTo(null, 'vault.status')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
    expect(children[1].requests.map((m) => m.method)).toEqual(['core.hello']);
    expect(await client.requestTo(client.current, 'vault.status')).toEqual({ ok: true });
  });

  describe("a request's requires: the hello of the process it is written to", () => {
    // A core that answers its hello as `version`, and every other request
    // with the version that answered it.
    const versioned = (version) => (message, core) => {
      if (message.method === 'core.hello') {
        core.reply({
          type: 'response',
          id: message.id,
          result: helloResult({ core_version: version }),
        });
      } else if (message.method === 'core.shutdown') {
        core.reply({ type: 'response', id: message.id, result: {} });
      } else {
        core.reply({ type: 'response', id: message.id, result: { at: version } });
      }
    };
    const from021 = (hello) => hello.core_version === '0.21.0';
    const asked = (child) => child.requests.filter((m) => m.method === 'vault.status').length;
    const requiring = (client, requires) =>
      client.request('vault.status', {}, undefined, { requires });

    test('a ready process whose hello meets it gets the request; otherwise nothing is written, and it fails requirement_unmet', async () => {
      const { client, children } = makeClient([versioned('0.21.0')]);
      await client.start();
      const seen = [];
      const watching = (hello) => {
        seen.push(hello.core_version);
        return true;
      };
      await expect(requiring(client, watching)).resolves.toEqual({ at: '0.21.0' });
      expect(seen).toEqual(['0.21.0']);
      // Refused, a throw, or anything but true.
      const refusals = [
        () => false,
        () => {
          throw new Error('no');
        },
        () => 'yes',
        () => undefined,
      ];
      for (const requires of refusals) {
        const err = await requiring(client, requires).catch((e) => e);
        expect(err).toBeInstanceOf(CoreError);
        expect(err.code).toBe(REQUIREMENT_UNMET);
      }
      expect(asked(children[0])).toBe(1);
      // The connection goes on: the next request is written.
      await expect(client.request('vault.status')).resolves.toEqual({ at: '0.21.0' });
      expect(client.state).toBe('ready');
    });

    test("one waiting while the core restarts is checked against the replacement's hello, never the exited one's the client still holds", async () => {
      const { client, children, runTimers } = makeClient([
        versioned('0.21.0'),
        versioned('0.20.0'),
        versioned('0.21.0'),
      ]);
      await client.start();
      // Exited, not yet retired: the client is starting the next process,
      // and its hello is still the exited one's.
      children[0].exit(1, null, { close: false });
      expect(client.state).toBe('starting');
      expect(client.hello.core_version).toBe('0.21.0');
      const refused = requiring(client, from021).catch((e) => e);
      const plain = client.request('vault.status');
      children[0].close(1);
      await tick();
      runTimers(RESTART_DELAYS_MS[0]);
      expect((await refused).code).toBe(REQUIREMENT_UNMET);
      await expect(plain).resolves.toEqual({ at: '0.20.0' });
      expect([asked(children[0]), asked(children[1])]).toEqual([0, 1]);
      // The other way round: the 0.20.0 core exits while a request waits,
      // and the 0.21.0 one that replaces it gets it.
      children[1].exit(1, null, { close: false });
      expect(client.hello.core_version).toBe('0.20.0');
      const passes = requiring(client, from021);
      children[1].close(1);
      await tick();
      runTimers(RESTART_DELAYS_MS[1]);
      await expect(passes).resolves.toEqual({ at: '0.21.0' });
      expect(asked(children[2])).toBe(1);
    });

    test('requestTo and callStream check the process they name', async () => {
      const { client, children } = makeClient([versioned('0.20.0')]);
      await client.start();
      await expect(
        client.requestTo(client.current, 'vault.status', {}, undefined, { requires: from021 })
      ).rejects.toMatchObject({
        code: REQUIREMENT_UNMET,
      });
      await expect(
        client.callStream('vault.status', {}, undefined, { requires: from021 })
      ).rejects.toMatchObject({
        code: REQUIREMENT_UNMET,
      });
      expect(asked(children[0])).toBe(0);
      await expect(
        client.requestTo(client.current, 'vault.status', {}, undefined, { requires: () => true })
      ).resolves.toEqual({
        at: '0.20.0',
      });
    });
  });

  test('a request past its hang watchdog kills the core, which fails it; one answered clears it', async () => {
    const WATCHDOG = 135_000;
    const answer = (message, core) => {
      if (message.method === 'naming.answered') {
        core.reply({ type: 'response', id: message.id, result: {} });
      }
    };
    const { client, children, runTimers, timers } = makeClient([
      helloHandler(answer),
      helloHandler(answer),
    ]);
    await client.start();
    const gen = client.current;
    await client.requestTo(gen, 'naming.answered', {}, undefined, { watchdogMs: WATCHDOG });
    expect(timers.filter((t) => t.ms === WATCHDOG && !t.cleared)).toEqual([]);
    const hung = client
      .requestTo(gen, 'naming.resolve_content', {}, undefined, { watchdogMs: WATCHDOG })
      .catch((e) => e);
    await tick();
    expect(children[0].killed).toBeNull();
    runTimers(WATCHDOG);
    expect(children[0].killed).toBe('SIGKILL');
    expect((await hung).code).toBe('core_unavailable');
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    expect(children).toHaveLength(2);
  });

  test('request() arms the hang watchdog it is given, from when it is sent', async () => {
    const WATCHDOG = 45_000;
    let hello = null;
    const { client, children, runTimers, timers } = makeClient([
      (message) => {
        if (message.method === 'core.hello') hello = message;
      },
      helloHandler(),
    ]);
    const started = client.start();
    const hung = client
      .request('vault.unlock', {}, { caller: 'shell' }, { watchdogMs: WATCHDOG })
      .catch((e) => e);
    await tick();
    // Waiting for the handshake: nothing sent, and no watchdog yet.
    expect(timers.filter((t) => t.ms === WATCHDOG)).toEqual([]);
    children[0].reply({ type: 'response', id: hello.id, result: helloResult() });
    await started;
    await tick();
    expect(children[0].requests.map((m) => m.method)).toEqual(['core.hello', 'vault.unlock']);
    expect(timers.filter((t) => t.ms === WATCHDOG && !t.cleared)).toHaveLength(1);
    runTimers(WATCHDOG);
    expect(children[0].killed).toBe('SIGKILL');
    expect((await hung).code).toBe('core_unavailable');
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    expect(children).toHaveLength(2);
  });

  // freedom-core design 0015, D13: a Swarm store op that takes a place in
  // the swarm thread's gate may wait 60 s for it and its base before the
  // core runs it (`check` may wait for its fetch's charge, then its fetch,
  // too); the methods stay deadline-less (D5), so only main's watchdog
  // allows it.
  test("a gated Swarm store op is kept past the immediate bound, and its core killed only past D13's waits", async () => {
    const { createSwarmStores, storeWatchdogMs } = require('./swarm-stores');
    const chosen = STORE_MOVED;
    const held = [];
    const handler = (message, core) => {
      if (message.method === 'core.hello') {
        const result = helloResult({ store_moved: [...chosen] });
        core.reply({ type: 'response', id: message.id, result });
      } else if (message.method.startsWith('swarm.')) {
        held.push(message);
      }
    };
    const { client, children, runTimers, timers } = makeClient([handler, handler]);
    client.service = coreInternal.coreService(chosen);
    await client.start();
    const stores = createSwarmStores({ request: (...args) => client.request(...args) });
    const OWNERS = storeWatchdogMs('swarm.identities', 'getOriginIdentityStateWithOwners');
    const CHECK = storeWatchdogMs('swarm.manifest', 'check');
    // A check's five waits (#1160): a place, then each of its two files'
    // charge and fetch.
    expect([OWNERS, CHECK]).toEqual([75_000, 315_000]);
    const armed = (ms) => timers.filter((t) => t.ms === ms && !t.cleared).length;

    // Waiting for a place, answered after 20 s: the immediate bound passes
    // and nothing is killed.
    const waited = stores.identities('getOriginIdentityStateWithOwners', { key: 'k' });
    await tick();
    expect(armed(OWNERS)).toBe(1);
    expect(armed(15_000)).toBe(0);
    runTimers(15_000);
    expect(children[0].killed).toBeNull();
    children[0].reply({
      type: 'response',
      id: held[0].id,
      result: { result_typed: { null: true } },
    });
    await expect(waited).resolves.toBeNull();
    expect(armed(OWNERS)).toBe(0);

    // A check goes with its five waits' bound.
    const check = stores.manifest('check', { key: 'k', url: 'bzz://a/' }).catch((e) => e);
    await tick();
    expect(armed(CHECK)).toBe(1);

    // Silent past its waits and the margin: hung, killed and restarted.
    const hung = stores
      .identities('get-origin-identities', { origin: 'k' }, { caller: 'chrome' })
      .catch((e) => e);
    await tick();
    runTimers(15_000);
    expect(children[0].killed).toBeNull();
    runTimers(OWNERS);
    expect(children[0].killed).toBe('SIGKILL');
    expect((await hung).code).toBe('core_unavailable');
    expect((await check).code).toBe('core_unavailable');
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    expect(children).toHaveLength(2);
  });

  test('a held watchdog counts only the time outside its holds (0012 Steps, APB-4a)', async () => {
    const WATCHDOG = 135_000;
    let clock = 0;
    const { client, children, runTimers, timers } = makeClient([helloHandler()], {
      now: () => clock,
    });
    await client.start();
    let sent = null;
    const hung = client
      .request(
        'eip1193.request',
        {},
        { caller: 'shell' },
        {
          watchdogMs: WATCHDOG,
          onSent: (id, generation) => {
            sent = { id, generation };
          },
        }
      )
      .catch((e) => e);
    await tick();
    expect(sent).toEqual({ id: children[0].requests.at(-1).id, generation: client.current.number });
    const live = () => timers.filter((t) => !t.cleared && t.fn && t.ms !== RESTART_DELAYS_MS[0]);
    // 100 s outside a prompt, then a prompt held (twice over) for an hour.
    clock = 100_000;
    const release = client.holdWatchdog(sent.generation, sent.id);
    const again = client.holdWatchdog(sent.generation, sent.id);
    expect(live().filter((t) => t.ms === WATCHDOG)).toEqual([]);
    clock = 3_700_000;
    release();
    release();
    expect(live().filter((t) => t.ms === 35_000)).toEqual([]);
    again();
    // What it had left: 35 s.
    expect(live().filter((t) => t.ms === 35_000)).toHaveLength(1);
    // Another process's number, or another id, holds nothing.
    client.holdWatchdog(sent.generation + 1, sent.id)();
    client.holdWatchdog(sent.generation, sent.id + 1)();
    expect(children[0].killed).toBeNull();
    runTimers(35_000);
    expect(children[0].killed).toBe('SIGKILL');
    expect((await hung).code).toBe('core_unavailable');
    // Settled: a hold does nothing.
    client.holdWatchdog(sent.generation, sent.id)();
  });

  test('exit codes that mean "do not retry" fail without restarting', async () => {
    for (const code of [64, 74, 75]) {
      const { client, children } = makeClient([helloHandler()]);
      await client.start();
      const failed = new Promise((resolve) => client.once('failed', resolve));
      children[0].exit(code);
      await failed;
      expect(client.state).toBe('failed');
      await expect(client.request('vault.status')).rejects.toMatchObject({
        code: 'core_unavailable',
      });
      expect(children).toHaveLength(1);
    }
  });

  test('exit 76 without a mismatch is retried under the crash policy', async () => {
    const { client, children, runTimers } = makeClient([helloHandler()]);
    await client.start();
    children[0].exit(76);
    await tick();
    expect(client.state).toBe('starting');
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    expect(children).toHaveLength(2);
  });

  test('a protocol mismatch is never retried', async () => {
    // A core that refuses 2 (`data` names the one it speaks), or answers
    // another protocol, 1 or a later one.
    const variants = [
      (m) => ({
        type: 'response',
        id: m.id,
        error: { code: 'protocol_mismatch', message: 'Protocol mismatch', data: { core: 3 } },
      }),
      (m) => ({ type: 'response', id: m.id, result: helloResult({ protocol: 1 }) }),
      (m) => ({ type: 'response', id: m.id, result: helloResult({ protocol: 3 }) }),
    ];
    for (const reply of variants) {
      const { client, children, spawn } = makeClient([
        (m, core) => m.method === 'core.hello' && core.reply(reply(m)),
      ]);
      const failed = new Promise((resolve) => client.once('failed', resolve));
      await expect(client.start()).rejects.toMatchObject({ code: 'core_unavailable' });
      await expect(failed).resolves.toBe('protocol mismatch');
      expect(children[0].killed).toBe('SIGKILL');
      expect(spawn).toHaveBeenCalledTimes(1);
    }
  });

  test('three crashes within a minute give up', async () => {
    const { client, children, runTimers } = makeClient([helloHandler()], { now: () => 1000 });
    await client.start();
    children[0].exit(1);
    await tick();
    runTimers(RESTART_DELAYS_MS[0]);
    await client.whenReady();
    children[1].exit(1);
    await tick();
    runTimers(RESTART_DELAYS_MS[1]);
    await client.whenReady();
    const failed = new Promise((resolve) => client.once('failed', resolve));
    children[2].exit(1);
    await failed;
    expect(children).toHaveLength(3);
  });

  test('protocol violations kill the child', async () => {
    const { client, children } = makeClient([helloHandler()]);
    await client.start();
    children[0].reply({ type: 'response', id: 999, result: {} });
    await tick();
    expect(children[0].killed).toBe('SIGKILL');

    const second = await readyWithHeldRequest();
    second.children[0].reply({
      type: 'response',
      id: second.heldId,
      result: {},
      error: { code: 'busy', message: 'Busy' },
    });
    await tick();
    expect(second.children[0].killed).toBe('SIGKILL');
  });

  test('a missing hello reply times out and is retried', async () => {
    const { client, children, runTimers, spawn } = makeClient([() => {}]);
    const started = client.start().catch((e) => e);
    runTimers(10_000);
    await tick();
    expect(children[0].killed).toBe('SIGKILL');
    await tick();
    expect(client.state).toBe('starting');
    await client.stop();
    expect((await started).code).toBe('core_unavailable');
    runTimers(RESTART_DELAYS_MS[0]);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test('events are emitted', async () => {
    const { client, children } = makeClient([helloHandler()]);
    await client.start();
    const event = new Promise((resolve) =>
      client.once('event', (name, data) => resolve({ name, data }))
    );
    children[0].reply({ type: 'event', event: 'vault.locked', data: { reason: 'auto', epoch: 3 } });
    await expect(event).resolves.toEqual({
      name: 'vault.locked',
      data: { reason: 'auto', epoch: 3 },
    });
  });

  test('stop sends core.shutdown and closes stdin', async () => {
    const { client, children } = makeClient([helloHandler()]);
    await client.start();
    const closed = new Promise((resolve) => children[0].once('stdin-closed', resolve));
    const stopped = client.stop();
    await closed;
    expect(children[0].requests.map((r) => r.method)).toContain('core.shutdown');
    children[0].exit(0);
    await stopped;
    expect(client.state).toBe('stopped');
    await expect(client.request('vault.status')).rejects.toMatchObject({
      code: 'core_unavailable',
    });
  });

  test('stderr JSON lines are forwarded to the log', async () => {
    const { client, children, log } = makeClient([helloHandler()]);
    await client.start();
    children[0].stderr.write('{"level":"warn","msg":"stdin closed","id":4}\nplain text\n');
    await tick();
    expect(log.warn).toHaveBeenCalledWith('[Core] stdin closed', { id: 4 });
    expect(log.info).toHaveBeenCalledWith('[Core]', 'plain text');
  });

  describe('M1: stopping is sticky', () => {
    test('a hello reply after stop() never makes the client ready', async () => {
      let hello = null;
      const { client, children, spawn, runTimers } = makeClient([
        (m) => {
          if (m.method === 'core.hello') hello = m;
        },
      ]);
      const started = client.start().catch((e) => e);
      await tick();
      const closed = new Promise((resolve) => children[0].once('stdin-closed', resolve));
      const stopped = client.stop();
      await closed;
      children[0].reply({ type: 'response', id: hello.id, result: helloResult() });
      await tick();
      expect(client.state).toBe('stopping');
      expect((await started).code).toBe('core_unavailable');
      // Before the handshake, stop() only closes stdin (the core exits on EOF).
      expect(children[0].requests.map((r) => r.method)).toEqual(['core.hello']);
      children[0].exit(0);
      await stopped;
      expect(client.state).toBe('stopped');
      runTimers(RESTART_DELAYS_MS[0]);
      runTimers(10_000);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    test('stop() during restart backoff rejects waiters and never respawns', async () => {
      const { client, children, spawn, runTimers } = makeClient([helloHandler()]);
      await client.start();
      children[0].exit(1);
      await tick();
      const waiting = client.whenReady().catch((e) => e);
      await client.stop();
      expect((await waiting).code).toBe('core_unavailable');
      runTimers(RESTART_DELAYS_MS[0]);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(client.state).toBe('stopped');
    });

    test('every stop() caller settles; start() during stopping is refused', async () => {
      const { client, children } = makeClient([helloHandler()]);
      await client.start();
      const first = client.stop();
      const second = client.stop();
      await expect(client.start()).rejects.toMatchObject({ code: 'core_unavailable' });
      children[0].exit(0);
      await Promise.all([first, second]);
      expect(client.state).toBe('stopped');
      await client.start();
      expect(client.state).toBe('ready');
    });

    test('a core that ignores shutdown is killed after the grace period', async () => {
      const { client, children, runTimers } = makeClient([helloHandler()]);
      await client.start();
      const stopped = client.stop();
      runTimers(3_000);
      expect(children[0].killed).toBe('SIGKILL');
      await stopped;
      expect(client.state).toBe('stopped');
    });
  });

  describe('M2: generations', () => {
    test('a final reply after exit is delivered; events after exit are not', async () => {
      const { client, children, pending, heldId } = await readyWithHeldRequest();
      const events = [];
      client.on('event', (name) => events.push(name));
      children[0].exit(1, null, { close: false });
      children[0].reply({ type: 'event', event: 'vault.locked', data: { reason: 'auto' } });
      children[0].reply({ type: 'response', id: heldId, result: { exists: true } });
      await expect(pending).resolves.toEqual({ exists: true });
      expect(events).toEqual([]);
      children[0].close(1);
    });

    test('requests still pending at close are rejected', async () => {
      const { children, pending } = await readyWithHeldRequest();
      children[0].exit(1, null, { close: false });
      await tick();
      children[0].close(1);
      expect((await pending).code).toBe('core_unavailable');
    });

    test('a hello reply racing the exit never makes the client ready', async () => {
      let hello = null;
      const { client, children } = makeClient([
        (m) => {
          if (m.method === 'core.hello') hello = m;
        },
      ]);
      const ready = jest.fn();
      client.on('ready', ready);
      client.start().catch(() => {});
      await tick();
      children[0].exit(1, null, { close: false });
      children[0].reply({ type: 'response', id: hello.id, result: helloResult() });
      await tick();
      expect(ready).not.toHaveBeenCalled();
      expect(client.state).toBe('starting');
      children[0].close(1);
      await tick();
      await client.stop();
    });

    test('a stuck close is bounded by the drain timer', async () => {
      const { client, children, pending, runTimers } = await readyWithHeldRequest();
      children[0].exit(1, null, { close: false });
      await tick();
      runTimers(2_000);
      expect((await pending).code).toBe('core_unavailable');
      expect(client.state).toBe('starting');
    });

    test('stderr of a retired child is ignored', async () => {
      const { client, children, runTimers, log } = makeClient([helloHandler()]);
      await client.start();
      children[0].exit(1);
      await tick();
      runTimers(RESTART_DELAYS_MS[0]);
      await client.whenReady();
      log.warn.mockClear();
      children[0].stderr.write('{"level":"warn","msg":"ghost"}\n');
      await tick();
      expect(log.warn).not.toHaveBeenCalled();
    });
  });

  describe('M4: pipes and child errors', () => {
    test('a stdin error fails the connection', async () => {
      const { client, children, runTimers } = makeClient([helloHandler()]);
      await client.start();
      children[0].stdin.emit('error', new Error('EPIPE'));
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      await tick();
      runTimers(RESTART_DELAYS_MS[0]);
      await client.whenReady();
      expect(children).toHaveLength(2);
    });

    test('a live child closing stdout fails the connection', async () => {
      const { children, pending, log } = await readyWithHeldRequest();
      children[0].stdout.write(Buffer.from([0, 0, 0, 9, 1, 0x7b]));
      children[0].stdout.end();
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      expect(log.warn).toHaveBeenCalledWith('[Core] stdout closed in the middle of a frame');
      await tick();
      expect((await pending).code).toBe('core_unavailable');
    });

    test('a child error after spawn waits for the real exit', async () => {
      const { client, children, spawn, pending, runTimers } = await readyWithHeldRequest();
      children[0].exitOnKill = false;
      children[0].emit('error', new Error('kill failed'));
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      runTimers(RESTART_DELAYS_MS[0]);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(client.state).toBe('ready');
      children[0].exit(null, 'SIGKILL');
      expect((await pending).code).toBe('core_unavailable');
      runTimers(RESTART_DELAYS_MS[0]);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    test('a spawn failure (no pid) retires the generation', async () => {
      const { client, children, runTimers } = makeClient([() => {}], {
        child: { pid: undefined },
      });
      const started = client.start().catch((e) => e);
      children[0].emit('error', new Error('ENOENT'));
      expect(children[0].killed).toBeNull();
      expect(client.state).toBe('starting');
      runTimers(RESTART_DELAYS_MS[0]);
      expect(children).toHaveLength(2);
      const stopped = client.stop();
      children[1].exit(0);
      await stopped;
      expect((await started).code).toBe('core_unavailable');
    });
  });

  describe('M5: validation', () => {
    const malformed = [
      ['null', () => null],
      ['a scalar', () => 42],
      ['an array', () => [1]],
      ['an unknown type', () => ({ type: 'nope' })],
      ['error: null', (id) => ({ type: 'response', id, error: null })],
      ['an error without a code', (id) => ({ type: 'response', id, error: { message: 'x' } })],
      ['a bad id', () => ({ type: 'response', id: -1, result: {} })],
      ['a string id', () => ({ type: 'response', id: '1', result: {} })],
      ['a bad event name', () => ({ type: 'event', event: 'NOPE', data: {} })],
      ['array event data', () => ({ type: 'event', event: 'vault.locked', data: [] })],
    ];
    test.each(malformed)('%s kills the child and rejects the request', async (_name, make) => {
      const { children, pending, heldId } = await readyWithHeldRequest();
      children[0].reply(make(heldId));
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      await tick();
      expect((await pending).code).toBe('core_unavailable');
    });

    const badHellos = [
      ['missing fields', { protocol: 2 }],
      ['null', null],
      ['a bad version', helloResult({ core_version: 'x y' })],
      ['non-string capabilities', helloResult({ capabilities: [1] })],
      ['an unknown node_recovery status', helloResult({ node_recovery: { status: 'ok' } })],
      [
        'a bad node_recovery node',
        helloResult({ node_recovery: { status: 'corrupt', node: 'x' } }),
      ],
      [
        'a bad node_recovery op id',
        helloResult({ node_recovery: { status: 'corrupt', op_id: 'a b' } }),
      ],
    ];
    test('a valid node_recovery report is kept, extra fields dropped', async () => {
      const report = { status: 'pending_recovery', op_id: 'op-1', node: 'bee' };
      const { client } = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({
            type: 'response',
            id: m.id,
            result: helloResult({ node_recovery: { ...report, secret: 'x' } }),
          }),
      ]);
      const hello = await client.start();
      expect(hello.node_recovery).toEqual(report);
    });

    test.each(badHellos)('a hello result with %s is refused', async (_name, result) => {
      const { client, children, spawn } = makeClient([
        (m, core) =>
          m.method === 'core.hello' && core.reply({ type: 'response', id: m.id, result }),
      ]);
      const ready = jest.fn();
      client.on('ready', ready);
      client.start().catch(() => {});
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      await tick();
      await tick();
      expect(ready).not.toHaveBeenCalled();
      expect(client.state).toBe('starting');
      expect(spawn).toHaveBeenCalledTimes(1);
      await client.stop();
    });

    test('an exhausted handshake is still bounded by the hello deadline', async () => {
      // A hello reply that fails validation must not disarm the deadline:
      // here the kill doesn't take, and the deadline kills again.
      const { client, children, runTimers } = makeClient(
        [
          (m, core) =>
            m.method === 'core.hello' && core.reply({ type: 'response', id: m.id, result: null }),
        ],
        { child: { exitOnKill: false } }
      );
      client.start().catch(() => {});
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      children[0].killed = null;
      runTimers(10_000);
      expect(children[0].killed).toBe('SIGKILL');
      children[0].exit(null, 'SIGKILL');
      await tick();
      await client.stop();
    });

    test('odd log lines are forwarded safely', async () => {
      const { client, children, log } = makeClient([helloHandler()]);
      await client.start();
      children[0].stderr.write('null\n{"level":"constructor","msg":"odd level"}\n{"msg":5}\n');
      await tick();
      expect(log.info).toHaveBeenCalledWith('[Core]', 'null');
      expect(log.info).toHaveBeenCalledWith('[Core] odd level', '');
      expect(log.info).toHaveBeenCalledWith('[Core]', '{"msg":5}');
    });
  });

  describe('M6: bounded memory', () => {
    test('requests beyond the pending limit are refused locally', async () => {
      const { client } = makeClient([helloHandler(() => {})]);
      await client.start();
      const held = [];
      for (let i = 0; i < MAX_PENDING; i += 1) {
        held.push(client.request('vault.status').catch((e) => e));
      }
      await expect(client.request('vault.status')).rejects.toMatchObject({ code: 'busy' });
    });

    test('bytes in flight are bounded, and shutdown still gets through', async () => {
      const { client, children, runTimers } = makeClient([helloHandler(() => {})]);
      await client.start();
      children[0].stuck = true;
      const big = { blob: 'x'.repeat(1000 * 1000) };
      const results = [];
      for (let i = 0; i < 12; i += 1) {
        results.push(client.request('vault.status', big).catch((e) => e));
      }
      const refused = await Promise.race([results[11], tick().then(() => 'pending')]);
      expect(refused).toMatchObject({ code: 'busy' });
      const stopped = client.stop();
      runTimers(3_000);
      await stopped;
      expect(client.state).toBe('stopped');
      for (const result of await Promise.all(results.slice(0, 8))) {
        expect(result.code).toBe('core_unavailable');
      }
    });

    test('a newline-free stderr flood is truncated, not buffered', async () => {
      const { client, children, log } = makeClient([helloHandler()]);
      await client.start();
      children[0].stderr.write('y'.repeat(100_000));
      children[0].stderr.write('z'.repeat(100_000));
      children[0].stderr.write('\nnext\n');
      await tick();
      const lines = log.info.mock.calls.map((call) => call[1]);
      expect(lines).toHaveLength(2);
      expect(lines[0].length).toBeLessThan(1100);
      expect(lines[0]).toMatch(/…\(truncated\)$/);
      expect(lines[1]).toBe('next');
    });
  });

  describe('M7: logs never carry peer text', () => {
    const SENTINEL = 'SECRET_SENTINEL_PASSWORD';
    const logged = (log) =>
      JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);

    test.each([
      ['a string id', () => ({ type: 'response', id: SENTINEL, result: {} })],
      ['an unknown type', () => ({ type: SENTINEL })],
      ['an unsolicited id', () => ({ type: 'response', id: 777, result: { SENTINEL } })],
      [
        'a bad error code',
        (id) => ({ type: 'response', id, error: { code: SENTINEL, message: SENTINEL } }),
      ],
    ])('%s', async (_name, make) => {
      const { children, heldId, log } = await readyWithHeldRequest();
      children[0].reply(make(heldId));
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      expect(logged(log)).not.toContain(SENTINEL);
    });

    test('malformed JSON', async () => {
      const { children, log } = await readyWithHeldRequest();
      const payload = Buffer.from(`{"password":"${SENTINEL}`);
      const header = Buffer.alloc(5);
      header.writeUInt32BE(payload.length + 1, 0);
      header[4] = 1;
      children[0].stdout.write(Buffer.concat([header, payload]));
      await tick();
      expect(children[0].killed).toBe('SIGKILL');
      expect(logged(log)).not.toContain(SENTINEL);
    });

    test('hello errors and extra hello fields', async () => {
      const refused = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({
            type: 'response',
            id: m.id,
            error: { code: 'internal', message: SENTINEL },
          }),
      ]);
      refused.client.start().catch(() => {});
      await tick();
      expect(logged(refused.log)).not.toContain(SENTINEL);
      await refused.client.stop();

      const extra = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({ type: 'response', id: m.id, result: helloResult({ secret: SENTINEL }) }),
      ]);
      const hello = await extra.client.start();
      expect(JSON.stringify(hello)).not.toContain(SENTINEL);
      expect(logged(extra.log)).not.toContain(SENTINEL);
    });
  });

  describe('confirmation pass', () => {
    test('a failed kill is retried on a timer, boundedly, and stop still closes stdin', async () => {
      const { client, children, runTimers } = makeClient([helloHandler()], {
        child: { failKill: true },
      });
      await client.start();
      children[0].reply({ type: 'response', id: 999, result: {} });
      await tick();
      expect(children[0].killCalls).toBe(1);
      runTimers(1_000);
      expect(children[0].killCalls).toBe(2);
      runTimers(1_000);
      expect(children[0].killCalls).toBe(3);
      runTimers(1_000);
      expect(children[0].killCalls).toBe(3);
      // stop() on the ending generation still closes stdin and arms the grace kill.
      const closed = new Promise((resolve) => children[0].once('stdin-closed', resolve));
      const stopped = client.stop();
      await closed;
      runTimers(3_000);
      expect(children[0].killCalls).toBe(4);
      children[0].exit(null, 'SIGKILL');
      await stopped;
      expect(client.state).toBe('stopped');
    });

    test('log levels of any JSON shape never throw', async () => {
      const { client, children, log } = makeClient([
        helloHandler((m, core) => core.reply({ type: 'response', id: m.id, result: { ok: true } })),
      ]);
      await client.start();
      for (const level of ['null', '5', '[]', '{"toString":null}', '"__proto__"']) {
        children[0].stderr.write(`{"level":${level},"msg":"m"}\n`);
      }
      await tick();
      expect(log.info).toHaveBeenCalledTimes(5);
      await expect(client.request('vault.status')).resolves.toEqual({ ok: true });
    });

    test('requests waiting for readiness are bounded', async () => {
      const { client, children } = makeClient([() => {}]);
      client.start().catch(() => {});
      const waiting = [];
      for (let i = 0; i < MAX_PENDING; i += 1) {
        waiting.push(client.request('vault.status').catch((e) => e));
      }
      await expect(client.request('vault.status')).rejects.toMatchObject({ code: 'busy' });
      await expect(
        client.request('vault.status', { blob: 'x'.repeat(1024 * 1024) })
      ).rejects.toMatchObject({ code: 'invalid_argument' });
      const stopped = client.stop();
      children[0].exit(0);
      for (const result of await Promise.all(waiting)) {
        expect(result.code).toBe('core_unavailable');
      }
      await stopped;
      expect(client.waitingRequests).toBe(0);
      expect(client.waitingBytes).toBe(0);

      // Bytes count too: nine ~1 MB requests exceed 8 MiB.
      const second = makeClient([() => {}]);
      second.client.start().catch(() => {});
      const big = { blob: 'y'.repeat(1000 * 1000) };
      const results = [];
      for (let i = 0; i < 9; i += 1) {
        results.push(second.client.request('vault.status', big).catch((e) => e));
      }
      expect(await results[8]).toMatchObject({ code: 'busy' });
      const secondStopped = second.client.stop();
      second.children[0].exit(0);
      await secondStopped;
    });

    test('the waiting byte budget counts method and context too', async () => {
      const { client, children } = makeClient([() => {}]);
      client.start().catch(() => {});
      const page = 'p'.repeat(500 * 1000);
      const results = [];
      for (let i = 0; i < 32; i += 1) {
        results.push(
          client.request('vault.status', {}, { caller: 'chrome', page }).catch((e) => e)
        );
      }
      // ~0.5 MB each: the 17th crosses 8 MiB.
      expect(await results[16]).toMatchObject({ code: 'busy' });
      expect(client.waitingRequests).toBe(16);
      expect(client.waitingBytes).toBeGreaterThan(8_000_000);
      await expect(
        client.request('vault.status', {}, { caller: 'chrome', page: 'q'.repeat(1024 * 1024) })
      ).rejects.toMatchObject({ code: 'invalid_argument' });
      const stopped = client.stop();
      children[0].exit(0);
      await stopped;
      expect(client.waitingBytes).toBe(0);
    });

    test('unknown error codes are never logged', async () => {
      const { client, log } = makeClient([
        (m, core) =>
          m.method === 'core.hello' &&
          core.reply({
            type: 'response',
            id: m.id,
            error: { code: 'secret_sentinel_password', message: 'x' },
          }),
      ]);
      client.start().catch(() => {});
      await tick();
      const logged = JSON.stringify(log.error.mock.calls);
      expect(logged).not.toContain('secret_sentinel_password');
      expect(log.error).toHaveBeenCalledWith('[Core] handshake refused', { code: 'unknown' });
      await client.stop();
    });

    test('retirement after the drain timeout destroys the stdio', async () => {
      const { client, children, runTimers } = makeClient([helloHandler()]);
      await client.start();
      children[0].exit(1, null, { close: false });
      await tick();
      runTimers(2_000);
      for (const name of ['stdin', 'stdout', 'stderr']) {
        expect(children[0][name].destroyed).toBe(true);
      }
      expect(children[0].listenerCount('exit')).toBe(0);
      await client.stop();
    });

    test('a real child whose pipes outlive it is released after the drain', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-client-held-'));
      const pidFile = path.join(dir, 'holder.pid');
      // A fake core: answers hello, starts a grandchild that inherits
      // stdout/stderr (so 'close' never comes), then exits.
      const script = `
        const { spawn } = require('child_process');
        const fs = require('fs');
        const { FrameDecoder, encodeFrame } = require(${JSON.stringify(require.resolve('./frame'))});
        const decoder = new FrameDecoder();
        process.stdin.on('data', (chunk) => {
          for (const { message: m } of decoder.push(chunk)) {
            if (m?.method !== 'core.hello') continue;
            const reply = { type: 'response', id: m.id,
              result: { protocol: 2, core_version: '0.0.0', capabilities: ['streams'], safe3: true } };
            process.stdout.write(encodeFrame(reply), () => {
              const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
                { stdio: ['ignore', 'inherit', 'inherit'] });
              fs.writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
              process.exit(1);
            });
          }
        });`;
      const spawned = [];
      const client = new CoreClient({
        spawn: (...args) => {
          const child = childProcess.spawn(...args);
          spawned.push(child);
          return child;
        },
        command: process.execPath,
        args: ['-e', script],
        log: quietLog(),
        grantRoot: os.tmpdir(),
      });
      try {
        await client.start();
        const exited = new Promise((resolve) => client.once('exit', resolve));
        await exited; // retired: the drain timer fired, 'close' never came
        await client.stop();
        const child = spawned[0];
        expect(child.stdout.destroyed).toBe(true);
        expect(child.stderr.destroyed).toBe(true);
        expect(spawned).toHaveLength(1);
      } finally {
        try {
          process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
        } catch {
          // Already gone.
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 15_000);
  });

  describe("the core's requests", () => {
    /** A ready client whose core sends `requests` and records the replies. */
    async function served(register) {
      const made = makeClient([helloHandler()]);
      register(made.client);
      await made.client.start();
      const core = made.children[0];
      const send = (message) =>
        core.reply({ type: 'request', context: { caller: 'shell' }, ...message });
      const replies = () => core.requests.filter((m) => m.type === 'response');
      return { ...made, core, send, replies };
    }

    test('a request reaches its handler and gets one reply', async () => {
      const handler = jest.fn(async (params) => ({ status: 200, body: params.echo }));
      const { send, replies } = await served((client) => client.handle('shell.rpc', handler));
      send({ id: 1, method: 'shell.rpc', params: { echo: 'eA==' } });
      await tick();
      await tick();
      expect(handler).toHaveBeenCalledWith(
        { echo: 'eA==' },
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      );
      expect(replies()).toEqual([
        { type: 'response', id: 1, result: { status: 200, body: 'eA==' } },
      ]);
    });

    test('a method two threads share goes by its params: a shaped handler first, then the other', async () => {
      const chain = jest.fn(async () => ({ from: 'chain' }));
      const naming = jest.fn(async () => ({ from: 'naming' }));
      const chainOnly = jest.fn(async () => ({ from: 'chain' }));
      const isChain = (params) => typeof params.generation === 'number';
      const { send, replies } = await served((client) => {
        client.handle('shell.rpc', chain, { when: isChain });
        client.handle('shell.rpc', naming);
        client.handle('shell.verified', chainOnly, { when: isChain });
      });
      send({ id: 1, method: 'shell.rpc', params: { generations: { ens: 1 } } });
      send({ id: 2, method: 'shell.rpc', params: { generation: 1 } });
      send({ id: 3, method: 'shell.verified', params: { generation: 1 } });
      send({ id: 4, method: 'shell.verified', params: { generations: {} } });
      for (let i = 0; i < 4; i++) await tick();
      expect(naming).toHaveBeenCalledWith({ generations: { ens: 1 } }, expect.anything());
      expect(chain).toHaveBeenCalledWith({ generation: 1 }, expect.anything());
      expect(replies().sort((a, b) => a.id - b.id)).toEqual([
        { type: 'response', id: 1, result: { from: 'naming' } },
        { type: 'response', id: 2, result: { from: 'chain' } },
        { type: 'response', id: 3, result: { from: 'chain' } },
        { type: 'response', id: 4, error: { code: 'unknown_method', message: 'Unknown method' } },
      ]);
    });

    test("errors are fixed codes and messages, never a handler's text", async () => {
      const { send, replies } = await served((client) => {
        client.handle('shell.gateway', async () => {
          throw new ShellError('refused');
        });
        client.handle('shell.tezos', async () => {
          throw new Error('connect ECONNREFUSED https://key@rpc.example');
        });
      });
      send({ id: 1, method: 'shell.gateway', params: {} });
      send({ id: 2, method: 'shell.tezos', params: {} });
      send({ id: 3, method: 'shell.unknown', params: {} });
      for (let i = 0; i < 4; i++) await tick();
      expect(replies()).toEqual([
        { type: 'response', id: 3, error: { code: 'unknown_method', message: 'Unknown method' } },
        { type: 'response', id: 1, error: { code: 'refused', message: 'Refused' } },
        { type: 'response', id: 2, error: { code: 'internal', message: 'Internal error' } },
      ]);
    });

    test('`shell.keystore` on a client with no executor registered is answered unknown_method, and the core goes on', async () => {
      // freedom-core design 0013 (PRF-1b, cored 0.16.0): the core's key store
      // asks main through `shell.keystore`, which the core sends from 0.17.0
      // (PRF-1c) when quick unlock is used. Main registers its executor
      // (PRF-2; Linux and Windows from PRF-7j) through keystore-shell.js; a
      // client without it, as here, finds no handler among its `shell.*`
      // executors and answers `unknown_method`, which the core
      // reads as its key store being unavailable (`key_store_unavailable`,
      // reason `no_executor`). Nothing else changes: no protocol fault, the
      // core keeps running, and its other requests are served.
      const rpc = jest.fn(async () => ({ status: 200 }));
      const { send, replies, core, client } = await served((c) => {
        c.handle('shell.rpc', rpc);
        for (const method of ['shell.tezos', 'shell.gateway', 'shell.prefetch', 'shell.verified']) {
          c.handle(method, async () => ({}));
        }
        c.handle('shell.dweb_get', async () => ({}), { streams: true });
      });
      expect(client.handlerFor('shell.keystore', {})).toBeUndefined();
      const item = 'ab'.repeat(16);
      const replyKey = Buffer.alloc(32, 7).toString('base64');
      send({
        id: 1,
        method: 'shell.keystore',
        params: {
          op: 'open',
          policy: 'unattended',
          item,
          reply_key: replyKey,
          reason: 'quick_unlock',
        },
      });
      send({
        id: 2,
        method: 'shell.keystore',
        params: { op: 'forget', policy: 'unattended', item },
      });
      send({ id: 3, method: 'shell.rpc', params: {} });
      for (let i = 0; i < 4; i++) await tick();
      expect(replies().sort((a, b) => a.id - b.id)).toEqual([
        { type: 'response', id: 1, error: { code: 'unknown_method', message: 'Unknown method' } },
        { type: 'response', id: 2, error: { code: 'unknown_method', message: 'Unknown method' } },
        { type: 'response', id: 3, result: { status: 200 } },
      ]);
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(core.killed).toBeNull();
      expect(client.state).toBe('ready');
    });

    test('a cancel aborts the handler, which still replies once', async () => {
      let signal;
      const { send, replies } = await served((client) =>
        client.handle('shell.rpc', (_params, context) => {
          signal = context.signal;
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          });
        })
      );
      send({ id: 7, method: 'shell.rpc', params: {} });
      await tick();
      // A cancel for nothing outstanding is ignored.
      send({ type: 'cancel', id: 99 });
      send({ type: 'cancel', id: 7 });
      for (let i = 0; i < 4; i++) await tick();
      expect(signal.aborted).toBe(true);
      expect(replies()).toEqual([
        { type: 'response', id: 7, error: { code: 'cancelled', message: 'Cancelled' } },
      ]);
    });

    test('a result too large for a frame is too_large', async () => {
      const { send, replies } = await served((client) =>
        client.handle('shell.rpc', async () => ({ body: 'x'.repeat(2 * 1024 * 1024) }))
      );
      send({ id: 1, method: 'shell.rpc', params: {} });
      for (let i = 0; i < 4; i++) await tick();
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'too_large', message: 'Too large' } },
      ]);
    });

    test('reused IDs and too many outstanding requests are protocol faults', async () => {
      const hold = () => new Promise(() => {});
      const reused = await served((client) => client.handle('shell.rpc', hold));
      reused.send({ id: 5, method: 'shell.rpc', params: {} });
      reused.send({ id: 5, method: 'shell.rpc', params: {} });
      await tick();
      expect(reused.core.killed).toBe('SIGKILL');

      const many = await served((client) => client.handle('shell.rpc', hold));
      for (let id = 1; id <= MAX_INCOMING + 1; id++)
        many.send({ id, method: 'shell.rpc', params: {} });
      await tick();
      expect(many.core.killed).toBe('SIGKILL');
    });

    test('a generation that ends aborts its handlers, and no reply goes', async () => {
      let signal;
      let finish;
      const { core, send, replies } = await served((client) =>
        client.handle('shell.rpc', (_params, context) => {
          signal = context.signal;
          return new Promise((resolve) => {
            finish = resolve;
          });
        })
      );
      send({ id: 1, method: 'shell.rpc', params: {} });
      await tick();
      core.exit(1);
      await tick();
      expect(signal.aborted).toBe(true);
      finish({ status: 200 });
      for (let i = 0; i < 3; i++) await tick();
      expect(replies()).toEqual([]);
    });

    test('a request cancelled in the same read never reaches its handler', async () => {
      const handler = jest.fn(() => new Promise(() => {}));
      const { core, replies } = await served((client) => client.handle('shell.rpc', handler));
      core.stdout.write(
        Buffer.concat([
          encodeFrame({ type: 'request', id: 1, method: 'shell.rpc', params: {} }),
          encodeFrame({ type: 'cancel', id: 1 }),
        ])
      );
      for (let i = 0; i < 4; i++) await tick();
      expect(handler).not.toHaveBeenCalled();
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'cancelled', message: 'Cancelled' } },
      ]);
    });

    test('a generation is fenced as soon as it ends: exit without close, or a fault', async () => {
      for (const end of [
        (core) => core.exit(1, null, { close: false }),
        (core) => core.reply({ type: 'bogus' }),
      ]) {
        let signal;
        let finish;
        const { core, send, replies } = await served((client) =>
          client.handle('shell.rpc', (_params, context) => {
            signal = context.signal;
            return new Promise((resolve) => {
              finish = resolve;
            });
          })
        );
        send({ id: 1, method: 'shell.rpc', params: {} });
        await tick();
        end(core);
        await tick();
        expect(signal.aborted).toBe(true);
        finish({ status: 200 });
        for (let i = 0; i < 3; i++) await tick();
        expect(replies()).toEqual([]);
      }
    });

    test('a request whose generation ended before dispatch never runs', async () => {
      const handler = jest.fn(async () => ({}));
      const { core, replies } = await served((client) => client.handle('shell.rpc', handler));
      core.stdout.write(
        Buffer.concat([
          encodeFrame({ type: 'request', id: 1, method: 'shell.rpc', params: {} }),
          encodeFrame({ type: 'bogus' }),
        ])
      );
      for (let i = 0; i < 4; i++) await tick();
      expect(handler).not.toHaveBeenCalled();
      expect(replies()).toEqual([]);
    });

    test("pending replies hold their place, and never take requests' room", async () => {
      const { client, core, send } = await served((client) =>
        client.handle('shell.rpc', async () => ({ body: 'x'.repeat(80 * 1024) }))
      );
      // stdin accepts the replies but never finishes writing them.
      core.stuck = true;
      for (let id = 1; id <= MAX_INCOMING; id++) send({ id, method: 'shell.rpc', params: {} });
      for (let i = 0; i < 6; i++) await tick();
      // 20 MiB of replies waiting: a vault request is still admitted.
      // (The stalled pipe buffers it, so it simply stays pending.)
      const lock = client.request('vault.lock').catch((e) => e);
      expect(await Promise.race([lock, tick().then(() => 'pending')])).toBe('pending');
      // Their entries are held until written: one more request is a fault.
      send({ id: MAX_INCOMING + 1, method: 'shell.rpc', params: {} });
      await tick();
      expect(core.killed).toBe('SIGKILL');
    });

    test('codes outside the fixed set, supplied text and unrepresentable results are internal', async () => {
      const { send, replies } = await served((client) => {
        client.handle('shell.gateway', async () => {
          const err = new ShellError('weird_code');
          err.message = 'https://key@rpc.example said no';
          throw err;
        });
        client.handle('shell.rpc', async () => () => {});
        client.handle('shell.tezos', async () => ({ toJSON: () => undefined }));
      });
      send({ id: 1, method: 'shell.gateway', params: {} });
      send({ id: 2, method: 'shell.rpc', params: {} });
      send({ id: 3, method: 'shell.tezos', params: {} });
      for (let i = 0; i < 6; i++) await tick();
      const internal = { code: 'internal', message: 'Internal error' };
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: internal },
        { type: 'response', id: 2, error: internal },
        { type: 'response', id: 3, error: internal },
      ]);
    });

    test('nothing comes between the dispatch check and the handler starting', async () => {
      for (const between of [
        (client, gen) => client.fence(gen),
        (client, gen) => client.onMessage(gen, { type: 'cancel', id: 1 }),
        (client) => client.stop(),
      ]) {
        const handler = jest.fn(() => new Promise(() => {}));
        const { client, replies } = await served((c) => c.handle('shell.rpc', handler));
        const gen = client.current;
        client.onMessage(gen, { type: 'request', id: 1, method: 'shell.rpc', params: {} });
        between(client, gen);
        for (let i = 0; i < 4; i++) await tick();
        expect(handler).not.toHaveBeenCalled();
        expect(replies().filter((r) => r.result)).toEqual([]);
      }
    });

    test('a cancel right after dispatch still reaches a started handler', async () => {
      const handler = jest.fn(
        (_params, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          })
      );
      const { client, replies } = await served((c) => c.handle('shell.rpc', handler));
      const gen = client.current;
      client.onMessage(gen, { type: 'request', id: 1, method: 'shell.rpc', params: {} });
      // Queued behind the dispatch job: the handler has started, with a live
      // signal, so it sees the abort.
      queueMicrotask(() => client.onMessage(gen, { type: 'cancel', id: 1 }));
      for (let i = 0; i < 4; i++) await tick();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'cancelled', message: 'Cancelled' } },
      ]);
    });

    test('a result that stops the client while serialized is never written', async () => {
      let stopping;
      const { client, core, send, replies } = await served((c) =>
        c.handle('shell.rpc', async () => ({
          toJSON: () => {
            stopping = c.stop();
            return { status: 200 };
          },
        }))
      );
      core.on('stdin-closed', () => core.exit(0));
      const errors = [];
      core.stdin.on('error', (err) => errors.push(err));
      send({ id: 1, method: 'shell.rpc', params: {} });
      for (let i = 0; i < 4; i++) await tick();
      await stopping;
      expect(replies()).toEqual([]);
      expect(errors).toEqual([]);
      expect(core.killCalls).toBe(0);
      expect(client.current).toBeNull();
    });

    test('a code that is not a string is internal', async () => {
      const { send, replies } = await served((client) =>
        client.handle('shell.rpc', async () => {
          throw new ShellError(['network']);
        })
      );
      send({ id: 1, method: 'shell.rpc', params: {} });
      for (let i = 0; i < 4; i++) await tick();
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'internal', message: 'Internal error' } },
      ]);
    });

    test('a result is serialized once, as it is sent', async () => {
      let calls = 0;
      const { send, replies } = await served((client) => {
        // Different by key: nothing for `result`.
        client.handle('shell.rpc', async () => ({
          toJSON: (key) => (key === '' ? { a: 1 } : undefined),
        }));
        // Different by call: its first answer is the one sent.
        client.handle('shell.tezos', async () => ({
          toJSON: () => {
            calls += 1;
            return calls === 1 ? { status: 200 } : undefined;
          },
        }));
      });
      send({ id: 1, method: 'shell.rpc', params: {} });
      send({ id: 2, method: 'shell.tezos', params: {} });
      for (let i = 0; i < 6; i++) await tick();
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'internal', message: 'Internal error' } },
        { type: 'response', id: 2, result: { status: 200 } },
      ]);
      expect(calls).toBe(1);
    });
  });

  describe("the core's fragmented responses", () => {
    /** A ready client with two requests held: `a` and `b`. */
    async function twoHeld() {
      const made = makeClient([helloHandler()]);
      await made.client.start();
      const core = made.children[0];
      const first = made.client.request('vault.status').catch((e) => e);
      const second = made.client.request('vault.list').catch((e) => e);
      await tick();
      const [a, b] = core.requests.filter((r) => r.method?.startsWith('vault.')).map((r) => r.id);
      return { ...made, core, first, second, a, b };
    }

    test('main offers them, takes one whole, and returns the credit once its caller has it', async () => {
      const { client, core, first, a } = await twoHeld();
      expect(core.requests[0].params.frames).toEqual(['fragment', 'stream']);
      const result = { big: 'x'.repeat(3 * MIB) };
      core.replyFragmented({ type: 'response', id: a, result }, 4);
      await tick();
      expect(await first).toEqual(result);
      expect(core.wire.filter((kind) => kind === KIND_CREDIT)).toHaveLength(1);
      expect(core.credits).toBe(1);
      expect(client.current.reassembler.inProgress()).toBe(false);
    });

    test('whole messages between fragments are handled at once', async () => {
      const handler = jest.fn(async () => ({}));
      const { client, core, first, second, a, b } = await twoHeld();
      client.handle('shell.rpc', handler);
      const events = [];
      client.on('event', (name) => events.push(name));
      const settled = [];
      first.then(() => settled.push('a'));
      second.then(() => settled.push('b'));
      const [begin, ...fragments] = fragmentFrames({ type: 'response', id: a, result: 'y' }, 2);
      core.stdout.write(Buffer.concat([begin, fragments[0]]));
      core.reply({ type: 'event', event: 'vault.locked', data: {} });
      core.reply({ type: 'response', id: b, result: {} });
      core.reply({ type: 'request', id: 1, method: 'shell.rpc', params: {}, context: {} });
      for (let i = 0; i < 3; i++) await tick();
      expect(events).toEqual(['vault.locked']);
      expect(settled).toEqual(['b']);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(core.credits).toBe(0);
      core.stdout.write(fragments[1]);
      await tick();
      expect(settled).toEqual(['b', 'a']);
      expect(core.credits).toBe(1);
    });

    test('with its credit back, the core may begin the next', async () => {
      const { core, first, second, a, b } = await twoHeld();
      core.replyFragmented({ type: 'response', id: a, result: 1 }, 1);
      await tick();
      core.replyFragmented({ type: 'response', id: b, result: 2 }, 3);
      expect([await first, await second]).toEqual([1, 2]);
      expect(core.credits).toBe(2);
      expect(core.killed).toBeNull();
    });

    // Each malformed sequence closes the connection, and only its fixed
    // category is logged: `a` and `b` are pending, and SENTINEL never shows.
    const SENTINEL = 'SECRET_SENTINEL';
    const response = (id, extra = { result: SENTINEL }) =>
      Buffer.from(JSON.stringify({ type: 'response', id, ...extra }));
    const begin = encodeBegin;
    const raw = rawFrame;
    test.each([
      ['begin_unknown_id', () => [begin(999, 10)]],
      ['begin_size', ({ a }) => [begin(a, MAX_MESSAGE + 1)]],
      ['begin_size', ({ a }) => [begin(a, 0)]],
      ['begin_header', ({ a }) => [raw(KIND_BEGIN, `{"id":${a},"bytes":5,"x":"${SENTINEL}"}`)]],
      ['begin_without_credit', ({ a, b }) => [begin(a, 10), begin(b, 10)]],
      ['empty_fragment', ({ a }) => [begin(a, 10), raw(KIND_FRAGMENT, '')]],
      ['empty_fragment', ({ a }) => [begin(a, 10), raw(KIND_LAST, '')]],
      ['fragment_without_begin', () => [raw(KIND_FRAGMENT, SENTINEL)]],
      ['fragment_without_begin', () => [raw(KIND_LAST, SENTINEL)]],
      ['fragment_length', ({ a }) => [begin(a, 3), raw(KIND_FRAGMENT, SENTINEL)]],
      ['fragment_length', ({ a }) => [begin(a, 30), raw(KIND_LAST, SENTINEL)]],
      ['credit_payload', () => [raw(KIND_CREDIT, SENTINEL)]],
      // This core didn't offer fragments: main holds none of its credit,
      // so none can come back.
      ['unsolicited_credit', () => [encodeCredit()]],
      // One response per request, in both orders.
      [
        'duplicate_response',
        ({ a }) => [
          begin(a, 100),
          raw(KIND_FRAGMENT, 'x'),
          encodeFrame({ type: 'response', id: a, result: SENTINEL }),
        ],
      ],
      [
        'begin_unknown_id',
        ({ a }) => [
          encodeFrame({ type: 'response', id: a, result: {} }),
          ...fragmentFrames({ type: 'response', id: a, result: SENTINEL }),
        ],
      ],
      // The reassembled message must be the response its begin named.
      [
        'fragmented_not_its_response',
        ({ a, b }) => [begin(a, response(b).length), raw(KIND_LAST, response(b))],
      ],
      [
        'fragmented_not_its_response',
        ({ a }) => {
          const request = Buffer.from(JSON.stringify({ type: 'request', id: a, method: SENTINEL }));
          return [begin(a, request.length), raw(KIND_LAST, request)];
        },
      ],
      ['invalid_json', ({ a }) => [begin(a, SENTINEL.length), raw(KIND_LAST, SENTINEL)]],
      ['invalid_utf8', ({ a }) => [begin(a, 1), raw(KIND_LAST, Buffer.from([0xff]))]],
      [
        'bad_error',
        ({ a }) => {
          const bad = response(a, { error: { code: SENTINEL, message: SENTINEL } });
          return [begin(a, bad.length), raw(KIND_LAST, bad)];
        },
      ],
      // 0x06: no frame kind (0x02 is a stream's data at protocol 2).
      ['unknown_kind', () => [raw(0x06, SENTINEL)]],
    ])('%s closes the connection', async (category, frames) => {
      const held = await twoHeld();
      const { core, log } = held;
      core.stdout.write(Buffer.concat(frames(held)));
      await tick();
      expect(core.killed).toBe('SIGKILL');
      expect(log.error).toHaveBeenCalledWith('[Core] protocol error', { category });
      // No sequence answers `b`: it fails with the connection.
      expect((await held.second).code).toBe('core_unavailable');
      expect(core.credits).toBe(0);
      expect(JSON.stringify(log.error.mock.calls)).not.toContain(SENTINEL);
    });

    test('EOF in the middle of one discards it', async () => {
      const { client, core, first, a, log } = await twoHeld();
      const gen = client.current;
      const [begin, fragment] = fragmentFrames(
        { type: 'response', id: a, result: 'z'.repeat(MIB) },
        3
      );
      core.stdout.write(Buffer.concat([begin, fragment]));
      await tick();
      expect(gen.reassembler.inProgress()).toBe(true);
      core.stdout.end();
      await tick();
      expect(log.warn).toHaveBeenCalledWith(
        '[Core] stdout closed in the middle of a fragmented response'
      );
      expect(core.killed).toBe('SIGKILL');
      expect((await first).code).toBe('core_unavailable');
      expect(gen.reassembler.inProgress()).toBe(false);
    });

    test('one that drains after the process exited is delivered; no credit goes', async () => {
      const { core, first, a } = await twoHeld();
      core.exit(1, null, { close: false });
      core.replyFragmented({ type: 'response', id: a, result: { late: true } }, 2);
      expect(await first).toEqual({ late: true });
      expect(core.credits).toBe(0);
    });
  });

  describe("main's cancels", () => {
    /** A ready client whose core holds every request; `send` makes one
     * that `cancel` aborts, and `id` is the ID it went with. */
    async function held() {
      const made = makeClient([helloHandler()]);
      await made.client.start();
      const core = made.children[0];
      const gen = made.client.current;
      const send = (options = {}) => {
        const controller = new AbortController();
        const pending = made.client
          .requestTo(
            gen,
            'chain.request',
            { n: 1 },
            { caller: 'chrome' },
            {
              signal: controller.signal,
              ...options,
            }
          )
          .then(
            (result) => ({ result }),
            (error) => ({ error })
          );
        const sent = core.requests.filter((r) => r.method === 'chain.request');
        return { pending, cancel: () => controller.abort(), id: () => sent.at(-1)?.id };
      };
      const cancels = () => core.requests.filter((m) => m.type === 'cancel');
      return { ...made, core, gen, send, cancels };
    }

    test('a cancel answers the caller at once and tells the core; its late response is dropped', async () => {
      const { core, gen, send, cancels } = await held();
      const request = send();
      await tick();
      const id = request.id();
      request.cancel();
      expect((await request.pending).error).toMatchObject({ code: 'cancelled' });
      await tick();
      expect(cancels()).toEqual([{ type: 'cancel', id }]);
      // Still pending at the core: its one response is consumed.
      expect(gen.pending.has(id)).toBe(true);
      core.reply({ type: 'response', id, result: { late: true } });
      await tick();
      expect(gen.pending.size).toBe(0);
      expect(core.killed).toBeNull();
    });

    // Review of #698 (drivers): the caller's last check runs after
    // everything that runs its code, with nothing between it and the write.
    test('a failing fence sends nothing and takes no ID; params already serialized go as they are', async () => {
      const { client, core, gen } = await held();
      let inFlight = false;
      const params = {
        toJSON() {
          // The caller's own code, run while the request is encoded.
          inFlight = true;
          return { chain_id: 1 };
        },
      };
      const fenced = await client
        .requestTo(gen, 'chain.request', params, { caller: 'chrome' }, { fence: () => !inFlight })
        .catch((err) => err);
      expect(fenced).toMatchObject({ code: 'fenced' });
      await tick();
      expect(core.requests.filter((r) => r.method === 'chain.request')).toEqual([]);
      expect(gen.pending.size).toBe(0);
      // Pre-serialized params: written as they are, under the next ID.
      const written = [];
      const write = gen.child.stdin.write.bind(gen.child.stdin);
      gen.child.stdin.write = (chunk, ...rest) => {
        written.push(Buffer.from(chunk).toString('utf8'));
        return write(chunk, ...rest);
      };
      client
        .requestTo(
          gen,
          'chain.request',
          new JsonParams('{"chain_id":1,"params":[1.50]}'),
          undefined,
          {
            fence: () => true,
          }
        )
        .catch(() => {});
      await tick();
      expect(core.requests.at(-1)).toMatchObject({
        id: 2,
        method: 'chain.request',
        params: { chain_id: 1, params: [1.5] },
        context: { caller: 'chrome' },
      });
      expect(written.join('')).toContain('"params":{"chain_id":1,"params":[1.50]}');
    });

    // Design 0005, Cancellation: a cancelled broadcast still ends with its
    // outcome, which its caller must have.
    test('with untilResponse, a cancel tells the core and the caller gets its response', async () => {
      const { core, gen, send, cancels } = await held();
      const request = send({ untilResponse: true });
      await tick();
      const id = request.id();
      request.cancel();
      // Told once, however often it aborts.
      request.cancel();
      await tick();
      expect(cancels()).toEqual([{ type: 'cancel', id }]);
      expect(gen.pending.has(id)).toBe(true);
      core.reply({ type: 'response', id, result: { outcome: 'uncertain' } });
      expect(await request.pending).toEqual({ result: { outcome: 'uncertain' } });
      expect(gen.pending.size).toBe(0);
      expect(core.killed).toBeNull();
    });

    test("a fragmented response to a cancelled request still returns the core's credit", async () => {
      const { core, send } = await held();
      const request = send();
      await tick();
      request.cancel();
      core.replyFragmented({ type: 'response', id: request.id(), result: 'x'.repeat(2 * MIB) }, 3);
      await tick();
      expect((await request.pending).error).toMatchObject({ code: 'cancelled' });
      expect(core.credits).toBe(1);
      expect(core.killed).toBeNull();
    });

    // Review of #692 (client): serializing runs the params' own code, which
    // can abort the signal before the listener exists.
    test.each([
      [
        'toJSON',
        (abort) => ({
          toJSON() {
            abort();
            return { chain_id: 1, raw: '0x1234', deadline_ms: 1000 };
          },
        }),
      ],
      [
        'a getter',
        (abort) => ({
          chain_id: 1,
          get raw() {
            abort();
            return '0x1234';
          },
        }),
      ],
    ])(
      'an abort from %s while it is serialized: cancelled, and never sent',
      async (_name, make) => {
        const { client, core, gen, cancels } = await held();
        const controller = new AbortController();
        const params = make(() => controller.abort());
        const outcome = await client
          .requestTo(
            gen,
            'chain.broadcast',
            params,
            { caller: 'shell' },
            { signal: controller.signal }
          )
          .then(
            (result) => ({ result }),
            (error) => ({ error })
          );
        expect(outcome.error).toMatchObject({ code: 'cancelled' });
        await tick();
        expect(core.requests.filter((r) => r.method === 'chain.broadcast')).toEqual([]);
        expect(cancels()).toEqual([]);
        expect(gen.pending.size).toBe(0);
        // Its ID was never taken: the next request has the one after the
        // hello's.
        client.requestTo(gen, 'vault.status').catch(() => {});
        await tick();
        expect(core.requests.at(-1)).toMatchObject({ method: 'vault.status', id: 2 });
      }
    );

    test('a signal already aborted sends nothing; one after the response cancels nothing', async () => {
      const { client, core, gen, send, cancels } = await held();
      const controller = new AbortController();
      controller.abort();
      await expect(
        client.requestTo(
          gen,
          'chain.request',
          {},
          { caller: 'chrome' },
          {
            signal: controller.signal,
          }
        )
      ).rejects.toMatchObject({ code: 'cancelled' });
      await tick();
      expect(core.requests.filter((r) => r.method === 'chain.request')).toEqual([]);
      const request = send();
      await tick();
      core.reply({ type: 'response', id: request.id(), result: { ok: true } });
      await tick();
      request.cancel();
      expect(await request.pending).toEqual({ result: { ok: true } });
      await tick();
      expect(cancels()).toEqual([]);
    });

    test("a cancelled request's hang watchdog runs on until the core answers", async () => {
      const { client, core, gen, send, runTimers } = await held();
      const request = send({ watchdogMs: 1000 });
      await tick();
      request.cancel();
      await request.pending;
      // The core still owes it a response: the hang watchdog still runs.
      runTimers(1000);
      await tick();
      expect(core.killed).toBe('SIGKILL');
      expect(client.serves(gen)).toBe(false);
    });
  });

  describe("main's fragmented replies", () => {
    /** A ready client whose core offers fragments, or not, and sends it
     * requests; `poolBytes` sizes main's pool. */
    async function served(register, { offer = true, poolBytes } = {}) {
      const capabilities = offer
        ? ['vault.status', 'streams', 'fragments']
        : ['vault.status', 'streams'];
      const made = makeClient(
        [
          (message, core) => {
            if (message.method !== 'core.hello') return;
            core.reply({ type: 'response', id: message.id, result: helloResult({ capabilities }) });
          },
        ],
        { poolBytes }
      );
      register(made.client);
      await made.client.start();
      const core = made.children[0];
      const send = (message) =>
        core.reply({ type: 'request', context: { caller: 'shell' }, ...message });
      const replies = () => core.requests.filter((m) => m?.type === 'response');
      return { ...made, core, gen: made.client.current, send, replies };
    }
    const settle = async () => {
      for (let i = 0; i < 12; i++) await tick();
    };
    /** A handler answering a body of `bytes` letters. */
    const sized = (bytes) => async () => ({ body: 'x'.repeat(bytes) });
    /** The frames main wrote since the hello, by kind. */
    const wire = (core) => core.wire.slice(1);
    const W = KIND_JSON;
    const B = KIND_BEGIN;
    const F = KIND_FRAGMENT;
    const L = KIND_LAST;

    test('a reply over one frame goes as a begin and fragments, and the credit comes back', async () => {
      const { client, core, gen, send, replies } = await served((c) =>
        c.handle('shell.rpc', sized(3 * MIB))
      );
      send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      expect(replies()).toEqual([
        { type: 'response', id: 1, result: { body: 'x'.repeat(3 * MIB) } },
      ]);
      // 3 MiB and its envelope: three full fragments and the rest.
      expect(wire(core)).toEqual([B, F, F, F, L]);
      expect(core.killed).toBeNull();
      expect(gen.credit).toBe(true);
      expect(client.pool.held).toBe(0);
      expect(gen.incoming.size).toBe(0);
    });

    test('one that fits a frame, to a core that did not offer, or over the cap, goes whole', async () => {
      const handlers = (c) => {
        c.handle('shell.rpc', sized(MAX_PAYLOAD - 100));
        c.handle('shell.tezos', sized(MAX_MESSAGE));
      };
      const offered = await served(handlers);
      offered.send({ id: 1, method: 'shell.rpc', params: {} });
      offered.send({ id: 2, method: 'shell.tezos', params: {} });
      await settle();
      expect(offered.replies()).toEqual([
        { type: 'response', id: 1, result: { body: 'x'.repeat(MAX_PAYLOAD - 100) } },
        { type: 'response', id: 2, error: { code: 'too_large', message: 'Too large' } },
      ]);
      expect(wire(offered.core)).toEqual([W, W]);

      const refused = await served((c) => c.handle('shell.rpc', sized(2 * MIB)), { offer: false });
      refused.send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      expect(refused.replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'too_large', message: 'Too large' } },
      ]);
      expect(wire(refused.core)).toEqual([W]);
    });

    test('the next waits for the credit, while whole frames go', async () => {
      const { client, core, gen, send, replies } = await served((c) => {
        c.handle('shell.rpc', sized(2 * MIB));
        c.handle('shell.tezos', async () => ({ small: true }));
      });
      core.holdCredit = true;
      send({ id: 1, method: 'shell.rpc', params: {} });
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      // 2 waits for the credit 1 spent; a reply and a request go meanwhile.
      send({ id: 3, method: 'shell.tezos', params: {} });
      await settle();
      client.request('vault.status').catch(() => {});
      await settle();
      // The core's reader refuses a begin without its credit: none came.
      expect(core.killed).toBeNull();
      expect(replies().map((r) => r.id)).toEqual([1, 3]);
      expect(wire(core)).toEqual([B, F, F, L, W, W]);
      expect(gen.bulk).toHaveLength(1);
      core.holdCredit = false;
      core.returnCredit();
      await settle();
      expect(replies().map((r) => r.id)).toEqual([1, 3, 2]);
      expect(wire(core).slice(6)).toEqual([B, F, F, L]);
      expect(core.credits).toBe(0);
      expect(gen.credit).toBe(true);
    });

    test('whole frames written meanwhile go between fragments', async () => {
      const { client, core, send, replies } = await served((c) => {
        c.handle('shell.rpc', sized(3 * MIB));
        c.handle('shell.tezos', async () => ({ small: true }));
      });
      // The pipe stalls once the begin is written...
      core.stuck = true;
      send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      expect(wire(core)).toEqual([B]);
      // ...and a reply and a request are written meanwhile.
      send({ id: 2, method: 'shell.tezos', params: {} });
      await settle();
      client.request('vault.status').catch(() => {});
      core.release();
      await settle();
      expect(wire(core)).toEqual([B, F, W, W, F, F, L]);
      expect(replies().map((r) => r.id)).toEqual([2, 1]);
    });

    test('a cancel after begin changes nothing; one while it waits for credit answers cancelled in its place', async () => {
      const { client, core, gen, send, replies } = await served((c) =>
        c.handle('shell.rpc', sized(2 * MIB))
      );
      core.holdCredit = true;
      core.stuck = true;
      send({ id: 1, method: 'shell.rpc', params: {} });
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      const one = Buffer.byteLength(
        JSON.stringify({ type: 'response', id: 1, result: { body: 'x'.repeat(2 * MIB) } })
      );
      expect(client.pool.held).toBe(2 * one);
      // 1 has begun, 2 waits for the credit: the core cancels both. The
      // core drops whatever answers a cancelled request, so 2's 2 MiB never
      // goes: `cancelled` goes at once, and its charge with its buffer.
      core.reply({ type: 'cancel', id: 1 });
      core.reply({ type: 'cancel', id: 2 });
      await settle();
      expect(gen.bulk).toEqual([]);
      expect(client.pool.held).toBe(one);
      core.release();
      await settle();
      core.holdCredit = false;
      core.returnCredit();
      await settle();
      expect(replies()).toEqual([
        { type: 'response', id: 2, error: { code: 'cancelled', message: 'Cancelled' } },
        { type: 'response', id: 1, result: { body: 'x'.repeat(2 * MIB) } },
      ]);
      expect(wire(core).filter((kind) => kind === B)).toHaveLength(1);
      expect(client.pool.held).toBe(0);
      expect(gen.incoming.size).toBe(0);
    });

    test('a JSON text result the core cancelled before it was ready answers cancelled, with no buffer made', async () => {
      const { bodyReply } = require('./chain-shell');
      let finish;
      const { client, core, send, replies } = await served((c) =>
        c.handle(
          'shell.rpc',
          () =>
            new Promise((resolve) => {
              finish = () => resolve(bodyReply(200, Buffer.alloc(2 * MIB)));
            })
        )
      );
      send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      core.reply({ type: 'cancel', id: 1 });
      await settle();
      finish();
      await settle();
      expect(replies()).toEqual([
        { type: 'response', id: 1, error: { code: 'cancelled', message: 'Cancelled' } },
      ]);
      expect(wire(core).filter((kind) => kind === B)).toHaveLength(0);
      expect(client.pool.held).toBe(0);
    });

    test("past main's pool, a reply is busy", async () => {
      const { client, core, send, replies } = await served(
        (c) => c.handle('shell.rpc', sized(17 * MIB)),
        { poolBytes: MAX_MESSAGE }
      );
      core.stuck = true;
      send({ id: 1, method: 'shell.rpc', params: {} });
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      expect(client.pool.held).toBeGreaterThan(17 * MIB);
      core.release();
      await settle();
      expect(replies()).toEqual([
        { type: 'response', id: 2, error: { code: 'busy', message: 'Busy' } },
        { type: 'response', id: 1, result: { body: 'x'.repeat(17 * MIB) } },
      ]);
      expect(client.pool.held).toBe(0);
    });

    test("a reply's buffer stays charged whole until its last fragment is written", async () => {
      const { client, core, gen, send, replies } = await served(
        (c) => c.handle('shell.rpc', sized(17 * MIB)),
        { poolBytes: MAX_MESSAGE }
      );
      const body = 'x'.repeat(17 * MIB);
      const size = Buffer.byteLength(JSON.stringify({ type: 'response', id: 1, result: { body } }));
      // The pipe stalls on the first reply's last fragment: every fragment
      // before it is written, and each is a view of the one buffer.
      core.stallOn = KIND_LAST;
      send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      expect(wire(core)).toEqual([B, ...Array(17).fill(F), L]);
      expect(client.pool.held).toBe(size);
      // So a second near-cap reply finds no room.
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      expect(gen.bulk).toEqual([]);
      core.release();
      await settle();
      expect(replies()).toEqual([
        { type: 'response', id: 1, result: { body } },
        { type: 'response', id: 2, error: { code: 'busy', message: 'Busy' } },
      ]);
      expect(gen.sending).toBeNull();
      expect(client.pool.held).toBe(0);
    });

    /** The replies main wrote, as their raw payload bytes by id: a whole
     * frame's, or a fragmented reply's fragments joined. Frames are split
     * here by their headers alone, so a whole frame's bytes stay as main
     * wrote them. */
    function rawReplies(core) {
      const raw = new Map();
      const write = core.stdin.write.bind(core.stdin);
      let pending = Buffer.alloc(0);
      let begun = null;
      core.stdin.write = (chunk, ...rest) => {
        pending = Buffer.concat([pending, Buffer.from(chunk)]);
        while (pending.length >= 5 && pending.length >= 4 + pending.readUInt32BE(0)) {
          const length = pending.readUInt32BE(0);
          const kind = pending[4];
          const payload = pending.subarray(5, 4 + length);
          pending = pending.subarray(4 + length);
          if (kind === KIND_JSON) {
            const message = JSON.parse(payload.toString('utf8'));
            if (message.type === 'response') raw.set(message.id, Buffer.from(payload));
          } else if (kind === KIND_BEGIN) {
            begun = { id: JSON.parse(payload.toString('utf8')).id, parts: [] };
          } else if (kind === KIND_FRAGMENT || kind === KIND_LAST) {
            begun.parts.push(Buffer.from(payload));
            if (kind === KIND_LAST) raw.set(begun.id, Buffer.concat(begun.parts));
          }
        }
        return write(chunk, ...rest);
      };
      return raw;
    }

    /** Deterministic bytes, every value among them. */
    const bodyOf = (n) => {
      const bytes = Buffer.allocUnsafe(n);
      for (let i = 0; i < n; i++) bytes[i] = (i * 131 + 7) % 256;
      return bytes;
    };

    test('a result written as JSON text is the reply JSON.stringify makes, byte for byte', async () => {
      const { bodyReply } = require('./chain-shell');
      // Body sizes around every boundary the reply crosses: base64's
      // padding, the pool's exemption, one frame, and the message cap.
      const envelope = (id, bytes) =>
        Buffer.byteLength(`{"type":"response","id":${id},"result":{"status":200,"body":""}}`) +
        4 * Math.ceil(bytes / 3);
      const forSize = (id, size) => {
        let bytes = Math.max(0, Math.floor(((size - envelope(id, 0)) * 3) / 4) - 3);
        while (envelope(id, bytes + 1) <= size) bytes += 1;
        return bytes;
      };
      const cases = [
        { status: 200, bytes: 0 },
        { status: 204, bytes: 0 },
        { status: 200, bytes: 1 },
        { status: 404, bytes: 2 },
        { status: 429, bytes: 3 },
        { status: 500, bytes: 4 },
        { status: 599, bytes: 1000 },
        { status: 200, bytes: forSize(8, POOL_EXEMPT_BYTES) - 1 },
        { status: 200, bytes: forSize(9, POOL_EXEMPT_BYTES) },
        { status: 200, bytes: forSize(10, MAX_PAYLOAD) },
        { status: 200, bytes: forSize(11, MAX_PAYLOAD) + 1 },
        { status: 200, bytes: forSize(12, MAX_MESSAGE) },
      ];
      const { core, send } = await served((c) => {
        c.handle('shell.rpc', async ({ n }) => {
          const { status, bytes } = cases[n];
          return bodyReply(status, bodyOf(bytes));
        });
      });
      const raw = rawReplies(core);
      const ids = cases.map((_, n) => n + 1);
      for (const [n, id] of ids.entries()) {
        send({ id, method: 'shell.rpc', params: { n } });
        await settle();
      }
      for (const [n, id] of ids.entries()) {
        const { status, bytes } = cases[n];
        const result = { status, body: bodyOf(bytes).toString('base64') };
        const expected = Buffer.from(JSON.stringify({ type: 'response', id, result }), 'utf8');
        expect(raw.get(id)?.equals(expected)).toBe(true);
      }
      // The largest fits the message cap exactly or nearly; one 3-byte step
      // more is past it.
      expect(raw.get(12).length).toBeLessThanOrEqual(MAX_MESSAGE);
      expect(envelope(12, cases[11].bytes + 3)).toBeGreaterThan(MAX_MESSAGE);
    }, 30_000);

    test('past the message cap, or to a core that took no fragments, a JSON text result is too_large', async () => {
      const { bodyReply } = require('./chain-shell');
      const over = new JsonText(['{"body":"', 'A'.repeat(MAX_MESSAGE), '"}']);
      const offered = await served((c) => c.handle('shell.rpc', async () => over));
      offered.send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      const refused = await served(
        (c) => c.handle('shell.rpc', async () => bodyReply(200, bodyOf(2 * MIB))),
        { offer: false }
      );
      refused.send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      for (const { replies, client } of [offered, refused]) {
        expect(replies()).toEqual([
          { type: 'response', id: 1, error: { code: 'too_large', message: 'Too large' } },
        ]);
        expect(client.pool.held).toBe(0);
      }
    });

    test("a JSON text result keeps the pool's rules: its handler's charges until it is written as text, then the reply whole", async () => {
      const { bodyReply } = require('./chain-shell');
      const body = bodyOf(13 * MIB);
      const charged = [];
      const { client, core, gen, send, replies } = await served(
        (c) =>
          c.handle('shell.rpc', async (_params, { charge }) => {
            // As an executor charges the body it read.
            charged.push(charge(body.length), client.pool.held);
            return bodyReply(200, body);
          }),
        { poolBytes: MAX_MESSAGE }
      );
      const size = Buffer.byteLength(
        JSON.stringify({
          type: 'response',
          id: 1,
          result: { status: 200, body: body.toString('base64') },
        })
      );
      core.stallOn = KIND_LAST;
      send({ id: 1, method: 'shell.rpc', params: {} });
      await settle();
      expect(charged).toEqual([true, body.length]);
      // The body's charge went with the lease; the reply's buffer is
      // charged whole while its last fragment is in flight.
      expect(client.pool.held).toBe(size);
      // A second one finds no room: busy, and nothing is made for it.
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      expect(gen.bulk).toEqual([]);
      core.release();
      await settle();
      expect(replies().map((r) => r.error?.code ?? 'result')).toEqual(['result', 'busy']);
      expect(client.pool.held).toBe(0);
    });

    test('a generation that ends writes no more of a begun reply, and drops the waiting ones', async () => {
      const { client, core, gen, send, replies } = await served((c) =>
        c.handle('shell.rpc', sized(2 * MIB))
      );
      core.holdCredit = true;
      core.stuck = true;
      send({ id: 1, method: 'shell.rpc', params: {} });
      send({ id: 2, method: 'shell.rpc', params: {} });
      await settle();
      core.exit(1, null, { close: false });
      expect(gen.sending).toBeNull();
      expect(gen.bulk).toEqual([]);
      // The fragment in flight still holds the first reply's buffer.
      const body = 'x'.repeat(2 * MIB);
      expect(client.pool.held).toBe(
        Buffer.byteLength(JSON.stringify({ type: 'response', id: 1, result: { body } }))
      );
      core.release();
      await settle();
      expect(wire(core)).toEqual([B, F]);
      expect(replies()).toEqual([]);
      expect(client.pool.held).toBe(0);
    });

    test('a credit main already holds is a protocol fault', async () => {
      const { core, log } = await served(() => {});
      core.stdout.write(encodeCredit());
      await tick();
      expect(core.killed).toBe('SIGKILL');
      expect(log.error).toHaveBeenCalledWith('[Core] protocol error', {
        category: 'unsolicited_credit',
      });
    });

    describe("main's chain I/O pool", () => {
      /** The bytes of reply `id` with result `result`, serialized. */
      const sizeOf = (id, result) =>
        Buffer.byteLength(JSON.stringify({ type: 'response', id, result }));

      test('is 192 MiB, and exempts replies under 64 KiB', () => {
        expect(POOL_BYTES).toBe(192 * MIB);
        expect(POOL_EXEMPT_BYTES).toBe(64 * 1024);
        expect(makeClient([helloHandler()]).client.pool.limit).toBe(POOL_BYTES);
      });

      test('charges a whole reply of 64 KiB or more until it is written; smaller ones are exempt', async () => {
        const body = (bytes) => 'x'.repeat(bytes);
        const { client, core, send, replies } = await served((c) => {
          c.handle('shell.rpc', async (params) => ({ body: body(params.bytes) }));
        });
        core.stuck = true;
        // Just under the exemption, and just at it.
        const small = POOL_EXEMPT_BYTES - sizeOf(1, { body: '' }) - 1;
        send({ id: 1, method: 'shell.rpc', params: { bytes: small } });
        await settle();
        expect(sizeOf(1, { body: body(small) })).toBe(POOL_EXEMPT_BYTES - 1);
        expect(client.pool.held).toBe(0);
        send({ id: 2, method: 'shell.rpc', params: { bytes: small + 1 } });
        await settle();
        expect(client.pool.held).toBe(POOL_EXEMPT_BYTES);
        core.release();
        await settle();
        expect(replies().map((r) => r.id)).toEqual([1, 2]);
        expect(client.pool.held).toBe(0);
      });

      test("a handler's charges last until its reply is serialized, and none past the pool", async () => {
        const seen = [];
        let finish;
        const { client, send, replies } = await served(
          (c) =>
            c.handle('shell.rpc', (_params, { charge }) => {
              seen.push(charge(1000), charge(-1), charge(1.5), charge(MIB));
              return new Promise((resolve) => {
                finish = () => resolve({ late: charge(1) });
              });
            }),
          { poolBytes: MIB }
        );
        send({ id: 1, method: 'shell.rpc', params: {} });
        await settle();
        expect(seen).toEqual([true, false, false, false]);
        expect(client.pool.held).toBe(1000);
        finish();
        await settle();
        expect(replies()).toEqual([{ type: 'response', id: 1, result: { late: true } }]);
        expect(client.pool.held).toBe(0);
      });

      test('a reply dropped unwritten still returns what its handler held', async () => {
        let finish;
        const { client, core, send, replies } = await served((c) =>
          c.handle('shell.rpc', (_params, { charge }) => {
            charge(4096);
            return new Promise((resolve) => {
              finish = resolve;
            });
          })
        );
        send({ id: 1, method: 'shell.rpc', params: {} });
        await settle();
        expect(client.pool.held).toBe(4096);
        core.exit(1, null, { close: false });
        finish({ body: 'x'.repeat(2 * MIB) });
        await settle();
        expect(replies()).toEqual([]);
        expect(client.pool.held).toBe(0);
      });

      test('a retired core releases what its unfinished writes held', async () => {
        const { client, core, send } = await served((c) =>
          c.handle('shell.rpc', async () => ({ body: 'x'.repeat(512 * 1024) }))
        );
        // The pipe takes the reply and never reports it written.
        core.stuck = true;
        send({ id: 1, method: 'shell.rpc', params: {} });
        await settle();
        expect(client.pool.held).toBeGreaterThan(512 * 1024);
        core.exit(1);
        await settle();
        expect(client.pool.held).toBe(0);
      });

      test('with the bulk credit stalled until the pool is full, credit, cancels and small failure replies are still written', async () => {
        const reply = { body: 'x'.repeat(2 * MIB) };
        const size = sizeOf(2, reply);
        const { client, core, gen, send, replies } = await served(
          (c) => {
            c.handle('shell.rpc', async () => reply);
            c.handle('shell.tezos', async () => {
              throw new ShellError('timeout');
            });
            c.handle('shell.gateway', async (_params, { charge }) => {
              if (!charge(64 * 1024)) throw new ShellError('busy');
              return { small: true };
            });
          },
          { poolBytes: 2 * size + 1024 }
        );
        // The core never returns main's credit: the first reply is
        // written, and those after it wait, charged, until none fits.
        core.holdCredit = true;
        for (const id of [1, 2, 3, 4]) {
          send({ id, method: 'shell.rpc', params: {} });
          await settle();
        }
        expect(gen.credit).toBe(false);
        expect(gen.bulk.map((r) => r.id)).toEqual([2, 3]);
        expect(client.pool.held).toBe(2 * size);
        expect(replies().map((r) => [r.id, r.error?.code])).toEqual([
          [1, undefined],
          [4, 'busy'],
        ]);
        const written = core.wire.length;
        // Small failure replies: a handler's own, and one whose charge
        // the full pool refused.
        send({ id: 5, method: 'shell.tezos', params: {} });
        send({ id: 6, method: 'shell.gateway', params: {} });
        // The core's fragmented response to main: its credit goes back.
        const status = client.requestTo(gen, 'vault.status');
        // Main's cancel.
        const cancel = new AbortController();
        const lock = client
          .requestTo(gen, 'vault.lock', {}, { caller: 'chrome' }, { signal: cancel.signal })
          .catch((e) => e);
        await settle();
        const [statusId, lockId] = ['vault.status', 'vault.lock'].map(
          (method) => core.requests.find((r) => r.method === method).id
        );
        core.replyFragmented({ type: 'response', id: statusId, result: 'y'.repeat(MIB) }, 2);
        cancel.abort();
        await settle();
        expect(await status).toBe('y'.repeat(MIB));
        expect((await lock).code).toBe('cancelled');
        expect(replies().slice(2)).toEqual([
          { type: 'response', id: 5, error: { code: 'timeout', message: 'Timed out' } },
          { type: 'response', id: 6, error: { code: 'busy', message: 'Busy' } },
        ]);
        expect(core.requests.filter((m) => m.type === 'cancel')).toEqual([
          { type: 'cancel', id: lockId },
        ]);
        // The two replies, main's two requests, the credit and the cancel:
        // nothing waited behind the stalled replies.
        expect(core.wire.slice(written)).toEqual([W, W, W, W, KIND_CREDIT, W]);
        // Its credit back, main writes what waited, and the pool empties.
        core.holdCredit = false;
        core.returnCredit();
        await settle();
        expect(replies().map((r) => r.id)).toEqual([1, 4, 5, 6, 2, 3]);
        expect(client.pool.held).toBe(0);
        expect(core.killed).toBeNull();
      });
    });
  });
});

// PRIVATE MODE GUARD (Colibri store, #1058): the core's `shell.verified`
// names the requests of main's it serves (`serves`, freedom-core #285), so a
// handler learns from exactly those whether it serves a private window, and
// in which private session (`privacyOf`).
describe("the core's requests and private windows", () => {
  const {
    runWithPrivateLogContext,
    openPrivateSession,
    endPrivateSession,
    privateContextSession,
  } = require('../private/private-log-context');

  async function setUp() {
    const asked = [];
    const made = makeClient([helloHandler((message) => asked.push(message))]);
    const seen = [];
    made.client.handle('shell.verified', (_params, context) => {
      seen.push([context.private, context.privateSession]);
      return {};
    });
    await made.client.start();
    const core = made.children[0];
    let nextId = 1;
    // The core's request, naming `serves` (left out when undefined).
    const ask = (serves) =>
      core.reply({
        type: 'request',
        id: nextId++,
        method: 'shell.verified',
        params: serves === undefined ? {} : { serves },
        context: { caller: 'shell' },
      });
    const answer = (message) => core.reply({ type: 'response', id: message.id, result: {} });
    const settle = async () => {
      for (let i = 0; i < 4; i++) await tick();
    };
    const lookups = () => asked.filter((m) => m.method === 'naming.resolve');
    return { ...made, core, asked, seen, ask, answer, settle, lookups };
  }

  test('is private exactly when a request it serves was sent from a private window', async () => {
    const { client, seen, ask, answer, settle, lookups } = await setUp();
    openPrivateSession();
    try {
      const session = runWithPrivateLogContext(true, () => privateContextSession());
      const normal = client.request('naming.resolve', { name: 'public.eth' });
      const priv = runWithPrivateLogContext(true, () =>
        client.request('naming.resolve', { name: 'secret.eth' })
      );
      await settle();
      const [normalAsk, privateAsk] = lookups();
      // The normal lookup's own operation is normal while the private one
      // waits: the heuristic it replaces refused it (Codex review of #1071,
      // round 2).
      ask([normalAsk.id]);
      ask([privateAsk.id]);
      // A naming session both lookups wait on serves a private window.
      ask([normalAsk.id, privateAsk.id]);
      await settle();
      answer(privateAsk);
      await priv;
      answer(normalAsk);
      await normal;
      expect(seen).toEqual([
        [false, null],
        [true, session],
        [true, session],
      ]);
    } finally {
      endPrivateSession();
    }
  });

  test('fails closed when it names no request main knows', async () => {
    const { client, seen, ask, answer, settle, lookups } = await setUp();
    const normal = client.request('naming.resolve', { name: 'public.eth' });
    await settle();
    const [normalAsk] = lookups();
    // No `serves` (an older core), an empty one (a naming session no lookup
    // waits for any more), an ID that isn't pending (or is the core's own),
    // and anything but IDs: private, in no session.
    ask(undefined);
    ask([]);
    ask([normalAsk.id + 1]);
    ask([normalAsk.id, normalAsk.id + 1]);
    ask(normalAsk.id);
    ask([String(normalAsk.id)]);
    ask([normalAsk.id + 0.5]);
    ask(null);
    await settle();
    answer(normalAsk);
    await normal;
    expect(seen).toEqual(Array(8).fill([true, null]));
  });

  test('takes the answer as the request arrives, not when its handler runs', async () => {
    const { client, seen, ask, answer, settle, lookups } = await setUp();
    const normal = client.request('naming.resolve', {});
    await settle();
    const [normalAsk] = lookups();
    // The core's request, then the response, in one read: the request came
    // while the lookup it serves was still pending.
    ask([normalAsk.id]);
    answer(normalAsk);
    await normal;
    await settle();
    expect(seen).toEqual([[false, null]]);
  });

  // Codex review of #1071, finding 2: a private lookup can outlive its
  // private session; the core's request for it names that session. Two
  // sessions overlapping no longer blur together (round 2).
  test('names the private session the requests it serves were sent in', async () => {
    const { client, seen, ask, settle, answer, lookups } = await setUp();
    openPrivateSession();
    const first = runWithPrivateLogContext(true, () => privateContextSession());
    const old = runWithPrivateLogContext(true, () => client.request('naming.resolve', {}));
    await settle();
    // The last private window closes while the lookup is still pending, and
    // a new one opens and sends its own.
    endPrivateSession();
    openPrivateSession();
    const second = runWithPrivateLogContext(true, () => privateContextSession());
    const fresh = runWithPrivateLogContext(true, () => client.request('naming.resolve', {}));
    await settle();
    // One sent with no private window open names no session.
    endPrivateSession();
    const none = runWithPrivateLogContext(true, () => client.request('naming.resolve', {}));
    await settle();
    const [oldAsk, freshAsk, noneAsk] = lookups();
    ask([oldAsk.id]);
    ask([freshAsk.id]);
    ask([oldAsk.id, freshAsk.id]);
    ask([noneAsk.id]);
    await settle();
    for (const message of [oldAsk, freshAsk, noneAsk]) answer(message);
    await Promise.all([old, fresh, none]);

    expect(second).not.toBe(first);
    expect(seen).toEqual([
      // The old lookup: its ended session, which Colibri refuses.
      [true, first],
      [true, second],
      // Requests of two sessions: which one it serves can't be told.
      [true, null],
      [true, null],
    ]);
  });

  test('a cancelled request counts until the core has answered it', async () => {
    const { client, seen, ask, answer, settle, lookups } = await setUp();
    const life = new AbortController();
    const priv = runWithPrivateLogContext(true, () =>
      client.requestTo(client.current, 'naming.resolve', {}, undefined, { signal: life.signal })
    );
    priv.catch(() => {});
    const normal = client.request('naming.resolve', {});
    await settle();
    const [privateAsk, normalAsk] = lookups();
    life.abort();
    await expect(priv).rejects.toMatchObject({ code: 'cancelled' });
    ask([privateAsk.id]);
    await settle();
    answer(privateAsk);
    await settle();
    // Answered, it is no longer one of main's: naming it fails closed.
    ask([privateAsk.id]);
    ask([normalAsk.id]);
    await settle();
    answer(normalAsk);
    await normal;
    expect(seen.map(([isPrivate]) => isPrivate)).toEqual([true, true, false]);
  });
});

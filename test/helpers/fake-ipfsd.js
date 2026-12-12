/**
 * An in-process freedom-ipfsd for main's tests (freedom-core design 0007):
 * a fake child process (stdio streams, `pid`, `kill()`, `exit` and `close`)
 * that speaks the service's frames, its streams written by `stream-sender.js`
 * (the JS model of fc-protocol's Sender), so credit, cancels and terminals
 * follow the design's rules.
 *
 * `fakeIpfsd(script)` returns a `spawn` for `FreedomIpfsdNode` and the
 * children it spawned. Each child answers what the script says, by method
 * (`hello`, `start`, `stop`, `stats`, `request`), and the default otherwise:
 * its process's hello (`helloFor`: the kind and the `--network` policy it
 * was spawned with, and a confinement report), `{ instance }` for start and
 * stop, a stats reply, and `ipfs.shutdown` exits 0. A handler gets the message and the
 * child, and answers through it:
 * - `child.result(id, result)`, `child.error(id, code, message)`;
 * - `child.head(id, { status, headers, body })`, then `child.body(id,
 *   bytes, { abort })`: pushed as the window allows, then ended or aborted;
 * - nothing, to hang;
 * - `child.event(name, data)`, `child.exit(code)`.
 *
 * Each child records `requests` (in order), `cancels` and the credit it got.
 * Its frames, streams and exits are `FakeIpfsdChild`'s, which
 * `fake-radicled.js` extends with freedom-radicled's answers (`answer`).
 *
 * An `ipfs.start` the real service refuses is refused here too, before any
 * script sees it: `startRefusal` holds the rules it applies, under the
 * child's own policy (`child.network`).
 */

const { EventEmitter } = require('events');
const { PassThrough, Writable } = require('stream');
const {
  encodeFrame,
  FrameDecoder,
  KIND_STREAM_CREDIT,
  serviceKinds,
} = require('../../src/main/core/frame');
const { StreamSender } = require('./stream-sender');
const { PINNED_IPFSD_VERSION } = require('../../src/main/ipfs/ipfsd-pin');

const json = (value) => Buffer.from(JSON.stringify(value));

/**
 * Why the real freedom-ipfsd would refuse `ipfs.start`'s `params`
 * (`invalid_argument`, its message), or null, in a process under `network`.
 * Its rules that main's params could meet: no `network` member, which is
 * the process's (`--network`, freedom-core design 0010), so an unknown one;
 * `socks5` takes only delegated or offline routing (decision D6,
 * freedom-ipfsd's params.rs), and `none` only offline (0.6.5,
 * freedom-core #670); and `routing.doh_endpoint` is required (decision D9).
 */
function startRefusal(params, network = { mode: 'direct' }) {
  const routing = params?.routing ?? {};
  if (params && 'network' in params) {
    return 'params are malformed: a member is missing, unknown or of the wrong type';
  }
  if (network?.mode === 'socks5' && !['delegated', 'offline'].includes(routing.mode)) {
    return 'network mode socks5 takes routing mode delegated or offline';
  }
  if (network?.mode === 'none' && routing.mode !== 'offline') {
    return 'network mode none takes routing mode offline';
  }
  if (typeof routing.doh_endpoint !== 'string') {
    return 'routing.doh_endpoint must be a string';
  }
  return null;
}

/** The confinement a fake process reports (freedom-core design 0010). */
const CONFINEMENT = Object.freeze({
  mechanism: 'landlock-4+seccomp',
  files: 'enforced',
  exec: 'enforced',
  ipc: 'partial',
  network: 'none',
  gaps: ['signals'],
  reasons: {},
  resolution: 'system',
});

const HELLO = Object.freeze({
  protocol: 1,
  // The release main expects (`ipfsd-pin.js`): another is refused.
  service_version: PINNED_IPFSD_VERSION,
  freedom_ipfs: { version: '0.4.6', git_commit: '0bb3e995a9f3da7d2df30939115cfee9b21bd212' },
  kind: 'persistent',
  network: { mode: 'direct' },
  confinement: CONFINEMENT,
});

/** The policy `--network` names in `args`, as hello reports it, or null. */
function networkOf(args = []) {
  const value = args[args.indexOf('--network') + 1];
  if (args.indexOf('--network') < 0 || typeof value !== 'string') return null;
  if (value === 'direct') return { mode: 'direct' };
  if (value === 'none') return { mode: 'none' };
  const socks = /^socks5:(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  return socks ? { mode: 'socks5', ip: socks[1] ?? socks[2], port: Number(socks[3]) } : null;
}

/** The hello a process spawned with `args` answers: its kind and policy. */
function helloFor(args = []) {
  return {
    ...HELLO,
    kind: args.includes('--ephemeral') ? 'ephemeral' : 'persistent',
    network: networkOf(args) ?? HELLO.network,
  };
}

/** A stats reply as the service writes it, with `gateway` overrides. */
function statsResult(gateway = {}) {
  return {
    gateway: {
      active_native_handles: 0,
      total_started: 0,
      total_completed: 0,
      total_failed: 0,
      total_cancelled: 0,
      total_freed: 0,
      total_gateway_busy_responses: 0,
      bytes_read: 0,
      max_active_handles: 0,
      last_native_error_code: null,
      last_native_error_message: null,
      ...gateway,
    },
    progress: { active: [], active_count: 0, event_count: 0, events: [] },
    store: { block_count: 3, total_bytes: 1234 },
    budget: { memory: { used: 45088768, limit: 201326592 } },
  };
}

class FakeIpfsdChild extends EventEmitter {
  constructor(script, args, pid) {
    super();
    this.script = script;
    this.args = args;
    // The policy it was spawned under (`--network`).
    this.network = networkOf(args);
    this.pid = pid;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.requests = [];
    this.cancels = [];
    this.credited = 0;
    this.exited = false;
    this.sender = new StreamSender();
    this.producers = new Map(); // id -> { bytes, offered, abortAt, code }
    const decoder = new FrameDecoder({ kinds: serviceKinds('sender') });
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        if (!this.exited) {
          for (const frame of decoder.push(chunk)) this.onFrame(frame);
          this.pump();
        }
        callback();
      },
      final: (callback) => {
        this.stdinClosed = true;
        callback();
      },
    });
  }

  onFrame(frame) {
    if (frame.kind === KIND_STREAM_CREDIT) {
      this.credited += frame.credit;
      this.sender.receive(frame);
      return;
    }
    const { message } = frame;
    if (message.type === 'cancel') {
      this.cancels.push(message.id);
      this.sender.cancel(message.id);
      this.producers.delete(message.id);
      return;
    }
    this.requests.push(message);
    this.sender.request(message.id);
    this.answer(message);
  }

  /** Answers one request: the script's handler for its method, or the
   * default. (fake-radicled.js answers freedom-radicled's.) */
  answer(message) {
    const method = message.method.replace(/^ipfs\./, '');
    const refusal =
      method === 'start' ? startRefusal(message.params, this.network ?? undefined) : null;
    if (refusal) {
      this.error(message.id, 'invalid_argument', refusal);
      return;
    }
    const handler = this.script[method];
    if (handler) {
      handler(message, this);
      return;
    }
    switch (method) {
      case 'hello':
        this.result(message.id, helloFor(this.args));
        break;
      case 'start':
      case 'stop':
        this.result(message.id, { instance: message.params.instance });
        break;
      case 'stats':
        this.result(message.id, statsResult());
        break;
      case 'shutdown':
        setImmediate(() => this.exit(0));
        break;
      default:
        this.error(message.id, 'unknown_method', 'unknown method');
    }
  }

  result(id, result) {
    this.sender.reply(id, json({ type: 'response', id, result }));
    this.pump();
  }

  error(id, code, message = code) {
    this.sender.reply(id, json({ type: 'response', id, error: { code, message } }));
    this.pump();
  }

  /** A head; with `body: true` its stream opens once it is written. */
  head(id, { status = 200, headers = [], body = true } = {}) {
    this.sender.head(id, json({ type: 'response', id, result: { status, headers, body } }), body);
    this.pump();
  }

  /** The body's bytes, as the window allows; then its end, or with
   * `abort: { at, code }`, an abort once that many are queued. */
  body(id, bytes, { abort = null } = {}) {
    this.producers.set(id, {
      bytes,
      offered: 0,
      abortAt: abort ? abort.at : null,
      code: abort?.code,
    });
    this.pump();
  }

  event(event, data) {
    this.stdout.write(encodeFrame({ type: 'event', event, data }));
  }

  produce() {
    for (const [id, p] of this.producers) {
      for (;;) {
        if (p.abortAt !== null && p.offered >= p.abortAt) {
          // The bytes before it are written first: an abort purges what
          // is still queued.
          if (this.sender.queued(id)) break;
          this.sender.abort(id, p.code, 'scripted');
          this.producers.delete(id);
          break;
        }
        if (p.offered >= p.bytes.length) {
          this.sender.finish(id);
          this.producers.delete(id);
          break;
        }
        const limit = p.abortAt === null ? p.bytes.length : Math.min(p.bytes.length, p.abortAt);
        const pushed = this.sender.push(id, p.bytes.subarray(p.offered, limit));
        if (pushed.refused) {
          this.producers.delete(id);
          break;
        }
        p.offered += pushed.taken;
        if (pushed.taken === 0) break;
      }
    }
  }

  pump() {
    if (this.exited) return;
    for (;;) {
      this.produce();
      const next = this.sender.nextFrame();
      if (!next) return;
      this.stdout.write(next.bytes);
    }
  }

  /** The process exits with `code` (null and `signal` for a kill). */
  exit(code, signal = null) {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code, signal);
    setImmediate(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit('close', code, signal);
    });
  }

  kill(signal = 'SIGTERM') {
    this.killedWith = signal;
    setImmediate(() => this.exit(null, signal));
    return true;
  }

  /** The requests of `method`, in order. */
  sent(method) {
    return this.requests.filter((message) => message.method === method);
  }
}

/**
 * A `spawn` that starts fake freedom-ipfsd children: `script` answers, by
 * method, for every child; `children` lists them, with the command, args
 * and options each was spawned with.
 */
function fakeIpfsd(script = {}) {
  const children = [];
  const spawned = [];
  const spawn = (command, args, options) => {
    const child = new FakeIpfsdChild(script, args, 5000 + children.length);
    children.push(child);
    spawned.push({ command, args, options });
    return child;
  };
  return { spawn, children, spawned, script };
}

module.exports = {
  fakeIpfsd,
  FakeIpfsdChild,
  statsResult,
  startRefusal,
  helloFor,
  networkOf,
  HELLO,
  CONFINEMENT,
};

/**
 * Main's `shell.keystore` executor (freedom-core design 0013, "The helper,
 * `freedom-cored keystore`", steps PRF-2 and PRF-7j), and the helper runs it
 * shares with the drain of the forget file (keystore-drain.js).
 *
 * The core's desktop key store asks main `shell.keystore { op, policy, item,
 * sealed?, reply_key?, reason? }`. `serve` never calls a key store itself:
 * main checks the request's form, runs `freedom-cored keystore` for it, and
 * relays the helper's answer.
 *
 * - **The form,** as the core sends it: `op` is `create`, `open` or
 *   `forget`; `policy` `unattended` or `user_presence`; `item` 32 lowercase
 *   hex digits; `reply_key` (standard base64, padded, of 32 bytes) with
 *   `create` and `open` only; `reason` (`quick_unlock` or `export`) with an
 *   `open` only, and always with a `user_presence` one. `sealed` is DPAPI's
 *   blob (0013, "DPAPI's blob"): standard base64, padded and canonical, of
 *   1 to 1,024 bytes, taken only for an `unattended` `open` on Windows, and
 *   required there; any other request carrying one is refused, a `create`
 *   or a `forget` on Windows and every request on macOS and Linux included.
 *   No other member. Anything else is `invalid_argument`, and no helper
 *   runs.
 * - **The run:** `freedom-cored keystore --op <op> --policy <policy> --item
 *   <id> [--reply-key <base64>] [--reason <kind>]`. The blob is never in
 *   argv, which Windows shows other processes of the user and its audit
 *   logs keep: for that one call stdin is a pipe that carries the blob's
 *   decoded bytes and is then closed; for every other call it is the null
 *   device. Stderr is dropped. The environment is the core's cleared one
 *   (scrubbedEnv), plus, on Linux, the session bus the Secret Service is on
 *   (`DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`): the helper's alone,
 *   other services' environments don't change. The wrapping key never
 *   passes through main: the helper seals it to `reply_key`, and main
 *   relays ciphertext (a Windows `create`'s answer carries the new blob,
 *   whose SHA-256 the seal binds, relayed as received like the rest).
 * - **One at a time** per main, so per profile: the executor's requests and
 *   the drain's `forget`s wait their turn in one queue.
 * - **Deadlines:** 60 s for `create` and `open`, which may wait on an
 *   unlock prompt or on Touch ID, and 10 s for `forget`. An executor
 *   request's deadline runs from its arrival, its wait in the queue
 *   included, so main always answers within the core's own wait (main's
 *   deadline and 5 s): one whose deadline passes while it waits answers
 *   `timeout` then, from a timer of its own, and leaves the queue, so no
 *   helper ever runs for it late. Past the deadline a running helper is
 *   killed, and the answer is `timeout`: the core's `Unavailable` with
 *   `reason: "timeout"`.
 * - **The answer** is the helper's one line on stdout, relayed as received,
 *   byte for byte, as the response's `result` (a JsonText). Main reads at
 *   most 4 KiB and its newline: a longer answer kills the helper at once,
 *   and is `too_large`. No line, more than one, a line cut short, or one
 *   that isn't a printable-ASCII JSON object is `internal`: the core reads
 *   any error other than `unknown_method`, `timeout` and `cancelled` as
 *   `Backend`, as 0013's "The answer" asks. The exit status isn't read.
 * - **Cancelled** (the core's cancel, or its exit): the helper is killed,
 *   or, for a call still waiting, it answers `cancelled` at once and leaves
 *   the queue.
 * - **Where the helper has a backend:** macOS (the Keychain), Linux (the
 *   Secret Service, from cored 0.37.0) and Windows (DPAPI, from cored
 *   0.37.0). Elsewhere main registers no executor, so a stray request would
 *   be `unknown_method`. Quick unlock's own platforms (quick-unlock.js)
 *   stay macOS's.
 */

const { spawn: spawnProcess } = require('child_process');
const { JsonText, ShellError, scrubbedEnv } = require('./service-client');

/** The OSes whose helper has a key store: the macOS Keychain (cored
 * 0.17.0), the Linux Secret Service and Windows' DPAPI (cored 0.37.0). */
const KEYSTORE_PLATFORMS = Object.freeze(new Set(['darwin', 'linux', 'win32']));

/** Where an `unattended` key is DPAPI's, whose blob each `open` carries
 * (0013, "DPAPI's blob"). */
const BLOB_PLATFORM = 'win32';

/** The longest blob, decoded (0013, "The bound is 1 KiB"). */
const MAX_BLOB_BYTES = 1024;

/** What the helper's environment adds to the cleared one on Linux: the
 * session bus the Secret Service is on (0013, "The helper's own limits"). */
const LINUX_BUS_ENV = Object.freeze(['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']);

/** How long main lets the helper run (0013, "Deadlines"). */
const DEADLINES_MS = Object.freeze({ create: 60_000, open: 60_000, forget: 10_000 });

/** The longest answer, without its newline (0013, "The answer"). */
const MAX_ANSWER_BYTES = 4096;

const OPS = new Set(['create', 'open', 'forget']);
const POLICIES = new Set(['unattended', 'user_presence']);
const REASONS = new Set(['quick_unlock', 'export']);
const FIELDS = new Set(['op', 'policy', 'item', 'sealed', 'reply_key', 'reason']);
const ITEM = /^[0-9a-f]{32}$/;
// 32 bytes in standard base64: 43 characters and one `=`.
const REPLY_KEY = /^[A-Za-z0-9+/]{43}=$/;
// The longest blob's text: 1,024 bytes in 1,368 characters.
const MAX_BLOB_TEXT = Math.ceil(MAX_BLOB_BYTES / 3) * 4;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function hasKeystoreBackend(platform = process.platform) {
  return KEYSTORE_PLATFORMS.has(platform);
}

function refused() {
  return new ShellError('invalid_argument');
}

/** Standard base64, padded and canonical, of exactly 32 bytes. */
function isReplyKey(text) {
  if (typeof text !== 'string' || !REPLY_KEY.test(text)) return false;
  const bytes = Buffer.from(text, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === text;
}

/**
 * DPAPI's blob in `text`, decoded, or null: standard base64, padded and
 * canonical, of 1 to MAX_BLOB_BYTES bytes, as the core reads its file's.
 * A longer text is refused before it is decoded. Node's decoder skips what
 * isn't base64 and takes URL-safe digits, so only a text that is exactly
 * its bytes' standard encoding is taken.
 */
function blobOf(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_BLOB_TEXT) return null;
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length < 1 || bytes.length > MAX_BLOB_BYTES) return null;
  return bytes.toString('base64') === text ? bytes : null;
}

/**
 * Whether a request takes DPAPI's blob, on `platform`: an `unattended`
 * `open` on Windows, and nothing else (0013, "Only on Windows, only for
 * `open`").
 */
function takesBlob(op, policy, platform) {
  return platform === BLOB_PLATFORM && op === 'open' && policy === 'unattended';
}

/**
 * The request in `params`, in form for `platform`: `{ op, policy, item,
 * replyKey, reason, blob }` (each of the last three undefined where absent;
 * `blob` the decoded bytes of `sealed`). Throws `invalid_argument` for
 * anything else.
 */
function checkRequest(params, platform = process.platform) {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw refused();
  if (!Object.keys(params).every((key) => FIELDS.has(key))) throw refused();
  const { op, policy, item, sealed, reply_key: replyKey, reason } = params;
  if (!OPS.has(op) || !POLICIES.has(policy)) throw refused();
  if (typeof item !== 'string' || !ITEM.test(item)) throw refused();
  // DPAPI's blob: required for a Windows unattended open, and carried by
  // no other request (0013, "Checked three times": main's check).
  let blob;
  if (takesBlob(op, policy, platform)) {
    blob = blobOf(sealed);
    if (blob === null) throw refused();
  } else if (sealed !== undefined) {
    throw refused();
  }
  if ((op !== 'forget') !== (replyKey !== undefined)) throw refused();
  if (replyKey !== undefined && !isReplyKey(replyKey)) throw refused();
  if (reason !== undefined && (op !== 'open' || !REASONS.has(reason))) throw refused();
  if (op === 'open' && policy === 'user_presence' && reason === undefined) throw refused();
  return { op, policy, item, replyKey, reason, blob };
}

/**
 * The helper's argv for a request in form, after the binary's name. Never
 * the blob, which goes on stdin.
 */
function helperArgs({ op, policy, item, replyKey, reason }) {
  const args = ['keystore', '--op', op, '--policy', policy, '--item', item];
  if (replyKey !== undefined) args.push('--reply-key', replyKey);
  if (reason !== undefined) args.push('--reason', reason);
  return args;
}

/**
 * The helper's environment: the core's cleared one (scrubbedEnv), plus, on
 * Linux, the session bus's address and the runtime directory zbus finds it
 * by when no address is set.
 */
function helperEnv(env = process.env, platform = process.platform) {
  const out = scrubbedEnv(env);
  if (platform === 'linux') {
    for (const key of LINUX_BUS_ENV) {
      if (env[key] !== undefined) out[key] = env[key];
    }
  }
  return out;
}

/**
 * The answer line in `stdout`, without its newline, or null: exactly one
 * line, at most MAX_ANSWER_BYTES, printable ASCII, one JSON object.
 */
function answerLine(stdout) {
  const end = stdout.indexOf(0x0a);
  if (end < 1 || end !== stdout.length - 1 || end > MAX_ANSWER_BYTES) return null;
  const line = stdout.toString('latin1', 0, end);
  if (!PRINTABLE_ASCII.test(line)) return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? line : null;
}

/**
 * Runs the helper one call at a time. `run(request, { signal, fromArrival })`
 * resolves to the answer line, or rejects with a ShellError: `timeout`,
 * `too_large`, `cancelled` or `internal`. With `fromArrival`, the deadline
 * runs from the call, its wait in the queue included; otherwise from the
 * helper's start. A call still waiting answers at once when it's cancelled,
 * or when a `fromArrival` deadline passes, and leaves the queue: no helper
 * runs for it.
 *
 * @param {object} options
 * @param {string|function(): string} options.command - freedom-cored
 * @param {Function} [options.spawn]
 * @param {object} [options.deadlines] - DEADLINES_MS by op
 * @param {function(): object} [options.env] - the helper's environment
 */
function createHelperRunner({
  command,
  spawn = spawnProcess,
  deadlines = DEADLINES_MS,
  env = () => helperEnv(),
} = {}) {
  // The calls waiting their turn, first first, and whether a helper runs.
  const waiting = [];
  let busy = false;

  function runOne(request, signal, until) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ShellError('cancelled'));
        return;
      }
      const left = until - Date.now();
      if (left <= 0) {
        reject(new ShellError('timeout'));
        return;
      }
      // DPAPI's blob goes on stdin, never in argv: a pipe for that one
      // call, the null device for every other.
      const blob = request.blob;
      let child;
      try {
        child = spawn(typeof command === 'function' ? command() : command, helperArgs(request), {
          env: env(),
          stdio: [blob === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
      } catch {
        reject(new ShellError('internal'));
        return;
      }
      if (blob !== undefined) {
        // A helper that exits before it reads (a refusal) closes the pipe:
        // its answer, or its lack of one, is what counts.
        child.stdin.on('error', () => {});
        child.stdin.end(blob);
      }
      const chunks = [];
      let size = 0;
      let stopped = null;
      let settled = false;
      const stop = (code) => {
        if (stopped) return;
        stopped = code;
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => stop('timeout'), left);
      const onAbort = () => stop('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = (error, line) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(line);
      };
      child.stdout.on('data', (chunk) => {
        if (stopped) return;
        size += chunk.length;
        // The answer and its newline, and not a byte more.
        if (size > MAX_ANSWER_BYTES + 1) {
          stop('too_large');
          return;
        }
        chunks.push(chunk);
      });
      child.on('error', () => {
        // A binary that never started gives no 'close'.
        if (child.pid === undefined) settle(new ShellError('internal'));
      });
      child.on('close', () => {
        if (stopped) {
          settle(new ShellError(stopped));
          return;
        }
        const line = answerLine(Buffer.concat(chunks));
        if (line === null) settle(new ShellError('internal'));
        else settle(null, line);
      });
    });
  }

  /** Starts the first waiting call once no helper runs. */
  function next() {
    if (busy) return;
    const call = waiting.shift();
    if (!call) return;
    call.leave();
    busy = true;
    const until = call.until ?? Date.now() + deadlines[call.request.op];
    runOne(call.request, call.signal, until)
      .then(call.resolve, call.reject)
      .finally(() => {
        busy = false;
        next();
      });
  }

  function run(request, { signal = null, fromArrival = false } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ShellError('cancelled'));
        return;
      }
      const until = fromArrival ? Date.now() + deadlines[request.op] : null;
      const call = { request, signal, until, resolve, reject };
      // A call that waits answers at once when it's cancelled, or when an
      // executor request's deadline runs out: it leaves the queue, and no
      // helper runs for it.
      const drop = (code) => {
        const at = waiting.indexOf(call);
        if (at === -1) return;
        waiting.splice(at, 1);
        call.leave();
        reject(new ShellError(code));
      };
      const onAbort = () => drop('cancelled');
      const timer = until === null ? null : setTimeout(() => drop('timeout'), until - Date.now());
      signal?.addEventListener('abort', onAbort, { once: true });
      call.leave = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      waiting.push(call);
      next();
    });
  }

  return { run };
}

let sharedRunner = null;

/** This main's runner, on the bundled freedom-cored: the executor and the
 * drain share it, so one helper runs at a time. */
function getHelperRunner() {
  if (!sharedRunner) {
    sharedRunner = createHelperRunner({
      command: () => require('./cored-binary').getCoredBinaryPath(),
    });
  }
  return sharedRunner;
}

/**
 * Registers `shell.keystore` on the core's client where the helper has a key
 * store. Returns whether it did.
 */
function registerKeystoreShell(
  client,
  { runner = getHelperRunner(), platform = process.platform } = {}
) {
  if (!hasKeystoreBackend(platform)) return false;
  client.handle('shell.keystore', async (params, { signal }) => {
    const request = checkRequest(params, platform);
    const line = await runner.run(request, { signal, fromArrival: true });
    return new JsonText([line]);
  });
  return true;
}

module.exports = {
  DEADLINES_MS,
  KEYSTORE_PLATFORMS,
  LINUX_BUS_ENV,
  MAX_ANSWER_BYTES,
  MAX_BLOB_BYTES,
  answerLine,
  blobOf,
  checkRequest,
  createHelperRunner,
  getHelperRunner,
  hasKeystoreBackend,
  helperArgs,
  helperEnv,
  registerKeystoreShell,
};

/* global jest */

/**
 * The backend the Radicle backend contract suite
 * (`src/main/radicle-backend.contract.test.js`, freedom-core design 0008,
 * "Tests first") runs against: the freedom-radicled service (`npm run
 * radicled:download`, or FREEDOM_RADICLED_PATH), driven through the
 * production `radicle-manager.js` and `radicle-embedded.js`: the real node
 * on the real binary, its reads through `callStream` and `callScoped`, its
 * writes `rad.write` and `rad.unseed`, its import the one-shot import
 * process (`importRepo`: the node stopped, the binary's `import` on the
 * working copy, the node started again; plan B14). Its key is the
 * fixture's, sealed to the process as the core's `nodes.seal_radicle_key`
 * would seal it (`radicle-seal.js`), so the home holds no key file (the
 * service refuses one: 0008, "The switch"). It runs under a SOCKS policy at
 * a closed loopback port, and the manager's background seeds and clone
 * answer without dialling: a clone would write a seeding policy into the
 * fixture's home. With `{ networkOnBinary: true }` they run on the binary
 * instead, for radicled-network.integration.test.js; nothing leaves the
 * machine either way.
 *
 * `loadRadicledBackend` serves one Radicle home (`home`), restored from the
 * fixture's snapshot, and returns:
 *
 * - `manager`, `embedded`, `api` (`radicle-api-protocol.js`), `rad`
 *   (`radicle/rad-protocol.js`) and `admission` (main's dweb admission,
 *   `dweb/fetch-admission.js`, which the handlers take), loaded together in
 *   one module registry;
 * - `readText(op, args)`: a `rad.read` op's JSON text, exactly as the
 *   service streams it (`callStream`), or a rejection with its error. This
 *   is the contract boundary: the suite compares the text byte for byte
 *   with the golden vectors;
 * - `failNext(name, message)`: makes the next `node_info` answer as the
 *   service does when a part of it fails, for the contracts that hold when
 *   a read fails: `listRepos` gives `repos_total: null` with the message as
 *   `repos_error`, and `status` fails the read, or the next `status` read,
 *   whichever comes first (radapi's `/` reads `status` alone). It returns
 *   the function that undoes it;
 * - `getConnections()`: the manager's answer, as the vectors record it:
 *   without its diagnostics, `confinement` and `service`, which it must
 *   carry;
 * - `call(method, params)`: one of the service's methods on the running
 *   node, as main sends it;
 * - `recentLog()` and `note(text)`: main's last log lines, the service's
 *   among them, and a line of the test's own;
 * - `start()`, `stop()` and `close()`.
 *
 * Network operations are not part of the suite: `connectSeeds` and the
 * clones answer without dialling, and the home names no peer
 * (`radicle-fixture.js`). Nothing leaves the machine.
 * radicled-network.integration.test.js runs them on the binary.
 *
 * Beside the loader:
 * - `HOOKS`: the test hooks a contract test may need, and `BINARY_HOOKS`,
 *   those the binary has: none on a release build (they are a debug
 *   build's). A test that needs one the binary lacks is skipped:
 *   - `hooks.holdRepair(rid)` holds a repository under repair until the
 *     function it returns is called;
 *   - `hooks.inflate(op, bytes)` makes the op's results that many bytes of
 *     JSON until the function it returns is called;
 *   - `hooks.scriptedClone(rid, { failures, reason })` runs a clone whose
 *     candidates fail as scripted, and resolves to the `rad.progress`
 *     envelopes main received, each exactly as encoded on the wire;
 * - `UNSERVED`: the design's features (0008) the service doesn't serve
 *   yet, whose tests are skipped until it does: `repository-gate`, COB
 *   reads answering 503 while a repository is repaired or quarantined, and
 *   its file reads working on;
 * - `DEVIATIONS`: the golden read vectors the service answers otherwise, by
 *   design, by case: the design's deviation, why, and `differs(record,
 *   vector)`, which holds when its answer differs from the vector in that
 *   way and no other. A listed case that matches its vector fails, until it
 *   is removed from the list. `handlerDeviations(fx)` lists the handler
 *   vectors' the same way, for the fixture `fx`.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const { loadMainModule } = require('./main-process-test-utils');
const { fixtureSeed } = require('./radicle-fixture');
const { sealRadicleKey } = require('./radicle-seal');

const SRC = path.join(__dirname, '..', '..', 'src', 'main');

/** The test hooks a contract test may need (see the module's doc). */
const HOOKS = ['holdRepair', 'inflate', 'scriptedClone'];

/** The test hooks the binary has: none, on a release build. */
const BINARY_HOOKS = [];

/** The design's features the service doesn't serve yet (see the module's
 * doc). */
const UNSERVED = ['repository-gate'];

const notDialled = () => new Error('network operations are not part of the contract suite');

/** A loopback port nothing listens on: bound, then closed. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The freedom-radicled binary a run uses: FREEDOM_RADICLED_PATH, or the
 * downloaded one for this platform. */
function radicledBinary() {
  if (process.env.FREEDOM_RADICLED_PATH) return process.env.FREEDOM_RADICLED_PATH;
  const os_ = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform] || process.platform;
  const name = process.platform === 'win32' ? 'freedom-radicled.exe' : 'freedom-radicled';
  return path.join(SRC, '..', '..', 'freedom-radicled-bin', `${os_}-${process.arch}`, name);
}

/** The arguments `rad.read` takes for a contract case's: the COB reads name
 * their ID by its kind. */
function serviceArgs(op, args) {
  if (op === 'issue') return { rid: args.rid, issue_id: args.id };
  if (op === 'patch') return { rid: args.rid, patch_id: args.id };
  return args;
}

/** A read's body as text. */
async function bodyText(body) {
  return Buffer.from(await new Response(body).arrayBuffer()).toString('utf8');
}

/** A `rad.read` reply of `text`, as the client hands one over. */
function readReply(text) {
  const bytes = Buffer.from(text);
  return {
    result: { content_type: 'application/json', bytes: bytes.length, body: true },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

async function loadRadicledBackend({ home, networkOnBinary = false }) {
  const binary = radicledBinary();
  if (!fs.existsSync(binary)) {
    throw new Error(
      'The Radicle contract backend needs freedom-radicled: run npm run radicled:download, ' +
        'or set FREEDOM_RADICLED_PATH'
    );
  }
  // Main's log, the service's lines among them, kept for a test that has
  // to say what happened (`recentLog`, `note`): the last 2000 lines.
  const logged = [];
  const keep =
    (level) =>
    (...parts) => {
      const text = parts
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join(' ');
      logged.push(`${new Date().toISOString()} ${level} ${text}`);
      if (logged.length > 2000) logged.shift();
    };
  const log = {
    info: jest.fn(keep('info')),
    warn: jest.fn(keep('warn')),
    error: jest.fn(keep('error')),
    debug: jest.fn(),
  };
  // The service refuses a home with a key file: the key reaches the node
  // sealed instead, as from the core, and the home is as a switched one.
  fs.rmSync(path.join(home, 'keys'), { recursive: true, force: true });
  // Main's grant check compares canonical paths, and refuses a Windows short
  // name it can't (the runners' temporary directory has one): the real path.
  const realHome = fs.realpathSync.native(home);
  // The profile's directory, outside the home: the service's own HOME and
  // the run's lock directory. Removed by close().
  const userData = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-radicled-contract-'))
  );
  const ownHome = path.join(userData, 'radicled-home');
  const lockDir = path.join(userData, 'locks');
  fs.mkdirSync(lockDir);
  const network = { mode: 'socks5', ip: '127.0.0.1', port: await closedPort() };
  const seed = fixtureSeed();
  const previousPath = process.env.FREEDOM_RADICLED_PATH;
  process.env.FREEDOM_RADICLED_PATH = binary;
  // The nodes the manager made, the last one current; and what the next
  // node_info answers instead, if anything (failNext).
  const nodes = [];
  let nodeInfoFailure = null;

  const { mod: manager } = loadMainModule(path.join(SRC, 'radicle-manager.js'), {
    userDataDir: userData,
    extraMocks: {
      [path.join(SRC, 'logger.js')]: () => log,
      [path.join(SRC, 'service-locks.js')]: () => ({ getLockDir: () => lockDir }),
      // The rest is the real profile's, which main's grant check reads.
      [path.join(SRC, 'profile-paths.js')]: () => ({
        ...jest.requireActual(path.join(SRC, 'profile-paths.js')),
        getRadicleDataDir: () => realHome,
        getRadicledHomeDir: () => ownHome,
        prepareRadicleDataDir: async () => realHome,
      }),
      [path.join(SRC, 'profile-resolver.js')]: () => ({ getActiveProfile: () => null }),
      [path.join(SRC, 'core', 'node-identity-guard.js')]: () => ({ nodeBlockReason: () => null }),
      [path.join(SRC, 'service-registry.js')]: () => ({
        MODE: { EMBEDDED: 'embedded', DISABLED: 'disabled', NONE: 'none' },
        updateService: jest.fn(),
        setStatusMessage: jest.fn(),
        clearService: jest.fn(),
      }),
      [path.join(SRC, 'radicle', 'radicled-node.js')]: () => {
        const actual = jest.requireActual(path.join(SRC, 'radicle', 'radicled-node.js'));
        class ContractNode extends actual.RadicledNode {
          constructor(options) {
            super({
              ...options,
              network,
              // The fixture's key, sealed to this process's recipient.
              keys: {
                status: async () => ({ exists: true, unlocked: true }),
                seal: async (recipient) => sealRadicleKey(recipient, seed),
                switchHome: async () => {
                  throw new Error('the contract home holds no key file to switch');
                },
                onVaultEvent: () => () => {},
              },
              guard: { blockReason: () => null, block() {}, unblock() {} },
            });
            nodes.push(this);
          }

          // Not dialled: the suite runs no network operation, unless asked.
          async connectSeeds(timeoutMs, options) {
            if (networkOnBinary) return super.connectSeeds(timeoutMs, options);
            return { connected: 0, attempted: 0, targetReached: false };
          }

          async clone(rid, timeoutMs, options) {
            if (networkOnBinary) return super.clone(rid, timeoutMs, options);
            throw notDialled();
          }

          async read(op, args, options) {
            // The next node_info, or for a failed `status` the next status
            // read too (radapi's `/` reads it alone), answers the failure.
            const failure =
              op === 'node_info' || (op === 'status' && nodeInfoFailure?.name === 'status')
                ? nodeInfoFailure
                : null;
            if (!failure) return super.read(op, args, options);
            nodeInfoFailure = null;
            if (failure.name === 'status') {
              const { CoreError } = jest.requireActual(path.join(SRC, 'core', 'service-client.js'));
              throw new CoreError('failed', failure.message);
            }
            const { body } = await super.read(op, args, options);
            const info = JSON.parse(await bodyText(body));
            return readReply(
              JSON.stringify({ ...info, repos_total: null, repos_error: failure.message })
            );
          }
        }
        return { ...actual, RadicledNode: ContractNode };
      },
      // The import process takes the same key, sealed to its own recipient.
      [path.join(SRC, 'radicle', 'radicled-import.js')]: () => {
        const actual = jest.requireActual(path.join(SRC, 'radicle', 'radicled-import.js'));
        return {
          ...actual,
          runRadicledImport: (options) =>
            actual.runRadicledImport({
              ...options,
              keys: {
                status: async () => ({ exists: true, unlocked: true }),
                seal: async (recipient) => sealRadicleKey(recipient, seed),
                onVaultEvent: () => () => {},
              },
            }),
        };
      },
    },
  });
  const embedded = require(path.join(SRC, 'radicle-embedded.js'));
  const api = require(path.join(SRC, 'radicle-api-protocol.js'));
  const rad = require(path.join(SRC, 'radicle', 'rad-protocol.js'));
  const admission = require(path.join(SRC, 'dweb', 'fetch-admission.js'));
  const current = () => {
    const node = nodes.at(-1);
    const gen = node?.liveActive()?.gen;
    if (!gen) throw new Error('the Radicle node is not running');
    return { node, gen };
  };

  return {
    name: 'radicled',
    home,
    /** Main's last log lines, the service's among them. */
    recentLog: () => [...logged],
    /** A line of the test's own among them. */
    note: (text) => keep('note')(text),
    lockDir,
    manager,
    embedded,
    api,
    rad,
    admission,
    log,
    async start() {
      const status = await manager.startRadicle();
      if (status.status !== 'running') {
        throw new Error(`the Radicle node did not start: ${status.error}`);
      }
    },
    async readText(op, args = {}) {
      const { body } = await embedded.callStream(op, serviceArgs(op, args));
      return bodyText(body);
    },
    /** One of the service's methods on the running node, as main sends it. */
    call(method, params = {}) {
      const { node, gen } = current();
      return node.client.requestTo(
        gen,
        method,
        params,
        { caller: 'shell' },
        { watchdogMs: 75_000 }
      );
    },
    failNext(name, message) {
      if (name !== 'listRepos' && name !== 'status') {
        throw new Error(`failNext(${name}): the service composes node_info alone`);
      }
      nodeInfoFailure = { name, message };
      return () => {
        nodeInfoFailure = null;
      };
    },
    async getConnections() {
      const answer = await manager.getConnections();
      // The service's diagnostics, beside what the vectors recorded.
      const { confinement, service, ...rest } = answer;
      if (answer.success) {
        if (!confinement || typeof service !== 'string') {
          throw new Error('getConnections on the service carries no diagnostics');
        }
      }
      return rest;
    },
    async stop() {
      await manager.stopRadicle();
    },
    async close() {
      try {
        await manager.stopRadicle();
      } finally {
        if (previousPath === undefined) delete process.env.FREEDOM_RADICLED_PATH;
        else process.env.FREEDOM_RADICLED_PATH = previousPath;
        fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    },
  };
}

/** The unknown ID the COB vectors read. */
const UNKNOWN_COB = '0'.repeat(40);
/** v0.8.0's text for an unknown COB, as the vectors record it. */
const RECORDED_COB_NOT_FOUND = `revspec '${UNKNOWN_COB}' not found; class=Reference (4); code=NotFound (-3)`;

/** Whether `record` is exactly `expected`, and `vector` exactly what v0.8.0
 * recorded, `recorded`: the one difference, pinned on both sides. */
const exactly = (expected, recorded) => (record, vector) =>
  isDeepStrictEqual(record, expected) && isDeepStrictEqual(vector, recorded);

/**
 * The golden read vectors freedom-radicled answers otherwise (see the
 * module's doc): each case, the deviation, why, and the only difference,
 * pinned to the service's exact record.
 */
const DEVIATIONS = {
  'commit second': {
    deviation: 'size-caps',
    reason:
      "The second commit adds the fixture's 70 MiB file. Its diff loads that blob, and the " +
      "service's walk charges what it loads to its 16 MiB budget for loads, so the read is " +
      'too_large (413 at the handlers), where v0.8.0 answered the diff.',
    // The vector's body is v0.8.0's diff, recorded; the service's answer is
    // the blob's exact size against the walk's 16 MiB of loads.
    differs: (record, vector) =>
      isDeepStrictEqual(record, { error: '73400320 bytes is over the limit of 16777216' }) &&
      Object.keys(vector).length === 1 &&
      typeof vector.body === 'string' &&
      vector.body.includes('"path":"big.bin","diff":{"type":"binary"}'),
  },
  // The libradicle the service links words an unknown COB's not-found
  // otherwise than v0.8.0 did: 404 at the handlers either way. To be named
  // in 0008 as `libradicle-text`.
  'issue unknown': {
    deviation: 'libradicle-text',
    reason:
      "An unknown issue is libradicle's not-found either way (404 at the handlers), worded " +
      "by the libradicle the service links, which names the COB it didn't find, where " +
      "v0.8.0's named the revspec it failed to resolve.",
    differs: exactly(
      { error: `node thread: issue ${UNKNOWN_COB} not found` },
      { error: RECORDED_COB_NOT_FOUND }
    ),
  },
  'patch unknown': {
    deviation: 'libradicle-text',
    reason: "As for an unknown issue: libradicle's not-found, worded by the service's libradicle.",
    differs: exactly(
      { error: `node thread: patch ${UNKNOWN_COB} not found` },
      { error: RECORDED_COB_NOT_FOUND }
    ),
  },
};

/**
 * The handlers' answers freedom-radicled gives otherwise, by design, for the
 * fixture `fx`: as DEVIATIONS, by handler vector.
 */
const handlerDeviations = (fx) => ({
  [`rad GET /commits/${fx.commits.second}`]: {
    deviation: 'size-caps',
    reason:
      "The second commit's diff is too_large on the service ('commit second' above), so the " +
      "handler answers 413 with main's fixed text, where v0.8.0 answered the diff.",
    // As JSON: a header entry is an array of another realm's (undici's).
    differs: (record, vector) =>
      JSON.stringify(record) ===
        JSON.stringify({
          status: 413,
          headers: vector.headers,
          body: JSON.stringify({ error: 'repository data too large to serve here' }),
        }) &&
      vector.status === 200 &&
      vector.body.includes('"path":"big.bin","diff":{"type":"binary"}'),
  },
});

module.exports = {
  loadRadicledBackend,
  HOOKS,
  BINARY_HOOKS,
  UNSERVED,
  DEVIATIONS,
  handlerDeviations,
};

/**
 * freedom://publish on the core (freedom-core design 0015, "Methods main
 * calls", Uploads, Bounds, SWM-8's Done-when and the 2026-11-28 amendment;
 * the SWM-6 to SWM-9 plan's PR 8.3): the IPC handlers of publish-service.js
 * and stamp-service.js as production registers them (the build's own hello,
 * the real freedom-cored 0.47.0, main's executor), against a node on
 * loopback.
 *
 * - **The IPC cases:** each `shell` case of the pinned core's
 *   `vectors/swarm.json` that records freedom://publish's handler
 *   (`swarm:publish-data`, `-file`, `-directory`), its node scripted with
 *   the case's replies: the handler's answer is the JS reference's (a case
 *   marked `picked-read-text` answers the core's text), the newest history
 *   row is the reference's (the core's for `picked-read-text`), the node
 *   took the reference's requests (method, path, query, the headers that
 *   say what it is to do, the body; a tar by its entries), and main sent
 *   the case's `swarm.publish` params exactly (a folder's entries as its
 *   list, design 0015's "A folder's list"), keeping no row itself. The
 *   `swarm.stamps` cases through `swarm:get-stamps` answer each batch in
 *   the Freedom batch model of the reference's batch and the node's raw
 *   entry, and the `swarm.upload_status` cases through
 *   `swarm:get-upload-status` the reference's status. The handlers' own
 *   refusals (no data, no file, no folder, a spent token) answer fixed
 *   texts.
 * - **F-3:** a picked folder named in 124 UTF-8 bytes, holding a file and
 *   a subfolder each named in 124 bytes: every path reaches the node whole
 *   in the tar and the row keeps the folder's name (the JS backend's tar
 *   writer cut both to 100 bytes, design 0015's `tar-paths`).
 * - **U13:** a picked file that grows, or shrinks, after main read its size
 *   and before the upload reads it: freedom://publish answers `Internal
 *   error` and the row keeps that text.
 * - **A large folder** (design 0015's "A folder's list"; SWM U-4 (a)):
 *   40,001 small files, whose single-frame params would pass the 1 MiB
 *   request frame, sent as one list: the reference returned, the row
 *   `completed` with the files' bytes, the tar's entries in the order main
 *   walked them, each with its file's bytes, and the core's part asks the
 *   list first, then every file once.
 * - **A history row write that fails** (core PR K2's codes): with
 *   another connection holding publish-history.sqlite's write lock, an
 *   insert that fails rejects each handler's invoke (`history_insert`),
 *   the node asked nothing; an update after the upload that fails, its
 *   retry too, answers `{ success: false, error }` (`history_update`),
 *   neither later write landing.
 * - **A history row that can't be inserted** (a corrupt
 *   publish-history.sqlite): each handler's invoke rejects
 *   (`history_insert`), and the node is asked nothing.
 *
 * Skipped without the binary; FREEDOM_CORED_STORES_TEST=1 requires it (npm
 * run core:download), as FREEDOM_CORED_PATH names one. The vector cases
 * also need freedom-core's `vectors/swarm.json` (test/helpers/swarm-vectors.js),
 * required where FREEDOM_CORE_SWARM_VECTORS names the directory.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startFakeHttpNode } = require('../../../test/helpers/fake-http-node');
const { swarmVectors, swarmVectorsRequired } = require('../../../test/helpers/swarm-vectors');
const { usableBytesForDepth } = require('./batch-sizes');

jest.setTimeout(180_000);

const SRC = path.join(__dirname, '..');
const SRC_PATH = (rel) => path.join(SRC, rel);

/** The pinned freedom-cored, or null (the suite skips). */
function coredBinary() {
  const required = process.env.FREEDOM_CORED_STORES_TEST === '1';
  const binary =
    process.env.FREEDOM_CORED_PATH ||
    (required ? jest.requireActual(SRC_PATH('core/cored-binary.js')).getCoredBinaryPath() : null);
  if (required && (!binary || !fs.existsSync(binary))) {
    throw new Error('FREEDOM_CORED_STORES_TEST=1 needs freedom-cored: run npm run core:download');
  }
  return binary && fs.existsSync(binary) ? binary : null;
}

const BINARY = coredBinary();
const describeIfCore = BINARY ? describe : describe.skip;
const VECTORS = swarmVectors('swarm.json');
if (swarmVectorsRequired && !VECTORS)
  throw new Error('FREEDOM_CORE_SWARM_VECTORS has no swarm.json');
const testIfVectors = VECTORS ? test : test.skip;

const SILENT = { info() {}, warn() {}, error() {}, debug() {}, log() {}, verbose() {} };
const SENDER = Object.freeze({ id: 7, once() {} });
const BATCH = 'a1'.repeat(32);
const STAMPS = {
  stamps: [
    {
      batchID: BATCH,
      utilization: 0,
      usable: true,
      label: 'freedom',
      depth: 22,
      amount: '100000000000',
      bucketDepth: 16,
      blockNumber: 1000,
      immutableFlag: true,
      exists: true,
      batchTTL: 864000,
    },
  ],
};
const REFERENCE = 'b2'.repeat(32);
const TAG = 101;
/** The core's text for a history it can't open, read or write (stores.rs `HISTORY_FAILED`). */
const HISTORY_FAILED = 'The publish history could not be read or written';
/** The large folder: this many small files under 40 subfolders, and index.html. */
const MANY_FILES = 40_000;

/** freedom://publish's handler cases, the stamps' and the upload status's. */
const CASES = VECTORS ? VECTORS.shell : [];
const HANDLER_CASES = CASES.filter(
  (c) => c.method === 'swarm.publish' && c.steps.length === 1 && c.steps[0].handler
);
const STAMPS_CASES = CASES.filter((c) => c.method === 'swarm.stamps' && !c.steps[0].params.id);
const STATUS_CASES = CASES.filter((c) => c.method === 'swarm.upload_status');

const b64 = (base64) => Buffer.from(base64, 'base64');
/** A recorded body: `{ bytes, base64 }`. */
const bodyOf = (body) => (body ? b64(body.base64 ?? '') : Buffer.alloc(0));
/** The headers that say what the node is to do. */
const SAID = (name) => name === 'content-type' || name.startsWith('swarm-');

/**
 * The entries of a tar as the core's writer (or the JS reference's, in the
 * vectors) makes it: each file's path (a GNU long link's, else the ustar prefix and name,
 * read as UTF-8), and its bytes.
 */
function tarEntries(buf) {
  const out = [];
  let at = 0;
  let longName = null;
  const text = (bytes) => {
    const end = bytes.indexOf(0);
    return (end < 0 ? bytes : bytes.subarray(0, end)).toString('utf8');
  };
  while (at + 512 <= buf.length) {
    const header = buf.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(text(header.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(header[156]);
    const data = Buffer.from(buf.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = text(data);
      continue;
    }
    const name = text(header.subarray(0, 100));
    const prefix = text(header.subarray(345, 500));
    out.push({ path: longName ?? (prefix ? `${prefix}/${name}` : name), data });
    longName = null;
  }
  return out;
}

/** A request as the comparisons read it: what it asked the node to do. */
function asked({ method, url, headers, body }) {
  const { pathname, search } = new URL(url, 'http://node');
  const said = Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => SAID(name))
      .sort(([a], [b]) => a.localeCompare(b))
  );
  const tar = said['content-type'] === 'application/x-tar';
  return {
    method,
    path: `${pathname}${search}`,
    headers: said,
    body: tar ? tarEntries(body) : body.toString('base64'),
  };
}

/** A vector's recorded request, in `asked`'s form. */
function recorded(request) {
  const query = request.query?.length ? `?${new URLSearchParams(request.query)}` : '';
  return asked({
    method: request.method,
    url: `${request.path}${query}`,
    headers: Object.fromEntries(request.headers),
    body: bodyOf(request.body),
  });
}

/**
 * The params main sends for a recorded case's: a collection's `parts` as
 * its list (design 0015, "A folder's list"), each entry as JSON and a
 * newline, the list's part after theirs.
 */
function sentParams(params) {
  if (params.kind !== 'collection') return params;
  const { parts, ...rest } = params;
  const list = Buffer.from(parts.map((part) => `${JSON.stringify(part)}\n`).join(''), 'utf8');
  return { ...rest, list: { bytes: list.length, part: parts.length } };
}

/** A history row without the clock's members and its id. */
const rowOf = (row) => {
  const { id: _id, timestamp: _timestamp, completedAt: _completedAt, ...rest } = row;
  return rest;
};

/**
 * A node on loopback: each request kept (`seen`) with its whole body, and
 * answered by `answer(request)` (`{ status, statusText, headers, body }`),
 * the case's script, or a 500 nothing scripted. `onRequest(request)` sees
 * each before its answer.
 */
async function startScriptedNode() {
  const state = { seen: [], answer: null, onRequest: null };
  const node = await startFakeHttpNode({
    handler: (req, res) => {
      const parts = [];
      req.on('data', (part) => parts.push(part));
      req.on('end', async () => {
        const request = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(parts),
        };
        state.seen.push(request);
        await state.onRequest?.(request);
        const reply = state.answer?.(request) ?? {
          status: 500,
          statusText: 'Internal Server Error',
          headers: [['content-type', 'application/json']],
          body: Buffer.from(
            JSON.stringify({ code: 500, message: `unscripted ${req.method} ${req.url}` })
          ),
        };
        const headers = Object.fromEntries(
          reply.headers.filter(([name]) => name !== 'content-length')
        );
        headers['content-length'] = String(reply.body.length);
        res.writeHead(reply.status, reply.statusText, headers);
        res.end(reply.body);
      });
    },
  });
  return Object.assign(node, { state });
}

/** The answers of a case's recorded requests, by method and path, in order (the last repeats). */
function scriptOf(requests) {
  const queues = new Map();
  for (const r of requests) {
    const key = `${r.method} ${r.path}`;
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push({
      status: r.reply.status,
      statusText: r.reply.status_text,
      headers: r.reply.headers,
      body: bodyOf(r.reply.body),
    });
  }
  return (request) => {
    const queue = queues.get(`${request.method} ${new URL(request.url, 'http://node').pathname}`);
    if (!queue) return null;
    return queue.length > 1 ? queue.shift() : queue[0];
  };
}

/** A node that answers `/stamps` with STAMPS and every `/bzz` upload with REFERENCE and TAG. */
function storingScript(request) {
  const json = (status, body, extra = []) => ({
    status,
    statusText: status === 200 ? 'OK' : 'Created',
    headers: [['content-type', 'application/json; charset=utf-8'], ...extra],
    body: Buffer.from(JSON.stringify(body)),
  });
  const { pathname } = new URL(request.url, 'http://node');
  if (request.method === 'GET' && pathname === '/stamps') return json(200, STAMPS);
  if (request.method === 'POST' && pathname === '/bzz') {
    return json(201, { reference: REFERENCE }, [['swarm-tag', String(TAG)]]);
  }
  return null;
}

const world = {
  root: null,
  node: null,
  // The build loaded now: its IPC handlers, its profile, its core.
  current: null,
};

/** Main's boundaries for a fresh registry: Electron, the profile, the node's URL, the core's process. */
function mockBoundaries() {
  const mock = (rel, factory) => jest.doMock(SRC_PATH(rel), factory);
  jest.doMock(
    'electron',
    () => ({
      ipcMain: {
        handle: (channel, fn) => world.current.ipc.set(channel, fn),
        on() {},
        removeHandler: (channel) => world.current.ipc.delete(channel),
      },
      app: {
        getPath: () => world.current.dir,
        getVersion: () => '0.0.0-jest',
        isPackaged: false,
        on() {},
        whenReady: async () => {},
      },
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [world.current.pick] }),
      },
      BrowserWindow: { getAllWindows: () => [], fromId: () => null, getFocusedWindow: () => null },
      session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
      webContents: { fromId: () => null, getAllWebContents: () => [] },
      nativeTheme: {},
      shell: {},
    }),
    { virtual: true }
  );
  jest.doMock('electron-log', () => SILENT);
  mock('logger.js', () => SILENT);
  mock('service-registry.js', () => ({
    ...jest.requireActual(SRC_PATH('service-registry.js')),
    getAntApiUrl: () => world.node.origin,
    getService: (name) => (name === 'ant' ? { mode: 'bundled' } : null),
    onServiceChange: () => () => {},
  }));
  mock('freedom-root.js', () => ({
    ...jest.requireActual(SRC_PATH('freedom-root.js')),
    getFreedomDataDir: () => world.current.dir,
    getFreedomDataPath: (name) => path.join(world.current.dir, name),
  }));
  mock('private/private-windows.js', () => ({
    isPrivateWebContents: () => false,
    getPartitionForWebContents: () => null,
  }));
  mock('swarm/publish-setup-service.js', () => ({
    getPublishReadiness: async () => ({ ok: true }),
  }));
  mock('ant-manager.js', () => ({
    restartingUrl: () => null,
    isNodeSettled: () => true,
    waitForNodeSettled: async () => true,
  }));
  mock('core/dweb-verify.js', () => ({ dwebVerifier: () => null }));
  mock('core/naming.js', () => ({ namingDriver: () => null }));
  mock('profile-resolver.js', () => ({ getActiveProfile: () => ({ id: 'default' }) }));
  mock('core/core-process.js', () => ({
    getCoreClient: () => world.current.client,
    getSwarmShell: () => world.current.shell,
    isCoreRunning: () => Boolean(world.current.client),
  }));
}

/**
 * The build, as main runs it: the pinned core started with the build's own
 * hello, main's executor registered on it, and the IPC handlers registered
 * as index.js does. Each request main sends the core is kept in `sent`
 * (`{ method, params }`). `beforeStart(dir)` sees the profile's directory
 * first.
 */
async function loadBuild({ beforeStart = null } = {}) {
  const dir = fs.mkdtempSync(path.join(world.root, 'build-'));
  // The profile as it is before the build starts (its stores' files).
  beforeStart?.(dir);
  const current = { dir, ipc: new Map(), pick: null, client: null, shell: null, sent: [] };
  world.current = current;
  jest.resetModules();
  mockBoundaries();
  const { CoreClient } = require(SRC_PATH('core/core-client.js'));
  const client = new CoreClient({
    spawn,
    command: BINARY,
    args: [
      'serve',
      '--data-dir',
      path.join(dir, 'identity'),
      '--lock-dir',
      path.join(dir, 'locks'),
    ],
    log: SILENT,
    shellVersion: 'jest',
    grantRoot: dir,
    userDataDir: dir,
  });
  const request = client.request.bind(client);
  client.request = (method, params, ...rest) => {
    current.sent.push({ method, params });
    return request(method, params, ...rest);
  };
  current.client = client;
  current.shell = require(SRC_PATH('core/swarm-shell.js')).registerSwarmShell(client);
  current.hello = await client.start();
  current.exits = [];
  client.current.child.on('exit', (code, signal) => current.exits.push(code ?? signal));
  require(SRC_PATH('swarm/publish-service.js')).registerPublishIpc();
  require(SRC_PATH('swarm/stamp-service.js')).registerSwarmIpc();
  require(SRC_PATH('swarm/publish-history.js')).registerPublishHistoryIpc();
  return current;
}

async function unload(current) {
  await current?.client?.stop();
}

/** An IPC handler of the build loaded now, as the chrome's invoke reaches it. */
function invoke(channel, ...args) {
  const handler = world.current.ipc.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({ sender: SENDER }, ...args);
}

/** A pick of `chosen` (an absolute path) through the native dialog: its token. */
async function pick(kind, chosen) {
  world.current.pick = chosen;
  const picked = await invoke(kind === 'file' ? 'swarm:pick-file' : 'swarm:pick-directory');
  expect(picked).toEqual({ success: true, token: expect.any(String), name: path.basename(chosen) });
  return picked.token;
}

/** The newest history row, through the chrome's handler. */
async function newestRow() {
  const history = await invoke('swarm:get-publish-history');
  expect(history.success).toBe(true);
  return history.entries[0] ?? null;
}

/**
 * A handler case's input made real in `dir`: the data, or the picked
 * file or folder (the vector names it `<the picked …>`), and the channel
 * with its argument.
 */
async function inputOf(c, dir) {
  const [step] = c.steps;
  const { params } = step;
  const channel = step.handler.channel;
  if (channel === 'swarm:publish-data') {
    const [arg] = step.reference.args.array;
    return { channel, arg: Buffer.from(arg.base64, 'base64') };
  }
  const caseDir = fs.mkdtempSync(path.join(dir, 'case-'));
  if (channel === 'swarm:publish-file') {
    const file = path.join(caseDir, params.name);
    if (c.deviation === 'picked-read-text') fs.mkdirSync(file);
    else fs.writeFileSync(file, bodyOf(step.parts[0]));
    return { channel, arg: await pick('file', file) };
  }
  const folder = path.join(caseDir, params.history.name);
  params.parts.forEach((part, i) => {
    const file = path.join(folder, ...part.path.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bodyOf(step.parts[i]));
  });
  return { channel, arg: await pick('directory', folder) };
}

/**
 * Plays handler case `c` on the build loaded now: `{ answer, row,
 * requests, sent }`, the requests the node took and the `swarm.publish`
 * params main sent.
 */
async function playHandlerCase(c) {
  await invoke('swarm:clear-publish-history');
  const input = await inputOf(c, world.current.dir);
  world.node.state.seen = [];
  world.node.state.answer = scriptOf(c.steps[0].requests);
  const before = world.current.sent.length;
  const answer = await invoke(input.channel, input.arg);
  const requests = world.node.state.seen.map(asked);
  const sent = world.current.sent.slice(before).filter((s) => s.method === 'swarm.publish');
  return { answer, row: await newestRow(), requests, sent, input };
}

/** The 124-byte names of F-3's folder: 60 two-byte characters and `.txt`, and 62 of them. */
const LONG_FILE = `${'é'.repeat(60)}.txt`;
const LONG_DIR = 'é'.repeat(62);

/** F-3's picked folder: named in 124 bytes, with a file and a subfolder each named in 124 bytes. */
function longNamedFolder(dir) {
  const folder = path.join(fs.mkdtempSync(path.join(dir, 'f3-')), LONG_DIR);
  fs.mkdirSync(path.join(folder, LONG_DIR), { recursive: true });
  fs.writeFileSync(path.join(folder, LONG_FILE), 'a long name');
  fs.writeFileSync(path.join(folder, LONG_DIR, 'index.html'), '<h1>f3</h1>');
  return folder;
}

/** U13: a picked file whose size changes once main has read it, as the node is asked for `/stamps`. */
async function publishChangingFile(change) {
  const dir = fs.mkdtempSync(path.join(world.current.dir, 'u13-'));
  const file = path.join(dir, 'draft.txt');
  fs.writeFileSync(file, 'x'.repeat(1000));
  const token = await pick('file', file);
  await invoke('swarm:clear-publish-history');
  world.node.state.seen = [];
  world.node.state.answer = storingScript;
  world.node.state.onRequest = (request) => {
    if (request.method !== 'GET' || request.url !== '/stamps') return;
    if (change === 'grows') fs.appendFileSync(file, 'y'.repeat(10));
    else fs.truncateSync(file, 500);
  };
  try {
    const answer = await invoke('swarm:publish-file', token);
    return { answer, row: await newestRow() };
  } finally {
    world.node.state.onRequest = null;
  }
}

/**
 * The large picked folder, made once: `index.html` and MANY_FILES files,
 * `d<k>/f<i>` (k = i mod 40), file i holding the text of i.
 */
function manyFilesFolder() {
  const folder = path.join(world.root, 'many');
  if (!fs.existsSync(folder)) {
    fs.mkdirSync(folder);
    for (let k = 0; k < 40; k += 1) fs.mkdirSync(path.join(folder, `d${k}`));
    fs.writeFileSync(path.join(folder, 'index.html'), '<h1>many</h1>');
    for (let i = 0; i < MANY_FILES; i += 1) {
      fs.writeFileSync(path.join(folder, `d${i % 40}`, `f${i}`), String(i));
    }
  }
  return folder;
}

/**
 * A batch of a `swarm.stamps` case in the Freedom batch model, from the
 * vector alone: the reference's batch (the normalized batch fields)
 * and the node's raw `/stamps` entry, whose `propagating` (else `exists`
 * and `batchTTL`) says whether a batch that isn't usable is on its way.
 * `expiresApprox` is the read's own clock plus the batch's time left. The
 * sizes are main's table's (batch-sizes.js, #1257), which quotes more than
 * the vector's older one.
 */
function batchModelOf(batch, raw) {
  const size = usableBytesForDepth(batch.depth) ?? batch.size;
  const onItsWay =
    typeof raw.propagating === 'boolean'
      ? raw.propagating
      : raw.exists !== false && Number(raw.batchTTL) > 0;
  return {
    batchId: batch.batchID,
    depth: batch.depth,
    usable: batch.usable,
    pending: batch.usable !== true && onItsWay,
    isMutable: batch.immutableFlag === false,
    sizeBytes: size,
    remainingBytes: size === batch.size ? batch.remainingSize : Math.ceil(size * (1 - batch.usage)),
    usagePercent: Math.round(batch.usage * 100),
    // No confirmed countdown (rounds 30, 31): Ant's ten-year placeholder
    // with amount zero, or a present batch whose raw TTL is negative.
    ttlSeconds: unconfirmedTtlOf(batch, raw) ? 0 : batch.duration,
    ttlKnown: !unconfirmedTtlOf(batch, raw),
    // Main's #1416, #1444 and #1445: what the node says outright, its relay
    // and its stamped chunks, how full the fullest bucket is, and the site
    // that funds the batch (none in these cases).
    propagating: batch.usable !== true && raw.propagating === true,
    expired:
      batch.usable !== true &&
      raw.propagating !== true &&
      (raw.exists === false || (!unconfirmedTtlOf(batch, raw) && typeof raw.batchTTL === 'number' && raw.batchTTL <= 0)),
    // Only the relay's checked host, never the node's text (#1571).
    relay: relayHostOf(raw.relay),
    fullness: Math.min(1, Math.max(0, batch.usage)),
    // Full by the batch's own bucket figures when it has them, else by its
    // usage; and so whether it takes new stamps (round 27, #1571).
    full: fullOf(batch),
    publishable: batch.usable === true && !fullOf(batch),
    takesNewStamps: batch.usable === true && !fullOf(batch),
    stampedChunks:
      Number.isSafeInteger(raw.stampedChunks) && raw.stampedChunks >= 0 ? raw.stampedChunks : null,
    fundedBy: null,
  };
}

/** Whether a vector batch has no confirmed countdown, from the vector alone. */
function unconfirmedTtlOf(batch, raw) {
  const unconfirmed = (entry) =>
    Boolean(entry) &&
    (((entry.amount === 0 || entry.amount === '0') && (entry.batchTTL === 315_360_000 || entry.duration === 315_360_000)) ||
      (entry.exists !== false && typeof entry.batchTTL === 'number' && entry.batchTTL < 0));
  return unconfirmed(batch) || unconfirmed(raw);
}

/** Whether a vector batch's fullest bucket is full, from the vector alone. */
function fullOf(batch) {
  const { utilization, depth, bucketDepth } = batch;
  if (![utilization, depth, bucketDepth].every(Number.isInteger)) return batch.usage >= 1;
  return depth >= bucketDepth && utilization >= 2 ** (depth - bucketDepth);
}

/** A relay's host as main shows it (stamp-service.js `relayHost`), or null. */
function relayHostOf(relay) {
  if (typeof relay !== 'string' || relay.length > 2048) return null;
  try {
    const url = new URL(relay);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
    return /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/i.test(url.host) ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The node's raw `/stamps` entries in a case's world: its `stamps`, or the
 * reply text a case scripts (`-0`, `1e3`, escapes, repeated keys) as
 * `JSON.parse` reads it.
 */
function nodeStamps(node) {
  if (node.stamps) return node.stamps.stamps;
  const rule = node.rules.find((r) => r.match.method === 'GET' && r.match.path === '/stamps');
  return JSON.parse(rule.reply.body).stamps;
}

describeIfCore('freedom://publish on the core (real freedom-cored)', () => {
  beforeAll(async () => {
    world.root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-core-'));
    world.node = await startScriptedNode();
    await loadBuild();
  });

  afterAll(async () => {
    await unload(world.current);
    await world.node?.close();
    fs.rmSync(world.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("the build's hello names swarm_stores", () => {
    expect(world.current.hello.store_moved).toContain('swarm_stores');
  });

  testIfVectors(
    "each of freedom://publish's handler cases answers the reference's, its row the reference's, its requests the reference's",
    async () => {
      expect(HANDLER_CASES.map((c) => c.id).sort()).toEqual([
        'publish-data-history',
        'publish-data-history-no-stamps',
        'publish-data-history-node-500',
        'publish-data-history-not-yet-known',
        'publish-directory-history',
        'publish-directory-history-not-yet-known',
        'publish-file-history',
        'publish-file-history-node-500',
        'publish-file-history-not-yet-known',
        'publish-file-history-unreadable',
      ]);
      for (const c of HANDLER_CASES) {
        const [step] = c.steps;
        const played = await playHandlerCase(c);
        const coreText = c.deviation === 'picked-read-text';
        const expected = coreText
          ? { success: false, error: c.core.answers[0].error_typed.object[0][1].string }
          : step.handler.answer;
        expect({ id: c.id, answer: played.answer }).toEqual({ id: c.id, answer: expected });
        const row = (coreText ? c.core.history : c.after.history)[0];
        expect({ id: c.id, row: rowOf(played.row) }).toEqual({ id: c.id, row: rowOf(row) });
        // The core made its upload call for picked-read-text, which main's
        // part ended; the JS reference's fetch failed before the node took it.
        const expectedRequests = step.requests.map(recorded);
        if (coreText) {
          expect(played.requests.slice(0, expectedRequests.length)).toEqual(expectedRequests);
        } else {
          expect({ id: c.id, requests: played.requests }).toEqual({
            id: c.id,
            requests: expectedRequests,
          });
        }
        // Main sent the case's params, a folder's as its list; a folder
        // picked as a file is the size its stat gave.
        const params = sentParams(structuredClone(step.params));
        if (coreText) params.parts[0].bytes = fs.statSync(world.current.pick).size;
        expect({ id: c.id, sent: played.sent }).toEqual({
          id: c.id,
          sent: [{ method: 'swarm.publish', params }],
        });
      }
    }
  );

  testIfVectors(
    'the stamps answer each batch in the Freedom batch model of the vector, the upload status as the reference read it',
    async () => {
      expect(STAMPS_CASES.length).toBeGreaterThanOrEqual(3);
      for (const c of STAMPS_CASES) {
        const [step] = c.steps;
        world.node.state.answer = scriptOf(step.requests);
        const readFrom = Date.now();
        const answer = await invoke('swarm:get-stamps');
        const readTo = Date.now();
        const reference = step.reference;
        if (reference.error) {
          expect({ id: c.id, answer }).toEqual({
            id: c.id,
            answer: { success: false, error: reference.error.message },
          });
          continue;
        }
        const raw = nodeStamps(c.world.node);
        expect({ id: c.id, answer }).toEqual({
          id: c.id,
          answer: {
            success: true,
            stamps: reference.result.map((batch, i) => ({
              ...batchModelOf(batch, raw[i]),
              expiresApprox: batchModelOf(batch, raw[i]).ttlSeconds > 0 ? expect.any(String) : null,
            })),
          },
        });
        // A batch's rough expiry is counted from the read's own clock.
        reference.result.forEach((batch, i) => {
          if (batchModelOf(batch, raw[i]).ttlSeconds <= 0) return;
          const expires = Date.parse(answer.stamps[i].expiresApprox);
          expect(expires).toBeGreaterThanOrEqual(readFrom + batch.duration * 1000);
          expect(expires).toBeLessThanOrEqual(readTo + batch.duration * 1000);
        });
      }
      expect(STAMPS_CASES.some((c) => c.steps[0].reference.result?.length)).toBe(true);
      expect(STATUS_CASES.length).toBeGreaterThanOrEqual(3);
      for (const c of STATUS_CASES) {
        const [step] = c.steps;
        world.node.state.answer = scriptOf(step.requests);
        const answer = await invoke('swarm:get-upload-status', step.params.tag_uid);
        const expected = step.reference.error
          ? { success: false, error: step.reference.error.message }
          : { success: true, ...step.reference.result };
        expect({ id: c.id, answer }).toEqual({ id: c.id, answer: expected });
      }
    }
  );

  test("the handlers' own refusals answer their fixed texts", async () => {
    expect(await invoke('swarm:publish-data', null)).toEqual({
      success: false,
      error: 'Data is required',
    });
    const dir = fs.mkdtempSync(path.join(world.current.dir, 'gone-'));
    const file = path.join(dir, 'gone.txt');
    fs.writeFileSync(file, 'soon gone');
    const fileToken = await pick('file', file);
    fs.rmSync(file);
    expect(await invoke('swarm:publish-file', fileToken)).toEqual({
      success: false,
      error: 'File not found: gone.txt',
    });
    // Spent.
    expect(await invoke('swarm:publish-file', fileToken)).toEqual({
      success: false,
      error: 'That selection is no longer valid. Choose the file or folder again.',
    });
    const folder = path.join(dir, 'site');
    fs.mkdirSync(folder);
    const folderToken = await pick('directory', folder);
    fs.rmSync(folder, { recursive: true });
    expect(await invoke('swarm:publish-directory', folderToken)).toEqual({
      success: false,
      error: 'Directory not found: site',
    });
    expect(await invoke('swarm:get-upload-status', 'x')).toEqual({
      success: false,
      error: 'Tag UID is required',
    });
  });

  test('an empty folder goes as an empty tar, and its row is kept', async () => {
    const empty = path.join(fs.mkdtempSync(path.join(world.current.dir, 'empty-')), 'nothing');
    fs.mkdirSync(empty);
    const token = await pick('directory', empty);
    await invoke('swarm:clear-publish-history');
    world.node.state.seen = [];
    world.node.state.answer = storingScript;
    const answer = await invoke('swarm:publish-directory', token);
    expect(answer).toEqual({
      success: true,
      reference: REFERENCE,
      bzzUrl: `bzz://${REFERENCE}`,
      tagUid: TAG,
    });
    const upload = world.node.state.seen.find((r) => r.method === 'POST');
    expect(upload.body).toEqual(Buffer.alloc(1024));
    expect(rowOf(await newestRow())).toMatchObject({
      type: 'directory',
      name: 'nothing',
      status: 'completed',
      bytesSize: 0,
    });
  });

  test('F-3: a folder with 124-byte names reaches the node with every name whole', async () => {
    expect(Buffer.byteLength(LONG_FILE)).toBe(124);
    expect(Buffer.byteLength(LONG_DIR)).toBe(124);
    const folder = longNamedFolder(world.current.dir);
    const token = await pick('directory', folder);
    await invoke('swarm:clear-publish-history');
    world.node.state.seen = [];
    world.node.state.answer = storingScript;
    const answer = await invoke('swarm:publish-directory', token);
    expect(answer).toEqual({
      success: true,
      reference: REFERENCE,
      bzzUrl: `bzz://${REFERENCE}`,
      tagUid: TAG,
    });
    const upload = world.node.state.seen.find((r) => r.method === 'POST');
    const entries = tarEntries(upload.body).map((e) => [e.path, e.data.toString('utf8')]);
    expect(entries.sort()).toEqual(
      [
        [`${LONG_DIR}/index.html`, '<h1>f3</h1>'],
        [LONG_FILE, 'a long name'],
      ].sort()
    );
    expect(rowOf(await newestRow())).toMatchObject({
      type: 'directory',
      name: LONG_DIR,
      status: 'completed',
      reference: REFERENCE,
    });
  });

  for (const change of ['grows', 'shrinks']) {
    test(`U13: a picked file that ${change} mid-upload shows "Internal error"`, async () => {
      const { answer, row } = await publishChangingFile(change);
      expect(answer).toEqual({ success: false, error: 'Internal error' });
      expect(rowOf(row)).toMatchObject({
        type: 'file',
        name: 'draft.txt',
        status: 'failed',
        errorMessage: 'Internal error',
      });
    });
  }

  test(`a folder of ${MANY_FILES + 1} files goes as one list: the reference, its row completed, the tar's entries in order`, async () => {
    const madeAt = Date.now();
    const folder = manyFilesFolder();
    const made = Date.now() - madeAt;
    const own = require(SRC_PATH('core/swarm-own-calls.js'));
    const walked = await own.walkDirectory(folder);
    expect(walked).toHaveLength(MANY_FILES + 1);
    // Its single-frame params would pass the 1 MiB request frame.
    const single = own.publishParams({
      kind: 'collection',
      parts: walked.map(({ path: p, file, size }) => ({ path: p, file, size })),
      deferred: true,
      history: { type: 'directory', name: 'many' },
    }).params;
    expect(Buffer.byteLength(JSON.stringify(single))).toBeGreaterThan(1024 * 1024);
    const token = await pick('directory', folder);
    await invoke('swarm:clear-publish-history');
    world.node.state.seen = [];
    world.node.state.answer = storingScript;
    const before = world.current.sent.length;
    // The core's part asks, in order.
    const { shell } = world.current;
    const asks = [];
    const part = shell.part.bind(shell);
    shell.part = (params, context) => {
      asks.push(params?.part);
      return part(params, context);
    };
    const startedAt = Date.now();
    let answer;
    try {
      answer = await invoke('swarm:publish-directory', token);
    } finally {
      delete shell.part;
    }
    const took = Date.now() - startedAt;
    expect(answer).toEqual({
      success: true,
      reference: REFERENCE,
      bzzUrl: `bzz://${REFERENCE}`,
      tagUid: TAG,
    });
    // One swarm.publish, its params one small frame: the list in parts' place.
    const sent = world.current.sent.slice(before).filter((r) => r.method === 'swarm.publish');
    expect(sent).toHaveLength(1);
    expect(sent[0].params).toEqual({
      kind: 'collection',
      list: { bytes: expect.any(Number), part: MANY_FILES + 1 },
      pin: true,
      deferred: true,
      history: { type: 'directory', name: 'many' },
    });
    expect(Buffer.byteLength(JSON.stringify(sent[0].params))).toBeLessThan(256);
    // The list first, then each file's part once, in the list's order.
    expect(asks).toHaveLength(MANY_FILES + 2);
    expect(asks[0]).toBe(MANY_FILES + 1);
    expect(asks.slice(1).every((n, i) => n === i)).toBe(true);
    // The node took /stamps and one tar, its entries in the order main
    // walked the folder, each with its file's bytes.
    const requests = world.node.state.seen;
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /stamps', 'POST /bzz']);
    const upload = requests[1];
    expect(upload.headers['swarm-index-document']).toBe('index.html');
    expect(upload.headers['swarm-collection']).toBe('true');
    const entries = tarEntries(upload.body);
    expect(entries).toHaveLength(MANY_FILES + 1);
    const wrong = [];
    entries.forEach((entry, i) => {
      const { path: want, file } = walked[i];
      if (entry.path !== want || !entry.data.equals(fs.readFileSync(file))) {
        if (wrong.length < 5) wrong.push({ at: i, path: entry.path, want });
      }
    });
    expect(wrong).toEqual([]);
    const bytes = walked.reduce((sum, { size }) => sum + size, 0);
    expect(rowOf(await newestRow())).toMatchObject({
      type: 'directory',
      name: 'many',
      status: 'completed',
      reference: REFERENCE,
      bytesSize: bytes,
      origin: 'freedom://publish',
    });
    // The time it took, for the record (the folder made in `made`).
    process.stdout.write(
      `[large folder] ${MANY_FILES + 1} files: made in ${made} ms, published in ${took} ms\n`
    );
    // 16 s to 60 s on a Linux host, by its load; room for the slower
    // runners' file systems.
  }, 600_000);

  test('the core never restarted, and every request went with its parent', () => {
    expect(world.current.exits).toEqual([]);
    expect(world.current.shell.stats()).toMatchObject({
      parents: 0,
      calls: 0,
      uploads: 0,
      parts: 0,
    });
  });

  // On a build of its own: another connection holds publish-history.sqlite's
  // write lock (better-sqlite3, BEGIN IMMEDIATE) while a publish runs, so
  // each of the row's writes the lock covers fails with SQLITE_BUSY after
  // the core's 500 ms busy timeout.
  test('a row write the lock fails: the insert (history_insert) rejects the invoke, the update after the upload (history_update) answers { success: false }', async () => {
    await unload(world.current);
    await loadBuild();
    const dir = fs.mkdtempSync(path.join(world.current.dir, 'locked-'));
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, 'notes');
    const folder = path.join(dir, 'site');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'index.html'), '<h1>site</h1>');
    const inputs = [
      ['swarm:publish-data', async () => 'hello'],
      ['swarm:publish-file', () => pick('file', file)],
      ['swarm:publish-directory', () => pick('directory', folder)],
    ];
    world.node.state.answer = storingScript;
    // A publish that opens the history (its schema, WAL) and keeps its row.
    expect(await invoke('swarm:publish-data', 'opened')).toMatchObject({ success: true });
    const Database = require('better-sqlite3');
    const lock = new Database(path.join(world.current.dir, 'publish-history.sqlite'));
    const played = (channel, arg) =>
      invoke(channel, arg).then(
        (answer) => ({ channel, answer }),
        (error) => ({ channel, error })
      );
    try {
      // The insert, before any node call.
      for (const [channel, arg] of inputs) {
        const token = await arg();
        world.node.state.seen = [];
        lock.exec('BEGIN IMMEDIATE');
        const out = await played(channel, token);
        lock.exec('ROLLBACK');
        expect({ channel, answer: out.answer }).toEqual({ channel, answer: undefined });
        expect(out.error).toBeInstanceOf(Error);
        expect(out.error.message).toBe(HISTORY_FAILED);
        expect(out.error.code).toBe('history_insert');
        expect(world.node.state.seen).toEqual([]);
      }
      // The update after the upload: the lock taken as the node takes the
      // upload, before it answers, and held until the invoke ends.
      for (const [channel, arg] of inputs) {
        const token = await arg();
        world.node.state.seen = [];
        world.node.state.onRequest = (request) => {
          if (request.method === 'POST') lock.exec('BEGIN IMMEDIATE');
        };
        const out = await played(channel, token);
        world.node.state.onRequest = null;
        const locked = lock.inTransaction;
        if (locked) lock.exec('ROLLBACK');
        // history_update: answered as a failure, the invoke kept, the
        // node having taken the upload under the lock.
        expect({
          channel,
          ...out,
          locked,
          asked: world.node.state.seen.map((r) => r.method),
        }).toEqual({
          channel,
          answer: { success: false, error: HISTORY_FAILED },
          locked: true,
          asked: ['GET', 'POST'],
        });
        // Neither of the row's later writes landed.
        expect(rowOf(await newestRow())).toMatchObject({ status: 'uploading' });
      }
    } finally {
      world.node.state.onRequest = null;
      if (lock.inTransaction) lock.exec('ROLLBACK');
      lock.close();
    }
    expect(world.current.exits).toEqual([]);
    expect(world.current.shell.stats()).toMatchObject({ parents: 0, calls: 0 });
  });

  // Last: on a build of its own, whose profile has a corrupt history.
  test("a row the core can't insert rejects each handler's invoke, and the node is asked nothing", async () => {
    await unload(world.current);
    await loadBuild({
      beforeStart: (dir) =>
        fs.writeFileSync(path.join(dir, 'publish-history.sqlite'), Buffer.alloc(4096, 0x78)),
    });
    const dir = fs.mkdtempSync(path.join(world.current.dir, 'unkept-'));
    const file = path.join(dir, 'notes.txt');
    fs.writeFileSync(file, 'notes');
    const folder = path.join(dir, 'site');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'index.html'), '<h1>site</h1>');
    const inputs = [
      ['swarm:publish-data', 'hello'],
      ['swarm:publish-file', await pick('file', file)],
      ['swarm:publish-directory', await pick('directory', folder)],
    ];
    world.node.state.seen = [];
    world.node.state.answer = storingScript;
    const before = world.current.sent.length;
    for (const [channel, arg] of inputs) {
      const played = await invoke(channel, arg).then(
        (answer) => ({ channel, answer }),
        (error) => ({ channel, error })
      );
      // Rejected, never a publish result: the core's history_insert (core PR K2).
      expect({ channel, answer: played.answer }).toEqual({ channel, answer: undefined });
      expect(played.error).toBeInstanceOf(Error);
      expect(played.error.message).toBe(HISTORY_FAILED);
      expect(played.error.code).toBe('history_insert');
    }
    expect(world.node.state.seen).toEqual([]);
    // Each went as its swarm.publish with history, which the core
    // answered before it asked main anything.
    const sent = world.current.sent.slice(before);
    expect(sent.map((s) => [s.method, s.params.history?.type])).toEqual([
      ['swarm.publish', 'data'],
      ['swarm.publish', 'file'],
      ['swarm.publish', 'directory'],
    ]);
    expect(world.current.exits).toEqual([]);
    expect(world.current.shell.stats()).toMatchObject({ parents: 0, calls: 0 });
  });
});

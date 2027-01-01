/**
 * window.swarm on the core, as a development build runs it, against the
 * real freedom-cored (freedom-core design 0015, SWM-6's and SWM-7's
 * Done-when, D3 and the 2026-11-28 amendment; the SWM-6 to SWM-9 plan's PR
 * 7.4 and section 5), with nothing of the backend's chosen by the test.
 *
 * - **The build's own hello** (core-client.js `STORE_MOVED`) names
 *   `swarm_stores`, and the pinned core takes it.
 * - **No `swarm.sign_soc`** (core PR K3, cored 0.36.0; the plan's PR 9.4):
 *   the core's hello doesn't offer it, and with the vault unlocked the core
 *   answers it `unknown_method` for every caller, `shell`, `chrome` and
 *   `page`.
 * - **page-swarm.js's default deps** are page-swarm-core.js's backend:
 *   every window.swarm method but `swarm_unsubscribe` reaches the core as
 *   one `swarm.request`. Only the UI's boundaries are the test's (the document, its prompts, custody, the
 *   setup screen); the grants, the stores' clients, main's executor
 *   (core/swarm-shell.js, production's registration), `approval.recheck`
 *   (the EIP-1193 relay's, attached as core-process.js attaches it) and
 *   the subscription registry are main's own.
 * - **A whole window.swarm session**, at least one method of each family,
 *   against a node on loopback that stores what it is sent: connect and
 *   capabilities; a publish (`swarm_publishData`) and its upload status; a
 *   chunk published and read back; a feed created, an entry written to it
 *   and read back (the core signs, the node stores the SOC, the core
 *   verifies it on the read), the feeds listed; messaging (the identity, a
 *   PSS and a GSOC subscription opened by main's registry on what the core
 *   derived, a message delivered to the document, a GSOC send) and an
 *   unsubscribe.
 * - **An `fs` spy over the whole session** (store-handover.js
 *   `watchFileTouches`: every path-taking `fs` call, every form, and every
 *   better-sqlite3 open, from the client's construction to the last
 *   answer): main touches none of the three stores' files
 *   (swarm-feeds.json, swarm-manifest-grants.json, publish-history.sqlite,
 *   their backups, temporary, `-wal` and `-shm` files, and the legacy
 *   publish-history.json), and on Linux holds none open; the core wrote
 *   them (the feed's record, the history's rows).
 * - **No worker in main:** a spy on `worker_threads.Worker` sees no
 *   worker constructed while the core mined the GSOC subscription's and
 *   send's keys (main has no miner since the JS backend went).
 * - **A feed entry's size class through main's page-requests** (design
 *   0015's amendment to 0011: `publishData`'s, to match F-4's 10 MiB bound,
 *   question 3): the real page-documents and page-requests in front of the
 *   dispatcher, a 2 MiB entry needs and takes its ticket, reaches the core
 *   and goes to the node whole; a 10 MiB + 1 entry, within the request's
 *   64 KiB, reaches the core and gets its `payload_too_large` before any
 *   node call.
 *
 * Skipped without the binary; FREEDOM_CORED_STORES_TEST=1 requires it (npm
 * run core:download), as FREEDOM_CORED_PATH names one.
 */

const { pageApprovals } = require('../../../test/helpers/page-approvals');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const coreSdk = require('@ethersphere/core-sdk');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { openFiles, watchFileTouches } = require('../../../test/helpers/store-handover');
const { startFakeHttpNode } = require('../../../test/helpers/fake-http-node');
const { splitTree } = require('../../../test/helpers/swarm-contract-node');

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

const KEY = 'https://app.example';
const PASSWORD = 'swarm-core-build-pass-1';
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const SILENT = { info() {}, warn() {}, error() {}, debug() {}, log() {}, verbose() {} };
const shell = { caller: 'shell' };
const GUEST = 1;

/** The three stores' files: each name, its backups, temporary files and SQLite's. */
const STORE_STEMS = ['swarm-feeds', 'swarm-manifest-grants', 'publish-history'];
const isStoreFile = (target) => {
  const base = String(target).split(/[\\/]/).pop();
  return STORE_STEMS.some((stem) => base.startsWith(`${stem}.`)) && !base.endsWith('.js');
};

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
const ADDRESSES = {
  overlay: '36b7efd913ca4cf880b8eeac5093fa27b0825906c600685b6abdd6566e6cfe8f',
  underlay: ['/ip4/127.0.0.1/tcp/1634/p2p/16Uiu2HAm8k3iE4M7kxzxx4K2sKGSgC5Yp4wDS6xLdqyAn6B2Gk5q'],
  ethereum: '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0',
  publicKey: '039fd0991d0222b4e1339c1a1a5b5f6d9f6a96672a3247b638ee6156d9ea877a2f',
  pssPublicKey: '03c22c83fb49ab0ad897aa0c74e51311c95a3d1e1b27b2dedd7f42a7d2538c3a9e',
};
const TAG = 101;

/**
 * A node on loopback that stores what it is sent, as Bee and Ant answer:
 * `/node`, `/stamps`, `/addresses`, a tag, chunks posted and read back
 * (their addresses computed with core-sdk), SOCs posted and read back as
 * the node stores them (identifier, signature, span, payload), data posted
 * to `/bytes` (its chunk tree's root, as core-sdk splits it; each body's
 * length and SHA-256 kept in `uploads`), a `/bzz` upload and a feed
 * manifest. Each request is kept as `METHOD path`.
 */
async function startStoringNode() {
  const chunks = new Map();
  const calls = [];
  const uploads = [];

  const json = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...headers,
    });
    res.end(text);
  };
  const node = await startFakeHttpNode({
    handler: (req, res) => {
      const parts = [];
      req.on('data', (part) => parts.push(part));
      req.on('end', async () => {
        const body = Buffer.concat(parts);
        const url = new URL(req.url, 'http://node');
        const { pathname } = url;
        calls.push(`${req.method} ${pathname}`);
        if (req.method === 'GET' && pathname === '/node') {
          return json(res, 200, { beeMode: 'light', chequebookEnabled: true, swapEnabled: true });
        }
        if (req.method === 'GET' && pathname === '/stamps') return json(res, 200, STAMPS);
        if (req.method === 'GET' && pathname === '/addresses') return json(res, 200, ADDRESSES);
        if (req.method === 'GET' && pathname === `/tags/${TAG}`) {
          return json(res, 200, {
            uid: TAG,
            split: 1,
            seen: 0,
            stored: 1,
            sent: 1,
            synced: 1,
            address: 'ab'.repeat(32),
            startedAt: new Date().toISOString(),
          });
        }
        if (req.method === 'GET' && pathname.startsWith('/chunks/')) {
          const chunk = chunks.get(pathname.slice('/chunks/'.length));
          if (!chunk) return json(res, 404, { code: 404, message: 'Not Found' });
          res.writeHead(200, { 'content-type': 'binary/octet-stream', 'content-length': chunk.length });
          return res.end(chunk);
        }
        if (req.method === 'POST' && pathname === '/chunks') {
          const span = body.subarray(0, 8).readBigUInt64LE(0);
          const address = coreSdk.makeContentAddressedChunk(body.subarray(8), span).address.toHex();
          chunks.set(address, body);
          return json(res, 201, { reference: address }, { 'swarm-tag': '0' });
        }
        if (req.method === 'POST' && pathname.startsWith('/soc/')) {
          const [, , owner, identifier] = pathname.split('/');
          const signature = url.searchParams.get('sig');
          const address = coreSdk
            .makeSOCAddress(new coreSdk.Identifier(identifier), new coreSdk.EthAddress(owner))
            .toHex();
          chunks.set(address, Buffer.concat([Buffer.from(identifier, 'hex'), Buffer.from(signature, 'hex'), body]));
          return json(res, 201, { reference: address });
        }
        if (req.method === 'POST' && pathname === '/bytes') {
          const tree = await splitTree(coreSdk, body);
          for (const chunk of tree.chunks) chunks.set(chunk.address, chunk.wire);
          uploads.push({ bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') });
          return json(res, 201, { reference: tree.root.address }, { 'swarm-tag': '0' });
        }
        if (req.method === 'POST' && pathname === '/bzz') {
          return json(res, 201, { reference: 'b2'.repeat(32) }, { 'swarm-tag': String(TAG) });
        }
        if (req.method === 'POST' && pathname.startsWith('/feeds/')) {
          return json(res, 201, { reference: 'fe'.repeat(32) });
        }
        return json(res, 500, { code: 500, message: `no answer for ${req.method} ${pathname}` });
      });
    },
  });
  return Object.assign(node, { calls, chunks, uploads });
}

/** Global WebSocket as a fake that opens at once and records its URL; its sockets in `sockets`. */
function fakeWebSockets() {
  const sockets = [];
  const real = globalThis.WebSocket;
  globalThis.WebSocket = class FakeWebSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      sockets.push(this);
      setImmediate(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.({});
      });
    }

    close() {
      this.readyState = 3;
    }

    addEventListener(type, fn) {
      this[`on${type}`] = fn;
    }

    removeEventListener() {}
  };
  return { sockets, restore: () => (globalThis.WebSocket = real) };
}

describeIfCore("window.swarm on the core's backend, as the build runs it (real freedom-cored)", () => {
  const world = {
    dir: null,
    node: null,
    ipc: new Map(),
    events: [],
    jobs: [],
    workers: [],
    client: null,
    swarmShell: null,
    sent: [],
    exits: [],
  };
  let watch = null;
  let ws = null;
  let main = null;
  let dispatchers = null;
  let consoleWas = null;

  /**
   * A prompt's answer: approve, picking the site's active identity where it
   * may, else the new one; a fixed feed's prompt (freedom-core #753) names
   * its publisher, noted, and takes no pick.
   */
  async function answerPrompt(spec) {
    const { kind, view = {}, choices } = spec;
    let raw = {};
    const fixed = kind === 'swarm.feed' && Object.hasOwn(view, 'publisher');
    if (kind === 'swarm.feed' && !fixed) {
      const active = { identity: view.activeIdentityId };
      raw = typeof choices === 'function' && choices(active) ? active : { identity: view.newIdentity.id };
    }
    world.events.push(fixed ? { prompt: kind, publisher: view.publisher?.id ?? null } : { prompt: kind });
    const checked = typeof choices === 'function' ? choices(raw) : {};
    if (!checked) throw new Error(`the ${kind} prompt refuses ${JSON.stringify(raw)}`);
    return { approve: true, choices: checked };
  }

  /** The context page-requests.js hands a dispatcher, for one request of the one document. */
  function contextOf(method, params) {
    const requester = Object.freeze({
      guest: GUEST,
      window: 1,
      frame: 1,
      navigation: 1,
      url: `${KEY}/`,
      key: KEY,
      transportKey: KEY,
      topKey: KEY,
    });
    return {
      id: world.sent.length + world.events.length + 1,
      requester,
      provider: 'swarm',
      method,
      params,
      signal: new AbortController().signal,
      isCurrent: () => true,
      nameHolds: async () => true,
      holdsKey: () => true,
      keylessOnceUnheld: () => {},
      prompt: answerPrompt,
      pageContext: () => ({ origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false }),
      afterAnswer: () => {},
      whenAnswered: async () => ({ delivered: true }),
      // The key's event queue, run once `ask` has the dispatcher's answer.
      inGrantOrder: (_key, job) => {
        world.jobs.push(job);
      },
      liveDocuments: () => [requester],
      sendEvent: async (_target, event, data) => {
        world.events.push({ event, data });
        return { ok: true };
      },
      onDocumentEnded: () => () => {},
      copied: () => {},
    };
  }

  /**
   * `method` through main's dispatcher, as page-requests.js calls it; the
   * swarm.requests it sent. `prompt`, when given, answers its prompts.
   */
  async function ask(method, params, prompt = null) {
    const before = world.sent.length;
    const context = contextOf(method, params);
    if (prompt) context.prompt = prompt;
    const answer = await dispatchers[`swarm:${method}`](context);
    for (const job of world.jobs.splice(0)) await job();
    return { answer, requests: world.sent.slice(before).filter((name) => name === 'swarm.request').length };
  }

  /** Electron as main meets it here: one live guest, a DIRECT route, IPC handlers kept. */
  function electron() {
    const guest = { id: GUEST, isDestroyed: () => false, session: null };
    return {
      ipcMain: {
        handle: (channel, fn) => world.ipc.set(channel, fn),
        on() {},
        removeHandler: (channel) => world.ipc.delete(channel),
      },
      app: {
        getPath: () => world.dir,
        getVersion: () => '0.0.0-jest',
        isPackaged: false,
        on() {},
        whenReady: async () => {},
      },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      BrowserWindow: { getAllWindows: () => [], fromId: () => null, getFocusedWindow: () => null },
      session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
      webContents: { fromId: (id) => (id === GUEST ? guest : null), getAllWebContents: () => [] },
      nativeTheme: {},
      shell: {},
    };
  }

  /** Main's boundaries for a fresh registry, everything Swarm's main's own. */
  function mockBoundaries() {
    const mock = (rel, factory) => jest.doMock(SRC_PATH(rel), factory);
    jest.doMock('electron', () => electron(), { virtual: true });
    jest.doMock('electron-log', () => SILENT);
    // Every worker main would start, kept.
    jest.doMock('node:worker_threads', () => {
      const actual = jest.requireActual('node:worker_threads');
      class SpiedWorker extends actual.Worker {
        constructor(file, options) {
          world.workers.push(String(file));
          super(file, options);
        }
      }
      return { ...actual, Worker: SpiedWorker };
    });
    // Each better-sqlite3 open, in the watch.
    jest.doMock('better-sqlite3', () => {
      const Real = jest.requireActual('better-sqlite3');
      return function SpiedDatabase(file, options) {
        watch.record('better-sqlite3', file);
        return new Real(file, options);
      };
    });
    mock('logger.js', () => SILENT);
    mock('service-registry.js', () => ({
      ...jest.requireActual(SRC_PATH('service-registry.js')),
      getAntApiUrl: () => world.node.origin,
      getService: (name) => (name === 'ant' ? { mode: 'bundled' } : null),
      onServiceChange: () => () => {},
    }));
    // Publish readiness, which a write waits on before its live checks; one
    // held (`world.readinessHold`) answers once released.
    mock('swarm/publish-setup-service.js', () => ({
      getPublishReadiness: async () => {
        const hold = world.readinessHold;
        if (hold) {
          world.readinessHold = null;
          hold.arrive();
          await hold.released;
        }
        return { ok: true };
      },
    }));
    mock('vault-timer.js', () => ({ resetVaultAutoLockTimer: () => world.events.push({ vault_timer_reset: true }) }));
    mock('freedom-root.js', () => ({
      ...jest.requireActual(SRC_PATH('freedom-root.js')),
      getFreedomDataDir: () => world.dir,
      getFreedomDataPath: (name) => path.join(world.dir, name),
    }));
    mock('private/private-windows.js', () => ({
      isPrivateWebContents: () => false,
      getPartitionForWebContents: () => null,
    }));
    mock('swarm/bzz-protocol.js', () => ({
      ...jest.requireActual(SRC_PATH('swarm/bzz-protocol.js')),
      handleBzzRequest: async (request) => {
        world.events.push({ manifest_fetch: request.url });
        return new Response('Not Found', { status: 404 });
      },
    }));
    mock('windows/mainWindow.js', () => ({
      getMainWindows: () => [],
      isMainBrowserWindow: () => false,
      getLastFocusedMainWindow: () => null,
    }));
    mock('ant-manager.js', () => ({
      restartingUrl: () => null,
      isNodeSettled: () => true,
      waitForNodeSettled: async () => true,
    }));
    mock('core/dweb-verify.js', () => ({ dwebVerifier: () => null }));
    mock('core/naming.js', () => ({ namingDriver: () => null }));
    mock('fs-offload.js', () => ({}));
    mock('profile-paths.js', () => ({
      getIdentityDataDir: () => path.join(world.dir, 'identity'),
      getAntDataDir: () => path.join(world.dir, 'ant'),
      getIpfsDataDir: () => path.join(world.dir, 'ipfs'),
      getRadicleDataDir: () => path.join(world.dir, 'radicle'),
      prepareRadicleDataDir: async () => {},
    }));
    mock('profile-resolver.js', () => ({ getActiveProfile: () => ({ id: 'default' }) }));
    mock('windows/request-window.js', () => ({ forSenderWindow: (fn) => fn, runInWindow: (_windowId, fn) => fn() }));
    mock('core/node-identity-guard.js', () => ({
      blockNode() {},
      unblockNode() {},
      nodeWriteStatus: () => null,
      restoreNodeWrite() {},
      setStartupRecovery() {},
      setRecoveryUnknown() {},
    }));
    mock('radicle/radicled-gate.js', () => ({ withRadicleGate: (fn) => fn() }));
    mock('private-files.js', () => ({ withPrivateDir() {} }));
    mock('swarm/ant-keystore-password.js', () => ({}));
    // The core's process is the test's (core-process.js would spawn its own).
    mock('core/core-process.js', () => ({
      getCoreClient: () => world.client,
      getSwarmShell: () => world.swarmShell,
      isCoreRunning: () => Boolean(world.client),
    }));
  }

  beforeAll(async () => {
    world.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-core-build-'));
    fs.writeFileSync(path.join(world.dir, 'settings.json'), JSON.stringify({ enableIdentityWallet: true }));
    world.node = await startStoringNode();
    ws = fakeWebSockets();
    // The whole session, from the client's construction on.
    watch = watchFileTouches(isStoreFile, { skip: [__filename] });
    // The stores' own console lines (swarm-permissions.js and
    // permission-manifests.js log there) stay out of the run's output.
    consoleWas = { log: console.log, info: console.info };
    Object.assign(console, { log() {}, info() {} });
    jest.resetModules();
    mockBoundaries();

    const { CoreClient } = require(SRC_PATH('core/core-client.js'));
    const client = new CoreClient({
      spawn,
      command: BINARY,
      args: ['serve', '--data-dir', path.join(world.dir, 'identity'), '--lock-dir', path.join(world.dir, 'locks')],
      log: SILENT,
      shellVersion: 'jest',
      grantRoot: world.dir,
      userDataDir: world.dir,
    });
    world.client = client;
    // Each request main sends the core, by its method.
    const request = client.request.bind(client);
    client.request = (method, ...rest) => {
      world.sent.push(method);
      return request(method, ...rest);
    };
    // As core-process.js wires a client before its start.
    require(SRC_PATH('core/grants.js')).attachGrants(client);
    world.swarmShell = require(SRC_PATH('core/swarm-shell.js')).registerSwarmShell(client);
    require(SRC_PATH('page/page-eip1193.js')).attachEip1193(client);
    world.hello = await client.start();
    client.current.child.on('exit', (code, signal) => world.exits.push(code ?? signal));
    await client.request(
      'vault.import',
      { password_b64: b64(PASSWORD), mnemonic_b64: b64(ABANDON), overwrite: false, user_knows_password: true },
      shell
    );

    // As index.js registers them.
    require(SRC_PATH('swarm/swarm-provider-ipc.js')).registerSwarmProviderIpc();
    require(SRC_PATH('swarm/feed-store.js')).registerFeedStoreIpc();
    require(SRC_PATH('swarm/permission-manifests.js')).registerPermissionManifestIpc();
    require(SRC_PATH('swarm/publish-history.js')).registerPublishHistoryIpc();
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    expect(await permissions.whenLoaded()).toBe(true);
    const guest = { id: GUEST, isDestroyed: () => false };
    // Only the UI's boundaries are the test's: the backend, the grants and
    // the stores are page-swarm.js's own defaults.
    dispatchers = require(SRC_PATH('page/page-swarm.js')).createSwarmDispatchers({
      guestContents: (id) => (id === GUEST ? guest : null),
      inCustody: () => false,
      routeToSetup: (_requester, reason) => world.events.push({ route_to_setup: reason }),
    });
    main = {
      coreClient: require(SRC_PATH('core/core-client.js')),
      stores: require(SRC_PATH('core/swarm-stores.js')),
    };
  });

  afterAll(async () => {
    watch?.restore();
    if (consoleWas) Object.assign(console, consoleWas);
    ws?.restore();
    try {
      require(SRC_PATH('swarm/subscription-registry.js'))._reset?.();
    } catch {
      // Torn down with the registry.
    }
    await world.client?.stop();
    await world.node?.close();
    fs.rmSync(world.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("the build's hello names swarm_stores, and the core takes it", () => {
    const sent = world.client.service.helloParams(world.client).store_moved;
    expect(sent).toEqual([...main.coreClient.STORE_MOVED]);
    expect(sent).toContain('swarm_stores');
    expect(world.hello.store_moved).toEqual(sent);
  });

  // Core PR K3 (cored 0.36.0; design 0015, the plan's PR 9.4): the core
  // signs every SOC inside its own Swarm machine, so `swarm.sign_soc` is
  // gone. The hello doesn't offer it, and with the vault unlocked every
  // caller gets `unknown_method`: a well-formed request of the old shape
  // (one cored 0.35.0 signed for `shell`) and a bare one.
  test('swarm.sign_soc is gone: the hello offers it to no one, and every caller gets unknown_method', async () => {
    expect(world.hello.capabilities).toContain('swarm.feed');
    expect(world.hello.capabilities).not.toContain('swarm.sign_soc');
    await expect(world.client.request('vault.status', {}, shell)).resolves.toMatchObject({ unlocked: true });
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    const chunk = {
      identifier: `0x${'11'.repeat(32)}`,
      payload: `0x${Buffer.from('hello soc', 'utf8').toString('hex')}`,
    };
    const asks = [
      ['shell', { key: { kind: 'bee_wallet' }, ...chunk }, shell],
      ['chrome', { key: { kind: 'bee_wallet' }, ...chunk }, { caller: 'chrome' }],
      [
        'page',
        { key: { kind: 'publisher', origin_index: 0 }, ...chunk, authorization: { swarm: 'user', soc: 'feed' } },
        { caller: 'page', page },
      ],
      ['shell, bare', {}, shell],
      ['page, bare', {}, { caller: 'page', page }],
    ];
    const answers = await Promise.all(
      asks.map(async ([who, params, context]) => [
        who,
        await world.client.request('swarm.sign_soc', params, context).then(
          (result) => ({ result }),
          (error) => error.code
        ),
      ])
    );
    expect(answers).toEqual(asks.map(([who]) => [who, 'unknown_method']));
  });

  // The session: each step's answer, and one swarm.request for each method
  // but swarm_unsubscribe.
  const state = {};

  test('connect, and the capabilities', async () => {
    const access = await ask('swarm_requestAccess', undefined);
    expect(access.answer).toEqual({ result: { connected: true, origin: KEY, capabilities: expect.any(Array) } });
    expect(access.requests).toBe(1);
    expect(world.events).toContainEqual({ prompt: 'swarm.connect' });
    // The new connection, told once (the queue drained here for the
    // assertion; main sends it after the answer without waiting).
    expect(world.events.filter((entry) => entry.event === 'connect')).toEqual([{ event: 'connect', data: { origin: KEY } }]);
    const capabilities = await ask('swarm_getCapabilities', undefined);
    expect(capabilities.answer.result).toMatchObject({ specVersion: '1.0', canPublish: true, reason: null });
    expect(capabilities.requests).toBe(1);
  });

  test('publishes, and an upload status', async () => {
    const published = await ask('swarm_publishData', {
      data: 'hello swarm',
      contentType: 'text/plain',
      name: 'hello.txt',
    });
    expect(published.answer).toEqual({
      result: { reference: 'b2'.repeat(32), bzzUrl: `bzz://${'b2'.repeat(32)}` },
    });
    expect(published.requests).toBe(1);
    const files = await ask('swarm_publishFiles', {
      files: [{ path: 'notes/a.txt', bytes: new TextEncoder().encode('a note') }],
    });
    expect(files.answer).toEqual({
      result: { reference: 'b2'.repeat(32), bzzUrl: `bzz://${'b2'.repeat(32)}`, tagUid: TAG },
    });
    expect(files.requests).toBe(1);
    expect(world.node.calls.filter((call) => call === 'POST /bzz')).toHaveLength(2);
    const status = await ask('swarm_getUploadStatus', { tagUid: TAG });
    expect(status.answer.result).toMatchObject({ tagUid: TAG, split: 1, synced: 1, done: true });
    expect(status.requests).toBe(1);
  });

  test('a chunk published, then read back', async () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const published = await ask('swarm_publishChunk', { data });
    const reference = coreSdk.makeContentAddressedChunk(data).address.toHex();
    expect(published.answer).toEqual({ result: { reference } });
    const read = await ask('swarm_readChunk', { reference });
    expect(read.answer).toEqual({ result: { data: Buffer.from(data).toString('base64'), encoding: 'base64', span: 5 } });
    expect(published.requests + read.requests).toBe(2);
  });

  test('a feed created, an entry written to it and read back, the feeds listed', async () => {
    const created = await ask('swarm_createFeed', { name: 'blog' });
    expect(created.answer.result).toMatchObject({ feedId: 'blog', manifestReference: 'fe'.repeat(32) });
    expect(created.requests).toBe(1);
    state.feed = created.answer.result;
    const written = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'first entry', index: 0 });
    expect(written.answer).toEqual({ result: { index: 0 } });
    // The feed's prompt names its publisher, the identity the core reads
    // the feed's writes sign with (a store op, freedom-core #756), then the
    // write.
    expect(written.requests).toBe(1);
    expect(world.events).toContainEqual({ prompt: 'swarm.feed', publisher: 'app-scoped:site:0' });
    expect(world.node.calls.filter((call) => call.startsWith('POST /soc/'))).toHaveLength(1);
    const read = await ask('swarm_readFeedEntry', { name: 'blog', index: 0 });
    expect(read.answer.result).toMatchObject({ encoding: 'base64', index: 0, nextIndex: 1 });
    expect(Buffer.from(read.answer.result.data, 'base64').toString('utf8')).toBe('first entry');
    expect(read.requests).toBe(1);
    const listed = await ask('swarm_listFeeds', undefined);
    expect(listed.answer.result).toEqual([
      expect.objectContaining({ name: 'blog', topic: state.feed.topic, owner: state.feed.owner }),
    ]);
    expect(listed.requests).toBe(1);
  });

  /**
   * Main's real page-documents and page-requests in front of the
   * dispatcher, for one tab on the site: its document says hello and is in
   * front, its prompts go to the chrome (`prompts`), and `decide` answers
   * them as the chrome does.
   */
  function throughPageRequests() {
    const CHROME_URL = 'file:///app/src/renderer/index.html';
    const CHROME = 501;
    class Guest extends EventEmitter {
      constructor() {
        super();
        this.id = GUEST;
        this.hostWebContents = { id: CHROME, isDestroyed: () => false, mainFrame: { url: CHROME_URL } };
        this.mainFrame = this.frame('about:blank');
      }

      frame(url) {
        return { url, frameTreeNodeId: 1000 + GUEST, processId: 1, routingId: (this.routing = (this.routing || 0) + 1), detached: false, send() {} };
      }

      isDestroyed() {
        return false;
      }

      getType() {
        return 'webview';
      }

      getURL() {
        return this.mainFrame.url;
      }

      commit(url) {
        this.mainFrame.detached = true;
        this.mainFrame = this.frame(url);
        this.emit('did-frame-navigate', {}, url, 200, 'OK', true, 1, this.mainFrame.routingId);
      }
    }
    const { createPageDocuments } = require(SRC_PATH('page/page-documents.js'));
    const { createPageRequests } = require(SRC_PATH('page/page-requests.js'));
    const { measurePageRequest } = require(path.join(SRC, '..', 'shared', 'page-request-bounds.js'));
    const guest = new Guest();
    const sent = [];
    const trace = [];
    const requests = createPageRequests({
      documents: createPageDocuments({
        isPrivateWebContents: () => false,
        isChromeIndexUrl: (url) => url === CHROME_URL,
        isAgentPage: () => false,
        windowIdOf: () => 1,
        resolveEnsContent: async () => ({ type: 'not_found' }),
      }),
      webContentsFromId: (id) => (id === GUEST ? guest : null),
      dispatchers,
      hooks: { onTrace: (entry) => trace.push(entry) },
      chromeWindowOf: (contents) => (contents?.id === CHROME ? 1 : null),
      sendToWindow: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
      approvals: pageApprovals((windowId, channel, payload) => sent.push([windowId, channel, payload])),
      watchWindow: () => {},
      isAgentGuest: () => false,
    });
    requests.track(guest);
    guest.commit(`${KEY}/`);
    const nonce = crypto.randomBytes(16).toString('hex');
    const event = { sender: guest, senderFrame: guest.mainFrame };
    expect(requests.hello(event, { nonce }).ok).toBe(true);
    requests.foreground({ sender: { id: CHROME } }, { guest: GUEST });
    return {
      trace,
      prompts: () => sent.filter(([, channel]) => channel === 'page:prompt').map(([, , payload]) => payload),
      decide: (handle, choices) => requests.decideInWindow(1, { handle, approve: true, choices }),
      size: (method, params) => measurePageRequest({ nonce, provider: 'swarm', method, params }, Infinity).size,
      reserve: (method, bytes) => requests.reserve(event, { nonce, method, bytes }),
      request: (method, params, ticket) =>
        requests.request(event, { nonce, provider: 'swarm', method, params, ...(ticket ? { ticket } : {}) }),
    };
  }

  // Design 0015's amendment to 0011: a feed entry has publishData's size
  // class (10 MiB plus 64 KiB, a ticket), to match F-4's bound (question 3).
  test("a feed entry through main's page-requests: 2 MiB takes its ticket and reaches the core and the node whole; 10 MiB + 1 gets the core's payload_too_large", async () => {
    const MiB = 1024 * 1024;
    const tab = throughPageRequests();
    const method = 'swarm_writeFeedEntry';
    const sends = () => world.sent.filter((name) => name === 'swarm.request').length;
    const nodeCalls = () => world.node.calls.length;

    // 2 MiB, which only a page-request size of publishData's class lets
    // through: refused with no ticket, before main records it.
    const data = crypto.randomBytes(2 * MiB);
    const twoMiB = { name: 'blog', data: new Uint8Array(data), index: 1 };
    const before = sends();
    expect(await tab.request(method, twoMiB)).toEqual({ error: { code: -32005, message: 'Limit exceeded' } });
    expect(sends()).toBe(before);
    const first = await tab.reserve(method, tab.size(method, twoMiB));
    expect(first).toEqual({ ticket: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const answer = tab.request(method, twoMiB, first.ticket);
    // The feed's prompt, answered with the rule for the next write.
    for (let i = 0; i < 200 && tab.prompts().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const [prompt] = tab.prompts();
    // The feed's own publisher, the active identity: named, not picked.
    expect(prompt).toMatchObject({ kind: 'swarm.feed', view: { method, publisher: { id: prompt.view.activeIdentityId } } });
    expect(await tab.decide(prompt.handle, { alwaysAllow: true })).toEqual({ ok: true });
    expect(await answer).toEqual({ result: { index: 1 } });
    // One swarm.request; the node got the whole entry, then its SOC.
    expect(sends()).toBe(before + 1);
    expect(world.node.uploads.at(-1)).toEqual({
      bytes: 2 * MiB,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    });
    expect(world.node.calls.slice(-2)).toEqual(['POST /bytes', expect.stringMatching(/^POST \/soc\//)]);

    // One byte past 10 MiB, within the request's own 64 KiB: past the page
    // boundary on its ticket, then the core's own refusal, from the part's
    // declared length, by its params check before the hand-off (freedom-core
    // #766): no swarm.request, no node call.
    const over = { name: 'blog', data: new Uint8Array(10 * MiB + 1), index: 2 };
    expect(tab.size(method, over)).toBeLessThanOrEqual(10 * MiB + 64 * 1024);
    const second = await tab.reserve(method, tab.size(method, over));
    expect(second).toEqual({ ticket: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const calls = nodeCalls();
    const uploads = world.node.uploads.length;
    const shellBefore = world.swarmShell.stats();
    const describesBefore = world.sent.filter((name) => name === 'swarm.describe').length;
    expect(await tab.request(method, over, second.ticket)).toEqual({
      error: {
        code: -32602,
        message: 'Payload exceeds maximum size of 10485760 bytes',
        data: { reason: 'payload_too_large', limit: 10485760, actual: 10485761 },
      },
    });
    expect(sends()).toBe(before + 1);
    expect(nodeCalls()).toBe(calls);
    expect(world.node.uploads).toHaveLength(uploads);
    // The check's own call, with the entry as a part descriptor: no part
    // served, no parent opened for it.
    expect(world.sent.filter((name) => name === 'swarm.describe').length).toBe(describesBefore + 1);
    expect(world.swarmShell.stats()).toMatchObject({ parents: 0, parts: shellBefore.parts, calls: shellBefore.calls });
    // The rule answered it: no second prompt.
    expect(tab.prompts()).toHaveLength(1);
    expect(tab.trace.filter((entry) => entry.kind === 'ticket-burnt')).toHaveLength(2);
  });

  // freedom-cored 0.49.0 (freedom-core #753): the feed rule "Always allow"
  // turned on above covers the signer it was turned on for. Its record
  // carries that signer and whether it is the active one's; turning a rule
  // on while the vault is locked is refused; a signer the core changes
  // leaves the rule covering nothing, so main asks; and a write of a feed
  // another identity publishes is refused by the core with the owners,
  // which main turns into that write's prompt, naming the feed's publisher.
  test("the rule's signer: its read fields, a grant while locked, another active signer, and another identity's feed", async () => {
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    const identities = () => main.stores.identities('getOriginIdentityStateWithOwners', { key: KEY });
    const before = await identities();
    const first = before.identities.find((identity) => identity.id === before.activeIdentityId);
    expect(first.id).toBe('app-scoped:site:0');
    const ownerA = first.owner.toLowerCase();

    // Bound to the active identity's owner, which matches; signing is off.
    let record = await permissions.confirmPermission(KEY);
    expect(record).toMatchObject({ autoApprove: { feeds: true, signing: false }, feedsSigner: ownerA, feedsSignerMatches: true });
    expect(Object.keys(record).filter((field) => field.startsWith('signingSigner'))).toEqual([]);

    // Locked: the match is omitted, and turning signing on is refused.
    await world.client.request('vault.lock', {}, shell);
    record = await permissions.confirmPermission(KEY);
    expect(record.feedsSigner).toBe(ownerA);
    expect(Object.hasOwn(record, 'feedsSignerMatches')).toBe(false);
    await expect(permissions.setAutoApprove(KEY, 'signing', true, { page })).rejects.toMatchObject({
      code: 'vault_locked',
      data: { reason: 'rule_signer_locked', rule: 'signing' },
    });
    expect((await permissions.confirmPermission(KEY)).autoApprove.signing).toBe(false);
    await world.client.request('vault.unlock', { password_b64: b64(PASSWORD) }, shell);
    expect((await permissions.confirmPermission(KEY)).feedsSignerMatches).toBe(true);

    // Another signer, made active by the core's own op (no revoke): the
    // rule still names A, and no longer matches.
    await main.stores.identities('createAppScopedIdentityAt', { key: KEY, index: 1, options: { activate: true } });
    const after = await identities();
    const second = after.identities.find((identity) => identity.id === after.activeIdentityId);
    expect(second.id).toBe('app-scoped:site:1');
    const ownerB = second.owner.toLowerCase();
    record = await permissions.confirmPermission(KEY);
    expect(record).toMatchObject({ feedsSigner: ownerA, feedsSignerMatches: false });

    // So a new feed's write asks; "Always allow" on it binds the rule to B.
    const views = [];
    const approve = (choices) => async ({ kind, view }) => {
      views.push({ kind, view });
      return { approve: true, choices: kind === 'swarm.feed' && !Object.hasOwn(view, 'publisher') ? { identity: view.activeIdentityId, ...choices } : choices };
    };
    const created = await ask('swarm_createFeed', { name: 'news' }, approve({ alwaysAllow: true }));
    expect(created.answer.result).toMatchObject({ feedId: 'news' });
    expect(created.requests).toBe(1);
    expect(views.map(({ kind }) => kind)).toEqual(['swarm.feed']);
    record = await permissions.confirmPermission(KEY);
    expect(record).toMatchObject({ feedsSigner: ownerB, feedsSignerMatches: true });

    // An entry of `blog`, which A publishes: sent `auto`, refused with the
    // owners, then this write's prompt naming A, and once approved the
    // write as the user's, signed by A.
    const sentBefore = world.sent.length;
    const callsBefore = world.node.calls.length;
    const refusals = [];
    const request = world.client.request;
    world.client.request = async (method, params, ...rest) => {
      const reply = await request(method, params, ...rest);
      if (method === 'swarm.request') refusals.push({ approval: params.approval ?? null, approvedOwner: params.approved_owner ?? null, reply });
      return reply;
    };
    let entry;
    try {
      entry = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'by its own publisher', index: 2 }, approve({}));
    } finally {
      world.client.request = request;
    }
    expect(entry.answer).toEqual({ result: { index: 2 } });
    expect(entry.requests).toBe(2);
    expect(world.sent.slice(sentBefore).filter((name) => name === 'swarm.request')).toHaveLength(2);
    // The user's write held to the publisher's owner the prompt showed
    // (freedom-core #756), which signs.
    expect(refusals.map(({ approval, approvedOwner }) => [approval, approvedOwner])).toEqual([
      ['auto', null],
      ['user', ownerA],
    ]);
    const { readPlain } = require(SRC_PATH('core/swarm-typed.js'));
    const refused = refusals[0].reply;
    const typed = refused?.result?.error_typed ?? refused?.error_typed;
    expect(readPlain(typed)).toEqual({
      code: 4100,
      message: 'The origin is not authorized for this operation',
      data: { reason: 'not_auto_approved', rule: 'feeds', expected: ownerB, actual: ownerA },
    });
    expect(views.slice(1)).toEqual([
      { kind: 'swarm.feed', view: expect.objectContaining({ method: 'swarm_writeFeedEntry', activeIdentityId: second.id, publisher: expect.objectContaining({ id: first.id }) }) },
    ]);
    // The one SOC this request uploaded: A's.
    const socs = world.node.calls.slice(callsBefore).filter((call) => call.startsWith('POST /soc/'));
    expect(socs).toEqual([expect.stringMatching(new RegExp(`^POST /soc/${ownerA.slice(2)}/`))]);

    // The core's reading of each feed's signing identity: blog's own (A),
    // news's (B), each record naming that same owner (cored 0.50.0's
    // `storedOwner`, #744); none for a feed the site doesn't have.
    const signerOf = (name) => main.stores.identities('getFeedSigningIdentity', { key: KEY, name });
    expect(await signerOf('blog')).toEqual({ identityId: first.id, owner: first.owner, storedOwner: first.owner });
    expect(await signerOf('news')).toEqual({ identityId: second.id, owner: second.owner, storedOwner: second.owner });
    expect(await signerOf('missing')).toBeNull();
    state.owners = { first, second, ownerA, ownerB };
  });

  // freedom-core #756: a raw SOC the user approved for B, whose site makes A
  // active while it waits for publish readiness, is refused `signer_changed`
  // before any signature; main asks once more, A now active, and the write
  // goes as A, its SOC A's.
  test('a SOC the user approved, its identity switched while it waited: signer_changed, asked again, written by the identity active now', async () => {
    const { first, second, ownerA, ownerB } = state.owners;
    const activate = (id) => main.stores.identities('activateIdentity', { key: KEY, identity_id: id });
    await activate(second.id);
    const held = {};
    held.reached = new Promise((resolve) => (held.arrive = resolve));
    held.released = new Promise((resolve) => (held.release = resolve));
    world.readinessHold = held;
    const sent = [];
    const request = world.client.request;
    world.client.request = async (method, params, ...rest) => {
      if (method === 'swarm.request') sent.push({ approval: params.approval ?? null, approvedOwner: params.approved_owner ?? null });
      const reply = await request(method, params, ...rest);
      if (method === 'swarm.request') sent.at(-1).reply = reply;
      return reply;
    };
    const views = [];
    const prompt = async ({ kind, view }) => {
      views.push({ kind, view });
      // The ordinary signing prompt, its default pick the active identity.
      return { approve: true, choices: { identity: view.activeIdentityId } };
    };
    let answer;
    const callsBefore = world.node.calls.length;
    try {
      const asking = ask('swarm_writeSingleOwnerChunk', { identifier: 'ab'.repeat(32), data: 'signed by whoever is active' }, prompt);
      await held.reached;
      await activate(first.id);
      held.release();
      answer = await asking;
    } finally {
      world.client.request = request;
    }
    expect(answer.answer.result).toMatchObject({ owner: expect.any(String) });
    expect(answer.answer.result.owner.toLowerCase()).toBe(ownerA);
    expect(views.map(({ kind, view }) => [kind, view.activeIdentityId])).toEqual([
      ['swarm.feed', second.id],
      ['swarm.feed', first.id],
    ]);
    expect(sent.map(({ approval, approvedOwner }) => [approval, approvedOwner])).toEqual([
      ['user', ownerB],
      ['user', ownerA],
    ]);
    const { readPlain } = require(SRC_PATH('core/swarm-typed.js'));
    const refused = sent[0].reply;
    expect(readPlain(refused?.result?.error_typed ?? refused?.error_typed)).toEqual({
      code: 4100,
      message: 'The origin is not authorized for this operation',
      data: { reason: 'signer_changed', expected: ownerB, actual: ownerA },
    });
    // The one SOC this request uploaded: A's, none of B's.
    const socs = world.node.calls.slice(callsBefore).filter((call) => call.startsWith('POST /soc/'));
    expect(socs).toEqual([expect.stringMatching(new RegExp(`^POST /soc/${ownerA.slice(2)}/`))]);
  });

  // freedom-cored 0.50.0 (freedom-core #744, deviation `feed-other-owner`):
  // after a change of the wallet, `blog`'s record still names A's old owner
  // while its writes would sign with the new seed's key. Main reads both
  // (`storedOwner`) and refuses an entry in the core's words, with no
  // prompt and nothing sent; a write the rule answers, the core refuses
  // itself, before the rule's check, and the page gets that, never asked.
  // With the wallet back, the feed's writes are asked for as before.
  test("another wallet's feed: refused in the core's words, by main before any prompt and by the core on the rule's write; asked again once the wallet is back", async () => {
    const { first, ownerA } = state.owners;
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    const OTHER_SEED = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
    const importSeed = (mnemonic) =>
      world.client.request(
        'vault.import',
        { password_b64: b64(PASSWORD), mnemonic_b64: b64(mnemonic), overwrite: true, user_knows_password: true },
        shell
      );
    const signerOf = (name) => main.stores.identities('getFeedSigningIdentity', { key: KEY, name });
    const OWNED_ELSEWHERE = {
      error: { code: -32602, message: 'This feed belongs to another wallet: blog', data: { reason: 'feed_owner_changed' } },
    };
    const prompts = [];
    const record = async ({ kind }) => {
      prompts.push(kind);
      return { closed: true };
    };
    const callsBefore = world.node.calls.length;
    const active = (await main.stores.identities('getOriginIdentityStateWithOwners', { key: KEY })).activeIdentityId;
    expect(active).toBe(first.id);
    await importSeed(OTHER_SEED);
    try {
      const now = await signerOf('blog');
      expect(now).toEqual({ identityId: first.id, owner: expect.any(String), storedOwner: first.owner });
      expect(now.owner.toLowerCase()).not.toBe(ownerA);

      // The user's path: refused before the prompt.
      const asked = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'by another wallet' }, record);
      expect(asked).toEqual({ answer: OWNED_ELSEWHERE, requests: 0 });
      expect(prompts).toEqual([]);

      // An entry the core refuses before it looks the feed up (here its
      // index) gets the core's own refusal, not this one, from its params
      // check before any prompt (freedom-core #766).
      const approved = [];
      const approve = async ({ kind }) => {
        approved.push(kind);
        return { approve: true, choices: {} };
      };
      const invalid = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'by another wallet', index: -1 }, approve);
      expect(invalid).toEqual({
        answer: { error: { code: -32602, message: 'index must be a non-negative integer', data: { reason: 'invalid_params' } } },
        requests: 0,
      });
      expect(approved).toEqual([]);

      // The rule's path: the rule bound to the active signer now, so the
      // write goes `auto`, and the core's own refusal reaches the page.
      await permissions.setAutoApprove(KEY, 'feeds', true, { page });
      expect(await permissions.confirmPermission(KEY)).toMatchObject({ feedsSignerMatches: true });
      const ruled = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'by another wallet' }, record);
      expect(ruled).toEqual({ answer: OWNED_ELSEWHERE, requests: 1 });
      expect(prompts).toEqual([]);
      expect(approved).toEqual([]);
      expect(world.node.calls.slice(callsBefore).filter((call) => call.startsWith('POST /soc/'))).toEqual([]);
    } finally {
      await importSeed(ABANDON);
    }
    // The wallet back: the record's owner is the signer's again, and the
    // entry is asked for (the prompt closed here, nothing written).
    expect(await signerOf('blog')).toEqual({ identityId: first.id, owner: first.owner, storedOwner: first.owner });
    await permissions.setAutoApprove(KEY, 'feeds', true, { page });
    expect(await permissions.confirmPermission(KEY)).toMatchObject({ feedsSigner: ownerA, feedsSignerMatches: true });
    await permissions.setAutoApprove(KEY, 'feeds', false, { page });
    const back = await ask('swarm_writeFeedEntry', { name: 'blog', data: 'by its own wallet' }, record);
    expect(back.requests).toBe(0);
    expect(back.answer.error).toMatchObject({ code: 4001 });
    expect(prompts).toEqual(['swarm.feed']);
    await permissions.setAutoApprove(KEY, 'feeds', true, { page });
  });

  test('messaging: the identity, a PSS and a GSOC subscription, a delivery, a GSOC send, an unsubscribe', async () => {
    const identity = await ask('swarm_getMessagingIdentity', undefined);
    expect(identity.answer).toEqual({
      result: { pssPublicKey: ADDRESSES.pssPublicKey, pssTarget: ADDRESSES.overlay.slice(0, 4), identityMode: 'bee-wallet' },
    });
    const pss = await ask('swarm_subscribe', { kind: 'pss', topic: 'chat' });
    expect(pss.answer.result).toMatchObject({ kind: 'pss', subscriptionId: expect.any(String) });
    const gsoc = await ask('swarm_subscribe', { kind: 'gsoc', topic: 'chat' });
    expect(gsoc.answer.result).toMatchObject({ kind: 'gsoc', subscriptionId: expect.any(String) });
    // Main's registry opened each socket, on the key the core derived.
    expect(ws.sockets.map((socket) => new URL(socket.url).pathname)).toEqual([
      `/pss/subscribe/${pss.answer.result.key}`,
      `/gsoc/subscribe/${gsoc.answer.result.key}`,
    ]);
    // A message the node sends reaches the document.
    ws.sockets[0].onmessage?.({ data: new TextEncoder().encode('hi there').buffer });
    for (let i = 0; i < 100 && !world.events.some((e) => e.event === 'message'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(world.events.filter((e) => e.event === 'message')).toEqual([
      {
        event: 'message',
        data: {
          type: 'swarm_subscription',
          subscription: pss.answer.result.subscriptionId,
          result: {
            kind: 'pss',
            key: pss.answer.result.key,
            data: b64('hi there'),
            encoding: 'base64',
            receivedAt: expect.any(Number),
          },
        },
      },
    ]);
    const sent = await ask('swarm_sendGsoc', { topic: 'chat', data: 'hello room' });
    expect(sent.answer).toEqual({ result: { sent: true, address: gsoc.answer.result.key } });
    expect(identity.requests + pss.requests + gsoc.requests + sent.requests).toBe(4);
    const unsubscribed = await ask('swarm_unsubscribe', { subscriptionId: pss.answer.result.subscriptionId });
    expect(unsubscribed.answer).toEqual({ result: { unsubscribed: true } });
    // Main's own: it never reaches the core.
    expect(unsubscribed.requests).toBe(0);
    expect(ws.sockets[0].readyState).toBe(3);
  });

  // freedom-core #766 (cored 0.51.0): main asks the core's params check
  // before any prompt or write, for a site with no storage grant too, so an
  // invalid sign-in or add never gets that grant or its rule. Every shape a
  // page can send, through main's dispatcher: the check's refusal, with no
  // prompt and nothing sent, and still no storage grant. Then, with the
  // grant, the same shapes sent to the core as requests (a sign-in as the
  // user approved it, an add described) get exactly that refusal.
  test("a storage helper's params in every shape a page sends: refused by the core's check before any prompt, as its request refuses them", async () => {
    const backend = require(SRC_PATH('page/page-swarm-core.js')).swarmCoreDependencies();
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    if (!(await permissions.confirmPermission(KEY))) await permissions.grantPermission(KEY, { page });
    if ((await permissions.confirmPermission(KEY))?.storage?.grantedAt) await permissions.revokeStorage(KEY, { page });
    const NONCE = 'k7Xf2Qp9rTz4';
    const ID = 'a7'.repeat(32);
    const shapes = {
      swarm_signIn: [
        undefined, null, 0, 7, true, 0n, 5n, '', 'x', [], [1], new Array(1), new Uint8Array(0), new Uint8Array([1]),
        new ArrayBuffer(2), { type: 'Buffer', data: [1] }, {}, { nonce: 'n0nce' }, { nonce: new Uint8Array(8) }, { nonce: 12345678n },
        { nonce: { type: 'Buffer', data: [1, 2, 3, 4, 5, 6, 7, 8] } }, { nonce: NONCE, extra: 1 },
        { nonce: NONCE, expirationTime: new Uint8Array(1) }, { nonce: NONCE, expirationTime: null },
        { nonce: NONCE, expirationTime: '2030-02-31T25:00:00Z' }, { nonce: NONCE, expirationTime: '2020-01-01T24:00:00Z' },
      ],
      swarm_addBatch: [
        undefined, 5n, 'x', new Array(1), new Uint8Array([1]), new ArrayBuffer(1), { type: 'Buffer', data: [1] },
        { batchId: new Uint8Array(32) }, { batchId: 7n }, { batchId: ID, relay: new Uint8Array(1) },
        { batchId: ID, relay: 5n }, { batchId: ID, relay: 'ws://relay.example/chunks/stream' }, { relay: null, batchId: ID, more: 1 },
        // A relay host whose IDNA reading the core refuses under its bidi
        // rules (`àא`), which WHATWG's URL takes.
        { batchId: ID, relay: 'wss://xn--0ca24w.example/chunks/stream' },
      ],
    };
    const label = (method, params) =>
      `${method} ${require('util').inspect(params, { depth: 3, breakLength: Infinity })}`;
    const refused = [];
    for (const [method, list] of Object.entries(shapes)) {
      for (const params of list) {
        const eventsBefore = world.events.length;
        const asked = await ask(method, params);
        const shown = world.events.slice(eventsBefore).filter((event) => event.prompt);
        expect({ shape: label(method, params), requests: asked.requests, prompts: shown, code: asked.answer.error?.code }).toEqual({
          shape: label(method, params),
          requests: 0,
          prompts: [],
          code: -32602,
        });
        refused.push([method, params, asked.answer]);
      }
    }
    expect((await permissions.confirmPermission(KEY))?.storage?.grantedAt).toBeFalsy();
    // The requests themselves, with the grant: the very same refusals.
    expect(await permissions.grantStorage(KEY, { page })).toBe(true);
    const coreAnswer = (method, params) => {
      const context = contextOf(method, params);
      return method === 'swarm_addBatch'
        ? backend.describeAddBatch(params, KEY, { context })
        : backend.execute(method, params, KEY, { page: { document: `${GUEST}:1` } }, { context, approval: 'user' });
    };
    for (const [method, params, answer] of refused) {
      expect({ shape: label(method, params), answer: await coreAnswer(method, params) }).toEqual({ shape: label(method, params), answer });
    }
    // What the check passes: two bidi-valid IDN relays, and an expiry the
    // core reads as the next day's midnight, where Node's Date.parse reads
    // none.
    const check = (method, params) => backend.checkParams(method, params, KEY, { context: contextOf(method, params) });
    for (const relay of ['wss://xn--mnchen-3ya.example/chunks/stream', 'wss://xn--4dbrk0ce.example/chunks/stream']) {
      expect({ relay, refusal: await check('swarm_addBatch', { batchId: ID, relay }) }).toEqual({ relay, refusal: null });
    }
    const midnight = { nonce: NONCE, expirationTime: '2030-01-01T24:00:00.0001Z' };
    expect(Number.isNaN(Date.parse(midnight.expirationTime))).toBe(true);
    expect(await check('swarm_signIn', midnight)).toBeNull();
    // The sign-in's description names that moment, which main holds to its
    // own clock (freedom-core #783), and the refusal it brings.
    const described = await backend.describeWrite('swarm_signIn', midnight, KEY, { context: contextOf('swarm_signIn', midnight) });
    expect(described).toEqual({
      result: {
        expiry: {
          ms: Date.UTC(2030, 0, 2),
          refusal: { code: -32602, message: 'expirationTime is in the past', data: { reason: 'invalid_params' } },
        },
      },
    });
  });

  // Codex on #1651 (A): params main itself won't send. A nonce or batch ID
  // of 65,537 bytes is `bytes_elsewhere` past 64 KiB, which the core's
  // reader refuses as a protocol error (`params isn't a typed value`) for a
  // check and a request alike, and main's own reader before any request;
  // 530,000 double quotes take the request past one frame, which the
  // client refuses unsent. Each gets the request's own answer before the
  // check, every prompt that showed approved with "Always allow": none
  // shows, and no storage grant or rule is written.
  test("params main won't send get the request's own refusal before any prompt: no storage grant, no rule", async () => {
    const backend = require(SRC_PATH('page/page-swarm-core.js')).swarmCoreDependencies();
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    const reset = async () => {
      if (!(await permissions.confirmPermission(KEY))) await permissions.grantPermission(KEY, { page });
      if ((await permissions.confirmPermission(KEY))?.storage?.grantedAt) await permissions.revokeStorage(KEY, { page });
      if (permissions.getAutoApprove(KEY, 'storage')) await permissions.setAutoApprove(KEY, 'storage', false, { page });
    };
    const cases = [
      ['swarm_signIn', () => ({ nonce: new Uint8Array(65537) }), { code: -32602, message: 'Invalid parameters' }],
      ['swarm_addBatch', () => ({ batchId: new Uint8Array(65537) }), { code: -32602, message: 'Invalid parameters' }],
      ['swarm_signIn', () => ({ nonce: '"'.repeat(530000) }), { code: -32603, message: 'Request too large' }],
      ['swarm_addBatch', () => ({ batchId: '"'.repeat(530000) }), { code: -32603, message: 'Request too large' }],
    ];
    for (const [method, paramsOf, refusal] of cases) {
      await reset();
      const shown = [];
      const before = world.sent.length;
      const asked = await ask(method, paramsOf(), async (spec) => {
        shown.push(spec.kind);
        return { approve: true, choices: spec.choices(spec.view?.grantMode ? {} : { alwaysAllow: true }) };
      });
      const after = await permissions.confirmPermission(KEY);
      expect({ method, answer: asked.answer, shown, sent: world.sent.slice(before).filter((name) => name.startsWith('swarm.')), storage: Boolean(after?.storage?.grantedAt), rule: permissions.getAutoApprove(KEY, 'storage') }).toEqual({
        method,
        answer: { error: refusal },
        shown: [],
        sent: [],
        storage: false,
        rule: false,
      });
      // The request itself, once the user had granted storage: the same answer.
      await permissions.grantStorage(KEY, { page });
      const context = contextOf(method, paramsOf());
      const answer = method === 'swarm_addBatch'
        ? await backend.describeAddBatch(paramsOf(), KEY, { context })
        : await backend.execute(method, paramsOf(), KEY, { page: { document: `${GUEST}:1` } }, { context, approval: 'user' });
      expect({ method, answer }).toEqual({ method, answer: { error: refusal } });
    }
    await reset();
  });

  // Codex on #1651's second look. (A) A check the client never sent
  // (`busy`: every outstanding slot taken, free again once it was refused)
  // gets the request's own 4900 busy before any prompt, every prompt that
  // would show approved with "Always allow": no storage grant or rule. (B)
  // The frame a request must fit is the client's own measure at the ID it
  // takes: a sign-in two bytes under one frame there, which the widest ID
  // would put over it, is asked of the core and gets the grant's prompt.
  test("a check the client didn't send is the request's busy, before any prompt; a request just under one frame is checked", async () => {
    const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
    const { writePageParams } = require(SRC_PATH('core/swarm-typed.js'));
    const { methodRow } = require(SRC_PATH('page/page-methods.js'));
    const { MAX_PAYLOAD } = require(SRC_PATH('core/frame.js'));
    const page = { origin: KEY, top_origin: KEY, frame: 1, navigation: 1, agent: false };
    const reset = async () => {
      if (!(await permissions.confirmPermission(KEY))) await permissions.grantPermission(KEY, { page });
      if ((await permissions.confirmPermission(KEY))?.storage?.grantedAt) await permissions.revokeStorage(KEY, { page });
      if (permissions.getAutoApprove(KEY, 'storage')) await permissions.setAutoApprove(KEY, 'storage', false, { page });
    };
    const approveAll = (shown) => async (spec) => {
      shown.push(spec.kind);
      return { approve: true, choices: spec.choices(spec.view?.grantMode ? {} : { alwaysAllow: true }) };
    };
    const client = world.client;
    const request = client.request;
    const maxPending = client.maxPending;
    try {
      for (const [method, params] of [['swarm_signIn', { nonce: 'short' }], ['swarm_addBatch', { batchId: 'zz' }]]) {
        await reset();
        client.maxPending = 0;
        client.request = (coreMethod, body, ...rest) => {
          const out = request.call(client, coreMethod, body, ...rest);
          if (coreMethod === 'swarm.describe' && body?.check === 'params') client.maxPending = maxPending;
          return out;
        };
        const shown = [];
        const before = world.sent.length;
        const asked = await ask(method, params, approveAll(shown));
        client.request = request;
        const after = await permissions.confirmPermission(KEY);
        // Main asked for the check alone, which the client refused unsent.
        expect({ method, answer: asked.answer, shown, asked: world.sent.slice(before).filter((name) => name.startsWith('swarm.')), storage: Boolean(after?.storage?.grantedAt), rule: permissions.getAutoApprove(KEY, 'storage') }).toEqual({
          method,
          answer: { error: { code: 4900, message: 'busy', data: { reason: 'busy' } } },
          shown: [],
          asked: ['swarm.describe'],
          storage: false,
          rule: false,
        });
      }
      // Just under one frame at the next ID.
      await reset();
      const framed = (id, nonce) =>
        Buffer.byteLength(
          JSON.stringify({
            type: 'request',
            id,
            method: 'swarm.request',
            params: {
              method: { string: 'swarm_signIn' },
              params: writePageParams('swarm_signIn', { nonce }).typed,
              approval: 'user',
              deadline_ms: methodRow('swarm', 'swarm_signIn').timeoutMs,
            },
            context: { caller: 'page', page },
          })
        );
      const id = client.current.nextId;
      const nonce = 'k'.repeat(MAX_PAYLOAD - framed(id, '') - 2);
      expect(framed(Number.MAX_SAFE_INTEGER, nonce)).toBeGreaterThan(MAX_PAYLOAD);
      const shown = [];
      const before = world.sent.length;
      const asked = await ask('swarm_signIn', { nonce }, async (spec) => {
        shown.push(spec.kind);
        return { approve: false };
      });
      expect({ answer: asked.answer.error?.code, shown, checked: world.sent.slice(before).includes('swarm.describe') }).toEqual({
        answer: 4001,
        shown: ['swarm.storage'],
        checked: true,
      });
    } finally {
      client.request = request;
      client.maxPending = maxPending;
      await reset();
    }
  });

  test('the core never restarted, and nothing went to the setup screen', () => {
    expect(world.exits).toEqual([]);
    expect(world.events.filter((e) => e.route_to_setup)).toEqual([]);
  });

  test('main started no worker while the core mined the GSOC keys', () => {
    expect(world.workers).toEqual([]);
  });

  test("main touched none of the stores' files over the whole session, and holds none open", async () => {
    expect(watch.mainTouches().map(({ name, path: file }) => [name, file])).toEqual([]);
    const held = openFiles(process.pid);
    if (held) expect(held.filter(isStoreFile)).toEqual([]);
    // The core wrote them: the feed's record and the history's rows.
    const feeds = JSON.parse(fs.readFileSync(path.join(world.dir, 'swarm-feeds.json'), 'utf8'));
    expect(feeds.origins[KEY].feeds.blog).toMatchObject({ topic: state.feed.topic, owner: state.feed.owner });
    const rows = await main.stores.history('list', {});
    expect(rows.map(({ type, name, status, origin }) => ({ type, name, status, origin }))).toEqual(
      expect.arrayContaining([
        { type: 'data', name: 'hello.txt', status: 'completed', origin: KEY },
        { type: 'feed-entry', name: 'blog', status: 'completed', origin: KEY },
      ])
    );
    expect(fs.existsSync(path.join(world.dir, 'publish-history.sqlite'))).toBe(true);
  });
});

/**
 * The agent's Swarm publication on the core against a real Bee (freedom-core
 * design 0015; the SWM-6 to SWM-9 plan's row 8.5): swarm-publication-
 * controller.js and swarm-postage-readiness.js with their own default
 * calls, wired as agent/runtime.js wires them, in a development build on
 * the core's Swarm backend, the pinned freedom-cored behind them (main's
 * executor, core/swarm-shell.js) and Bee v2.8.0's dev mode in front (`npm
 * run bee-dev:download`; test/helpers/bee-dev-node.js), one offline
 * process with a real local store.
 *
 * - **Readiness:** the approval card's batch is bee dev's own (bought at
 *   its start), usable, with the room bee dev reports; `inspect` waits for
 *   ten settlement blocks after its first confirmed read, then answers
 *   ready; a size past the batch's room is refused, permanently.
 * - **The upload:** text with a stable address, then a folder from another
 *   conversation under the same one: each receipt (its reference, batch,
 *   state and progress), its progress states in order, completion
 *   confirmed through `swarm.upload_status`, retrieval verified, and the
 *   core's history row for each.
 * - **The stable address:** created at index 0 by the first publication
 *   (the feed manifest bee dev made), moved to index 1 and the folder's
 *   reference by the second, the same manifest.
 * - **Retrieval:** each publication's bytes back from bee dev's own
 *   `/bzz/<reference>/` (and the folder's nested file); the stable
 *   address at index 1 as the core reads it (the controller's
 *   `readFeedState`), each update a SOC the vault's owner signed (checked
 *   with core-sdk) naming its version's reference, and the latest one's
 *   `/bzz` on bee dev is the folder.
 *
 * Main reaches bee dev through a relay (test/helpers/bee-dev-relay.js) that
 * passes every request through untouched but those dev mode can't serve,
 * each a Bee v2.8.0 dev-mode limit:
 * - `GET /batches/<id>` (readiness): Bee 2.8.0 has no such route, only the
 *   list; answered with bee dev's own entry from `GET /batches`.
 * - `GET /chainstate` (readiness): dev mode's chain stays at block 0, which
 *   reads as no chain height and never settles; bee dev's reply with its
 *   block moved forward 5 on every read.
 * - `Swarm-Deferred-Upload: false` (text and file uploads): dev mode
 *   refuses a direct upload, 400; forwarded as `true`.
 * - `GET /tags/<uid>` (confirmation): dev mode never syncs, so `synced`
 *   stays 0; bee dev's reply with `synced` brought up to `split` once it
 *   names the upload's address.
 * - `POST /soc` and the feed lookups (the stable address): dev mode refuses
 *   every SOC upload, 501, and stores one sent to `POST /chunks` only as a
 *   content-addressed chunk. The relay keeps each SOC (its signature
 *   checked as Bee checks it) and answers `GET /chunks/<soc address>` and
 *   `GET /feeds/<owner>/<topic>` for it; bee dev never holds the feed, so
 *   its `/bzz/<feed manifest>/` can't resolve, and the stable address is
 *   read through the core and the signed updates instead.
 * Everything else is bee dev's: the batch list and batch (`/stamps`), the
 * uploads and their references, the tags, the feed manifest (`POST
 * /feeds`), the retrieval check (`/bytes`) and every byte read back.
 *
 * Gated: runs only with SWARM_AGENT_NODE_E2E=1, which then requires bee dev
 * (bee-dev-bin/<os>-<arch>/bee) and freedom-cored (`npm run core:download`,
 * or FREEDOM_CORED_PATH): either missing fails the suite, never skips it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { BEE_DEV, startBeeDev } = require('../../../test/helpers/bee-dev-node');
const { startBeeDevRelay } = require('../../../test/helpers/bee-dev-relay');
const { updateAddress } = require('../../../test/helpers/swarm-agent-node');
const coreSdk = require('@ethersphere/core-sdk');

// Swarm core only (S1) removes the switch; drop this line.
process.env.FREEDOM_SWARM_BACKEND = 'core';

const RUN = process.env.SWARM_AGENT_NODE_E2E === '1';
const SRC = path.join(__dirname, '..');
const SRC_PATH = (rel) => path.join(SRC, rel);

/** The pinned freedom-cored, required with SWARM_AGENT_NODE_E2E=1. */
function coredBinary() {
  const binary =
    process.env.FREEDOM_CORED_PATH ||
    jest.requireActual(SRC_PATH('core/cored-binary.js')).getCoredBinaryPath();
  if (!binary || !fs.existsSync(binary)) {
    throw new Error(
      `SWARM_AGENT_NODE_E2E=1 needs freedom-cored (${binary || 'none'}): run npm run core:download`
    );
  }
  return binary;
}

if (RUN && !fs.existsSync(BEE_DEV)) {
  throw new Error(
    `SWARM_AGENT_NODE_E2E=1 needs bee dev at ${BEE_DEV}: run npm run bee-dev:download`
  );
}
const BINARY = RUN ? coredBinary() : null;
const describeIfNode = RUN
  ? describe
  : (name, fn) => describe.skip(`${name} (skipped: SWARM_AGENT_NODE_E2E is not 1)`, fn);

// bee dev's and the core's starts.
jest.setTimeout(180_000);

const PASSWORD = 'swarm-agent-node-e2e-pass-1';
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const SILENT = { info() {}, warn() {}, error() {}, debug() {}, log() {}, verbose() {} };
const STABLE = 'agent-site';
const TOPIC = `freedom-agent/stable-address/${STABLE}`;

const TEXT = { text: '<h1>the agent’s first version</h1>', contentType: 'text/html' };
const SITE = {
  kind: 'folder',
  name: 'site',
  files: [
    { path: 'index.html', bytes: Buffer.from('<!doctype html><title>v2</title><p>the second version</p>') },
    { path: 'assets/app.js', bytes: Buffer.from('document.title = "v2";\n') },
  ],
};
// The controller's poll intervals, apart so each sleep names its loop.
const POLL_MS = { readiness: 21, retry: 22, progress: 23 };

const settle = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error: { message: error?.message, code: error?.code, permanent: error?.permanent } })
  );

/** Main's boundaries for a fresh registry, everything Swarm main's own. */
function mockBoundaries(world) {
  const mock = (rel, factory) => jest.doMock(SRC_PATH(rel), factory);
  jest.doMock(
    'electron',
    () => ({
      ipcMain: { handle() {}, on() {}, removeHandler() {} },
      app: { getPath: () => world.dir, getVersion: () => '0.0.0-jest', isPackaged: false, on() {}, whenReady: async () => {} },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      BrowserWindow: { getAllWindows: () => [], fromId: () => null, getFocusedWindow: () => null },
      session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
      webContents: { fromId: () => null, getAllWebContents: () => [] },
      nativeTheme: {},
      shell: {},
    }),
    { virtual: true }
  );
  jest.doMock('electron-log', () => SILENT);
  mock('logger.js', () => ({
    ...SILENT,
    warn: (...args) => world.warnings.push(args.map(String).join(' ')),
    error: (...args) => world.warnings.push(args.map(String).join(' ')),
  }));
  mock('service-registry.js', () => ({
    ...jest.requireActual(SRC_PATH('service-registry.js')),
    getAntApiUrl: () => world.relay.url,
    getService: (name) => (name === 'ant' ? { mode: 'bundled' } : null),
    onServiceChange: () => () => {},
  }));
  mock('freedom-root.js', () => ({
    ...jest.requireActual(SRC_PATH('freedom-root.js')),
    getFreedomDataDir: () => world.dir,
    getFreedomDataPath: (name) => path.join(world.dir, name),
  }));
  mock('private/private-windows.js', () => ({ isPrivateWebContents: () => false, getPartitionForWebContents: () => null }));
  mock('ant-manager.js', () => ({ restartingUrl: () => null }));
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
  mock('core/node-identity-guard.js', () => ({
    blockNode() {},
    unblockNode() {},
    nodeWriteStatus: () => null,
    restoreNodeWrite() {},
    setStartupRecovery() {},
    setRecoveryUnknown() {},
  }));
  mock('private-files.js', () => ({ withPrivateDir() {} }));
  mock('swarm/ant-keystore-password.js', () => ({}));
  // The core's process is the test's (core-process.js would spawn its own).
  mock('core/core-process.js', () => ({
    getCoreClient: () => world.client,
    getSwarmShell: () => world.swarmShell,
    isCoreRunning: () => Boolean(world.client),
  }));
}

/** GET `route` from bee dev itself (not the relay): status, type and bytes. */
async function fromBee(world, route) {
  const response = await fetch(`${world.bee.origin}${route}`);
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    bytes: Buffer.from(await response.arrayBuffer()),
  };
}

describeIfNode("the agent's publication on the core against bee dev (SWARM_AGENT_NODE_E2E=1)", () => {
  const world = { warnings: [], sent: [], sleeps: [], exits: [] };

  beforeAll(async () => {
    world.bee = await startBeeDev();
    world.relay = await startBeeDevRelay(world.bee);
    world.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-agent-node-e2e-'));
    fs.writeFileSync(path.join(world.dir, 'settings.json'), JSON.stringify({ enableIdentityWallet: true }));
    jest.resetModules();
    mockBoundaries(world);
    const { CoreClient } = require(SRC_PATH('core/core-client.js'));
    world.client = new CoreClient({
      spawn,
      command: BINARY,
      args: [
        'serve',
        '--data-dir',
        path.join(world.dir, 'identity'),
        '--lock-dir',
        path.join(world.dir, 'locks'),
        '--parent-pid',
        String(process.pid),
      ],
      log: SILENT,
      shellVersion: 'jest',
      grantRoot: world.dir,
      userDataDir: world.dir,
    });
    // Each request main sends the core, by its method.
    const request = world.client.request.bind(world.client);
    world.client.request = (method, ...rest) => {
      world.sent.push(method);
      return request(method, ...rest);
    };
    // As index.js registers it.
    world.swarmShell = require(SRC_PATH('core/swarm-shell.js')).registerSwarmShell(world.client);
    await world.client.start();
    world.pid = world.client.current.child.pid;
    world.client.current.child.on('exit', (code, signal) => world.exits.push(code ?? signal));
    await world.client.request(
      'vault.import',
      { password_b64: b64(PASSWORD), mnemonic_b64: b64(ABANDON), overwrite: false, user_knows_password: true },
      { caller: 'shell' }
    );
    world.storesNamed = require(SRC_PATH('core/core-client.js')).swarmStoresNamed;
    world.history = require(SRC_PATH('swarm/publish-history.js'));
    world.pool = require(SRC_PATH('core/swarm-io-pool.js')).swarmIoPool;
    const { SwarmPostageReadiness } = require(SRC_PATH('agent/swarm-postage-readiness.js'));
    // As runtime.js makes it; no stamp purchase in its operation store.
    world.readiness = () => new SwarmPostageReadiness({ operationStore: { listRecent: () => [] } });
  });

  afterAll(async () => {
    await world.client?.stop();
    await world.relay?.close();
    await world.bee?.stop();
    if (world.dir) fs.rmSync(world.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** The stand-ins the relay served since request `from`, each once. */
  const standInsSince = (from) => [...new Set(world.relay.requests.slice(from).map((r) => r.standIn).filter(Boolean))];

  test('the hello names swarm_stores: the history and feeds are the core’s', () => {
    expect(world.storesNamed()).toBe(true);
  });

  test("readiness: bee dev's batch on the card, ready ten blocks after its first confirmed read; a size past its room refused", async () => {
    const from = world.relay.requests.length;
    const readiness = world.readiness();
    const { batch } = world.bee;
    const stamp = (await fromBee(world, `/stamps/${batch}`)).bytes;
    const { depth, amount } = JSON.parse(stamp);

    const preview = await readiness.preview('owner', 10_000);
    expect(preview).toMatchObject({
      status: 'ready',
      batchId: batch,
      usable: true,
      estimatedChunks: 5,
      estimatedCostPlur: String(BigInt(amount) * 5n),
      expiry: 'ok',
    });
    // The room bee dev's batch has (depth 20 of 4 KiB chunks), not a made-up one.
    expect(preview.remainingBytes).toBeGreaterThan(0);
    expect(preview.remainingBytes).toBeLessThanOrEqual(2 ** depth * 4096);
    expect(await readiness.select('owner', 10_000)).toBe(batch);

    // Bee dev's batch starts at block 0, so the ten blocks count from the first confirmed read.
    const first = await readiness.inspect(batch, 10_000);
    expect(first).toEqual({ ready: false, firstConfirmedBlock: expect.any(Number), blocksRemaining: 10 });
    const again = await readiness.inspect(batch, 10_000, first.firstConfirmedBlock);
    expect(again).toEqual({ ready: false, firstConfirmedBlock: first.firstConfirmedBlock, blocksRemaining: 5 });
    const settled = await readiness.inspect(batch, 10_000, first.firstConfirmedBlock);
    expect(settled).toEqual({ ready: true, firstConfirmedBlock: first.firstConfirmedBlock, blocksRemaining: 0 });

    const tooBig = 2 * preview.remainingBytes;
    expect(await settle(readiness.inspect(batch, tooBig, first.firstConfirmedBlock))).toEqual({
      error: expect.objectContaining({ code: 'POSTAGE_CAPACITY_INSUFFICIENT', permanent: true }),
    });
    expect(await settle(readiness.select('owner', tooBig))).toEqual({
      error: expect.objectContaining({ code: 'POSTAGE_CAPACITY_INSUFFICIENT' }),
    });
    // The batch and its room are bee dev's (`/stamps`); only the chain's reads are stand-ins.
    expect(standInsSince(from).sort()).toEqual(['batches', 'chainstate']);
    expect(world.relay.requests.slice(from).filter((r) => r.path.startsWith('/stamps'))).not.toHaveLength(0);
  });

  test('publishes text with a stable address, then a folder from another conversation moves it: receipts, states, the feed, retrieval', async () => {
    const from = world.relay.requests.length;
    const sentFrom = world.sent.length;
    const startedAt = Math.floor(Date.now() / 1000);
    const { SwarmPublicationController } = require(SRC_PATH('agent/swarm-publication-controller.js'));
    const { preparePublication } = require(SRC_PATH('agent/publication-scan.js'));
    let source = null;
    const controller = new SwarmPublicationController({
      attachmentStore: { resolvePublicationSource: async () => source },
      readAttachmentSource: async (descriptor) => descriptor,
      preparePublication: async (descriptor) => preparePublication(descriptor),
      postageReadiness: world.readiness(),
      interactiveTimeoutMs: 60_000,
      jobTimeoutMs: 60_000,
      readinessPollMs: POLL_MS.readiness,
      retryDelayMs: POLL_MS.retry,
      progressPollMs: POLL_MS.progress,
      sleep: (ms) => {
        world.sleeps.push(Object.keys(POLL_MS).find((loop) => POLL_MS[loop] === ms) ?? ms);
        return new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    const cards = [];
    const publish = async (input, conversationId) => {
      const states = [];
      const messages = [];
      const outcome = await settle(
        controller.publish(input, {
          conversationId,
          requestApproval: async (card) => {
            cards.push(JSON.parse(JSON.stringify(card)));
            return 'approved';
          },
          onProgress: (progress) => {
            if (states.at(-1) !== progress.state) states.push(progress.state);
            const { message } = progress.publication ?? {};
            if (message && messages.at(-1) !== message) messages.push(message);
          },
        })
      );
      return { ...outcome, states, messages };
    };

    const one = await publish({ ...TEXT, stableAddress: STABLE }, 'conversation_one');
    expect(one.error).toBeUndefined();
    const first = one.value.publication;
    const oneSleeps = world.sleeps.splice(0);
    source = SITE;
    const two = await publish({ resourceId: 'folder_aaaaaaaaaaaaaaaaaaaa', stableAddress: STABLE }, 'conversation_two');
    expect(two.error).toBeUndefined();
    const second = two.value.publication;

    // (a) The card's batch is bee dev's; the first waited for the ten blocks
    // (two readiness polls), the second, on the same batch, did not.
    const { batch } = world.bee;
    expect(cards.map((card) => card.publication.postage)).toEqual([
      expect.objectContaining({ status: 'ready', batchId: batch, usable: true }),
      expect.objectContaining({ status: 'ready', batchId: batch, usable: true }),
    ]);
    expect(cards[0].publication.stableAddress).toMatchObject({ name: STABLE, existing: 'no' });
    expect(cards[1].publication.stableAddress).toMatchObject({ name: STABLE, existing: 'yes' });
    expect(one.messages.slice(0, 4)).toEqual([
      'Waiting for postage to become ready',
      'Waiting for postage · 10 more blocks',
      'Waiting for postage · 5 more blocks',
      'Postage is ready',
    ]);
    expect(oneSleeps.filter((loop) => loop === 'readiness')).toEqual(['readiness', 'readiness']);
    expect(two.messages).not.toContain('Waiting for postage · 10 more blocks');

    // (b) Each receipt: completed, verified, the reference bee dev answered,
    // its states in order, confirmed through upload_status.
    const states = ['waiting_postage', 'uploading', 'confirming', 'verifying', 'completed'];
    expect(one.states).toEqual(states);
    expect(two.states).toEqual(states);
    expect(first).toMatchObject({ state: 'completed', kind: 'text', batchId: batch, verified: true, progress: 100 });
    expect(second).toMatchObject({ state: 'completed', kind: 'folder', batchId: batch, verified: true, progress: 100 });
    const uploads = world.relay.requests.slice(from).filter((r) => r.method === 'POST' && r.path === '/bzz');
    expect(uploads.map((r) => [r.status, r.headers['swarm-postage-batch-id']])).toEqual([
      [201, batch],
      [201, batch],
    ]);
    expect(first.reference).toMatch(/^[0-9a-f]{64}$/);
    expect(second.reference).toMatch(/^[0-9a-f]{64}$/);
    expect(second.reference).not.toBe(first.reference);
    const core = world.sent.slice(sentFrom).filter((m) => m.startsWith('swarm.'));
    expect(core.filter((m) => m === 'swarm.publish')).toHaveLength(2);
    expect(core.filter((m) => m === 'swarm.upload_status').length).toBeGreaterThanOrEqual(2);
    // Each tag polled is bee dev's, done once bee dev named the upload's root.
    const tags = world.relay.requests.slice(from).filter((r) => r.path.startsWith('/tags/'));
    expect(tags.length).toBeGreaterThanOrEqual(2);
    expect(tags.every((r) => r.status === 200 && r.standIn === 'tags')).toBe(true);

    // (c) The stable address: created at index 0 on the feed manifest bee
    // dev made, then moved to index 1, the same manifest.
    const manifests = world.relay.requests.slice(from).filter((r) => r.method === 'POST' && r.path.startsWith('/feeds/'));
    // Each update makes it again: bee dev's, at the same owner and topic.
    expect(manifests.map((r) => [r.status, r.standIn, r.path])).toEqual([
      [201, null, manifests[0].path],
      [201, null, manifests[0].path],
    ]);
    expect(first.stableAddress).toMatchObject({ name: STABLE, index: 0, updated: true, reference: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(second.stableAddress).toMatchObject({ name: STABLE, index: 1, updated: true, reference: first.stableAddress.reference });
    const socs = world.relay.requests.slice(from).filter((r) => r.standIn === 'soc');
    expect(socs.map((r) => [r.status, r.headers['swarm-postage-batch-id']])).toEqual([
      [201, batch],
      [201, batch],
    ]);

    // (d) Retrieval: each publication's bytes from bee dev itself.
    const text = await fromBee(world, `/bzz/${first.reference}/`);
    expect(text).toMatchObject({ status: 200, type: expect.stringContaining('text/html') });
    expect(text.bytes.toString('utf8')).toBe(TEXT.text);
    const index = await fromBee(world, `/bzz/${second.reference}/`);
    expect(index.status).toBe(200);
    expect(index.bytes.equals(SITE.files[0].bytes)).toBe(true);
    const nested = await fromBee(world, `/bzz/${second.reference}/assets/app.js`);
    expect(nested.status).toBe(200);
    expect(nested.bytes.equals(SITE.files[1].bytes)).toBe(true);
    // The stable address, read through the core as the controller reads it,
    // is at index 1; each update there is a SOC the vault's owner signed
    // (the relay keeps it: see above), index 0 naming the first version and
    // index 1 the folder, which bee dev serves.
    expect(await controller.readFeedState(first.stableAddress.owner, TOPIC)).toEqual({ exists: true, index: 1 });
    const [, , owner, topic] = manifests[0].path.split('/');
    expect(owner).toBe(first.stableAddress.owner.slice(2).toLowerCase());
    const updateAt = async (at) => {
      const address = updateAddress(owner, topic, at);
      const response = await fetch(`${world.relay.url}/chunks/${address}`);
      if (response.status !== 200) return { status: response.status };
      const soc = coreSdk.unmarshalSingleOwnerChunk(new Uint8Array(await response.arrayBuffer()), address);
      // A feed update's payload: its time (8 bytes, seconds) and the reference.
      const payload = Buffer.from(soc.payload.toUint8Array());
      const seconds = Number(payload.readBigUInt64BE(0));
      return {
        status: 200,
        owner: soc.owner.toHex(),
        timely: seconds >= startedAt - 1 && seconds <= Date.now() / 1000 + 1,
        reference: payload.subarray(8).toString('hex'),
      };
    };
    expect(await updateAt(0)).toEqual({ status: 200, owner, timely: true, reference: first.reference });
    expect(await updateAt(1)).toEqual({ status: 200, owner, timely: true, reference: second.reference });
    expect((await updateAt(2)).status).toBe(404);
    const latest = await updateAt(1);
    const atStable = await fromBee(world, `/bzz/${latest.reference}/`);
    expect(atStable.status).toBe(200);
    expect(atStable.bytes.equals(SITE.files[0].bytes)).toBe(true);

    // The core's history: both rows completed with bee dev's references.
    const rows = await world.history.coreOps.getEntries();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'completed', origin: 'freedom://agent', reference: first.reference, batchIdUsed: batch, tagUid: expect.any(Number) }),
        expect.objectContaining({ status: 'completed', origin: 'freedom://agent', reference: second.reference, batchIdUsed: batch, tagUid: expect.any(Number) }),
      ])
    );
    expect(rows).toHaveLength(2);

    // Only the named stand-ins, and the same core, nothing held, no warning.
    expect(standInsSince(from).sort()).toEqual(['batches', 'chainstate', 'deferred', 'soc', 'soc-read', 'tags']);
    expect(world.exits).toEqual([]);
    expect(world.client.current?.child?.pid).toBe(world.pid);
    expect(world.pool.held).toBe(0);
    expect(world.warnings).toEqual([]);
  });
});

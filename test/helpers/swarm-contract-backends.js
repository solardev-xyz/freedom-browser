/* global jest */

/**
 * What window.swarm's contract suite
 * (`src/main/page/page-swarm.contract.test.js`; freedom-core design 0015,
 * SWM-7, and its 2026-11-28 amendment: the contract sits at the
 * dispatcher) runs on: main's dispatcher (page/page-swarm.js) on the
 * core's backend, the only Swarm backend, with page-swarm-core.js's deps
 * (`swarmCoreDependencies()`): every backend call goes to the real
 * freedom-cored as `swarm.request`, and main's executor (core/swarm-shell.js,
 * the shell asks main serves) carries the core's node calls. The core's
 * hello names `swarm_stores` (core-client.js `STORE_MOVED`), so the stores
 * are the core's and main's store modules are its clients; the grants are
 * the core's (`swarm` in `grant_moved`) through main's real mirror; the
 * vault is the core's, imported from keys.json's `abandon-12` phrase.
 *
 * The binary (`coredBinary`) is `FREEDOM_CORED_PATH`, else, with
 * FREEDOM_CORED_SWARM_TEST=1, the one `npm run core:download` fetched,
 * whose absence then fails the suite, as the other Swarm suites read it.
 *
 * Each case runs on a world of its own (`runCase`): a Freedom data
 * directory (the core's grant root) holding the case's feed store and
 * grants, the node it scripts (test/helpers/swarm-contract-node.js), main's
 * modules loaded fresh, and a core of its own. Only the UI's boundaries are
 * scripted: the attested document (one guest, window, frame and
 * navigation), its prompts (the case's answers, else the defaults the
 * generator chose), Agent custody, the name's binding, the publish
 * readiness, and the world changes a case makes as the request reaches the
 * backend (`at_execute`) or as a node request arrives.
 *
 * `runCase` returns what the contract holds the core to: each step's answer
 * (`{ result }` or `{ error }`), the node requests it made, the prompts it
 * showed, the WebSockets opened, and the stores after (the feed store's
 * text and the publish history's rows).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { heldOf, swarmVectors } = require('./swarm-vectors');
const { ContractNode, nodeWorld, requestRecord, testKeys } = require('./swarm-contract-node');
const { CLOSED_BY_THE_USER, closesPrompts } = require('./swarm-contract-compare');

const SRC = path.join(__dirname, '..', '..', 'src', 'main');
const PASSWORD = 'swarm-contract-pass-1';
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const SILENT = { info() {}, warn() {}, error() {}, debug() {}, log() {}, verbose() {} };
const shell = { caller: 'shell' };

// The attested document every case's steps come from (swarm-run.js).
const GUEST = 1;
const WINDOW = 1;
const FRAME = 1;
const NAVIGATION = 1;
// Whose node a case's is (its `ant`), as the generator's world tells it
// (swarm-world.js's ANT): Freedom's own antd, another node, or one still
// starting that Freedom manages.
const ANT = Object.freeze({
  own: Object.freeze({ settled: true, managed: true, bundled: true }),
  other: Object.freeze({ settled: true, managed: false, bundled: false }),
  starting: Object.freeze({ settled: false, managed: true, bundled: false }),
});

// Arti's SOCKS endpoint while a case says Tor is on.
const ARTI = '127.0.0.1:19150';

// FREEDOM_CORED_SWARM_TEST=1: CI asks for the suite, which then fails
// rather than skips without the binary or the vectors.
const REQUIRED = process.env.FREEDOM_CORED_SWARM_TEST === '1';

/**
 * The freedom-cored the suite runs, or null (the suite skips):
 * `FREEDOM_CORED_PATH`, else with FREEDOM_CORED_SWARM_TEST=1 the one `npm
 * run core:download` fetched, whose absence fails the suite (CI's step must
 * never pass by skipping), as a named binary that isn't there does.
 */
function coredBinary() {
  const binary =
    process.env.FREEDOM_CORED_PATH || (REQUIRED ? require(path.join(SRC, 'core', 'cored-binary')).getCoredBinaryPath() : null);
  if (!binary) return null;
  if (!fs.existsSync(binary)) {
    throw new Error(`window.swarm's contract needs freedom-cored (${binary}): run npm run core:download`);
  }
  return binary;
}

/**
 * The vectors the suite needs, or null (the suite skips): swarm.json and
 * keys.json (test/helpers/swarm-vectors.js). With FREEDOM_CORED_SWARM_TEST=1
 * missing ones fail the suite. Other suites' runs name a vectors directory
 * of their own sparse checkout (the `test` job's coverage run), which may
 * hold neither: the suite then skips, as it does without the binary.
 */
function contractVectors() {
  const swarm = swarmVectors('swarm.json');
  const keys = swarmVectors('keys.json');
  if (swarm && keys) return { swarm, keys: testKeys(keys) };
  if (REQUIRED) {
    throw new Error(
      process.env.FREEDOM_CORE_SWARM_VECTORS
        ? 'FREEDOM_CORED_SWARM_TEST=1: FREEDOM_CORE_SWARM_VECTORS names no directory with swarm.json and keys.json'
        : "FREEDOM_CORED_SWARM_TEST=1 needs freedom-core's Swarm vectors: set FREEDOM_CORE_SWARM_VECTORS"
    );
  }
  return null;
}

/** The URL a page key's document has (swarm-run.js `urlOf`). */
function urlOf(key) {
  if (!key) return 'about:blank';
  return /^[a-z][a-z0-9+.-]*:\/\//.test(key) ? `${key}/` : `ens://${key}/`;
}

/** The connected grant a case has by default (swarm-cases.js `connected`). */
function connected(origin, clock) {
  return {
    [origin]: {
      origin,
      connectedAt: clock - 60000,
      lastUsed: clock - 60000,
      autoApprove: { publish: false, feeds: false, signing: false, messaging: false },
    },
  };
}

// ---------------------------------------------------------------------------
// Prompts: the case's scripted answers, else the generator's defaults.

// The writes that sign with their feed's own identity (page-swarm.js
// `FIXED_PUBLISHER`, freedom-core #753): their feed prompt names the feed's
// publisher and takes no identity pick. Told from the step's method, never
// from the view main shows.
const FIXED_PUBLISHER = new Set(['swarm_updateFeed', 'swarm_writeFeedEntry']);
const fixedFeedPrompt = (world, kind) => kind === 'swarm.feed' && FIXED_PUBLISHER.has(world.stepMethod);

function defaultChoices(kind, view, choices) {
  if (kind === 'swarm.feed') {
    const active = { identity: view.activeIdentityId };
    return typeof choices === 'function' && choices(active) ? active : { identity: view.newIdentity.id };
  }
  if (kind === 'swarm.manifest') return { outcome: 'allow' };
  return {};
}

/**
 * A prompt's answer (swarm-run.js `answerPrompt`): the next scripted one,
 * else the default. A scripted answer the dispatcher's own `choices` check
 * refuses is a broken case. An approved `vault.unlock` opens the vault, as
 * main's unlock does before it answers the dispatcher.
 */
async function answerPrompt(world, spec) {
  const { kind, view = {}, choices } = spec;
  const scripted = world.prompts.length ? world.prompts.shift() : null;
  let answer;
  if (scripted) {
    if (scripted.kind && scripted.kind !== kind) throw new Error(`a scripted ${scripted.kind} answer met a ${kind} prompt`);
    answer = scripted.closed ? { closed: scripted.closed } : { approve: scripted.approve === true, choices: scripted.choices ?? {} };
  } else if (world.closesPrompts) {
    // Main asks where the reference's rule answered (`MAIN_ASKS`): closed.
    answer = { closed: CLOSED_BY_THE_USER };
  } else {
    answer = { approve: true, choices: fixedFeedPrompt(world, kind) ? {} : defaultChoices(kind, view, choices) };
  }
  // The reference's feed prompt picked an identity for a feed's update or
  // entry too; main's names the feed's publisher instead, so the pick goes.
  // What goes to main's prompt is recorded as it went (`submitted`).
  let given = answer.choices;
  if (given && fixedFeedPrompt(world, kind)) {
    const { identity: _identity, ...rest } = given;
    given = rest;
  }
  const submitted = answer.closed || !answer.approve ? null : given;
  world.events.push({ prompt: { kind, view: JSON.parse(JSON.stringify(view)), answer, submitted } });
  if (answer.closed) return { closed: answer.closed };
  if (!answer.approve) return { approve: false, choices: {} };
  const checked = typeof choices === 'function' ? choices(given) : {};
  if (!checked) throw new Error(`the ${kind} prompt refuses the answer ${JSON.stringify(answer.choices)}`);
  if (kind === 'vault.unlock') await world.unlock();
  return { approve: true, choices: checked };
}

/**
 * The context page-requests.js hands a dispatcher, for one step
 * (swarm-run.js `pageContext`): the attested requester, the prompt, the
 * PageContext (custody read now), the name's binding, events to the
 * document, and the request's signal, which a reply marked `abortPage`
 * aborts. Subscription messages delivered to the document are noted.
 */
function pageContext(world, { method, params, key, id }) {
  const controller = new AbortController();
  world.abortPage = () => controller.abort();
  const requester = Object.freeze({
    guest: GUEST,
    window: WINDOW,
    frame: FRAME,
    navigation: NAVIGATION,
    url: urlOf(key),
    key,
    // A document's own key: no name binding (page-core-requests.js).
    transportKey: key,
    topKey: key,
  });
  // page-requests.js's lifecycle: the answer's gate, open once the
  // dispatcher has answered (`whenAnswered`), and the key's event queue
  // (`inGrantOrder`), drained after it.
  const state = { after: null, queue: Promise.resolve(), open: null };
  const answeredGate = new Promise((resolve) => {
    state.open = resolve;
  });
  const context = Object.freeze({
    id,
    requester,
    provider: 'swarm',
    method,
    params,
    isCurrent: () => true,
    nameHolds: async () => world.nameHolds,
    keylessOnceUnheld: () => {},
    holdsKey: () => world.nameHolds,
    prompt: (spec) => answerPrompt(world, spec),
    pageContext: () => ({ origin: key, top_origin: key, frame: FRAME, navigation: NAVIGATION, agent: world.custody }),
    get signal() {
      return controller.signal;
    },
    afterAnswer: (fn) => {
      if (typeof fn === 'function') state.after = fn;
    },
    whenAnswered: () => answeredGate,
    inGrantOrder: (_key, job) => {
      state.queue = state.queue.then(job).catch(() => undefined);
      return state.queue;
    },
    liveDocuments: () => [requester],
    sendEvent: async (_target, event, data) => {
      world.events.push(event === 'message' ? { delivered: data } : { page_event: { event, data } });
      return { ok: true };
    },
    onDocumentEnded: () => () => {},
    copied: () => {},
  });
  return {
    context,
    after: () => state.after,
    answered: (value) => state.open({ delivered: true, ok: Boolean(value && !value.error) }),
    drained: () => state.queue,
  };
}

// ---------------------------------------------------------------------------
// Main's modules, loaded fresh for each case.

const SRC_PATH = (rel) => path.join(SRC, rel);

/** Electron as the world scripts it: inert, one live guest, the session's proxy. */
function electronOf(world) {
  const guest = { id: GUEST, isDestroyed: () => false, session: null };
  return {
    ipcMain: {
      handle: (channel, fn) => world.ipc.set(channel, fn),
      on() {},
      removeHandler: (channel) => world.ipc.delete(channel),
    },
    app: { getPath: () => world.dir, isPackaged: false, on() {}, whenReady: async () => {} },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    BrowserWindow: { getAllWindows: () => [], fromId: () => null, getFocusedWindow: () => null },
    session: { defaultSession: { resolveProxy: async (url) => world.resolveProxy(url) } },
    webContents: { fromId: (id) => (id === GUEST ? guest : null), getAllWebContents: () => [] },
    nativeTheme: {},
  };
}

/**
 * Mocks main's boundaries for a fresh registry: Electron, the loggers, the
 * service registry (the node's URL and kind, Tor), the publish readiness,
 * the vault timer, the Freedom data directory, private windows, the
 * manifest's fetch (`handleBzzRequest`: the world's manifests, else the
 * node's 404), the chrome's windows, and identity-manager.js's lower
 * modules (for its requires only, as the generator loads it).
 */
// The packages main's modules and the scripted node load (the node's
// `libraries()`, swarm-contract-node.js, requires core-sdk as each case's
// world is built, in the registry of the moment), loaded once and shared by
// every case's registry: they hold no state a case could leave behind, and
// loading them per case would hold a copy per registry.
const PACKAGES = ['@ethersphere/core-sdk', 'ethers'];
let packages = null;

function mockBoundaries(world) {
  const mock = (rel, factory) => jest.doMock(SRC_PATH(rel), factory);
  packages ??= Object.fromEntries(PACKAGES.map((name) => [name, require(name)]));
  for (const name of PACKAGES) jest.doMock(name, () => packages[name]);
  jest.doMock('electron', () => electronOf(world), { virtual: true });
  jest.doMock('electron-log', () => SILENT);
  mock('logger.js', () => SILENT);
  mock('service-registry.js', () => ({
    ...jest.requireActual(SRC_PATH('service-registry.js')),
    getAntApiUrl: () => world.nodeUrl,
    getService: (name) => {
      if (name === 'tor') return world.tor ? { socks: ARTI } : null;
      if (name === 'ant') return { mode: world.nodeKind };
      return null;
    },
    onServiceChange: () => () => {},
  }));
  mock('swarm/publish-setup-service.js', () => ({
    getPublishReadiness: async () => {
      world.events.push({ readiness: 'publish' });
      if (world.readiness === 'throws') throw new Error('readiness failed');
      return world.readiness;
    },
  }));
  mock('vault-timer.js', () => ({ resetVaultAutoLockTimer: () => world.events.push({ vault_timer_reset: true }) }));
  mock('freedom-root.js', () => ({
    ...jest.requireActual(SRC_PATH('freedom-root.js')),
    getFreedomDataDir: () => world.dir,
    getFreedomDataPath: (name) => path.join(world.dir, name),
  }));
  mock('private/private-windows.js', () => ({ isPrivateWebContents: () => false, getPartitionForWebContents: () => null }));
  mock('swarm/bzz-protocol.js', () => ({
    ...jest.requireActual(SRC_PATH('swarm/bzz-protocol.js')),
    // A site's two manifest files (#1160): `swarm-manifest.json`, the case's
    // `swarm_manifest`, and `freedom-manifest.json`, its `manifest`; the
    // node's 404 for one the case doesn't give.
    handleBzzRequest: async (request) => {
      const file = /^bzz:\/\/[^/]+\/(swarm|freedom)-manifest\.json$/.exec(request.url)?.[1];
      if (!file) throw new Error(`no bzz: ${request.url} here`);
      world.events.push({ manifest_fetch: request.url });
      const manifest = file === 'swarm' ? world.swarmManifest : world.manifest;
      if (manifest === undefined) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify(manifest), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  }));
  mock('windows/mainWindow.js', () => ({
    getMainWindows: () => [],
    isMainBrowserWindow: () => false,
    getLastFocusedMainWindow: () => null,
  }));
  // Whose node it is (the case's `ant`, swarm-world.js's ANT): the PSS
  // mailbox (#1162) getCapabilities' `pssHistory` reports and a subscribe's
  // `history` reads.
  const ant = ANT[world.ant] || ANT.own;
  mock('ant-manager.js', () => ({
    restartingUrl: () => null,
    isNodeSettled: () => ant.settled,
    waitForNodeSettled: async () => true,
    isBundledAntNode: () => ant.bundled,
    isManagedAntNode: () => ant.managed,
  }));
  // Main's dials of a remote node go on the session's stack: here, to the
  // node the case aliases.
  mock('ipfs/gateway-transport.js', () => ({
    ...jest.requireActual(SRC_PATH('ipfs/gateway-transport.js')),
    netGatewayFetch: (url, init) => {
      const { alias } = world.node;
      const to = alias && url.startsWith(`${alias.from}/`) ? alias.to + url.slice(alias.from.length) : url;
      return globalThis.fetch(to, init);
    },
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
  mock('windows/request-window.js', () => ({ forSenderWindow: (fn) => fn }));
  mock('core/node-identity-guard.js', () => ({
    blockNode() {},
    unblockNode() {},
    nodeWriteStatus: () => null,
    restoreNodeWrite() {},
  }));
  mock('radicle/radicled-gate.js', () => ({ withRadicleGate: (fn) => fn() }));
  mock('private-files.js', () => ({ withPrivateDir() {} }));
  mock('swarm/ant-keystore-password.js', () => ({}));
}

// ---------------------------------------------------------------------------
// The core: one per case, its vault from a template imported once.

let template = null;

/**
 * The vault imported once from keys.json's phrase into a template data
 * directory, which each case's core starts from (a copy), unlocked with
 * the password: the import's key stretch runs once.
 */
async function coreTemplate(binary, keys) {
  if (template) return template;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-contract-vault-'));
  const client = startClient(binary, root);
  await client.start();
  try {
    await client.request(
      'vault.import',
      { password_b64: b64(PASSWORD), mnemonic_b64: b64(keys.mnemonic), overwrite: false, user_knows_password: true },
      shell
    );
  } finally {
    await client.stop();
  }
  template = root;
  return root;
}

/** Removes the template (afterAll). */
function removeCoreTemplate() {
  if (template) fs.rmSync(template, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  template = null;
}

/** A CoreClient on `binary` over `root` (identity, locks, grant root), its hello the build's own. */
function startClient(binary, root) {
  const { CoreClient } = require(SRC_PATH('core/core-client.js'));
  return new CoreClient({
    spawn,
    command: binary,
    args: ['serve', '--data-dir', path.join(root, 'identity'), '--lock-dir', path.join(root, 'locks')],
    log: SILENT,
    shellVersion: 'jest',
    grantRoot: root,
  });
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(a, b);
    else if (entry.isFile()) fs.copyFileSync(a, b);
  }
}

// ---------------------------------------------------------------------------
// A case's world.

/**
 * Builds a case's world: its data directory with the case's feed store,
 * manifest store and grants written before anything loads, the node, and
 * the scripted boundaries' state.
 */
async function worldOf(kase, { keys, trees }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-contract-'));
  const node =new ContractNode(await nodeWorld(kase.node, { keyOf: keys.keyOf, trees }), { trees });
  const nodeUrl = await node.start();
  if (kase.feeds !== null && kase.feeds !== undefined) fs.writeFileSync(path.join(dir, 'swarm-feeds.json'), kase.feeds);
  if (kase.manifests !== null && kase.manifests !== undefined) {
    fs.writeFileSync(path.join(dir, 'swarm-manifest-grants.json'), kase.manifests);
  }
  // A disconnected site's batch claims (#1416), the core's second grant
  // file, as swarm-permissions.js's park writes it.
  if (kase.parked) fs.writeFileSync(path.join(dir, 'swarm-storage-claims.json'), JSON.stringify(kase.parked, null, 2));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enableIdentityWallet: kase.identity_wallet !== false }));
  const session = kase.session || null;
  // A node the case places at a remote address reaches this one: main's
  // remote dials (netGatewayFetch) are aliased. One it places on loopback
  // is this one, whose port the records name as 1633.
  const loopbackSession = session?.node_url && session.node_loopback === true;
  if (session?.node_url && !loopbackSession) node.alias = { from: new URL(session.node_url).origin, to: nodeUrl };
  const world = {
    dir,
    node,
    nodeUrl: kase.node_stopped ? null : session?.node_url && !loopbackSession ? session.node_url : nodeUrl,
    nodeKind: session?.node_kind === 'external' ? 'external' : 'bundled',
    tor: session?.tor === true,
    ant: kase.ant ?? 'own',
    // The session's proxy for the node's URL: a proxy the case turns on is
    // the session's; Freedom's Tor carries `.onion` names only
    // (tor-proxy.js), so a node at a normal address stays DIRECT with Tor
    // on, as the 2026-11-28 amendment's route test reads it.
    resolveProxy: async (url) => {
      if (session?.proxy === true) return 'PROXY 127.0.0.1:8118';
      if (session?.tor === true && /\.onion(:\d+)?\//.test(url)) return `SOCKS5 ${ARTI}`;
      return 'DIRECT';
    },
    custody: kase.custody === true,
    prompts: [...(kase.prompts || [])],
    closesPrompts: closesPrompts(kase),
    grantsLoaded: kase.grants_unavailable !== true,
    nameHolds: true,
    manifest: kase.manifest,
    swarmManifest: kase.swarm_manifest,
    vaultMeta: kase.vault_meta,
    accounts: kase.accounts,
    readiness: kase.readiness ?? { ok: true },
    unlocked: kase.vault !== 'locked',
    grants: structuredClone(kase.grants ?? connected(kase.origin, kase.clock)),
    feeds: kase.feeds ?? null,
    events: [],
    // The core's requests main made, each with the method it carried.
    coreCalls: [],
    ipc: new Map(),
    abortPage: null,
  };
  // How the node answers a subscription's socket: a refusal it closes with.
  node.socketClose = kase.websocket_close || null;
  node.abortPage = () => world.abortPage?.();
  return world;
}

/**
 * The owner of the key site `site` signs with under its active identity in
 * the feed store's `entry`, as the core reads it (fc-swarm-provider's
 * `FeedStore::active_signer`): the Bee wallet's, a publisher key's at its
 * index, or the site's own key (#1155); lowercase, as the core records a
 * rule's signer. Null for a site with no active identity that can sign.
 */
function activeSigner(entry, site, keys) {
  if (!entry || typeof entry !== 'object') return null;
  const active = entry.activeIdentityId ? entry.identities?.[entry.activeIdentityId] : null;
  const identity =
    active ||
    (entry.identityMode
      ? { mode: entry.identityMode, publisherKeyIndex: entry.publisherKeyIndex ?? null, siteKey: entry.siteKey ?? null }
      : null);
  if (!identity) return null;
  const mode = identity.mode || identity.identityMode;
  let address = null;
  if (mode === 'bee-wallet') address = keys.bee.address;
  else if (mode === 'app-scoped' && typeof identity.publisherKeyIndex === 'number') {
    address = Number.isInteger(identity.publisherKeyIndex) ? (keys.publishers.get(identity.publisherKeyIndex)?.address ?? null) : null;
  } else if (mode === 'app-scoped') {
    const { site: keySite, index } = identity.siteKey || {};
    if (typeof keySite === 'string' && keySite && Number.isInteger(index) && index >= 0) {
      address = require('./site-publisher-keys').sitePublisherAddress(keys.mnemonic, keySite, index);
    }
  }
  return address ? address.toLowerCase() : null;
}

/**
 * The signer each feed or signing rule on in `grants` covers, recorded as a
 * user's grant through the core records it (freedom-cored 0.49.0,
 * freedom-core #753; its own harness's `swarm_world::with_signers`): the
 * owner of the site's active identity's key in the case's feed store. The
 * vectors run the reference's rules, which cover whatever signer the site
 * has; the core's cover the signer they were turned on for, which these
 * are. A site with no identity that can sign keeps the rule with none. A
 * grant that names its own signer field keeps it.
 */
function withSigners(grants, feedsText, keys) {
  let feeds;
  try {
    feeds = typeof feedsText === 'string' ? JSON.parse(feedsText) : null;
  } catch {
    feeds = null;
  }
  const out = structuredClone(grants);
  if (!out || typeof out !== 'object' || !keys) return out;
  for (const [site, entry] of Object.entries(out)) {
    if (!entry || typeof entry !== 'object') continue;
    const owner = activeSigner(feeds?.origins?.[site], site, keys);
    for (const [flag, field] of [
      ['feeds', 'feedsSigner'],
      ['signing', 'signingSigner'],
    ]) {
      // A case's own binding (an owner, null, or one meant to mismatch)
      // stays as it wrote it.
      if (entry.autoApprove?.[flag] === true && !Object.hasOwn(entry, field)) entry[field] = owner;
    }
  }
  return out;
}

/** The grants file the core loads, as swarm-permissions.js's schema writes it, each rule's signer recorded. */
function writeGrants(world, keys) {
  fs.writeFileSync(
    path.join(world.dir, 'swarm-permissions.json'),
    JSON.stringify(withSigners(world.grants, world.feeds, keys), null, 2)
  );
}

/** The dispatchers over `deps` with the UI's boundaries scripted (swarm-run.js `dispatchersFor`). */
function dispatchersOver(world, deps) {
  const guest = { id: GUEST, isDestroyed: () => false };
  const { createSwarmDispatchers } = require(SRC_PATH('page/page-swarm.js'));
  return createSwarmDispatchers({
    guestContents: (id) => (id === GUEST ? guest : null),
    inCustody: () => world.custody,
    routeToSetup: (_requester, reason) => world.events.push({ route_to_setup: reason }),
    ...deps,
  });
}

/**
 * Loads main for the case, on a core of its own, and returns
 * `{ dispatchers, change, after, close, ... }`: the dispatchers
 * page-requests.js would call, the world's changes as the backend makes
 * them, the stores after, and the teardown.
 */
async function loadCore(world, { keys, binary }) {
  // The vault's template first, in the registry the case then drops.
  const root = await coreTemplate(binary, keys);
  jest.resetModules();
  mockBoundaries(world);
  copyDir(path.join(root, 'identity'), path.join(world.dir, 'identity'));
  // The vault's records (`vault-meta.json`, the core's: `vault_meta` is in
  // the hello's `store_moved`) as the case's world has them, as the
  // generator writes it (swarm-run.js); a case that lists accounts with no
  // meta has none.
  const metaFile = path.join(world.dir, 'identity', 'vault-meta.json');
  if (world.vaultMeta !== undefined) fs.writeFileSync(metaFile, JSON.stringify(world.vaultMeta, null, 2));
  else if (world.accounts !== undefined) fs.rmSync(metaFile, { force: true });
  writeGrants(world, keys);
  let client = null;
  let swarmShell = null;
  jest.doMock(SRC_PATH('core/core-process.js'), () => ({
    getCoreClient: () => client,
    getSwarmShell: () => swarmShell,
    isCoreRunning: () => Boolean(client),
  }));
  const { STORE_MOVED } = require(SRC_PATH('core/core-client.js'));
  client = startClient(binary, world.dir);
  // The teardown's, should the load fail past the core's start.
  world.stopCore = () => client.stop();
  // Each page request main sends the core, and what the core answered.
  const request = client.request.bind(client);
  client.request = async (method, params, ...rest) => {
    if (method !== 'swarm.request') return request(method, params, ...rest);
    const call = { method: params?.method?.string ?? null, approval: params?.approval ?? null };
    world.coreCalls.push(call);
    try {
      const reply = await request(method, params, ...rest);
      const answer = reply && typeof reply === 'object' && 'result' in reply && 'release' in reply ? reply.result : reply;
      call.answer = Object.keys(answer || {})[0] ?? null;
      return reply;
    } catch (err) {
      call.failed = err?.code ?? 'error';
      throw err;
    }
  };
  const { attachGrants } = require(SRC_PATH('core/grants.js'));
  attachGrants(client);
  const { registerSwarmShell } = require(SRC_PATH('core/swarm-shell.js'));
  swarmShell = registerSwarmShell(client, {
    publishReadiness: async () => {
      world.events.push({ readiness: 'publish' });
      if (world.readiness === 'throws') throw new Error('readiness failed');
      return world.readiness;
    },
  });
  const { getCoreRequests } = require(SRC_PATH('page/page-core-requests.js'));
  const coreRequests = getCoreRequests();
  client.handle('approval.recheck', (params, context) => coreRequests.recheck(params, context));
  const exits = [];
  const hello = await client.start();
  client.current.child.on('exit', (code, signal) => exits.push(code ?? signal));
  // The build's hello names swarm_stores, and the core takes it.
  if (!STORE_MOVED.includes('swarm_stores') || JSON.stringify(hello.store_moved) !== JSON.stringify([...STORE_MOVED])) {
    throw new Error(`the core's hello echoed ${JSON.stringify(hello.store_moved)} for ${JSON.stringify(STORE_MOVED)}`);
  }
  if (world.unlocked) await client.request('vault.unlock', { password_b64: b64(PASSWORD) }, shell);
  // The main wallet the core's vault always holds (index 0).
  const mainWallet = (await client.request('accounts.list', {}, shell)).wallets.find((w) => w.index === 0)?.address ?? null;
  const permissions = require(SRC_PATH('swarm/swarm-permissions.js'));
  await permissions.whenLoaded();
  const provider = require(SRC_PATH('swarm/swarm-provider-ipc.js'));
  provider.registerSwarmProviderIpc();
  const registry = require(SRC_PATH('swarm/subscription-registry.js'));
  const { antBackend } = require(SRC_PATH('swarm/bzz-protocol.js'));
  const { swarmCoreDependencies } = require(SRC_PATH('page/page-swarm-core.js'));
  const core = swarmCoreDependencies({
    coreClient: () => client,
    swarmShell: () => swarmShell,
    coreRequests,
    nodeBackend: () => antBackend(),
  });
  const key = world.key;
  // The grant's changes go to the core as main's own writes (`shell`), so
  // no user change follows them, as the generator changed its grant store
  // directly.
  async function change(changes) {
    for (const [what, value] of Object.entries(changes)) {
      if (what === 'custody') world.custody = value === true;
      else if (what === 'vault') {
        if (value === 'locked') await client.request('vault.lock', {}, shell);
        world.unlocked = value !== 'locked';
      } else if (what === 'name') world.nameHolds = value !== 'moved';
      else if (what === 'rule_off') await permissions.setAutoApprove(key, value, false, { source: 'manifest' });
      else if (what === 'messaging' && value === 'revoked') await permissions.revokeMessaging(key, { source: 'manifest' });
      else if (what === 'storage' && value === 'revoked') await permissions.revokeStorage(key, { source: 'manifest' });
      else if (what === 'connection' && value === 'revoked') await permissions.revokePermission(key, { source: 'manifest' });
      else if (what === 'act' && value === 'revoked') {
        // The site's ACT grants (#1187), as its permission screen removes
        // them: the core takes an ACT revoke from the chrome or the page.
        for (const { publicKey } of permissions.getActGrants(key)) await permissions.revokeActPublisher(key, publicKey);
      }
      else if (what === 'feed_access' && value === 'revoked') {
        await require(SRC_PATH('core/swarm-stores.js')).identities('revoke-feed-access', { origin: key }, { caller: 'chrome' });
      } else throw new Error(`no world change ${what}`);
    }
  }
  world.unlock = async () => {
    await client.request('vault.unlock', { password_b64: b64(PASSWORD) }, shell);
    world.unlocked = true;
  };
  const dispatchers = dispatchersOver(world, {
    ...core,
    // Main's grant mirror, which a case may find not loaded.
    grantsLoaded: async () => world.grantsLoaded !== false && (await permissions.whenLoaded()),
    execute: async (method, params, key2, meta, request) => {
      world.events.push({ service: method });
      if (world.atExecute) await change(world.atExecute);
      return core.execute(method, params, key2, meta, request);
    },
  });
  return {
    dispatchers,
    change,
    client,
    exits,
    mainWallet,
    after: async () => {
      const history = await require(SRC_PATH('core/swarm-stores.js')).history('list', {});
      return { feeds: readIf(path.join(world.dir, 'swarm-feeds.json')), history };
    },
    close: async () => {
      try {
        registry._reset?.();
      } finally {
        await client.stop();
      }
    },
  };
}

function readIf(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

// ---------------------------------------------------------------------------
// Playing a case.

/**
 * The page's answer as the vectors write it: `{ result }` or `{ error }`,
 * an error's message with the node's port replaced.
 */
function outcomeOf(value, node) {
  if (!value || typeof value !== 'object') return { answer: value };
  if ('error' in value) {
    const error = { ...value.error };
    if (typeof error.message === 'string') error.message = node.normalize(error.message);
    return { error };
  }
  return { result: value.result };
}

/**
 * An answer with each subscription id a step answered replaced by the one
 * the vectors recorded for it (`ids`: recorded to answered), in its
 * strings too: ids are random.
 */
function recordedIds(out, ids) {
  if (ids.size === 0) return out;
  const back = new Map([...ids].map(([recorded, answered]) => [answered, recorded]));
  const walk = (value) => {
    if (typeof value === 'string') {
      let text = value;
      for (const [answered, recorded] of back) text = text.split(answered).join(recorded);
      return text;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, walk(member)]));
    }
    return value;
  };
  return walk(out);
}

/** How many messages the document has been sent. */
const countDelivered = (world) => world.events.filter((e) => e.delivered).length;

/** Whether a step is a page's request through main's dispatcher. */
const viaDispatcher = (step) => typeof step.method === 'string' && step.page !== false;

/**
 * The verified walks a step's `read-data-verified` marks stand for, by
 * root (the node's `verifiedWalk`): each built from the root's
 * tree, with the reference's status for its join and what the node
 * streamed for the core's ranged read of it (`from`: the step's first node
 * request), whose leaves the walk checks. A behaviour case's step
 * (swarm-contract-cases.js) names its joins itself (`joins`: each root and
 * the status the reference's join of it is answered).
 */
function walksOf(step, node, from) {
  const joins = (step.requests || [])
    .filter((request) => request.deviation === 'read-data-verified')
    .map((request) => ({ root: request.path.slice('/bytes/'.length), status: request.status ?? null }));
  joins.push(...(step.joins || []));
  const walks = {};
  for (const { root, status } of joins) {
    const ranged = node.requests
      .slice(from)
      .find((r) => r.method === 'GET' && r.path === `/bytes/${root}` && r.headers.some(([name]) => name === 'range'));
    walks[root] = node.verifiedWalk(root, { status, served: ranged?.served ?? null });
  }
  return walks;
}

/**
 * Runs a `methods` case (or a contract case in the same form) on the core:
 * each step through main's dispatcher, as page-requests.js calls it.
 * Subscription ids are random, so a later step's params naming the id the
 * vectors recorded get the id the step before answered.
 */
async function runCase(kase, env) {
  const world = await worldOf(kase, env);
  world.key = kase.keyless ? null : kase.origin;
  world.atExecute = kase.at_execute;
  // The stores' own console lines (swarm-permissions.js and
  // permission-manifests.js log there) stay out of the run's output.
  const consoleWas = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  Object.assign(console, { log() {}, warn() {}, error() {}, info() {} });
  const undo = world.node.install();
  let loaded = null;
  const record = { steps: [], window: { from: Date.now(), to: null } };
  world.node.retime = {
    seconds: Math.floor(kase.clock / 1000),
    from: Math.floor(record.window.from / 1000) - 2,
    now: () => Date.now(),
  };
  try {
    loaded = await loadCore(world, env);
    world.node.onWorld = (changes) => loaded.change(changes);
    const ids = new Map();
    // One request through the dispatcher, as page-requests.js makes it.
    const dispatchOne = async (step, k) => {
      let params = step.plain !== undefined ? step.plain : heldOf(step.params, step.parts || []);
      if (params && typeof params === 'object' && typeof params.subscriptionId === 'string' && ids.has(params.subscriptionId)) {
        params = { ...params, subscriptionId: ids.get(params.subscriptionId) };
      }
      world.stepMethod = step.method;
      const dispatch = loaded.dispatchers[`swarm:${step.method}`];
      if (!dispatch) return { error: { code: -32601, message: 'no dispatcher' } };
      const key = kase.keyless ? null : (step.origin ?? kase.origin);
      const { context, after, answered, drained } = pageContext(world, { method: step.method, params, key, id: k + 1 });
      const value = await dispatch(context);
      answered(value);
      // The answer's waiters run first (a claimed `connect` queues its
      // delivery once its answer is in), then the queue is read.
      await Promise.resolve();
      await drained();
      if (after()) await after()();
      const recorded = step.result?.subscriptionId;
      if (recorded && typeof value?.result?.subscriptionId === 'string') ids.set(recorded, value.result.subscriptionId);
      return value;
    };
    for (const [k, step] of kase.steps.entries()) {
      const before = world.node.requests.length;
      const eventsBefore = world.events.length;
      const sentBefore = world.coreCalls.length;
      let out;
      if (step.concurrent) {
        // Requests the page makes at once: each answer, in the step's order.
        const values = await Promise.all(step.concurrent.map((one) => dispatchOne(one, k)));
        out = { answers: values.map((value) => recordedIds(outcomeOf(value, world.node), ids)) };
      } else if (step.socket) {
        // The node sends a frame on every open subscription socket.
        out = { delivered: await world.node.sendOnSockets(step.socket.message, () => countDelivered(world)) };
      } else if (!viaDispatcher(step)) {
        record.steps.push({ skipped: 'not a page request through the dispatcher' });
        continue;
      } else {
        // A step's own clock is the reference's: the core keeps its own,
        // whose times compareCase holds to the run's window.
        out = recordedIds(outcomeOf(await dispatchOne(step, k), world.node), ids);
      }
      record.steps.push({
        ...out,
        requests: world.node.requests.slice(before).map((r) => requestRecord(r, world.node)),
        prompts: world.events
          .slice(eventsBefore)
          .filter((e) => e.prompt)
          .map((e) => e.prompt),
        events: world.events.slice(eventsBefore).map((e) => recordedIds(e, ids)),
        sent: world.coreCalls.slice(sentBefore),
        walks: walksOf(step, world.node, before),
      });
    }
    record.window.to = Date.now();
    record.websockets = world.node.websockets;
    record.after = await loaded.after();
    if (loaded.exits?.length) record.exits = [...loaded.exits];
    if (loaded.mainWallet) record.mainWallet = loaded.mainWallet;
    return record;
  } finally {
    try {
      if (loaded) await loaded.close();
      else await world.stopCore?.();
    } finally {
      undo();
      Object.assign(console, consoleWas);
      await world.node.stop();
      fs.rmSync(world.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

module.exports = {
  contractVectors,
  coredBinary,
  removeCoreTemplate,
  runCase,
  viaDispatcher,
};

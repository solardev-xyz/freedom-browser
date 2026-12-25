/**
 * Swarm's `connect` and `disconnect` through main's real request lifecycle
 * (page-requests.js: documents, prompts, answers, `whenAnswered` and the
 * key's event queue, `inGrantOrder`), on main's real lock, mirror, manifest
 * check and decide, with the core's manifest store scripted (freedom-core
 * design 0011, "Events"; design 0015, D6).
 *
 * Codex's reviews of #1636 (A1, A3): a connection the core confirms is told
 * once, for the request that claims it. The claim waits for main's answer
 * to that request outside the key's event queue (no document's end cancels
 * it, and the site's other events don't wait on it), then queues the
 * delivery in the key's order: to the document that asked if the answer
 * reached it, a result or an error, then to every other live document of
 * the site. A removal confirmed before the delivery starts supersedes it,
 * so nothing tells a connection that is gone.
 */

const mockHandlers = new Map();
jest.mock('electron', () => ({
  app: { getPath: () => require('os').tmpdir() },
  ipcMain: { handle: (channel, handler) => mockHandlers.set(channel, handler), removeHandler: () => {} },
  webContents: { fromId: () => null },
  session: { defaultSession: { partition: 'default' }, fromPartition: (partition) => ({ partition }) },
}));
jest.mock('../private/private-windows', () => ({
  getPartitionForWebContents: () => null,
  isPrivateWebContents: () => false,
}));
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../identity-manager', () => ({
  getBeeWalletAddress: async () => null,
  getPublisherAddress: async () => null,
  getDerivedWallets: async () => [],
}));
jest.mock('../swarm/bzz-protocol', () => ({ handleBzzRequest: jest.fn() }));
const mockCore = { client: null };
jest.mock('../core/core-process', () => ({ getCoreClient: () => mockCore.client }));

const { EventEmitter } = require('events');
const { pageApprovals } = require('../../../test/helpers/page-approvals');
const { useSimulatedGrantCore, attachedCoreClient } = require('../../../test/helpers/simulated-grant-core');
const { readPlain, writeTyped } = require('../core/swarm-typed');
const { createPageDocuments } = require('./page-documents');
const { createPageRequests } = require('./page-requests');
const { createSwarmDispatchers, registerSwarmPageEvents } = require('./page-swarm');
const permissions = require('../swarm/swarm-permissions');
const IPC = require('../../shared/ipc-channels');

for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});

const CHROME_URL = 'file:///app/src/renderer/index.html';
const KEY = `bzz://${'c'.repeat(64)}`;
const EVENT = { origin: KEY };

let nextId = 1;
let nextNonce = 1;
const nonce = () => (nextNonce++).toString(16).padStart(32, '0');
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A tab guest: a webview hosted by chrome window `window`; every page event its frame was sent. */
class Guest extends EventEmitter {
  constructor({ window = 1 } = {}) {
    super();
    this.id = nextId++;
    this.window = window;
    this.hostWebContents = { id: 500 + window, isDestroyed: () => false, mainFrame: { url: CHROME_URL } };
    this.destroyed = false;
    this.delivered = [];
    this.mainFrame = this.frame('about:blank');
  }

  frame(url) {
    return {
      url,
      frameTreeNodeId: 1000 + this.id,
      processId: 1,
      routingId: this.id,
      detached: false,
      send: jest.fn((_channel, message) => this.delivered.push(message)),
    };
  }

  isDestroyed() {
    return this.destroyed;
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

const eventFrom = (guest) => ({ sender: guest, senderFrame: guest.mainFrame });

let grants;
let events;

function setup() {
  const guests = new Map();
  const sent = [];
  const documents = createPageDocuments({
    isPrivateWebContents: () => false,
    isChromeIndexUrl: (url) => url === CHROME_URL,
    isAgentPage: () => false,
    windowIdOf: (contents) => contents.window,
    resolveEnsContent: async () => ({ type: 'not_found' }),
  });
  const requests = createPageRequests({
    documents,
    webContentsFromId: (id) => guests.get(id),
    dispatchers: createSwarmDispatchers({
      identityWalletEnabled: () => true,
      execute: async (method) => ({ result: { method } }),
      guestContents: () => ({ isDestroyed: () => false }),
      inCustody: () => false,
    }),
    hooks: {},
    setTimer: () => ({}),
    clearTimer: () => {},
    chromeWindowOf: (contents) => (contents?.id >= 500 ? contents.id - 500 : null),
    sendToWindow: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
    approvals: pageApprovals((windowId, channel, payload) => sent.push([windowId, channel, payload])),
    watchWindow: () => {},
  });
  const stopEvents = registerSwarmPageEvents(requests);

  function greet(guest) {
    const n = nonce();
    expect(requests.hello(eventFrom(guest), { nonce: n }).ok).toBe(true);
    return {
      guest,
      ask: (method, params = {}) => requests.request(eventFrom(guest), { nonce: n, provider: 'swarm', method, params }),
      // What this document heard: the Swarm events main sent it.
      heard: () => guest.delivered.filter((m) => m.nonce === n).map((m) => [m.event, m.data]),
    };
  }

  function tab(path, window) {
    const guest = new Guest({ window });
    guests.set(guest.id, guest);
    requests.track(guest);
    guest.commit(`${KEY}/${path}`);
    const page = greet(guest);
    requests.foreground({ sender: { id: 500 + window } }, { guest: guest.id });
    return page;
  }

  const prompts = (windowId) => sent.filter(([w, c]) => w === windowId && c === 'page:prompt').map(([, , p]) => p);
  async function shown(kind, windowId) {
    await flush();
    const prompt = prompts(windowId).at(-1);
    expect(prompt?.kind).toBe(kind);
    return prompt;
  }
  const decide = (windowId, handle, approve, choices = {}) => requests.decideInWindow(windowId, { handle, approve, choices });

  return { requests, tab, shown, decide, stopEvents };
}

/**
 * The core's manifest store for the site: page A's check needs no sheet;
 * page B's, after a redeploy, drops the old manifest's last owner of the
 * connection (its change event in the same read) and asks a sheet; "Connect,
 * but ask each time" connects the site only if it is disconnected; the
 * chrome's Disconnect removes the connection, its change event after its
 * answer.
 */
function redeployCore() {
  const answer = (value) => ({ result_typed: writeTyped(value) });
  const connectedNow = () => Boolean(JSON.parse(grants.file('swarm'))[KEY]);
  return {
    async request(method, params) {
      if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
      if (params.op === 'release') return answer(null);
      const key = readPlain(params.key ?? params.origin);
      if (params.op === 'check') {
        if (new URL(readPlain(params.url)).pathname === '/a') return answer({ kind: 'ready' });
        await grants.revoke({ store: 'swarm', key, what: 'grant' }, null);
        events.changed('swarm', key);
        return answer({ kind: 'consent', token: 'b', model: { origin: key, name: 'Notes', changed: ['messaging'] } });
      }
      if (params.op === 'decide') {
        if (!connectedNow()) {
          await grants.grant({ store: 'swarm', change: { op: 'connect', key } }, null);
          events.changed('swarm', key);
        }
        return answer({ allowed: true, mode: readPlain(params.outcome) });
      }
      if (params.op === 'disconnect') {
        await grants.revoke({ store: 'swarm', key, what: 'grant' }, null);
        setImmediate(() => events.changed('swarm', key));
        return answer({ origin: key });
      }
      throw new Error(`no ${params.op} here`);
    },
  };
}

beforeAll(() => {
  require('../swarm/permission-manifests').registerPermissionManifestIpc();
});

beforeEach(async () => {
  grants = await useSimulatedGrantCore();
  events = attachedCoreClient();
  mockCore.client = redeployCore();
  // The site, connected through its manifest, publish its rule.
  await grants.grant({ store: 'swarm', change: { op: 'connect', key: KEY } }, null);
  await grants.grant({ store: 'swarm', change: { op: 'flag', flag: 'publish', key: KEY } }, null);
  expect(await permissions.readBack(KEY)).toBe(true);
});

/**
 * Codex's sequence: A connected, its eager check cached; B's messaging read
 * checks the redeployed manifest, which drops the connection and shows a
 * sheet; A asks to connect, its prompt open; B picks "Connect, but ask each
 * time", which reconnects and claims the connection, then waits at its
 * messaging prompt; A approves and finds the connection.
 */
async function reconnectedByB(env) {
  const a = env.tab('a', 1);
  const b = env.tab('b', 2);
  expect(await a.ask('swarm_requestAccess')).toEqual({ result: { method: 'swarm_requestAccess' } });
  const bAsks = b.ask('swarm_getMessagingIdentity');
  const sheet = await env.shown('swarm.manifest', 2);
  // The prune told both pages.
  expect(a.heard()).toEqual([['disconnect', EVENT]]);
  expect(b.heard()).toEqual([['disconnect', EVENT]]);
  const aAsks = a.ask('swarm_requestAccess');
  const connect = await env.shown('swarm.connect', 1);
  env.decide(2, sheet.handle, true, { outcome: 'individual' });
  const messaging = await env.shown('swarm.messaging', 2);
  expect(permissions.getPermission(KEY)).not.toBeNull();
  env.decide(1, connect.handle, true);
  expect(await aAsks).toEqual({ result: { method: 'swarm_requestAccess' } });
  await flush();
  return { a, b, bAsks, messaging };
}

test('the connection B claimed is told to A once B navigates away without answering its messaging prompt', async () => {
  const env = setup();
  try {
    const { a, b, bAsks } = await reconnectedByB(env);
    // B's request has no answer yet: nothing told of the reconnection.
    expect(a.heard()).toEqual([['disconnect', EVENT]]);
    b.guest.commit(`${KEY}/elsewhere`);
    expect(await bAsks).toEqual({ gone: true });
    await flush();
    expect(a.heard()).toEqual([
      ['disconnect', EVENT],
      ['connect', EVENT],
    ]);
    // B's old document heard nothing more.
    expect(b.heard()).toEqual([['disconnect', EVENT]]);
    expect(permissions.getPermission(KEY)).not.toBeNull();
  } finally {
    env.stopEvents();
  }
});

test('B rejecting its messaging prompt tells every page the reconnection once', async () => {
  const env = setup();
  try {
    const { a, b, bAsks, messaging } = await reconnectedByB(env);
    env.decide(2, messaging.handle, false);
    expect((await bAsks).error).toMatchObject({ code: 4001 });
    await flush();
    expect(a.heard()).toEqual([
      ['disconnect', EVENT],
      ['connect', EVENT],
    ]);
    // B's answer was an error: the other pages hear it, B too as a live
    // document of the site, once.
    expect(b.heard()).toEqual([
      ['disconnect', EVENT],
      ['connect', EVENT],
    ]);
  } finally {
    env.stopEvents();
  }
});

test('a manifest Disconnect in A before B answers supersedes the connection B claimed: no connect for a connection that is gone', async () => {
  const env = setup();
  try {
    const { a, b, bAsks, messaging } = await reconnectedByB(env);
    await mockHandlers.get(IPC.SWARM_MANIFEST_DISCONNECT)({}, KEY);
    await flush();
    expect(permissions.getPermission(KEY)).toBeNull();
    env.decide(2, messaging.handle, false);
    await bAsks;
    await flush();
    // In the key's order: the pending connect, superseded, sends nothing;
    // the removal after it is told.
    expect(a.heard()).toEqual([
      ['disconnect', EVENT],
      ['disconnect', EVENT],
    ]);
    expect(b.heard()).toEqual([
      ['disconnect', EVENT],
      ['disconnect', EVENT],
    ]);
    expect(permissions.getPermission(KEY)).toBeNull();
  } finally {
    env.stopEvents();
  }
});

// Codex's second look at #1636 (A3): the key's event queue is shared with
// the site's wallet and Radicle events, so a `connect` waiting on a
// request's answer waits outside it. While B's messaging prompt is left open
// (B's claim still waiting), A's wallet disconnect and a fresh Swarm grant
// in A reach A at once; once B answers, nothing more comes, B's claim
// superseded by A's removal.
test("A's wallet disconnect and a fresh Swarm grant reach A at once while B's prompt waits; nothing more once B answers", async () => {
  const env = setup();
  const { createPageEvents } = require('./page-events');
  const wallet = createPageEvents({ requests: () => env.requests, getDerivedWallets: async () => [], normalizeKey: (key) => key });
  try {
    const { a, b, bAsks, messaging } = await reconnectedByB(env);
    // The site's wallet disconnected in A: its pages hear it now.
    await wallet.grantChanged({ key: KEY, walletIndex: null });
    await flush();
    expect(a.heard()).toEqual([
      ['disconnect', EVENT],
      ['accountsChanged', []],
    ]);
    // A's banner Disconnect, then a fresh Connect in A, approved.
    await mockHandlers.get(IPC.SWARM_MANIFEST_DISCONNECT)({}, KEY);
    await flush();
    const again = a.ask('swarm_requestAccess');
    const connect = await env.shown('swarm.connect', 1);
    env.decide(1, connect.handle, true);
    expect(await again).toEqual({ result: { method: 'swarm_requestAccess' } });
    await flush();
    const told = [
      ['disconnect', EVENT],
      ['accountsChanged', []],
      ['disconnect', EVENT],
      ['connect', EVENT],
    ];
    expect(a.heard()).toEqual(told);
    expect(b.heard()).toEqual(told);
    // B answers at last: its claim was superseded, and nothing is told twice.
    env.decide(2, messaging.handle, false);
    await bAsks;
    await flush();
    expect(a.heard()).toEqual(told);
    expect(b.heard()).toEqual(told);
    expect(permissions.getPermission(KEY)).not.toBeNull();
  } finally {
    env.stopEvents();
  }
});

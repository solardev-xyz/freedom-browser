// Page prompts: main holds them, shows one per window (the oldest of the tab
// in front), and takes a decision only for the handle it shows (freedom-core
// design 0011, "Requests and handles" and "The prompt protocol"; PRQ-4).

// The LDG-3 PR 10 sends at the end run main's own page step
// (page-core-sends.js) and transaction service; the chain (its nonce and
// the broadcast) and the intent store are stand-ins, which nothing else
// here reaches.
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockChain = { pending: 5n, broadcasts: [] };
jest.mock('../networks/chain-data', () => ({
  request: jest.fn(async (_chainId, method) => {
    if (method !== 'eth_getTransactionCount') throw new Error(`no ${method} here`);
    return { result: '0x' + mockChain.pending.toString(16), source: 'test' };
  }),
  broadcastRawTransaction: jest.fn(async (_chainId, raw) => {
    mockChain.broadcasts.push(raw);
    return { result: require('ethers').keccak256(raw), source: 'test' };
  }),
}));
const mockStore = {
  ready: Promise.resolve(),
  heldNonces: jest.fn(async () => []),
  commit: jest.fn(),
  handoff: jest.fn(async (intentId) => {
    const { hash, raw } = mockStore.commit.mock.calls.at(-1)[0];
    return { handoffId: `handoff-${intentId}`, hash, raw };
  }),
  outcome: jest.fn(async () => ({})),
};
jest.mock('../wallet/intent-store', () => ({ getIntentStore: () => mockStore, closedText: () => 'closed' }));
jest.mock('../wallet/chains', () => ({ getTxExplorerUrl: () => null }));

const { pageApprovals } = require('../../../test/helpers/page-approvals');
const { EventEmitter } = require('events');
const { createPageDocuments } = require('./page-documents');
const { createPageRequests } = require('./page-requests');

const CHROME_URL = 'file:///app/src/renderer/index.html';
const DAPP_A = `bzz://${'a'.repeat(64)}/`;
const DAPP_B = `bzz://${'b'.repeat(64)}/`;
const DAPP_C = `bzz://${'c'.repeat(64)}/`;
const TIMED_OUT = { error: { message: 'Request timed out' } };
const PENDING = { error: { code: -32002, message: 'Another wallet request is already pending' } };

let nextId = 1;
let nextNonce = 1;
const nonce = () => (nextNonce++).toString(16).padStart(32, '0');
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A chrome window's webContents: the sender of its prompt channels. */
const chromeOf = (windowId) => ({ id: 500 + windowId });

class Guest extends EventEmitter {
  constructor({ window = 1 } = {}) {
    super();
    this.id = nextId++;
    this.window = window;
    this.hostWebContents = { id: 500 + window, isDestroyed: () => false, mainFrame: { url: CHROME_URL } };
    this.destroyed = false;
    this.mainFrame = { url: 'about:blank', frameTreeNodeId: 1000 + this.id, processId: 1, routingId: this.id, detached: false, send: jest.fn() };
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
    this.mainFrame = { ...this.mainFrame, url, detached: false, send: jest.fn() };
    this.emit('did-frame-navigate', {}, url, 200, 'OK', true, 1, this.mainFrame.routingId);
  }

  destroy() {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

function manualTimers() {
  const timers = [];
  return {
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    fire(ms) {
      for (const timer of timers.filter((t) => t.ms === ms && !t.cleared)) {
        timer.cleared = true;
        timer.fn();
      }
    },
    live: () => timers.filter((t) => !t.cleared).map((t) => t.ms),
  };
}

// Test dispatchers: each asks the user, and answers what was decided, as a
// moved method does. Effects are recorded so a test can see none happened.
function promptingDispatchers(effects) {
  const ask = (kind) => async (context) => {
    const decision = await context.prompt({
      kind,
      view: { note: kind },
      choices: (raw) => (Number.isInteger(raw.walletIndex) ? { walletIndex: raw.walletIndex } : null),
    });
    if (decision.error) return { error: decision.error };
    if (decision.closed) return { error: { code: 4001, message: `closed: ${decision.closed}` } };
    if (!decision.approve) return { error: { code: 4001, message: 'User rejected the request' } };
    effects.push({ key: context.requester.key, kind, choices: decision.choices });
    return { result: { key: context.requester.key, choices: decision.choices } };
  };
  return {
    'ethereum:eth_requestAccounts': ask('eth.connect'),
    'swarm:swarm_requestAccess': ask('swarm.connect'),
  };
}

function setup({ dispatchers = {}, approvals = undefined } = {}) {
  const guests = new Map();
  const documents = createPageDocuments({
    isPrivateWebContents: () => false,
    isChromeIndexUrl: (url) => url === CHROME_URL,
    isAgentPage: () => false,
    windowIdOf: (contents) => contents.window,
    resolveEnsContent: async () => ({ type: 'not_found' }),
  });
  const sent = []; // [window, channel, payload]
  const effects = [];
  const timers = manualTimers();
  const trace = [];
  const closedWindows = new Map();
  const requests = createPageRequests({
    documents,
    webContentsFromId: (id) => guests.get(id),
    dispatchers: { ...promptingDispatchers(effects), ...dispatchers },
    hooks: { onTrace: (entry) => trace.push(entry) },
    // The window's approvals document: what it shows lands in `sent` too.
    approvals: approvals ?? pageApprovals((windowId, channel, payload) => sent.push([windowId, channel, payload])),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    chromeWindowOf: (contents) => (Number.isInteger(contents?.id) && contents.id >= 500 ? contents.id - 500 : null),
    sendToWindow: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
    watchWindow: (windowId, onClosed) => closedWindows.set(windowId, onClosed),
  });

  function tab({ url = DAPP_A, window = 1 } = {}) {
    const guest = new Guest({ window });
    guests.set(guest.id, guest);
    requests.track(guest);
    guest.commit(url);
    return greet(guest);
  }

  function greet(guest) {
    const n = nonce();
    expect(requests.hello({ sender: guest, senderFrame: guest.mainFrame }, { nonce: n }).ok).toBe(true);
    return {
      guest,
      nonce: n,
      ask: (method, provider = method.startsWith('swarm_') ? 'swarm' : 'ethereum') =>
        requests.request({ sender: guest, senderFrame: guest.mainFrame }, { nonce: n, provider, method, params: [] }),
    };
  }

  const front = (windowId, guest) =>
    requests.foreground({ sender: chromeOf(windowId) }, { guest: guest === null ? null : guest.id });
  const decide = (windowId, handle, approve = true, choices = { walletIndex: 0 }) =>
    requests.decideInWindow(windowId, { handle, approve, choices });
  const messages = (channel, windowId = 1) =>
    sent.filter(([w, c]) => w === windowId && c === channel).map(([, , payload]) => payload);
  const handleOf = (guest, windowId = guest.window) =>
    messages('page:prompt-pending', windowId).filter((m) => m.guest === guest.id).map((m) => m.handle);

  return { requests, documents, guests, sent, effects, timers, trace, closedWindows, tab, greet, front, decide, messages, handleOf };
}

describe('a background tab\'s prompt waits (0011 PRQ-4)', () => {
  test('a guest not in front gets page:prompt-pending and no page:prompt until its tab is reported in front', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    const answer = b.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(b.guest);
    expect(handle).toMatch(/^[0-9a-f]{64}$/);
    expect(env.messages('page:prompt-pending')).toEqual([{ handle, guest: b.guest.id }]);
    expect(env.messages('page:prompt')).toEqual([]);
    // Its deadline runs while it waits.
    expect(env.timers.live()).toContain(60_000);
    env.front(1, b.guest);
    expect(env.messages('page:prompt')).toEqual([
      {
        handle,
        guest: b.guest.id,
        kind: 'eth.connect',
        site: { key: `bzz://${'b'.repeat(64)}`, label: `bzz://${'b'.repeat(64)}` },
        view: { note: 'eth.connect' },
      },
    ]);
    // Shown: no deadline from now on.
    expect(env.timers.live()).toEqual([]);
    expect(await env.decide(1, handle)).toEqual({ ok: true });
    expect(await answer).toEqual({ result: { key: `bzz://${'b'.repeat(64)}`, choices: { walletIndex: 0 } } });
    expect(env.messages('page:prompt-closed')).toEqual([{ handle, reason: 'decided' }]);
  });

  test('a window with no report holds every prompt', async () => {
    const env = setup();
    const a = env.tab();
    a.ask('eth_requestAccounts');
    await flush();
    expect(env.handleOf(a.guest)).toHaveLength(1);
    expect(env.messages('page:prompt')).toEqual([]);
  });

  test.each([
    ['its document navigates', (env, page) => page.guest.commit(DAPP_C), 'navigated'],
    ['its tab closes', (env, page) => page.guest.destroy(), 'closed'],
  ])('a held prompt closes when %s, with its badge and count, and nothing shows it later', async (_name, close, reason) => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    b.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(b.guest);
    close(env, b);
    await flush();
    expect(env.messages('page:prompt-closed')).toEqual([{ handle, reason }]);
    env.front(1, b.guest);
    expect(env.messages('page:prompt')).toEqual([]);
    expect(await env.decide(1, handle)).toEqual({ ok: false, reason: 'closed' });
    expect(env.effects).toEqual([]);
    expect(env.requests.stats().handles).toBe(0);
  });

  test('a held prompt closes at its deadline: the page hears "Request timed out", a later report shows nothing, and a decision does nothing', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    const answer = b.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(b.guest);
    env.timers.fire(60_000);
    expect(await answer).toEqual(TIMED_OUT);
    expect(env.messages('page:prompt-closed')).toEqual([{ handle, reason: 'expired' }]);
    env.front(1, b.guest);
    expect(env.messages('page:prompt')).toEqual([]);
    expect(await env.decide(1, handle)).toEqual({ ok: false, reason: 'closed' });
    expect(env.effects).toEqual([]);
  });

  test('a held prompt closes with its window', async () => {
    const env = setup();
    const a = env.tab({ window: 2 });
    env.front(2, null);
    a.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(a.guest);
    // A window's guests go with it.
    a.guest.destroy();
    env.closedWindows.get(2)();
    expect(env.messages('page:prompt-closed', 2)).toEqual([{ handle, reason: 'closed' }]);
    expect(env.requests.promptState()).toEqual({});
  });
});

describe('several tabs', () => {
  test('the tab in front shows its oldest prompt, then its next', async () => {
    const env = setup();
    const a = env.tab();
    env.front(1, a.guest);
    const connect = a.ask('eth_requestAccounts');
    const access = a.ask('swarm_requestAccess');
    await flush();
    const [first, second] = env.handleOf(a.guest);
    expect(env.messages('page:prompt').map((m) => [m.handle, m.kind])).toEqual([[first, 'eth.connect']]);
    // Only the shown one can be decided.
    expect(await env.decide(1, second)).toEqual({ ok: false, reason: 'not-shown' });
    expect(await env.decide(1, first, false)).toEqual({ ok: true });
    expect(await connect).toEqual({ error: { code: 4001, message: 'User rejected the request' } });
    expect(env.messages('page:prompt').map((m) => [m.handle, m.kind])).toEqual([
      [first, 'eth.connect'],
      [second, 'swarm.connect'],
    ]);
    expect(await env.decide(1, second)).toEqual({ ok: true });
    expect((await access).result.choices).toEqual({ walletIndex: 0 });
  });

  test('a background tab\'s waiting prompt never refuses or replaces the tab in front\'s', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    b.ask('eth_requestAccounts');
    await flush();
    const front = a.ask('eth_requestAccounts');
    await flush();
    const [aHandle] = env.handleOf(a.guest);
    const [bHandle] = env.handleOf(b.guest);
    expect(env.messages('page:prompt').map((m) => m.handle)).toEqual([aHandle]);
    expect(await env.decide(1, aHandle)).toEqual({ ok: true });
    expect((await front).result.key).toBe(`bzz://${'a'.repeat(64)}`);
    // B's still waits, unshown, and its deadline still runs.
    expect(env.messages('page:prompt').map((m) => m.handle)).toEqual([aHandle]);
    expect(env.requests.promptState()[1]).toEqual({ front: a.guest.id, shown: null, open: [bHandle] });
  });

  test('one pending wallet prompt per document: the next request gets -32002, and the dApp can retry', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    const first = a.ask('eth_requestAccounts');
    await flush();
    expect(await a.ask('eth_requestAccounts')).toEqual(PENDING);
    // Another document's is its own.
    b.ask('eth_requestAccounts');
    await flush();
    expect(env.handleOf(b.guest)).toHaveLength(1);
    // Swarm's prompts keep their own limits.
    a.ask('swarm_requestAccess');
    await flush();
    expect(env.handleOf(a.guest)).toHaveLength(2);
    const [handle] = env.handleOf(a.guest);
    await env.decide(1, handle);
    await first;
    // Decided: the document may ask again.
    a.ask('eth_requestAccounts');
    await flush();
    expect(env.handleOf(a.guest)).toHaveLength(3);
  });
});

describe('switching away and back', () => {
  test('a shown prompt is hidden when another tab comes to the front, keeps its place with no deadline, and shows again', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    const answerA = a.ask('eth_requestAccounts');
    await flush();
    const [aHandle] = env.handleOf(a.guest);
    expect(env.messages('page:prompt').map((m) => m.handle)).toEqual([aHandle]);
    env.front(1, b.guest);
    expect(env.messages('page:prompt-hidden')).toEqual([{ handle: aHandle }]);
    // No deadline once shown, hidden again or not.
    env.timers.fire(60_000);
    await flush();
    expect(env.messages('page:prompt-closed')).toEqual([]);
    // B's oldest shows, if it has one.
    const answerB = b.ask('eth_requestAccounts');
    await flush();
    const [bHandle] = env.handleOf(b.guest);
    expect(env.messages('page:prompt').map((m) => m.handle)).toEqual([aHandle, bHandle]);
    // Back to A: B's is hidden and A's shows again.
    env.front(1, a.guest);
    expect(env.messages('page:prompt-hidden')).toEqual([{ handle: aHandle }, { handle: bHandle }]);
    expect(env.messages('page:prompt').map((m) => m.handle)).toEqual([aHandle, bHandle, aHandle]);
    expect(await env.decide(1, aHandle)).toEqual({ ok: true });
    expect((await answerA).result.key).toBe(`bzz://${'a'.repeat(64)}`);
    env.front(1, b.guest);
    expect(await env.decide(1, bHandle, false)).toEqual({ ok: true });
    expect((await answerB).error.code).toBe(4001);
  });

  test('a decision for A sent after the report of B is refused with nothing done; after switching back it counts', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    const answer = a.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(a.guest);
    // The chrome reports B, and A's click was already in flight.
    env.front(1, b.guest);
    expect(await env.decide(1, handle)).toEqual({ ok: false, reason: 'not-shown' });
    await flush();
    expect(env.effects).toEqual([]);
    expect(env.messages('page:prompt-closed')).toEqual([]);
    env.front(1, a.guest);
    expect(await env.decide(1, handle)).toEqual({ ok: true });
    expect((await answer).result.choices).toEqual({ walletIndex: 0 });
    expect(env.effects).toHaveLength(1);
  });

  test('a report of the same tab again changes nothing; a tab with no page hides the shown prompt', async () => {
    const env = setup();
    const a = env.tab();
    env.front(1, a.guest);
    a.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(a.guest);
    env.front(1, a.guest);
    expect(env.messages('page:prompt')).toHaveLength(1);
    expect(env.front(1, null)).toBe(true);
    expect(env.messages('page:prompt-hidden')).toEqual([{ handle }]);
    expect(await env.decide(1, handle)).toEqual({ ok: false, reason: 'not-shown' });
  });

  test('badges and the count follow open handles until page:prompt-closed', async () => {
    const env = setup();
    const a = env.tab();
    const b = env.tab({ url: DAPP_B });
    env.front(1, a.guest);
    a.ask('eth_requestAccounts');
    b.ask('eth_requestAccounts');
    await flush();
    const open = () => {
      const closed = new Set(env.messages('page:prompt-closed').map((m) => m.handle));
      return env.messages('page:prompt-pending').filter((m) => !closed.has(m.handle));
    };
    expect(open().map((m) => m.guest)).toEqual([a.guest.id, b.guest.id]);
    const [aHandle] = env.handleOf(a.guest);
    await env.decide(1, aHandle);
    expect(open().map((m) => m.guest)).toEqual([b.guest.id]);
    b.guest.commit(DAPP_C);
    expect(open()).toEqual([]);
  });
});

describe('forged decisions and reports are refused', () => {
  test('a decision from another window\'s chrome is refused for this window\'s handle', async () => {
    const env = setup();
    const a = env.tab();
    env.front(1, a.guest);
    a.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(a.guest);
    expect(await env.decide(2, handle)).toEqual({ ok: false, reason: 'closed' });
    expect(env.effects).toEqual([]);
    expect(env.requests.promptState()[1].shown).toBe(handle);
    // Neither does a decision that names no window.
    expect(await env.requests.decideInWindow(null, { handle, approve: true, choices: {} })).toEqual({
      ok: false,
      reason: 'not-a-window',
    });
  });

  test('a decision names no site: a payload with anything but a handle, a decision and the choices is refused', async () => {
    const env = setup();
    const a = env.tab();
    env.front(1, a.guest);
    const answer = a.ask('eth_requestAccounts');
    await flush();
    const [handle] = env.handleOf(a.guest);
    const decide = (payload) => env.requests.decideInWindow(1, payload);
    for (const payload of [
      { handle, approve: true, choices: { walletIndex: 0 }, site: 'https://other.example' },
      { handle, approve: true, choices: { walletIndex: 0 }, key: 'name.eth' },
      { handle, approve: true, choices: { walletIndex: 0 }, guest: a.guest.id },
      { handle, approve: 'yes' },
      { handle: 7, approve: true },
      [handle, true],
      null,
      { handle, approve: true, choices: 'all' },
      // Choices the kind doesn't take.
      { handle, approve: true, choices: { walletIndex: 'all' } },
    ]) {
      expect(await decide(payload)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(await decide({ handle: 'f'.repeat(64), approve: true, choices: {} })).toEqual({ ok: false, reason: 'closed' });
    expect(env.effects).toEqual([]);
    // The prompt is still there, and its decision acts on its own request.
    expect(await decide({ handle, approve: true, choices: { walletIndex: 3 } })).toEqual({ ok: true });
    expect(await answer).toEqual({ result: { key: `bzz://${'a'.repeat(64)}`, choices: { walletIndex: 3 } } });
    expect(env.effects).toEqual([{ key: `bzz://${'a'.repeat(64)}`, kind: 'eth.connect', choices: { walletIndex: 3 } }]);
    // A handle decides once.
    expect(await decide({ handle, approve: false })).toEqual({ ok: false, reason: 'closed' });
  });

  test('page:foreground from another window\'s chrome, naming a dead guest or another window\'s guest, or malformed, is ignored', async () => {
    const env = setup();
    const a = env.tab();
    const other = env.tab({ url: DAPP_B, window: 2 });
    env.front(1, null);
    a.ask('eth_requestAccounts');
    await flush();
    const ignored = [
      // Window 2's chrome names window 1's guest.
      () => env.requests.foreground({ sender: chromeOf(2) }, { guest: a.guest.id }),
      // Window 1's chrome names window 2's guest.
      () => env.requests.foreground({ sender: chromeOf(1) }, { guest: other.guest.id }),
      // A sender that is no window's chrome.
      () => env.requests.foreground({ sender: { id: 9 } }, { guest: a.guest.id }),
      () => env.requests.foreground({ sender: chromeOf(1) }, { guest: 99999 }),
      () => env.requests.foreground({ sender: chromeOf(1) }, { guest: String(a.guest.id) }),
      () => env.requests.foreground({ sender: chromeOf(1) }, { guest: a.guest.id, handle: 'x' }),
      () => env.requests.foreground({ sender: chromeOf(1) }, null),
    ];
    for (const report of ignored) expect(report()).toBe(false);
    expect(env.messages('page:prompt')).toEqual([]);
    expect(env.messages('page:prompt', 2)).toEqual([]);
    // A dead guest.
    const c = env.tab({ url: DAPP_C });
    c.guest.destroy();
    expect(env.front(1, c.guest)).toBe(false);
    expect(env.messages('page:prompt')).toEqual([]);
    // The real report shows it.
    expect(env.front(1, a.guest)).toBe(true);
    expect(env.messages('page:prompt')).toHaveLength(1);
  });
});

// A prompt's content can change while it is open (0011 "Rendering a page's
// data": the renderer's input delay starts again when it does, APS-1).
describe('update', () => {
  const { createPagePrompts, TEST_KIND, KIND_SET, WALLET_KINDS } = require('./page-prompts');
  const site = { key: DAPP_A, label: DAPP_A };

  function prompts() {
    const sent = [];
    const api = createPagePrompts({
      send: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
      markShown: () => true,
      decided: () => {},
    });
    return { api, sent };
  }

  test('the shown prompt shows again with its new view; a waiting one changes quietly', () => {
    const { api, sent } = prompts();
    api.foreground(1, 10);
    api.add({ handle: 'h1', record: {}, window: 1, guest: 10, document: '10:1', kind: 'eth.sign', site, view: { n: 1 } });
    api.add({ handle: 'h2', record: {}, window: 1, guest: 11, document: '11:1', kind: 'eth.sign', site, view: { n: 2 } });
    sent.length = 0;
    expect(api.update('h1', { n: 3 })).toBe(true);
    expect(sent).toEqual([[1, 'page:prompt', { handle: 'h1', guest: 10, kind: 'eth.sign', site, view: { n: 3 } }]]);
    expect(api.update('h2', { n: 4 })).toBe(true);
    expect(sent).toHaveLength(1);
    api.foreground(1, 11);
    expect(sent.at(-1)).toEqual([1, 'page:prompt', { handle: 'h2', guest: 11, kind: 'eth.sign', site, view: { n: 4 } }]);
    api.closed('h2', 'decided');
    expect(api.update('h2', { n: 5 })).toBe(false);
  });

  // #1599: a prompt's owner is told once, when the window's panel reports it
  // on screen (reportShown), never when the queue merely picks it, and never
  // for one that waited and closed unseen.
  test('onShown: on the panel\'s report for the prompt shown, once; never for a prompt picked but unreported', () => {
    const { api } = prompts();
    const firstShown = jest.fn();
    const waitingShown = jest.fn();
    api.foreground(1, 10);
    api.add({ handle: 'h1', record: {}, window: 1, guest: 10, document: '10:1', kind: 'eth.sign', site, view: {}, onShown: firstShown });
    api.add({ handle: 'h2', record: {}, window: 1, guest: 10, document: '10:2', kind: 'eth.sign', site, view: {}, onShown: waitingShown });
    // Picked and sent, not yet reported.
    expect(firstShown).not.toHaveBeenCalled();
    // A report for a prompt the window doesn't show counts for nothing.
    expect(api.reportShown(1, 'h2')).toBe(false);
    expect(api.reportShown(2, 'h1')).toBe(false);
    expect(api.reportShown(1, 'h1')).toBe(true);
    expect(firstShown).toHaveBeenCalledTimes(1);
    expect(api.reportShown(1, 'h1')).toBe(false);
    expect(firstShown).toHaveBeenCalledTimes(1);
    api.closed('h2', 'cancelled');
    api.closed('h1', 'decided');
    expect(waitingShown).not.toHaveBeenCalled();
  });

  test('onShown: a prompt that waited behind another is told once it comes up and is reported', () => {
    const { api } = prompts();
    const waitingShown = jest.fn();
    api.foreground(1, 10);
    api.add({ handle: 'h1', record: {}, window: 1, guest: 10, document: '10:1', kind: 'eth.sign', site, view: {} });
    api.add({ handle: 'h2', record: {}, window: 1, guest: 10, document: '10:2', kind: 'eth.sign', site, view: {}, onShown: waitingShown });
    api.closed('h1', 'decided');
    expect(waitingShown).not.toHaveBeenCalled();
    api.reportShown(1, 'h2');
    expect(waitingShown).toHaveBeenCalledTimes(1);
  });

  test('a window drained all together promotes nothing: the prompt behind the front one is never sent', () => {
    const { api, sent } = prompts();
    api.foreground(1, 10);
    api.add({ handle: 'h1', record: {}, window: 1, guest: 10, document: '10:1', kind: 'eth.sign', site, view: {} });
    api.add({ handle: 'h2', record: {}, window: 1, guest: 10, document: '10:2', kind: 'eth.sign', site, view: {} });
    sent.length = 0;
    api.closeWindow(1);
    expect(sent.filter(([, channel]) => channel === 'page:prompt')).toEqual([]);
  });

  test('the harness\'s kind is no production kind and no wallet kind', () => {
    expect(TEST_KIND).toBe('test.prompt');
    expect(KIND_SET.has(TEST_KIND)).toBe(false);
    expect(WALLET_KINDS.has(TEST_KIND)).toBe(false);
  });
});

// Codex, freedom-core #335: every open prompt's view is charged to its
// window and the browser, a page's prompt and the window's own alike (0011,
// "Bounds": "Prompt views").
describe('the prompt budget', () => {
  const {
    createPagePrompts,
    PROMPT_BUDGETS,
    MAX_SHOWN_VIEW_BYTES,
    LIMIT_EXCEEDED,
  } = require('./page-prompts');
  const { MAX_PARTED_VIEW_BYTES } = require('../approvals/approvals-document');
  const site = { key: DAPP_A, label: DAPP_A };
  const MiB = 1024 * 1024;
  const sizeOf = (view) => Buffer.byteLength(JSON.stringify(view), 'utf8');

  function prompts(budgets) {
    const sent = [];
    const traced = [];
    const api = createPagePrompts({
      send: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
      markShown: () => true,
      decided: () => {},
      trace: (entry) => traced.push(entry),
      ...(budgets ? { budgets } : {}),
    });
    let n = 0;
    const add = (window, view, extra = {}) =>
      api.add({ handle: `h${(n += 1)}`, record: null, window, guest: null, document: null, kind: 'wallet.send', site, view, ...extra });
    return { api, sent, traced, add };
  }

  test('the numbers: 64 prompts and 8 MiB a window, 256 and 16 MiB in the browser; a view over 4 MiB is not shown', () => {
    expect(PROMPT_BUDGETS).toEqual({ window: { count: 64, bytes: 8 * MiB }, browser: { count: 256, bytes: 16 * MiB } });
    expect(MAX_SHOWN_VIEW_BYTES).toBe(MAX_PARTED_VIEW_BYTES);
    expect(LIMIT_EXCEEDED).toEqual({ code: -32005, message: 'Limit exceeded' });
  });

  test('past a window\'s count or bytes, or the browser\'s, nothing opens and nothing is told; a close lets its charge go', () => {
    const { api, sent, traced, add } = prompts({ window: { count: 2, bytes: 1000 }, browser: { count: 3, bytes: 1500 } });
    const small = { n: 1 };
    expect(add(1, small)).not.toBeNull();
    expect(add(1, small)).not.toBeNull();
    // The window's count.
    sent.length = 0;
    expect(add(1, small)).toBeNull();
    expect(sent).toEqual([]);
    expect(traced.at(-1)).toMatchObject({ kind: 'prompt-over-budget', window: 1 });
    // The browser's count, from another window.
    expect(add(2, small)).not.toBeNull();
    expect(add(3, small)).toBeNull();
    expect(api.usage()).toEqual({ count: 3, bytes: 3 * sizeOf(small), windows: { 1: { count: 2, bytes: 14 }, 2: { count: 1, bytes: 7 } } });
    // Closed: its charge goes, and the next fits.
    api.closed('h1', 'decided');
    expect(api.usage().count).toBe(2);
    const big = { text: 'x'.repeat(900) };
    expect(add(3, big)).not.toBeNull();
    // The window's bytes, then the browser's.
    expect(add(3, { text: 'x'.repeat(200) })).toBeNull();
    api.closed('h2', 'decided');
    expect(add(2, { text: 'x'.repeat(600) })).toBeNull();
    expect(api.usage()).toEqual({
      count: 2,
      bytes: sizeOf(small) + sizeOf(big),
      windows: { 2: { count: 1, bytes: sizeOf(small) }, 3: { count: 1, bytes: sizeOf(big) } },
    });
    // Every prompt closed: nothing is charged.
    for (const handle of ['h4', 'h6']) api.closed(handle, 'decided');
    expect(api.usage()).toEqual({ count: 0, bytes: 0, windows: {} });
  });

  test('admitted first, then opened with that charge; let go if it never opens', () => {
    const { api } = prompts({ window: { count: 1, bytes: 1000 }, browser: { count: 4, bytes: 4000 } });
    const charge = api.admit(1, { view: { n: 1 } });
    expect(charge).not.toBeNull();
    expect(api.admit(1, { view: { n: 2 } })).toBeNull();
    api.release(charge);
    api.release(charge);
    expect(api.usage()).toEqual({ count: 0, bytes: 0, windows: {} });
    const again = api.admit(1, { view: { n: 3 } });
    const entry = api.add({ handle: 'h', record: null, window: 1, guest: null, document: null, kind: 'wallet.send', site, view: { n: 3 }, charge: again });
    expect(entry.charge).toBe(again);
    expect(api.usage().count).toBe(1);
    api.closed('h', 'decided');
    expect(api.usage().count).toBe(0);
  });

  test('a window\'s own prompt is charged the request it answers too; one the walk refuses never opens', () => {
    const { api } = prompts({ window: { count: 8, bytes: 10_000 }, browser: { count: 8, bytes: 10_000 } });
    const view = { n: 1 };
    // Its size (5,004 bytes), and 128 for each of its two values and one name.
    const charge = api.admit(1, { view, holds: { data: 'a'.repeat(5000) } });
    expect(charge).toMatchObject({ viewBytes: sizeOf(view), heldBytes: 5004 + 3 * 128 });
    expect(api.admit(1, { view, holds: { data: 'a'.repeat(5000) } })).toBeNull();
    // Past the walk's values, a type it doesn't take, or a view that can't
    // be serialized: refused.
    expect(api.admit(1, { view, holds: Array.from({ length: 10_001 }, () => 0) })).toBeNull();
    expect(api.admit(1, { view, holds: { when: new Date() } })).toBeNull();
    expect(api.admit(1, { view: { n: 1n } })).toBeNull();
    const cyclic = {};
    cyclic.self = cyclic;
    expect(api.admit(1, { view: cyclic })).toBeNull();
    expect(api.usage()).toMatchObject({ count: 1, bytes: sizeOf(view) + 5004 + 3 * 128 });
  });

  test('a view over 4 MiB is charged in full and not kept: the prompt shows null, the fixed error', () => {
    const { api, sent, add } = prompts();
    api.foreground(1, null);
    const huge = { text: 'x'.repeat(MAX_SHOWN_VIEW_BYTES) };
    const entry = add(1, huge);
    expect(entry.view).toBeNull();
    expect(entry.charge.viewBytes).toBe(sizeOf(huge));
    expect(api.usage().bytes).toBe(sizeOf(huge));
    expect(sent.at(-1)).toEqual([1, 'page:prompt', expect.objectContaining({ handle: entry.handle, view: null })]);
    // Within 4 MiB, kept as it is.
    const fits = { text: 'x'.repeat(MAX_SHOWN_VIEW_BYTES - 20) };
    expect(add(2, fits).view).toBe(fits);
    // Past the window's 8 MiB, never opened.
    expect(add(3, { text: 'x'.repeat(8 * MiB) })).toBeNull();
  });

  test('a changed view moves the charge; one that doesn\'t fit closes the prompt as cancelled', async () => {
    const cancelled = [];
    const sent = [];
    const api = createPagePrompts({
      send: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
      markShown: () => true,
      decided: () => {},
      cancel: (entry) => {
        cancelled.push(entry.handle);
        api.closed(entry.handle, 'cancelled');
      },
      budgets: { window: { count: 4, bytes: 1000 }, browser: { count: 4, bytes: 1000 } },
    });
    api.foreground(1, 10);
    const entry = api.add({ handle: 'h1', record: {}, window: 1, guest: 10, document: '10:1', kind: 'eth.sign', site, view: { n: 1 } });
    expect(api.update('h1', { text: 'x'.repeat(500) })).toBe(true);
    expect(api.usage().bytes).toBe(sizeOf({ text: 'x'.repeat(500) }));
    expect(api.update('h1', { n: 2 })).toBe(true);
    expect(api.usage().bytes).toBe(sizeOf({ n: 2 }));
    sent.length = 0;
    expect(api.update('h1', { text: 'x'.repeat(1000) })).toBe(false);
    expect(cancelled).toEqual(['h1']);
    expect(await entry.decision).toEqual({ closed: 'cancelled' });
    expect(sent.map(([, channel]) => channel)).toEqual(['page:prompt-closed']);
    expect(api.usage()).toEqual({ count: 0, bytes: 0, windows: {} });
    // Over 4 MiB in an update: charged, not kept.
    const roomy = createPagePrompts({ send: () => {}, markShown: () => true, decided: () => {} });
    const kept = roomy.add({ handle: 'h2', record: null, window: 1, guest: null, document: null, kind: 'wallet.send', site, view: { n: 1 } });
    expect(roomy.update('h2', { text: 'x'.repeat(MAX_SHOWN_VIEW_BYTES) })).toBe(true);
    expect(kept.view).toBeNull();
    expect(roomy.usage().bytes).toBe(sizeOf({ text: 'x'.repeat(MAX_SHOWN_VIEW_BYTES) }));
  });

  test('a closed window\'s own prompts close and let their charges go', () => {
    const { api, add } = prompts();
    add(1, { n: 1 });
    add(1, { n: 2 });
    add(2, { n: 3 });
    api.forgetWindow(1);
    expect(api.usage()).toEqual({ count: 1, bytes: sizeOf({ n: 3 }), windows: { 2: { count: 1, bytes: sizeOf({ n: 3 }) } } });
  });
});

// LDG-3's PR 10 (freedom-core design 0016, deviation `cancel`): on the core's
// Ledger backend, an approved request whose device step says it can be
// cancelled (`context.deviceWait()`) keeps Reject on the surface that
// decided it, and that Reject answers it rejected, aborting its signal.
describe('Reject while a Ledger waits (LDG-3 PR 10)', () => {
  const NOTICE = 'Cancelled. If your Ledger still shows the request, reject it there.';
  const REJECTED = { error: { code: 4001, message: 'User rejected the request' } };

  // A signature's device step: once approved, it says whether it can be
  // cancelled, and waits for the device or the request's signal.
  function deviceStep() {
    const step = { cancellable: true, started: false, aborted: false, answer: null, context: null };
    step.dispatcher = async (context) => {
      const decision = await context.prompt({ kind: 'eth.sign', view: { note: 'sign' }, choices: () => ({}) });
      if (decision.closed || !decision.approve) return REJECTED;
      step.context = context;
      step.started = true;
      step.waits = step.cancellable ? context.deviceWait() : false;
      return new Promise((resolve) => {
        step.answer = resolve;
        context.signal.addEventListener(
          'abort',
          () => {
            step.aborted = true;
            resolve({ error: { code: -32603, message: 'The device step heard the cancel late' } });
          },
          { once: true }
        );
      });
    };
    return step;
  }

  async function approvedSignature(env, page) {
    const answer = page.ask('personal_sign');
    await flush();
    const [handle] = env.handleOf(page.guest);
    const decided = env.decide(1, handle);
    await flush();
    return { answer, handle, decided };
  }

  const cancel = (env, windowId, payload) => env.requests.cancelInWindow(windowId, payload);

  test('the device step says so: the document hears page:prompt-waiting, and its Reject answers the page 4001 and aborts the step', async () => {
    const step = deviceStep();
    const env = setup({ dispatchers: { 'ethereum:personal_sign': step.dispatcher } });
    const page = env.tab();
    env.front(1, page.guest);
    const { answer, handle, decided } = await approvedSignature(env, page);
    expect(step.started).toBe(true);
    expect(step.waits).toBe(true);
    expect(env.messages('page:prompt-waiting')).toEqual([{ handle }]);
    // Another window, and a malformed payload, reach nothing.
    expect(cancel(env, 2, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(cancel(env, 1, { handle, extra: 1 })).toEqual({ ok: false, reason: 'invalid' });
    expect(cancel(env, 1, { handle: 7 })).toEqual({ ok: false, reason: 'invalid' });
    expect(step.aborted).toBe(false);

    expect(cancel(env, 1, { handle })).toEqual({ ok: true, notice: NOTICE });
    expect(step.aborted).toBe(true);
    expect(await answer).toEqual(REJECTED);
    // The decision is answered once its request is.
    expect(await decided).toEqual({ ok: true });
    // Answered: a second Reject reaches nothing.
    expect(cancel(env, 1, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(env.trace.filter((e) => e.kind === 'cancel' && e.ok)).toEqual([
      expect.objectContaining({ window: 1, from: 'approvals', ok: true }),
    ]);
  });

  test('a device step that never says so (the JS backend) is never cancelled: the device answers the page', async () => {
    const step = deviceStep();
    step.cancellable = false;
    const env = setup({ dispatchers: { 'ethereum:personal_sign': step.dispatcher } });
    const page = env.tab();
    env.front(1, page.guest);
    const { answer, handle, decided } = await approvedSignature(env, page);
    expect(env.messages('page:prompt-waiting')).toEqual([]);
    expect(cancel(env, 1, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(step.aborted).toBe(false);
    step.answer({ result: '0xsigned' });
    expect(await answer).toEqual({ result: '0xsigned' });
    expect(await decided).toEqual({ ok: true });
  });

  test('once the device answered, Reject reaches nothing', async () => {
    const step = deviceStep();
    const env = setup({ dispatchers: { 'ethereum:personal_sign': step.dispatcher } });
    const page = env.tab();
    env.front(1, page.guest);
    const { answer, handle } = await approvedSignature(env, page);
    step.answer({ result: '0xsigned' });
    expect(await answer).toEqual({ result: '0xsigned' });
    expect(cancel(env, 1, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    // And an unanswered prompt that was never decided can't be waited on.
    expect(step.context.deviceWait()).toBe(false);
  });

  test('the commit boundary: a step that ended its wait is past Reject; one Reject answered first may not commit', async () => {
    const step = deviceStep();
    const env = setup({ dispatchers: { 'ethereum:personal_sign': step.dispatcher } });
    const page = env.tab();
    env.front(1, page.guest);
    const { answer, handle } = await approvedSignature(env, page);
    expect(step.context.endDeviceWait()).toBe(true);
    expect(cancel(env, 1, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(step.aborted).toBe(false);
    // Past it, the step can't say it waits again.
    expect(step.context.deviceWait()).toBe(false);
    step.answer({ result: '0xsigned' });
    expect(await answer).toEqual({ result: '0xsigned' });

    const first = deviceStep();
    const again = setup({ dispatchers: { 'ethereum:personal_sign': first.dispatcher } });
    const tab = again.tab();
    again.front(1, tab.guest);
    const rejected = await approvedSignature(again, tab);
    expect(cancel(again, 1, { handle: rejected.handle })).toEqual({ ok: true, notice: NOTICE });
    expect(await rejected.answer).toEqual(REJECTED);
    expect(first.context.endDeviceWait()).toBe(false);
  });

  test('the document hears it and decides the Reject; the chrome has no decide or cancel of its own', async () => {
    const step = deviceStep();
    const toDocument = [];
    const approvals = { send: (windowId, channel, payload) => toDocument.push([windowId, channel, payload]) };
    const env = setup({ dispatchers: { 'ethereum:personal_sign': step.dispatcher }, approvals });
    const page = env.tab();
    env.front(1, page.guest);
    const answer = page.ask('personal_sign');
    await flush();
    const [handle] = env.handleOf(page.guest);
    const decided = env.requests.decideInWindow(1, { handle, approve: true, choices: {} });
    await flush();
    expect(toDocument.filter(([, channel]) => channel === 'page:prompt-waiting')).toEqual([
      [1, 'page:prompt-waiting', { handle }],
    ]);
    expect(env.messages('page:prompt-waiting')).toEqual([]);
    expect(env.requests.decide).toBeUndefined();
    expect(env.requests.cancel).toBeUndefined();
    expect(env.requests.cancelInWindow(2, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(env.requests.cancelInWindow(1, { handle })).toEqual({ ok: true, notice: NOTICE });
    expect(await answer).toEqual(REJECTED);
    expect(await decided).toEqual({ ok: true });
  });
});

// The commit boundary (LDG-3 PR 10): a page's Ledger send on the core's
// backend stops being cancellable in the same run as its signed bytes are
// committed (page-core-sends.js, `context.endDeviceWait()`), so exactly one
// of the signature and the Reject wins. Main's own page step and
// transaction service run; the Ledger is a stand-in that behaves as
// signers.js's core backend does.
describe('Reject and the commit of a Ledger send (LDG-3 PR 10)', () => {
  const { Transaction, Wallet } = require('ethers');
  const { createCoreSends } = require('./page-core-sends');
  const { signAndSendTransaction } = require('../wallet/transaction-service');

  const NOTICE = 'Cancelled. If your Ledger still shows the request, reject it there.';
  const REJECTED = { error: { code: 4001, message: 'User rejected the request' } };
  const LEDGER = 1000000;
  // Anvil/Hardhat-default test key, well known, never funded on mainnet.
  const DEVICE = new Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
  const PAGE = { origin: 'bzz://a', top_origin: 'bzz://a', frame: 0, navigation: 1 };
  const CHECKED = {
    type: 'ledger',
    kind: 'dapp-send',
    account: LEDGER,
    payload: {
      tx: { to: '0x' + '22'.repeat(20), value: '1000', data: '0x', chain_id: '100', gas_limit: '21000', type: 0, gas_price: '1' },
    },
    handle: 'h'.repeat(64),
    token: 'T'.repeat(43),
    remember: false,
  };

  /**
   * A Ledger on the core's backend, as signers.js's behaves: it waits for
   * the device (`sign()`), fails LEDGER_CANCELLED once the caller's signal
   * has aborted, whatever the device answered, and otherwise answers the
   * transaction signed by the device's key. `afterSigned` runs once the
   * signature is back, before the caller has it.
   */
  function fakeLedger() {
    const cancelled = () =>
      Object.assign(new Error(NOTICE), { code: 'LEDGER_CANCELLED' });
    const ledger = { asked: [], sign: null, afterSigned: null };
    ledger.getSigner = (index, authorized) => ({
      getAddress: async () => DEVICE.address,
      signTransaction: async (tx) => {
        const signal = authorized?.signal ?? null;
        ledger.asked.push({ index, nonce: tx.nonce, signal });
        await new Promise((resolve, reject) => {
          ledger.sign = resolve;
          signal?.addEventListener('abort', () => reject(cancelled()), { once: true });
        });
        if (signal?.aborted) throw cancelled();
        const unsigned = Transaction.from(tx);
        unsigned.signature = DEVICE.signingKey.sign(unsigned.unsignedHash);
        const after = ledger.afterSigned;
        ledger.afterSigned = null;
        await after?.();
        return unsigned.serialized;
      },
    });
    return ledger;
  }

  // A page's eth_sendTransaction for the Ledger account: the user approves
  // it, and main's page step signs, commits and sends it.
  function sending(ledger) {
    const steps = createCoreSends(
      { getPermission: () => ({ walletIndex: LEDGER }), updateLastUsed: () => {}, walletList: async () => [{ index: LEDGER, type: 'ledger' }] },
      {
        takeSiteTurn: async () => () => {},
        sitePaymentWaiting: async () => false,
        getSigner: ledger.getSigner,
        signAndRecord: (tx, signer, context, options) =>
          signAndSendTransaction(tx, signer, {
            context: { kind: context.kind, origin: context.origin, walletIndex: options.walletIndex },
            onCommitted: options.onCommitted,
            guardCommit: options.guardCommit,
          }),
        discardToken: () => {},
      }
    );
    return async (context) => {
      const decision = await context.prompt({ kind: 'eth.send', view: { note: 'send' }, choices: () => ({}) });
      if (decision.closed || !decision.approve) return REJECTED;
      return steps.device(context, CHECKED, PAGE);
    };
  }

  async function approvedSend(env, page) {
    const answer = page.ask('eth_sendTransaction');
    await flush();
    const handle = env.handleOf(page.guest).at(-1);
    const decided = env.decide(1, handle);
    await flush();
    return { answer, handle, decided };
  }

  const cancel = (env, windowId, payload) => env.requests.cancelInWindow(windowId, payload);

  /** The next commit, held until the test answers it. */
  function heldCommit() {
    let answer;
    const held = new Promise((resolve) => {
      answer = resolve;
    });
    mockStore.commit.mockImplementationOnce(() => held);
    return answer;
  }

  let quiet;
  beforeEach(() => {
    mockChain.broadcasts = [];
    mockStore.commit.mockReset();
    mockStore.commit.mockImplementation(async () => {
      throw new Error('A cancelled send is never committed');
    });
    mockStore.handoff.mockClear();
    quiet = [jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'error').mockImplementation(() => {})];
  });
  afterEach(() => quiet.forEach((spy) => spy.mockRestore()));

  test('signed first: a Reject while the commit is pending is not-waiting, and the page hears the hash it sent', async () => {
    const ledger = fakeLedger();
    const env = setup({ dispatchers: { 'ethereum:eth_sendTransaction': sending(ledger) } });
    const page = env.tab();
    env.front(1, page.guest);
    const commit = heldCommit();
    const { answer, handle, decided } = await approvedSend(env, page);
    expect(env.messages('page:prompt-waiting')).toEqual([{ handle }]);
    expect(ledger.asked).toEqual([{ index: LEDGER, nonce: 5, signal: expect.any(AbortSignal) }]);

    // The device signs; the bytes go to the commit, which waits.
    ledger.sign();
    await flush();
    expect(mockStore.commit).toHaveBeenCalledTimes(1);
    const [{ nonce, hash, raw }] = mockStore.commit.mock.calls[0];
    expect(nonce).toBe(5);

    // Too late: the Reject reaches nothing, and the signal stays as it was.
    expect(cancel(env, 1, { handle })).toEqual({ ok: false, reason: 'not-waiting' });
    expect(ledger.asked[0].signal.aborted).toBe(false);

    commit({ intentId: 'intent-1', chainId: 100 });
    // The page hears what happened: its transaction, sent.
    expect(await answer).toEqual({ result: hash });
    expect(await decided).toEqual({ ok: true });
    expect(mockChain.broadcasts).toEqual([raw]);
    expect(Transaction.from(raw).from).toBe(DEVICE.address);
    expect(env.trace.filter((e) => e.kind === 'cancel')).toEqual([
      expect.objectContaining({ window: 1, from: 'approvals', ok: false, reason: 'not-waiting' }),
    ]);
  });

  test('a Reject after the device signed, before the commit: 4001, nothing committed or sent, the nonce released once', async () => {
    const ledger = fakeLedger();
    const env = setup({ dispatchers: { 'ethereum:eth_sendTransaction': sending(ledger) } });
    const page = env.tab();
    env.front(1, page.guest);
    const { answer, handle, decided } = await approvedSend(env, page);
    // The signer has the signature (it saw no Cancel); the Reject comes
    // before main commits it.
    let rejected = null;
    ledger.afterSigned = () => {
      rejected = cancel(env, 1, { handle });
    };
    ledger.sign();
    expect(await answer).toEqual(REJECTED);
    await flush();
    expect(rejected).toEqual({ ok: true, notice: NOTICE });
    expect(await decided).toEqual({ ok: true });
    expect(mockStore.commit).not.toHaveBeenCalled();
    expect(mockChain.broadcasts).toEqual([]);

    // The nonce went back: the page's next send takes it again, at once,
    // and goes out with it.
    const next = await approvedSend(env, page);
    expect(ledger.asked.map((asked) => asked.nonce)).toEqual([5, 5]);
    mockStore.commit.mockImplementationOnce(async () => ({ intentId: 'intent-2', chainId: 100 }));
    ledger.sign();
    const sent = await next.answer;
    expect(mockStore.commit).toHaveBeenCalledTimes(1);
    expect(mockStore.commit.mock.calls[0][0]).toMatchObject({ nonce: 5 });
    expect(sent).toEqual({ result: mockStore.commit.mock.calls[0][0].hash });
    expect(mockChain.broadcasts).toHaveLength(1);
  });
});

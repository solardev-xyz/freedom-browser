/**
 * window.swarm on the core's backend (page-swarm-core.js; freedom-core
 * design 0015, "The protocol", D5, D13, D16, "Results for pages", and the
 * 2026-11-28 amendment; SWM-7's PR 7.2), through main's own page
 * dispatcher (page-swarm.js, its checks, prompts and grant writes) and
 * page-requests, against a scripted core (test/helpers/fake-swarm-core.js)
 * on a real CoreClient with main's Swarm executor registered
 * (swarm-shell.js), and main's one handler of the core's `approval.recheck`
 * (the EIP-1193 relay's, on the same registry: page-core-requests.js):
 * - each method's `swarm.request`: its typed params, its approval, the
 *   page's timer, its PageContext, and the parent main opens for it;
 * - a cancel at each step: before it is sent, while the core asks main,
 *   while a body streams, and after the answer;
 * - `approval.recheck` live, with the Agent's custody, and crossed;
 * - a result's charge held until the page has its answer;
 * - a page's request naming only its own parent;
 * - `swarm_unsubscribe` main's own, the setup screen on a `4900`, and the
 *   vault timer.
 */

jest.mock('electron', () => ({ app: { isPackaged: false } }), { virtual: true });
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
  getAntApiUrl: () => 'http://127.0.0.1:1633',
  getService: () => ({ mode: 'bundled' }),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../profile-resolver', () => ({ getActiveProfile: () => null }));
// The node's kind, as ant-manager tells it (#1157's mailbox): Freedom's own.
const mockAnt = { settled: true, bundled: true, managed: true };
jest.mock('../ant-manager', () => ({
  isNodeSettled: () => mockAnt.settled,
  isBundledAntNode: () => mockAnt.bundled,
  isManagedAntNode: () => mockAnt.managed,
}));
jest.mock('../core/dweb-verify', () => ({ dwebVerifier: () => null }));
jest.mock('../core/naming', () => ({ namingDriver: () => null }));
// The page's errors leave with no stored API key in them: none here.
jest.mock('../networks/network-registry', () => ({
  withoutApiKeys: (text) => String(text),
  // Freedom sends on every chain in these tests (freedom-browser #1665).
  chainSendable: () => true,
  assertChainSendable: () => {},
}));

const { pageApprovals } = require('../../../test/helpers/page-approvals');
const { EventEmitter } = require('events');
const { SigningKey } = require('ethers');
const { STATE_UNKNOWN_MESSAGE } = require('../core/core-client');
const { KIND_ABORT, MAX_PAYLOAD } = require('../core/frame');
const { SwarmIoPool } = require('../core/swarm-io-pool');
const { readTyped, writePageParams, writeTyped } = require('../core/swarm-typed');
const { rowFor, feedUpdateAddress } = require('../core/swarm-grammar');
const { spanBytes, wireAddress } = require('../core/swarm-tree');
const { createPageDocuments } = require('./page-documents');
const { createPageRequests } = require('./page-requests');
const { methodRow } = require('./page-methods');
const { measurePageRequest } = require('../../shared/page-request-bounds');
const { createSwarmDispatchers } = require('./page-swarm');
const { swarmCoreDependencies, createSwarmCoreExecute, VAULT_TIMER_METHODS } = require('./page-swarm-core');
const { createCoreRequests } = require('./page-core-requests');
const { createEip1193Relay } = require('./page-eip1193');
const { startSwarmCore, until, tick } = require('../../../test/helpers/fake-swarm-core');
const { validateActRequest } = require('../swarm/act-request');

const KIB = 1024;
const CHROME_URL = 'file:///app/src/renderer/index.html';
const KEY = `bzz://${'a'.repeat(64)}`;
const OTHER_KEY = `bzz://${'b'.repeat(64)}`;
// A web origin: the core signs in only https pages (and http on loopback).
const WEB_KEY = 'https://app.example';
const WEB_URL = `${WEB_KEY}/app`;
const IPNS_KEY = 'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8';
const OTHER_IPNS_KEY = 'k51qzi5uqu5dh71qgwangrt6r0nd4094i88nsady6qgd1dhjcyfsaqmpp143ab';
const NAME = 'example.com';
const NODE_URL = 'http://127.0.0.1:1633';
const NOW = 1_767_225_600_000;
const REF = 'a1'.repeat(32);
const OTHER_REF = 'b2'.repeat(32);
const TOPIC = 'c3'.repeat(32);
const OWNER = 'd4'.repeat(20);
const ID = 'f6'.repeat(32);
const SIG = '17'.repeat(65);
// A public key on secp256k1, compressed, as main's check writes it.
const PEER = SigningKey.computePublicKey(`0x${'22'.repeat(32)}`, true);
const RULES = Object.freeze({ publish: true, feeds: true, signing: true, messaging: true, storage: true });
const PROMPT = 'c'.repeat(32);
// An ACT share's publisher: secp256k1's generator, compressed.
const ACT_PUBLISHER = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';

let nextGuest = 1;
let nextNonce = 1;
const nonce = () => (nextNonce++).toString(16).padStart(32, '0');

class Guest extends EventEmitter {
  constructor({ window = 1 } = {}) {
    super();
    this.id = nextGuest++;
    this.window = window;
    this.hostWebContents = { id: 500 + window, isDestroyed: () => false, mainFrame: { url: CHROME_URL } };
    this.destroyed = false;
    this.events = [];
    this.mainFrame = this.frame('about:blank');
  }

  frame(url) {
    return {
      url,
      frameTreeNodeId: 1000 + this.id,
      processId: 1,
      routingId: this.id,
      detached: false,
      send: jest.fn((_channel, message) => this.events.push([message.event, message.data])),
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

function quietLog() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
}

/**
 * The node's transport the parent captures (`antBackend()`'s shape): each
 * dial answered by its path's route, or `{}`; a dial's abort rejects it.
 */
function fakeNode() {
  const node = { url: NODE_URL, dials: [], routes: new Map() };
  node.request = ({ path, method, signal }) => {
    const dial = { path, method, signal };
    node.dials.push(dial);
    const route = node.routes.get(path) || (() => new Response('{}', { status: 200 }));
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      Promise.resolve(route(dial)).then(resolve, reject);
    });
  };
  return node;
}

const harnesses = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.core().release();
    await harness.client.stop();
  }
});

/**
 * Main's page dispatcher with window.swarm on the core's backend: its
 * grants and stores are the test's (`state`), its backend the scripted core.
 */
async function setup({ poolBytes, rules = RULES, custody = false, manifest = null } = {}) {
  const pool = new SwarmIoPool(poolBytes);
  const node = fakeNode();
  const harness = await startSwarmCore({
    log: quietLog(),
    deps: {
      backendKind: () => 'core',
      nodeUrl: () => node.url,
      pool,
      publishReadiness: async () => ({ ok: true }),
      // The executor's clock is the dispatcher's.
      now: () => NOW,
    },
  });
  harnesses.push(harness);
  const { client, shell } = harness;
  // What each parent was opened with.
  const opened = [];
  const open = shell.open.bind(shell);
  shell.open = (sent, capture) => {
    opened.push({ sent, capture });
    return open(sent, capture);
  };
  // Main's one registry of the core's page requests, and the one handler of
  // the core's recheck on it: the EIP-1193 relay's.
  const coreRequests = createCoreRequests();
  createEip1193Relay({ coreRequests, coreClient: () => client }).attach(client);

  const guests = new Map();
  const names = new Map();
  const resolver = { held: null };
  const state = {
    grants: new Map([
      [KEY, { autoApprove: { ...rules } }],
      [OTHER_KEY, { autoApprove: { ...rules } }],
      [WEB_KEY, { autoApprove: { ...rules } }],
    ]),
    messaging: true,
    // The site's ACT grant for the publisher it asks for (#1187), and each
    // change main wrote.
    act: true,
    actWrites: [],
    // The site's last-use write fails (the identity core gone meanwhile).
    lastUsedFails: false,
    // The storage grant (#1416), and each one main wrote.
    storage: true,
    storageWrites: [],
    // Each last-use write main made.
    lastUsedWrites: 0,
    feedGrant: true,
    // The site's identities as the core holds them (`identityState`), and
    // each step of a signer change main made, in order, the feed rule as it
    // stood then.
    identities: { identities: [], activeIdentityId: null },
    signerSteps: [],
    // An identity op the core refuses (feed-store.js's `siteChange` reads the
    // grant back and throws), and each feed grant main sent.
    identityFails: null,
    feedGrants: 0,
    custody,
    agent: false,
    // Whether each rule covers the site's active signer, as the core reads
    // it (`feedsSignerMatches`, `signingSignerMatches`; undefined: omitted),
    // and each rule's grant main sent.
    covers: { feeds: true, signing: true },
    ruleGrants: [],
    // A rule's grant the core refuses next (`rule_signer_locked`), the
    // vault's state, and each unlock main made.
    ruleGrantFails: null,
    unlocked: true,
    unlocks: 0,
    inLock: 0,
    decides: [],
    nextIndex: null,
    grantableAsked: 0,
    notGrantable: false,
    feedSigners: {},
    feedSignerReads: 0,
    signInExpiry: null,
    // Keys whose record the mirror hides for now (a narrowing write out), as
    // the core last confirmed connected: their grant is asked of the core
    // (`confirmPermission`), counted.
    hidden: new Set(),
    confirms: 0,
  };
  const feedsOf = (key) => state.grants.get(key)?.autoApprove?.feeds === true;
  const recordOf = (key) => {
    const grant = state.grants.get(key);
    if (!grant) return null;
    return {
      ...grant,
      ...(state.messaging ? { messaging: { grantedAt: 1 } } : {}),
      // `state.storage`: true (granted at 1), or the time it was granted.
      ...(state.storage ? { storage: { grantedAt: state.storage === true ? 1 : state.storage } } : {}),
    };
  };
  // The core's description of an update or entry before main's prompt
  // (`swarm.describe`, freedom-core #783), as the scripted core answers it
  // from the feed's signing identity as it holds it (`state.feedSigners`, by
  // feed name: `{ identityId, owner, storedOwner? }`, or null for no such
  // feed), in the write's order: no such feed, the vault's lock or a
  // publisher that can't sign (`owner: null`), another wallet's feed (a
  // `storedOwner` that differs), else the publisher. A signer's own
  // `refusal` is answered as it is. Each description is counted. A
  // sign-in's is `state.signInExpiry` (`{ ms, refusal }`, or null).
  harness.core().describeWrite = (body) => {
    const method = body.method?.string;
    const params = readTyped(body.params);
    if (method === 'swarm_signIn') return typedResult({ expiry: state.signInExpiry });
    state.feedSignerReads += 1;
    const name = method === 'swarm_updateFeed' ? params?.feedId : params?.name;
    const signer = typeof state.feedSigners === 'function' ? state.feedSigners(name) : state.feedSigners[name];
    const refused = (failure) => ({ error_typed: writeTyped(failure) });
    if (!signer) {
      const message = method === 'swarm_updateFeed' ? `Feed not found: ${name}` : `Feed not found: ${name}. Create it with createFeed first.`;
      return refused({ code: -32602, message, data: { reason: 'feed_not_found' } });
    }
    if (signer.refusal) return refused(signer.refusal);
    if (signer.owner === null) {
      if (String(signer.identityId).startsWith('ethereum-wallet')) return refused({ code: -32603, message: ETHEREUM_WALLET });
      if (!state.unlocked) return refused({ code: -32603, message: 'Vault must be unlocked to derive publisher keys' });
      return refused({ code: -32603, message: CANNOT_SIGN });
    }
    // The record's owner as the core reads it: an address, with or without
    // its `0x`, in any case; anything else names nobody.
    const stored = typeof signer.storedOwner === 'string' ? signer.storedOwner.replace(/^0x/, '').toLowerCase() : null;
    if (stored !== null && /^[0-9a-f]{40}$/.test(stored) && stored !== signer.owner.replace(/^0x/, '').toLowerCase()) {
      return refused({ code: -32602, message: `This feed belongs to another wallet: ${name}`, data: { reason: 'feed_owner_changed' } });
    }
    return typedResult({ identityId: signer.identityId, owner: signer.owner });
  };
  const switched = (key) => {
    if (state.identityFails) throw state.identityFails;
    return state.signerSteps.push(['identity op', feedsOf(key)]);
  };
  const documents = createPageDocuments({
    isPrivateWebContents: () => false,
    isChromeIndexUrl: (url) => url === CHROME_URL,
    isAgentPage: () => false,
    windowIdOf: (contents) => contents.window,
    resolveEnsContent: async (name) => {
      if (resolver.held) {
        const key = await new Promise((resolve) => resolver.held.push(resolve));
        return { type: 'ok', protocol: 'ipns', decoded: key };
      }
      const key = names.get(name);
      return key ? { type: 'ok', protocol: 'ipns', decoded: key } : { type: 'not_found' };
    },
  });
  const registry = {
    unsubscribeDocument: jest.fn(),
    cancelByDocument: jest.fn(),
  };
  const vaultTimer = jest.fn();
  const routeToSetup = jest.fn();
  const createIdentityAt = jest.fn((key) => switched(key));
  const coreDeps = {
    coreClient: () => client,
    swarmShell: () => shell,
    coreRequests,
    pool,
    nodeBackend: () => node,
    resetVaultTimer: vaultTimer,
    subscriptions: () => registry,
    now: () => NOW,
    log: quietLog(),
  };
  const dispatchers = createSwarmDispatchers({
    identityWalletEnabled: () => true,
    grantsLoaded: async () => true,
    // The site's record, its messaging and storage tiers in it as the core's
    // are: main decides a tier's prompt from the record it checked the
    // connection with.
    getPermission: (key) => (state.hidden.has(key) ? null : recordOf(key)),
    wasConnected: (key) => state.hidden.has(key),
    grantPermission: async (key) => state.grants.set(key, { autoApprove: {} }),
    // Each grant write answers as swarm-permissions.js's: false, with
    // nothing written, for a site without a connection.
    updateLastUsed: async (key, _page, beforeWrite) => {
      if (state.lastUsedFails) throw new Error('The identity core gave no answer');
      if (!state.grants.has(key)) return false;
      // The caller's last check, on the record the writer read.
      if (beforeWrite && beforeWrite(recordOf(key)) === false) return false;
      state.lastUsedWrites += 1;
      return true;
    },
    hasMessagingGrant: () => state.messaging,
    grantMessaging: async (key) => {
      if (!state.grants.has(key)) return false;
      state.messaging = true;
      return true;
    },
    // Main's own check of the request (act-request.js), over the test's grant.
    describeActRequest: (key, params) => {
      const checked = validateActRequest(params);
      if (!checked.ok) return { valid: false, reason: checked.reason, message: checked.message };
      return { valid: true, request: checked.value, publicKey: checked.value.publisher, address: checked.value.address, granted: state.act };
    },
    hasActGrant: () => state.act,
    grantActPublisher: async (key, publisher, page) => {
      if (!state.grants.has(key)) return false;
      state.actWrites.push({ grant: publisher, key, page });
      state.act = true;
      return true;
    },
    revokeActPublisher: async (key, publisher, page) => {
      if (!state.grants.has(key) || !state.act) return false;
      state.actWrites.push({ revoke: publisher, key, page });
      state.act = false;
      return true;
    },
    hasStorageGrant: () => state.storage,
    grantStorage: async (key, page, beforeWrite) => {
      if (!state.grants.has(key)) return false;
      if (beforeWrite && beforeWrite(recordOf(key)) === false) return false;
      state.storageWrites.push({ key, page });
      state.storage = true;
      return true;
    },
    getAutoApprove: (key, type) => state.grants.get(key)?.autoApprove?.[type] === true,
    // The site's record as the core reads it (freedom-cored 0.49.0): each
    // feed or signing rule on with whether it covers the active signer
    // (`state.covers`), and each grant of one main sent.
    confirmPermission: async (key) => {
      state.confirms += 1;
      const grant = state.grants.get(key);
      if (!grant) return null;
      const covers = (rule) => (grant.autoApprove?.[rule] === true ? { [`${rule}SignerMatches`]: state.covers[rule] } : {});
      return { ...recordOf(key), ...covers('feeds'), ...covers('signing') };
    },
    setAutoApprove: async (key, type, enabled, page, extra) => {
      if (state.ruleGrantFails) {
        const err = state.ruleGrantFails;
        state.ruleGrantFails = null;
        throw err;
      }
      if (!state.grants.has(key)) return false;
      if (enabled && extra?.beforeWrite && extra.beforeWrite(recordOf(key)) === false) return false;
      state.ruleGrants.push({ key, type, enabled, extra });
      return state.grants.has(key);
    },
    // The site's lock, run at once; `state.inLock` counts the tasks holding it.
    lockOrigin: async (_key, task) => {
      state.inLock += 1;
      try {
        return await task();
      } finally {
        state.inLock -= 1;
      }
    },
    // A manifest's consent, once per document (`manifest`), and each decide
    // main sent, with whether the vault was unlocked then.
    checkManifest: async () => manifest ?? { kind: 'legacy' },
    decideManifest: async (key, token, outcome) => {
      state.decides.push({ outcome, unlocked: state.unlocked });
      // A sheet that connects the site it is for (`connectOnConsent`).
      if (state.connectOnConsent && outcome !== 'deny' && !state.grants.has(key)) {
        state.grants.set(key, { autoApprove: {} });
      }
      return { allowed: outcome !== 'deny' };
    },
    releaseManifest: () => {},
    guestContents: (id) => guests.get(id),
    inCustody: () => state.custody,
    isVaultUnlocked: async () => state.unlocked,
    hasFeedGrant: () => state.feedGrant,
    identityState: async () => structuredClone(state.identities),
    // As swarm-permissions.js's `feedRuleOffFirst`, on the test's grant.
    feedRuleOffFirst: async (key) => {
      state.signerSteps.push(['feed rule off', feedsOf(key)]);
      const autoApprove = state.grants.get(key)?.autoApprove;
      if (autoApprove?.feeds !== true) return false;
      autoApprove.feeds = false;
      return true;
    },
    // The site's own next key (#1155), as the core previews it.
    // (`state.nextIndex`, when set, gives each preview the next number: a
    // key another window takes each time.)
    previewIdentity: async () => {
      const index = typeof state.nextIndex === 'number' ? state.nextIndex++ : 0;
      const owner = `0x${(index + 1).toString(16).padStart(2, '0').repeat(20)}`;
      return { id: `app-scoped:site:${index}`, mode: 'app-scoped', label: '', owner, siteKey: { site: KEY, index } };
    },
    createIdentityAt,
    ensureAntWalletIdentity: (key) => switched(key),
    activateIdentity: (key) => switched(key),
    assertFeedGrantable: () => {
      state.grantableAsked += 1;
      const refused = typeof state.notGrantable === 'function' ? state.notGrantable() : state.notGrantable;
      if (refused) throw new Error("Ethereum wallet publisher identities aren't available. Choose another publisher identity.");
    },
    grantFeedAccess: () => {
      state.feedGrants += 1;
    },
    routeToSetup,
    ...swarmCoreDependencies(coreDeps),
  });
  const sent = [];
  const requests = createPageRequests({
    documents,
    webContentsFromId: (id) => guests.get(id),
    dispatchers,
    setTimer: () => ({}),
    clearTimer: () => {},
    chromeWindowOf: (contents) => (contents?.id >= 500 ? contents.id - 500 : null),
    sendToWindow: (windowId, channel, payload) => sent.push([windowId, channel, payload]),
    approvals: pageApprovals((windowId, channel, payload) => sent.push([windowId, channel, payload])),
    watchWindow: () => {},
    isAgentGuest: () => state.agent,
    unlockVault: async () => {
      state.unlocks += 1;
      state.unlocked = true;
    },
  });

  function tab(url = `${KEY}/app`, { bind = null } = {}) {
    const guest = new Guest();
    guests.set(guest.id, guest);
    requests.track(guest);
    if (bind) {
      requests.bindName({ sender: guest.hostWebContents }, { guest: guest.id, name: bind, key: url.slice(7).split('/')[0] });
    }
    guest.commit(url);
    const n = nonce();
    const greeted = requests.hello(eventFrom(guest), { nonce: n });
    expect(greeted.ok).toBe(true);
    requests.foreground({ sender: { id: 501 } }, { guest: guest.id });
    return {
      guest,
      nonce: n,
      navigation: greeted.navigation,
      document: `${guest.id}:${greeted.navigation}`,
      ask: (method, params, ticket) =>
        requests.request(eventFrom(guest), { nonce: n, provider: 'swarm', method, params, ...(ticket ? { ticket } : {}) }),
      // A ticket for a request of publishData's size class (its measured size).
      reserve: (method, params) =>
        requests.reserve(eventFrom(guest), { nonce: n, method, bytes: measurePageRequest({ nonce: n, provider: 'swarm', method, params }, Infinity).size }),
    };
  }

  /** A document of the DNS name over IPNS, bound to the name. */
  async function named() {
    names.set(NAME, IPNS_KEY);
    const page = tab(`ipns://${IPNS_KEY}/`, { bind: NAME });
    for (let i = 0; i < 8; i += 1) await tick();
    return page;
  }

  const core = () => harness.core();
  /** The core's `n`th `swarm.request` from main, once it has come. */
  async function swarmRequest(n = 0) {
    await until(() => core().requests('swarm.request').length > n, `swarm.request #${n}`);
    return core().requests('swarm.request')[n];
  }
  async function answer(id) {
    await until(() => core().reply(id), `main's answer to ${id}`);
    return core().reply(id);
  }
  const prompts = () => sent.filter(([, c]) => c === 'page:prompt').map(([, , p]) => p);
  const decide = (handle, approve, choices = {}) => requests.decideInWindow(1, { handle, approve, choices });
  return {
    client,
    shell,
    pool,
    node,
    core,
    coreRequests,
    coreDeps,
    opened,
    state,
    names,
    resolver,
    documents,
    registry,
    vaultTimer,
    routeToSetup,
    createIdentityAt,
    tab,
    named,
    swarmRequest,
    answer,
    prompts,
    decide,
  };
}

const typedResult = (value) => ({ result_typed: writeTyped(value) });
// The core's refusal of a feed write whose publisher can't sign, as the
// scripted core gives it (`resolveSwarmSigner`'s, for an app-scoped
// identity with no key).
const CANNOT_SIGN = 'App-scoped identity is missing a publisher key index';
// #89's refusal of an Ethereum wallet identity, the core's words.
const ETHEREUM_WALLET = "Ethereum wallet publisher identities aren't available. Choose another publisher identity.";

/** The core's `chunk` call for address `a`, as it writes one. */
const chunkCall = (a) => ({
  form: 'chunk',
  method: 'GET',
  path: `/chunks/${a}`,
  query: [],
  headers: [],
  max_bytes: 4201,
  stream: false,
});

// Each method as a page asks it, and how main approved it with every rule
// on: `auto` for an upload, a send and a feed write, none for the rest.
const METHODS = [
  ['swarm_getCapabilities', {}, null],
  ['swarm_readChunk', { reference: REF }, null],
  ['swarm_readData', { reference: REF }, null],
  ['swarm_readSingleOwnerChunk', { owner: OWNER, identifier: ID }, null],
  ['swarm_readFeedEntry', { topic: TOPIC, owner: OWNER, index: 3 }, null],
  ['swarm_listFeeds', {}, null],
  ['swarm_requestAccess', {}, null],
  ['swarm_getMessagingIdentity', {}, null],
  ['swarm_subscribe', { kind: 'pss', topic: 'chat' }, null],
  ['swarm_sendPss', { topic: 'chat', target: '00', recipient: `02${'28'.repeat(32)}`, data: 'hi' }, 'auto'],
  ['swarm_sendGsoc', { address: REF, data: new Uint8Array([1, 2]) }, 'auto'],
  ['swarm_publishData', { data: 'hello', contentType: 'text/plain', name: 'h.txt' }, 'auto'],
  ['swarm_publishFiles', { files: [{ path: 'a.txt', bytes: new Uint8Array([7]) }], indexDocument: 'a.txt' }, 'auto'],
  ['swarm_publishChunk', { data: new Uint8Array([1, 2, 3]) }, 'auto'],
  [
    'swarm_publishSingleOwnerChunk',
    { owner: OWNER, identifier: ID, signature: SIG, data: new Uint8Array([4]) },
    'auto',
  ],
  ['swarm_getUploadStatus', { tagUid: 5 }, null],
  ['swarm_createFeed', { name: 'blog' }, 'auto'],
  ['swarm_updateFeed', { feedId: 'blog', reference: REF }, 'auto'],
  ['swarm_writeFeedEntry', { name: 'blog', data: 'entry' }, 'auto'],
  ['swarm_writeSingleOwnerChunk', { identifier: ID, data: new Uint8Array([4]) }, 'auto'],
  ['swarm_getSigningIdentity', {}, 'auto'],
  ['swarm_getEncryptionKey', {}, 'auto'],
  ['swarm_deriveSharedSecrets', { publicKeys: [PEER] }, 'auto'],
  // #1187: a share the site's ACT grant for its publisher answers.
  ['swarm_openAct', { reference: REF, publisher: ACT_PUBLISHER, historyAddress: OTHER_REF }, 'auto'],
  // #1416: the storage grant's reads, and a sign-in the storage rule answers.
  ['swarm_getStorageOwner', {}, null],
  ['swarm_getStorageStatus', {}, null],
  ['swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' }, 'auto'],
];

describe("each window.swarm method goes to the core as swarm.request (0015's protocol, D5)", () => {
  test.each(METHODS)('%s', async (method, params, approval) => {
    const env = await setup();
    // A sign-in from a web page: the core signs in no other.
    const key = method === 'swarm_signIn' ? WEB_KEY : KEY;
    const page = env.tab(`${key}/app`);
    const asked = page.ask(method, params);
    const request = await env.swarmRequest();
    const timer = methodRow('swarm', method).timeoutMs;
    // The page's typed params, its approval and its timer.
    const expected = { method: { string: method }, params: writePageParams(method, params).typed };
    if (approval) expected.approval = approval;
    expected.deadline_ms = timer;
    expect(request.params).toEqual(expected);
    // Under `page`, with the request's PageContext.
    expect(request.context).toEqual({
      caller: 'page',
      page: { origin: key, top_origin: key, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false },
    });
    // Its parent, opened as it was sent, with everything the core's calls
    // may use: the row the params give, those params read back, the key,
    // the node captured then, the request's signal and its deadline.
    expect(env.opened).toHaveLength(1);
    const [{ sent, capture }] = env.opened;
    expect(sent.id).toBe(request.id);
    const back = readTyped(request.params.params);
    expect(capture.row).toBe(rowFor(method, back));
    expect(capture.params).toEqual(back);
    expect(capture.key).toBe(key);
    expect(capture.backend).toBe(env.node);
    expect(capture.signal).toBeInstanceOf(AbortSignal);
    expect(capture.deadlineAt).toBe(NOW + timer);
    expect(capture.parts).toEqual(new Map());
    expect(env.shell.stats().parents).toBe(1);
    expect(env.coreRequests.size('swarm')).toBe(1);
    if (method === 'swarm_subscribe') {
      // D16's capture (PR 7.3): the document the subscription is bound to,
      // and its messages to that document alone.
      expect(capture.subscriber.document).toBe(page.document);
      await capture.subscriber.deliverTo({ message: 'm' });
      expect(page.guest.events).toContainEqual(['message', { message: 'm' }]);
    } else {
      expect(capture.subscriber).toBeNull();
    }
    env.core().respond(request.id, typedResult({ ok: true, span: 2n ** 60n, missing: undefined }));
    expect(await asked).toEqual({ result: { ok: true, span: 2n ** 60n, missing: undefined } });
    // The parent ends with the answer, and the request leaves the registry.
    expect(env.shell.stats().parents).toBe(0);
    expect(env.coreRequests.size()).toBe(0);
    expect(env.vaultTimer).toHaveBeenCalledTimes(VAULT_TIMER_METHODS.has(method) ? 1 : 0);
  });

  test('the two timers: 60 s for a chunk read, 300 s for an upload', async () => {
    expect(methodRow('swarm', 'swarm_readChunk').timeoutMs).toBe(60_000);
    expect(methodRow('swarm', 'swarm_publishData').timeoutMs).toBe(300_000);
  });

  test("an upload past 64 KiB names a part, and its parent holds the page's own bytes", async () => {
    const env = await setup();
    const page = env.tab();
    const data = new Uint8Array(100 * KIB).fill(3);
    const asked = page.ask('swarm_publishData', { data });
    const request = await env.swarmRequest();
    expect(request.params.params).toEqual({
      object: [['data', { bytes: 100 * KIB, kind: 'Uint8Array', part: 0 }]],
    });
    const [{ capture }] = env.opened;
    expect(capture.parts.get(0)).toBe(data);
    expect(capture.row).toBe('publishData');
    env.core().respond(request.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
  });

  test("approval: `user` once main's prompt is approved, `auto` for the site's rule", async () => {
    const env = await setup({ rules: { publish: false } });
    const page = env.tab();
    const asked = page.ask('swarm_publishData', { data: 'x' });
    await until(() => env.prompts().length === 1, 'the publish prompt');
    const [prompt] = env.prompts();
    expect(prompt.kind).toBe('swarm.publish');
    // The decision settles once the request it decided has its answer.
    const decided = env.decide(prompt.handle, true, {});
    const request = await env.swarmRequest();
    expect(request.params.approval).toBe('user');
    env.core().respond(request.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
    expect(await decided).toEqual({ ok: true });
    // With custody, no rule answers: the prompt again, and `user`.
    env.state.grants.get(KEY).autoApprove.publish = true;
    env.state.custody = true;
    const second = page.ask('swarm_publishData', { data: 'y' });
    await until(() => env.prompts().length === 2, 'the second prompt');
    env.decide(env.prompts()[1].handle, true, {});
    expect((await env.swarmRequest(1)).params.approval).toBe('user');
    env.core().respond((await env.swarmRequest(1)).id, typedResult({ reference: REF }));
    await second;
    env.state.custody = false;
    const third = page.ask('swarm_publishData', { data: 'z' });
    expect((await env.swarmRequest(2)).params.approval).toBe('auto');
    env.core().respond((await env.swarmRequest(2)).id, typedResult({ reference: REF }));
    await third;
  });

  test("a site disconnected while the publish prompt waits: main's not_connected, and no request", async () => {
    const env = await setup({ rules: { publish: false } });
    const page = env.tab();
    const asked = page.ask('swarm_publishData', { data: 'x' });
    await until(() => env.prompts().length === 1, 'the publish prompt');
    env.state.grants.delete(KEY);
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    expect(await asked).toEqual({
      error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
    });
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('a document of a DNS name over IPNS goes with its transport key', async () => {
    const env = await setup();
    const page = await env.named();
    const asked = page.ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    expect(request.context.page.transport_key).toBe(`ipns://${IPNS_KEY}`);
    expect(request.context.page.origin).not.toBe(request.context.page.transport_key);
    expect(env.opened[0].capture.key).toBe(request.context.page.origin);
    env.core().respond(request.id, typedResult({ data: '' }));
    expect(await asked).toEqual({ result: { data: '' } });
  });
});

describe("window.swarm.openAct (#1187): main's own check, the prompt per publisher, and how main approved it", () => {
  const ACT = { reference: REF.toUpperCase(), publisher: `0x${ACT_PUBLISHER}`, historyAddress: OTHER_REF, path: 'docs/a b.txt' };

  test("without the grant: the prompt shows main's canonical request, and \"always allow\" writes that publisher's grant", async () => {
    const env = await setup();
    env.state.act = false;
    const page = env.tab();
    const asked = page.ask('swarm_openAct', ACT);
    await until(() => env.prompts().length === 1, 'the ACT prompt');
    const [prompt] = env.prompts();
    expect(prompt.kind).toBe('swarm.act');
    expect(prompt.view).toEqual({
      method: 'swarm_openAct',
      publisher: ACT_PUBLISHER,
      address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
      granted: false,
      reference: REF,
      historyAddress: OTHER_REF,
      path: 'docs/a b.txt',
    });
    env.decide(prompt.handle, true, { alwaysAllow: true });
    const request = await env.swarmRequest();
    expect(request.params.approval).toBe('user');
    expect(env.opened[0].capture.row).toBe('openAct');
    expect(env.state.actWrites).toEqual([
      { grant: ACT_PUBLISHER, key: KEY, page: expect.objectContaining({ origin: KEY, navigation: page.navigation }) },
    ]);
    env.core().respond(request.id, typedResult({ data: 'aGk=', encoding: 'base64', contentType: 'text/plain' }));
    expect(await asked).toEqual({ result: { data: 'aGk=', encoding: 'base64', contentType: 'text/plain' } });
  });

  test('a request main would refuse gets its -32602, with no prompt and no request', async () => {
    const env = await setup();
    const page = env.tab();
    expect(await page.ask('swarm_openAct', { ...ACT, publisher: `06${'ab'.repeat(32)}` })).toEqual({
      error: {
        code: -32602,
        message: 'publisher must be a secp256k1 public key: 66 hex characters starting 02 or 03, or 130 starting 04',
        data: { reason: 'invalid_publisher' },
      },
    });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('in custody the grant never answers: the prompt, ticked; unticked and rejected, main removes the grant', async () => {
    const env = await setup({ custody: true });
    const page = env.tab();
    const asked = page.ask('swarm_openAct', ACT);
    await until(() => env.prompts().length === 1, 'the ACT prompt');
    expect(env.prompts()[0].view.granted).toBe(true);
    env.decide(env.prompts()[0].handle, false, { alwaysAllow: false });
    expect(await asked).toEqual({ error: { code: 4001, message: 'User rejected the request' } });
    expect(env.state.actWrites).toEqual([{ revoke: ACT_PUBLISHER, key: KEY, page: expect.objectContaining({ origin: KEY }) }]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  // The site disconnected from another window while its ACT prompt waits:
  // the user's Open is no read for it. Main reads the connection after its
  // prompt (executeSwarmMethod's notConnected()); the core's read takes the
  // user's answer as the consent and reads none.
  const DISCONNECTED_SINCE = {
    error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
  };

  async function promptThenDisconnect(env) {
    env.state.act = false;
    const page = env.tab();
    const asked = page.ask('swarm_openAct', ACT);
    await until(() => env.prompts().length === 1, 'the ACT prompt');
    env.state.grants.delete(KEY);
    return { asked, handle: env.prompts()[0].handle };
  }

  test('a whole-grant revoke while the prompt waits, then Open: main\'s not_connected, and no request', async () => {
    const env = await setup();
    const { asked, handle } = await promptThenDisconnect(env);
    env.decide(handle, true, { alwaysAllow: false });
    expect(await asked).toEqual(DISCONNECTED_SINCE);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('"always allow" on a site disconnected meanwhile: no grant, the refusal, and no request', async () => {
    const env = await setup();
    const { asked, handle } = await promptThenDisconnect(env);
    env.decide(handle, true, { alwaysAllow: true });
    expect(await asked).toEqual(DISCONNECTED_SINCE);
    expect(env.state.actWrites).toEqual([]);
    expect(env.state.act).toBe(false);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('a last-use write that fails lets the request stand, but not for a site disconnected meanwhile', async () => {
    const env = await setup();
    env.state.lastUsedFails = true;
    const { asked, handle } = await promptThenDisconnect(env);
    env.decide(handle, true, { alwaysAllow: false });
    expect(await asked).toEqual(DISCONNECTED_SINCE);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });
});

// The core's description of an add (freedom-core #681), as main's prompt shows it.
const BATCH = 'a7'.repeat(32);
const description = (overrides = {}) => ({
  batchId: BATCH,
  owner: '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0',
  depth: 20,
  bucketDepth: 16,
  immutable: true,
  capacityBytes: 44700000,
  expiresAt: '2027-03-01T12:00:00.000Z',
  relay: 'wss://relay.example/chunks/stream',
  relayHost: 'relay.example',
  verified: true,
  addedBefore: false,
  ...overrides,
});
const ADD = { batchId: BATCH, relay: 'wss://relay.example/chunks/stream' };

describe('the storage extension (#1416): the grant, the core\'s description of an add, and how main approved it', () => {
  async function describeRequest(env, n = 0) {
    await until(() => env.core().requests('swarm.describe').length > n, `swarm.describe #${n}`);
    return env.core().requests('swarm.describe')[n];
  }

  test("an add is described first: swarm.describe with the add's params and no approval, its parent on the swarm.describe row", async () => {
    const env = await setup({ rules: { storage: false } });
    const page = env.tab();
    const asked = page.ask('swarm_addBatch', ADD);
    const described = await describeRequest(env);
    expect(described.params).toEqual({
      method: { string: 'swarm_addBatch' },
      params: writePageParams('swarm_addBatch', ADD).typed,
      deadline_ms: 300_000,
    });
    expect(described.context).toEqual({
      caller: 'page',
      page: { origin: KEY, top_origin: KEY, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false },
    });
    expect(env.opened).toHaveLength(1);
    expect(env.opened[0].capture.row).toBe('swarm.describe');
    expect(env.opened[0].capture.params).toEqual(readTyped(described.params.params));
    expect(env.coreRequests.size('swarm')).toBe(1);
    env.core().respond(described.id, typedResult(description()));
    // The add's prompt shows the core's description, never the page's params.
    await until(() => env.prompts().length === 1, 'the add prompt');
    const [prompt] = env.prompts();
    expect(prompt.kind).toBe('swarm.storage');
    expect(prompt.view).toEqual({ method: 'swarm_addBatch', grantMode: false, batch: description() });
    const decided = env.decide(prompt.handle, true, { alwaysAllow: false });
    const request = await env.swarmRequest();
    expect(request.params.approval).toBe('user');
    expect(env.opened[1].capture.row).toBe('addBatch');
    env.core().respond(request.id, typedResult({ added: true, batch: { batchId: BATCH } }));
    expect(await asked).toEqual({ result: { added: true, batch: { batchId: BATCH } } });
    expect(await decided).toEqual({ ok: true });
    // An add resets no timer; only a signed sign-in does.
    expect(env.vaultTimer).not.toHaveBeenCalled();
  });

  test("an add the core refuses when it describes it gets the core's error, and no prompt and no request", async () => {
    const env = await setup();
    const page = env.tab();
    const asked = page.ask('swarm_addBatch', ADD);
    const described = await describeRequest(env);
    const error = { code: -32602, message: 'This batch is not on Gnosis', data: { reason: 'unknown_batch' } };
    env.core().respond(described.id, { error_typed: writeTyped(error) });
    expect(await asked).toEqual({ error });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test("a description main can't read is no prompt: -32603", async () => {
    const env = await setup();
    const page = env.tab();
    const asked = page.ask('swarm_addBatch', ADD);
    const described = await describeRequest(env);
    env.core().respond(described.id, typedResult(description({ relayHost: 7 })));
    expect(await asked).toEqual({ error: { code: -32603, message: 'Could not read the batch' } });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('the rule answers a re-add outside custody (`auto`); a first add, and a re-add in custody, ask (`user`)', async () => {
    const env = await setup();
    const page = env.tab();
    // A re-add, the rule on, no custody: no prompt.
    const reAdd = page.ask('swarm_addBatch', ADD);
    env.core().respond((await describeRequest(env, 0)).id, typedResult(description({ addedBefore: true })));
    const first = await env.swarmRequest(0);
    expect(first.params.approval).toBe('auto');
    env.core().respond(first.id, typedResult({ added: true }));
    await reAdd;
    expect(env.prompts()).toEqual([]);
    // A first add, the rule on: the prompt.
    const fresh = page.ask('swarm_addBatch', ADD);
    env.core().respond((await describeRequest(env, 1)).id, typedResult(description()));
    await until(() => env.prompts().length === 1, 'the first add prompt');
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: false });
    const second = await env.swarmRequest(1);
    expect(second.params.approval).toBe('user');
    env.core().respond(second.id, typedResult({ added: true }));
    await fresh;
    // A re-add in custody: the prompt.
    env.state.custody = true;
    const held = page.ask('swarm_addBatch', ADD);
    env.core().respond((await describeRequest(env, 2)).id, typedResult(description({ addedBefore: true })));
    await until(() => env.prompts().length === 2, 'the custody prompt');
    env.decide(env.prompts()[1].handle, true, { alwaysAllow: false });
    const third = await env.swarmRequest(2);
    expect(third.params.approval).toBe('user');
    env.core().respond(third.id, typedResult({ added: true }));
    await held;
  });

  // freedom-core #766 (cored 0.51.0): the core's check of a request's
  // params, `swarm.describe { method, params, deadline_ms, check: "params"
  // }`, before any sheet, prompt or write. Its refusal is the page's answer
  // and nothing after it is shown, written or handed over. No storage grant
  // is needed for it, so an invalid sign-in or add never gets one. A
  // disconnected site keeps 4100, with no sheet. A check the core couldn't
  // make leaves the request to decide.
  const consentSheet = (origin) => ({
    kind: 'consent',
    token: 't',
    model: {
      origin,
      name: 'App',
      description: '',
      changed: [{ key: 'storage', label: 'Storage', detail: 'd', why: 'w' }],
      removed: [],
      createsIdentity: false,
      preservedIdentity: true,
      isUpdate: false,
    },
  });
  const SHORT_NONCE = { code: -32602, message: 'nonce must be at least 8 alphanumeric characters', data: { reason: 'invalid_params' } };
  const BAD_RELAY = { code: -32602, message: 'relay is not a URL', data: { reason: 'invalid_relay' } };
  const NOT_CONNECTED = { code: 4100, message: 'Origin not authorized. Call swarm_requestAccess first.' };
  // The core's check refuses the first `times` calls with `refusal`, then
  // passes.
  const refuseChecks = (env, refusal, times = 1) => {
    let left = times;
    env.core().paramsCheck = () => (left-- > 0 ? { error_typed: writeTyped(refusal) } : { result_typed: { null: true } });
  };
  test("the check is its own swarm.describe: the request's typed params, its deadline and page, check: params", async () => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    const page = env.tab(WEB_URL);
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask('swarm_signIn', { nonce: 'n0nce' })).toEqual({ error: SHORT_NONCE });
    const [check] = env.core().checks();
    expect(check.params).toEqual({
      method: { string: 'swarm_signIn' },
      params: writePageParams('swarm_signIn', { nonce: 'n0nce' }).typed,
      deadline_ms: methodRow('swarm', 'swarm_signIn').timeoutMs,
      check: 'params',
    });
    expect(check.context).toEqual({
      caller: 'page',
      page: { origin: WEB_KEY, top_origin: WEB_KEY, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false },
    });
    // Its own call: no parent opened, nothing registered.
    expect(env.opened).toEqual([]);
    expect(env.coreRequests.size()).toBe(0);
  });

  test.each([
    ['a sign-in', 'swarm_signIn', { nonce: 'n0nce' }, SHORT_NONCE, { nonce: 'k7Xf2Qp9rTz4' }],
    ['an add', 'swarm_addBatch', { batchId: BATCH, relay: 'wss://xn--0ca24w.example/chunks/stream' }, BAD_RELAY, ADD],
  ])("without storage access, %s the core's check refuses: no prompt, no grant or rule written, nothing described or sent; a valid call still asks", async (_label, method, params, refusal, valid) => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    refuseChecks(env, refusal);
    expect(await page.ask(method, params)).toEqual({ error: refusal });
    expect(env.prompts()).toEqual([]);
    expect(env.state.storageWrites).toEqual([]);
    expect(env.state.ruleGrants).toEqual([]);
    expect(env.state.lastUsedWrites).toBe(0);
    expect(env.core().requests('swarm.describe')).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
    // The next valid call still gets the grant's prompt.
    void page.ask(method, valid);
    await until(() => env.prompts().length === 1, 'the grant prompt');
    expect(env.prompts()[0]).toMatchObject({ kind: 'swarm.storage', view: { method, grantMode: true } });
    expect(env.core().checks()).toHaveLength(2);
  });

  test("with storage access and the rule on, the core's refusal comes before the rule: nothing sent", async () => {
    const env = await setup();
    const page = env.tab(WEB_URL);
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask('swarm_signIn', { nonce: 'short' })).toEqual({ error: SHORT_NONCE });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test.each([
    ['not_moved', { code: 'not_moved', message: 'the Swarm grants have not moved' }],
    ['invalid_argument (a core without the check)', { code: 'invalid_argument', message: "swarm.request's params have an unknown member" }],
  ])('a check the core answers %s: the request decides, its prompts and hand-off as before', async (_label, fail) => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    env.core().paramsCheck = () => ({ fail });
    const asked = page.ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' });
    await until(() => env.prompts().length === 1, 'the grant prompt');
    env.decide(env.prompts()[0].handle, true, {});
    await until(() => env.prompts().length === 2, 'the sign-in prompt');
    env.decide(env.prompts()[1].handle, true, { alwaysAllow: false });
    const request = await env.swarmRequest();
    env.core().respond(request.id, { error_typed: writeTyped(SHORT_NONCE) });
    expect(await asked).toEqual({ error: SHORT_NONCE });
    expect(env.core().checks()).toHaveLength(1);
  });

  // Codex on #1651 (A): params main itself won't send never wait for a
  // consent. A nonce or batch ID of bytes past 64 KiB (where no method reads
  // data, so `bytes_elsewhere`, which neither main's reader nor the core's
  // takes) is the request's INVALID_PARAMS; a string whose escaping takes
  // the request past one frame (530,000 double quotes, 1,060,000 bytes as
  // JSON) is its TOO_LARGE, which the client refuses unsent. Both before
  // the core's check is asked: no prompt, and so no storage grant, rule or
  // last use, though every prompt that showed would be approved with
  // "Always allow".
  const INVALID_PARAMS = { code: -32602, message: 'Invalid parameters' };
  const REQUEST_TOO_LARGE = { code: -32603, message: 'Request too large' };
  test.each([
    ['a sign-in, its nonce 65,537 bytes', 'swarm_signIn', () => ({ nonce: new Uint8Array(65537) }), INVALID_PARAMS],
    ['an add, its batch ID 65,537 bytes', 'swarm_addBatch', () => ({ batchId: new Uint8Array(65537) }), INVALID_PARAMS],
    ['a sign-in, its nonce 530,000 double quotes', 'swarm_signIn', () => ({ nonce: '"'.repeat(530000) }), REQUEST_TOO_LARGE],
    ['an add, its batch ID 530,000 double quotes', 'swarm_addBatch', () => ({ batchId: '"'.repeat(530000) }), REQUEST_TOO_LARGE],
  ])("without storage access, %s: the request's own refusal before the check, so no prompt, grant or rule", async (_label, method, paramsOf, answer) => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    let settled = false;
    const asked = page.ask(method, paramsOf()).finally(() => {
      settled = true;
    });
    // As a user would: every prompt approved, "Always allow" on.
    const decided = new Set();
    while (!settled) {
      for (const prompt of env.prompts()) {
        if (decided.has(prompt.handle)) continue;
        decided.add(prompt.handle);
        env.decide(prompt.handle, true, prompt.view?.grantMode ? {} : { alwaysAllow: true });
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await asked).toEqual({ error: answer });
    expect(env.prompts()).toEqual([]);
    expect(env.state.storageWrites).toEqual([]);
    expect(env.state.ruleGrants).toEqual([]);
    expect(env.state.lastUsedWrites).toBe(0);
    expect(env.core().checks()).toEqual([]);
    expect(env.core().requests('swarm.describe')).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test("a request that fits one frame by the approval it goes with still gets the core's check", async () => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask('swarm_signIn', { nonce: '"'.repeat(520000) })).toEqual({ error: SHORT_NONCE });
    expect(env.core().checks()).toHaveLength(1);
    expect(env.prompts()).toEqual([]);
  });

  // Codex on #1651's second look (B): the frame a request must fit is the
  // client's own measure, at the ID it really takes (only a request waiting
  // for the core reserves the widest), with the approval the request goes
  // with or none. A sign-in a few bytes under one frame at its ID, which the
  // widest ID would put over it, is checked, and asks for the grant.
  test("a sign-in just under one frame at the client's ID is checked and asks for the grant, though the widest ID wouldn't fit it", async () => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    const pageContext = { origin: WEB_KEY, top_origin: WEB_KEY, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false };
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
          context: { caller: 'page', page: pageContext },
        })
      );
    // Two bytes under at the next ID, with room for its digits to grow by one.
    const id = env.client.current.nextId;
    const nonce = 'k'.repeat(MAX_PAYLOAD - framed(id, '') - 2);
    expect(framed(id, nonce)).toBe(MAX_PAYLOAD - 2);
    expect(framed(Number.MAX_SAFE_INTEGER, nonce)).toBeGreaterThan(MAX_PAYLOAD);
    const asked = page.ask('swarm_signIn', { nonce });
    await until(() => env.prompts().length === 1, 'the grant prompt');
    expect(env.prompts()[0]).toMatchObject({ kind: 'swarm.storage', view: { method: 'swarm_signIn', grantMode: true } });
    expect(env.core().checks()).toHaveLength(1);
    env.decide(env.prompts()[0].handle, false);
    expect((await asked).error).toMatchObject({ code: 4001 });
  });

  // Codex on #1651's second look (A): only a protocol error the core
  // answered leaves the request to decide. A check the client never sent
  // (`busy`: every one of its outstanding slots taken) gets the request's
  // own answer for that, 4900 busy, before any prompt: even with the slots
  // free again while the user decided, and every prompt approved with
  // "Always allow", no storage grant, rule or last use is written for a
  // call the core would refuse.
  test.each([
    ['a sign-in', 'swarm_signIn', { nonce: 'short' }],
    ['an add', 'swarm_addBatch', { batchId: 'zz' }],
  ])("%s whose check the client refuses unsent as busy: 4900 busy before any prompt, nothing written", async (_label, method, params) => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    // Every slot taken for the check, and free again once it was refused.
    const maxPending = env.client.maxPending;
    env.client.maxPending = 0;
    const request = env.client.request.bind(env.client);
    env.client.request = (coreMethod, body, ...rest) => {
      const out = request(coreMethod, body, ...rest);
      if (coreMethod === 'swarm.describe' && body?.check === 'params') env.client.maxPending = maxPending;
      return out;
    };
    let settled = false;
    const asked = page.ask(method, params).finally(() => {
      settled = true;
    });
    const decided = new Set();
    while (!settled) {
      for (const prompt of env.prompts()) {
        if (decided.has(prompt.handle)) continue;
        decided.add(prompt.handle);
        env.decide(prompt.handle, true, prompt.view?.grantMode ? {} : { alwaysAllow: true });
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await asked).toEqual({ error: { code: 4900, message: 'busy', data: { reason: 'busy' } } });
    expect(env.prompts()).toEqual([]);
    expect(env.state.storageWrites).toEqual([]);
    expect(env.state.ruleGrants).toEqual([]);
    expect(env.state.lastUsedWrites).toBe(0);
    expect(env.core().checks()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
    expect(env.client.maxPending).toBe(maxPending);
    // Its slots free, the same call gets the core's check.
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask(method, params)).toEqual({ error: SHORT_NONCE });
    expect(env.core().checks()).toHaveLength(1);
  });

  // Codex on #1651 (B): main's own refusal of a subscription's `history`
  // comes after the core's check and is settled as the check's is: a site
  // that isn't connected gets 4100, with no sheet.
  test.each([
    ["the core's check refuses it", true],
    ['only main refuses it (the check passed)', false],
  ])("an unconnected site's subscription with a `history` that is no boolean: not_connected, no sheet (%s)", async (_label, coreRefuses) => {
    const env = await setup({ manifest: consentSheet(KEY) });
    env.state.grants.delete(KEY);
    const page = env.tab();
    if (coreRefuses) refuseChecks(env, { code: -32602, message: 'history must be a boolean', data: { reason: 'invalid_params' } });
    expect(await page.ask('swarm_subscribe', { kind: 'pss', topic: 'chat', history: 'yes' })).toEqual({ error: NOT_CONNECTED });
    expect(env.core().checks()).toHaveLength(1);
    expect(env.prompts()).toEqual([]);
    expect(env.state.decides).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test("an unconnected site's invalid call gets main's not_connected, with no sheet: the core checks the connection first", async () => {
    const env = await setup({ manifest: consentSheet(WEB_KEY) });
    env.state.grants.delete(WEB_KEY);
    const page = env.tab(WEB_URL);
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask('swarm_signIn', { nonce: 'n0nce' })).toEqual({ error: NOT_CONNECTED });
    expect(env.prompts()).toEqual([]);
    expect(env.state.decides).toEqual([]);
  });

  test("a connected site's sheet is never shown for an invalid call (its Allow all could grant storage and the rule); a valid call still shows it", async () => {
    const env = await setup({ rules: { ...RULES, storage: false }, manifest: consentSheet(WEB_KEY) });
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    refuseChecks(env, BAD_RELAY);
    expect(await page.ask('swarm_addBatch', { batchId: BATCH, relay: 'wss://xn--0ca24w.example/chunks/stream' })).toEqual({ error: BAD_RELAY });
    expect(env.prompts()).toEqual([]);
    expect(env.state.decides).toEqual([]);
    expect(env.state.storageWrites).toEqual([]);
    void page.ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' });
    await until(() => env.prompts().length === 1, 'the sheet');
    expect(env.prompts()[0].kind).toBe('swarm.manifest');
  });

  test.each([
    ['still connected', true, SHORT_NONCE],
    ['disconnected meanwhile', false, NOT_CONNECTED],
  ])('a record the mirror hides for now, the site %s: asked of the core first, then answered with no sheet', async (_label, connected, answer) => {
    const env = await setup({ manifest: consentSheet(WEB_KEY) });
    env.state.hidden.add(WEB_KEY);
    if (!connected) env.state.grants.delete(WEB_KEY);
    const page = env.tab(WEB_URL);
    refuseChecks(env, SHORT_NONCE);
    expect(await page.ask('swarm_signIn', { nonce: 'n0nce' })).toEqual({ error: answer });
    expect(env.state.confirms).toBe(1);
    expect(env.prompts()).toEqual([]);
    expect(env.state.decides).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('a site the sheet connects is checked again right after the connection, before anything else', async () => {
    const env = await setup({ rules: { ...RULES, storage: false }, manifest: consentSheet(WEB_KEY) });
    env.state.storage = false;
    env.state.grants.delete(WEB_KEY);
    env.state.connectOnConsent = true;
    const page = env.tab(WEB_URL);
    // The first check passes (the site isn't connected); the one after the
    // sheet refuses.
    let calls = 0;
    env.core().paramsCheck = () => (calls++ === 0 ? { result_typed: { null: true } } : { error_typed: writeTyped(SHORT_NONCE) });
    const asked = page.ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' });
    await until(() => env.prompts().length === 1, 'the sheet');
    expect(env.prompts()[0].kind).toBe('swarm.manifest');
    env.decide(env.prompts()[0].handle, true, { outcome: 'individual' });
    expect(await asked).toEqual({ error: SHORT_NONCE });
    expect(env.core().checks()).toHaveLength(2);
    expect(env.prompts()).toHaveLength(1);
    expect(env.state.storageWrites).toEqual([]);
  });

  // The check's own call carries bytes past the inline bound as part
  // descriptors, their declared lengths what the core's size checks read
  // (10 MiB + 1 is its payload_too_large, with limit and actual): main
  // serves no part and opens no shell parent for it.
  test('a body past 64 KiB goes to the check as a part descriptor: no part served, no parent opened', async () => {
    const env = await setup({ rules: { ...RULES, publish: false } });
    const page = env.tab();
    const TOO_LARGE = {
      code: -32602,
      message: 'Payload exceeds maximum size of 10485760 bytes',
      data: { reason: 'payload_too_large', limit: 10485760, actual: 10485761 },
    };
    refuseChecks(env, TOO_LARGE);
    const data = new Uint8Array(100 * KIB).fill(3);
    expect(await page.ask('swarm_publishData', { data })).toEqual({ error: TOO_LARGE });
    const [check] = env.core().checks();
    expect(check.params.params).toEqual({ object: [['data', { bytes: 100 * KIB, kind: 'Uint8Array', part: 0 }]] });
    expect(env.opened).toEqual([]);
    expect(env.shell.stats()).toMatchObject({ parents: 0, parts: 0 });
    expect(env.core().requests('swarm.request')).toEqual([]);
    expect(env.prompts()).toEqual([]);
  });

  // A SOC whose owner is one of Freedom's keys and whose signature doesn't
  // recover: the check answers the signature's -32602, where the request
  // would answer 4100 freedom_identity. Main answers the check's refusal as
  // it is, mapped to nothing.
  test("a SOC the check refuses on its signature gets exactly that refusal, never the request's freedom_identity", async () => {
    const env = await setup({ rules: { ...RULES, publish: false } });
    const page = env.tab();
    const SIGNATURE = {
      code: -32602,
      message: 'The signature does not recover to owner for this identifier and chunk',
      data: { reason: 'invalid_signature' },
    };
    refuseChecks(env, SIGNATURE);
    const params = { owner: `0x${OWNER}`, identifier: ID, signature: SIG, data: new Uint8Array([1, 2, 3]) };
    expect(await page.ask('swarm_publishSingleOwnerChunk', params)).toEqual({ error: SIGNATURE });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  // Codex on #1664's second look (B2): a `{ type: 'Buffer', data }` past
  // the inline total is converted by the params check as by the request, so
  // one the conversion refuses is refused before the prompt, with no rule or
  // last use written.
  test("a Buffer JSON file past the inline total that the request can't write: refused before the prompt, nothing written", async () => {
    const env = await setup({ rules: { ...RULES, publish: false } });
    const files = [
      ...Array.from({ length: 4 }, (_, i) => ({ path: `${i}.bin`, bytes: new Uint8Array(64 * KIB) })),
      { path: 'x.bin', bytes: { type: 'Buffer', data: [1n] } },
    ];
    expect(await env.tab().ask('swarm_publishFiles', { files })).toEqual({ error: { code: -32602, message: 'Invalid parameters' } });
    expect({ prompts: env.prompts().length, rules: env.state.ruleGrants, lastUsed: env.state.lastUsedWrites, sent: env.core().requests('swarm.request').length }).toEqual({
      prompts: 0,
      rules: [],
      lastUsed: 0,
      sent: 0,
    });
  });

  // Every tier main prompts for, and the two that hand over with no
  // prompt (an upload's status, a subscription): the refusal before the
  // prompt or the hand-off.
  test.each([
    ['swarm_publishData', { data: 'hello' }, { publish: false }],
    ['swarm_getUploadStatus', { tagUid: 5 }, {}],
    ['swarm_createFeed', { name: 'blog' }, { feeds: false }],
    ['swarm_deriveSharedSecrets', { publicKeys: [PEER] }, { signing: false }],
    ['swarm_sendPss', { topic: 'chat', target: '00', recipient: `02${'28'.repeat(32)}`, data: 'hi' }, { messaging: false }],
    ['swarm_subscribe', { kind: 'pss', topic: 'chat' }, {}],
    ['swarm_openAct', { reference: REF, publisher: ACT_PUBLISHER, historyAddress: OTHER_REF }, {}],
  ])("%s: the core's check refuses before any prompt or hand-off", async (method, params, rules) => {
    const env = await setup({ rules: { ...RULES, ...rules } });
    env.state.act = false;
    const page = env.tab();
    const refusal = { code: -32602, message: `the core refuses ${method}'s params`, data: { reason: 'invalid_params' } };
    refuseChecks(env, refusal);
    expect(await page.ask(method, params)).toEqual({ error: refusal });
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
    expect(env.core().checks().map((c) => c.params.method)).toEqual([{ string: method }]);
    expect(env.state.lastUsedWrites).toBe(0);
  });

  // A sign-in whose expiry passes while a prompt is open: refused in the
  // core's words at the write, with nothing written.
  describe('an expiry that passes while the user decides', () => {
    let clock;
    beforeEach(() => {
      clock = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
    });
    afterEach(() => jest.restoreAllMocks());
    const PAST = { code: -32602, message: 'expirationTime is in the past', data: { reason: 'invalid_params' } };
    const expiring = () => ({ nonce: 'k7Xf2Qp9rTz4', expirationTime: new Date(clock + 60_000).toISOString() });
    // The core's description of the sign-in (freedom-core #783): the
    // moment its expiry brings the request's refusal.
    const expiresIn = (env, ms) => {
      env.state.signInExpiry = { ms: clock + ms, refusal: PAST };
    };

    test("during the grant's prompt: no storage access written, and nothing sent", async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      env.state.storage = false;
      expiresIn(env, 60_000);
      const page = env.tab(WEB_URL);
      const asked = page.ask('swarm_signIn', expiring());
      await until(() => env.prompts().length === 1, 'the grant prompt');
      expect(env.prompts()[0]).toMatchObject({ kind: 'swarm.storage', view: { grantMode: true } });
      clock += 120_000;
      env.decide(env.prompts()[0].handle, true, {});
      expect(await asked).toEqual({ error: PAST });
      expect(env.state.storageWrites).toEqual([]);
      expect(env.state.ruleGrants).toEqual([]);
      expect(env.core().requests('swarm.request')).toEqual([]);
      // Described once, before the grant's prompt.
      expect(env.core().descriptions().map((d) => d.params.method)).toEqual([{ string: 'swarm_signIn' }]);
    });

    test('a moment still ahead at the last write: the sign-in goes, with no expiry of main\'s own reading', async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      // Whatever the page's text says, the core's moment decides.
      env.state.signInExpiry = { ms: clock + 600_000, refusal: PAST };
      const page = env.tab(WEB_URL);
      const asked = page.ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4', expirationTime: new Date(clock + 1).toISOString() });
      await until(() => env.prompts().length === 1, 'the sign-in prompt');
      clock += 120_000;
      env.decide(env.prompts()[0].handle, true, { alwaysAllow: false });
      const request = await env.swarmRequest();
      env.core().respond(request.id, typedResult({ message: 'm', signature: `0x${'11'.repeat(65)}`, address: `0x${'22'.repeat(20)}` }));
      expect((await asked).result).toMatchObject({ message: 'm' });
    });

    test("a sign-in the core's description refuses: that refusal, with no prompt and nothing written", async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      env.state.storage = false;
      env.core().describeWrite = () => ({ error_typed: writeTyped(PAST) });
      const page = env.tab(WEB_URL);
      expect(await page.ask('swarm_signIn', expiring())).toEqual({ error: PAST });
      expect({ prompts: env.prompts().length, storage: env.state.storageWrites, sent: env.core().requests('swarm.request') }).toEqual({
        prompts: 0,
        storage: [],
        sent: [],
      });
    });

    test('a sign-in main could get no description of: refused, with no prompt and nothing written', async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      env.state.storage = false;
      env.core().describeWrite = () => ({ fail: { code: 'not_moved', message: 'The stores have not moved yet' } });
      const page = env.tab(WEB_URL);
      const answer = await page.ask('swarm_signIn', expiring());
      expect(answer.error).toMatchObject({ code: -32603 });
      expect({ prompts: env.prompts().length, storage: env.state.storageWrites, sent: env.core().requests('swarm.request') }).toEqual({
        prompts: 0,
        storage: [],
        sent: [],
      });
    });

    test("during the sign-in's own prompt, a one-time approval: no last use written, nothing sent", async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      expiresIn(env, 60_000);
      const page = env.tab(WEB_URL);
      const asked = page.ask('swarm_signIn', expiring());
      await until(() => env.prompts().length === 1, 'the sign-in prompt');
      clock += 120_000;
      env.decide(env.prompts()[0].handle, true, { alwaysAllow: false });
      expect(await asked).toEqual({ error: PAST });
      expect(env.state.lastUsedWrites).toBe(0);
      expect(env.core().requests('swarm.request')).toEqual([]);
    });

    test('during the sign-in\'s own prompt, with "Always allow": no rule written', async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      expiresIn(env, 60_000);
      const page = env.tab(WEB_URL);
      const asked = page.ask('swarm_signIn', expiring());
      await until(() => env.prompts().length === 1, 'the sign-in prompt');
      expect(env.prompts()[0]).toMatchObject({ kind: 'swarm.storage', view: { grantMode: false } });
      clock += 120_000;
      env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
      expect(await asked).toEqual({ error: PAST });
      expect(env.state.ruleGrants).toEqual([]);
      expect(env.core().requests('swarm.request')).toEqual([]);
    });
  });

  // Codex on #1664 (A1): what the site's grant was before the sign-in's
  // description is not relied on after it. The description's reply held
  // while the grant changes, then let go.
  describe('the grant changing while the sign-in is described', () => {
    const NONCE = { nonce: 'k7Xf2Qp9rTz4' };
    // The description, held: answered by the test.
    const hold = (env) => {
      env.core().describeWrite = () => undefined;
    };
    const release = async (env) => {
      await until(() => env.core().descriptions().length === 1, 'the description');
      env.core().respond(env.core().descriptions()[0].id, typedResult({ expiry: null }));
    };
    const written = (env) => ({
      prompts: env.prompts().map((p) => ({ kind: p.kind, grantMode: p.view.grantMode })),
      storage: env.state.storageWrites.length,
      rules: env.state.ruleGrants,
      lastUsed: env.state.lastUsedWrites,
      sent: env.core().requests('swarm.request').length,
    });

    test('the storage grant and its rule revoked: the grant is asked for again, never assumed; rejected, nothing written', async () => {
      const env = await setup();
      hold(env);
      const asked = env.tab(WEB_URL).ask('swarm_signIn', NONCE);
      await until(() => env.core().descriptions().length === 1, 'the description');
      env.state.storage = false;
      env.state.grants.get(WEB_KEY).autoApprove.storage = false;
      await release(env);
      await until(() => env.prompts().length === 1, 'a prompt');
      env.decide(env.prompts()[0].handle, false);
      expect(await asked).toEqual({ error: { code: 4001, message: 'User rejected the request' } });
      expect(written(env)).toEqual({
        prompts: [{ kind: 'swarm.storage', grantMode: true }],
        storage: 0,
        rules: [],
        lastUsed: 0,
        sent: 0,
      });
    });

    // Codex on #1664's second look (B1): the current grant decides whether
    // the grant's prompt is needed, but the rule answers only under the
    // grant the request came with, held still: one given or given again
    // meanwhile asks for the sign-in itself.
    test.each([
      ['given while it was described, with its rule', false, 5],
      ['revoked and given again while it was described', true, 7],
    ])('a storage grant %s: no grant prompt, but the sign-in is asked, never the rule\'s', async (_what, heldFirst, grantedAt) => {
      const env = await setup();
      env.state.storage = heldFirst;
      hold(env);
      const asked = env.tab(WEB_URL).ask('swarm_signIn', NONCE);
      await until(() => env.core().descriptions().length === 1, 'the description');
      env.state.storage = grantedAt;
      env.state.grants.get(WEB_KEY).autoApprove.storage = true;
      await release(env);
      await until(() => env.prompts().length === 1, 'the sign-in prompt');
      env.decide(env.prompts()[0].handle, false);
      expect(await asked).toEqual({ error: { code: 4001, message: 'User rejected the request' } });
      expect(written(env)).toEqual({
        prompts: [{ kind: 'swarm.storage', grantMode: false }],
        storage: 0,
        rules: [],
        lastUsed: 0,
        sent: 0,
      });
    });

    test('the same storage grant held throughout, with its rule: the rule answers, with no prompt', async () => {
      const env = await setup();
      hold(env);
      const asked = env.tab(WEB_URL).ask('swarm_signIn', NONCE);
      await release(env);
      const request = await env.swarmRequest();
      expect(request.params.approval).toBe('auto');
      env.core().respond(request.id, typedResult({ message: 'm', signature: `0x${'11'.repeat(65)}`, address: `0x${'22'.repeat(20)}` }));
      expect((await asked).result).toMatchObject({ message: 'm' });
      expect(env.prompts()).toEqual([]);
    });

    test('the site disconnected: refused, with no prompt and nothing written', async () => {
      const env = await setup();
      hold(env);
      const asked = env.tab(WEB_URL).ask('swarm_signIn', NONCE);
      await until(() => env.core().descriptions().length === 1, 'the description');
      env.state.grants.delete(WEB_KEY);
      await release(env);
      expect(await asked).toEqual({
        error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
      });
      expect(written(env)).toEqual({ prompts: [], storage: 0, rules: [], lastUsed: 0, sent: 0 });
    });

    test('the storage grant revoked while the sign-in\'s own prompt is open, "Always allow" chosen: no rule or last use written, and the core\'s refusal', async () => {
      const env = await setup({ rules: { ...RULES, storage: false } });
      const asked = env.tab(WEB_URL).ask('swarm_signIn', NONCE);
      await until(() => env.prompts().length === 1, 'the sign-in prompt');
      expect(env.prompts()[0].view.grantMode).toBe(false);
      env.state.storage = false;
      env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
      const request = await env.swarmRequest();
      const NOT_GRANTED = { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'storage_not_granted' } };
      env.core().respond(request.id, { error_typed: writeTyped(NOT_GRANTED) });
      expect(await asked).toEqual({ error: NOT_GRANTED });
      expect({ rules: env.state.ruleGrants, lastUsed: env.state.lastUsedWrites }).toEqual({ rules: [], lastUsed: 0 });
    });
  });

  // Codex on #1664 (A2): the core's answer for a sign-in is held to its
  // params, with no date read by main: `expiry: null` only where the page
  // gave no expiry, else a safe integer of milliseconds and the request's
  // own refusal. Anything else fails closed, before any prompt or write.
  test.each([
    ['no expiry for params that give one', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: null }],
    ['a moment past a safe integer', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: 1e28, refusal: { code: -32602, message: 'past' } } }],
    ['a fractional moment', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: 1.5, refusal: { code: -32602, message: 'past' } } }],
    ['a moment as text', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: '1893456000000', refusal: { code: -32602, message: 'past' } } }],
    ['no refusal', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: 1893456000000 } }],
    ['a refusal with another member', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: 1893456000000, refusal: { code: -32602, message: 'past', extra: 1 } } }],
    ['a refusal whose data is no object', { expirationTime: '2030-01-01T00:00:00Z' }, { expiry: { ms: 1893456000000, refusal: { code: -32602, message: 'past', data: 'x' } } }],
    ['an expiry for params that give none', {}, { expiry: { ms: 1893456000000, refusal: { code: -32602, message: 'past' } } }],
    ['no expiry member', {}, {}],
  ])("a sign-in answer with %s: refused, with no prompt and nothing written", async (_what, extra, answer) => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.state.storage = false;
    env.core().describeWrite = () => typedResult(answer);
    expect(await env.tab(WEB_URL).ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4', ...extra })).toEqual({
      error: { code: -32603, message: 'Could not read the sign-in' },
    });
    expect({ prompts: env.prompts().length, storage: env.state.storageWrites, lastUsed: env.state.lastUsedWrites }).toEqual({
      prompts: 0,
      storage: [],
      lastUsed: 0,
    });
  });

  test('a sign-in whose expirationTime is undefined is one with no expiry', async () => {
    const env = await setup({ rules: { ...RULES, storage: false } });
    env.core().describeWrite = () => typedResult({ expiry: null });
    const asked = env.tab(WEB_URL).ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4', expirationTime: undefined });
    await until(() => env.prompts().length === 1, 'the sign-in prompt');
    env.decide(env.prompts()[0].handle, false);
    expect((await asked).error).toMatchObject({ code: 4001 });
  });

  test('without the grant: its prompt first, written for the page, then the sign-in\'s own prompt, which the rule of a fresh grant never answers', async () => {
    const env = await setup();
    env.state.storage = false;
    const page = env.tab(WEB_URL);
    const asked = page.ask('swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' });
    await until(() => env.prompts().length === 1, 'the grant prompt');
    expect(env.prompts()[0]).toMatchObject({ kind: 'swarm.storage', view: { method: 'swarm_signIn', grantMode: true } });
    env.decide(env.prompts()[0].handle, true, {});
    await until(() => env.prompts().length === 2, 'the sign-in prompt');
    expect(env.state.storageWrites).toEqual([
      { key: WEB_KEY, page: expect.objectContaining({ origin: WEB_KEY, navigation: page.navigation }) },
    ]);
    expect(env.prompts()[1]).toMatchObject({ kind: 'swarm.storage', view: { method: 'swarm_signIn', grantMode: false } });
    env.decide(env.prompts()[1].handle, true, { alwaysAllow: false });
    const request = await env.swarmRequest();
    expect(request.params.approval).toBe('user');
    const signed = { message: 'm', signature: `0x${'11'.repeat(65)}`, address: '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0' };
    env.core().respond(request.id, typedResult(signed));
    expect(await asked).toEqual({ result: signed });
    // A signed sign-in resets the vault's auto-lock timer (vault.touch).
    expect(env.vaultTimer).toHaveBeenCalledTimes(1);
  });

  test("a site disconnected while the grant prompt waits: no grant, main's not_connected, and no request", async () => {
    const env = await setup();
    env.state.storage = false;
    const page = env.tab();
    const asked = page.ask('swarm_getStorageOwner', {});
    await until(() => env.prompts().length === 1, 'the grant prompt');
    env.state.grants.delete(KEY);
    env.decide(env.prompts()[0].handle, true, {});
    expect(await asked).toEqual({
      error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
    });
    expect(env.state.storageWrites).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('a rejected grant writes nothing and asks the core nothing', async () => {
    const env = await setup();
    env.state.storage = false;
    const page = env.tab();
    const asked = page.ask('swarm_getStorageOwner', {});
    await until(() => env.prompts().length === 1, 'the grant prompt');
    env.decide(env.prompts()[0].handle, false, {});
    expect(await asked).toEqual({ error: { code: 4001, message: 'User rejected the request' } });
    expect(env.state.storageWrites).toEqual([]);
    expect(env.core().requests('swarm.request')).toEqual([]);
  });

  test('an add or a sign-in is never sent without how main approved it', async () => {
    const env = await setup();
    const page = env.tab();
    const execute = createSwarmCoreExecute(env.coreDeps);
    const context = { requester: { key: KEY }, signal: new AbortController().signal };
    for (const [method, params] of [
      ['swarm_addBatch', ADD],
      ['swarm_signIn', { nonce: 'k7Xf2Qp9rTz4' }],
    ]) {
      for (const approval of [null, undefined, 'rule', '']) {
        expect(await execute(method, params, KEY, null, { context, approval })).toEqual({
          error: { code: -32603, message: 'Internal error' },
        });
      }
    }
    expect(env.core().requests('swarm.request')).toEqual([]);
    expect(page).toBeTruthy();
  });

  // freedom-core #756: an owner main supplies goes as it is, lowercase, or
  // nothing goes: never dropped into an unpinned write.
  test('an approved owner that is malformed, or with no user approval, sends nothing', async () => {
    const env = await setup();
    const execute = createSwarmCoreExecute(env.coreDeps);
    const context = { requester: { key: KEY }, signal: new AbortController().signal };
    const params = { identifier: ID, data: new Uint8Array([4]) };
    for (const [approval, approvedOwner] of [
      ['user', '0x1234'],
      ['user', `${'ab'.repeat(20)}`],
      ['user', 7],
      ['auto', `0x${'ab'.repeat(20)}`],
      [null, `0x${'ab'.repeat(20)}`],
    ]) {
      expect(await execute('swarm_writeSingleOwnerChunk', params, KEY, null, { context, approval, approvedOwner })).toEqual({
        error: { code: -32603, message: 'Internal error' },
      });
    }
    expect(env.core().requests('swarm.request')).toEqual([]);
  });
});

// The read boundary (node-read-boundary.js, #1571 Codex round 39): the core
// reads a site's batch on Gnosis itself for swarm_addBatch. What it answers
// of the batch asked about is recorded for the setup service, by when the
// request was sent and for the node it went to: its expiry or absence (the
// typed batch_expired and batch_not_found), its depth there. Never the
// page's parameter alone, and nothing for another batch or an ID that
// isn't one.
describe("the core's own batch reads for a site's add reach the read boundary", () => {
  const nodeReads = require('../swarm/node-read-boundary');
  const { coreBatchAnswer } = require('./page-swarm-core');
  let seen;
  let observer;
  beforeEach(() => {
    seen = [];
    let n = 0;
    observer = { begin: (backend) => ({ n: (n += 1), backend }), record: (token, route, answer) => seen.push({ token, route, answer }) };
    nodeReads.setObserver(observer);
  });
  afterEach(() => nodeReads.clearObserver(observer));
  const expired = { code: 4100, message: 'The batch has expired', data: { reason: 'batch_expired' } };
  async function describeRequest(env, n = 0) {
    await until(() => env.core().requests('swarm.describe').length > n, `swarm.describe #${n}`);
    return env.core().requests('swarm.describe')[n];
  }

  test("a description's typed expiry, and its depth, for the batch asked about; the add's own recheck too", async () => {
    const env = await setup({ rules: { storage: false } });
    const page = env.tab();
    const refused = page.ask('swarm_addBatch', ADD);
    const first = await describeRequest(env);
    expect(seen).toEqual([]);
    env.core().respond(first.id, { error_typed: writeTyped(expired) });
    expect(await refused).toEqual({ error: expired });
    expect(seen).toEqual([{ token: { n: 1, backend: { url: NODE_URL } }, route: { name: 'coreBatch', id: BATCH }, answer: { ok: true, status: 200, data: { verdict: 'expired' }, message: null } }]);
    // Described with a depth: that depth. Then the add, which the core
    // rechecks on Gnosis: its expiry by then.
    const asked = page.ask('swarm_addBatch', ADD);
    const second = await describeRequest(env, 1);
    env.core().respond(second.id, typedResult(description({ depth: 21 })));
    await until(() => env.prompts().length === 1, 'the add prompt');
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: false });
    const request = await env.swarmRequest();
    env.core().respond(request.id, { error_typed: writeTyped(expired) });
    expect(await asked).toEqual({ error: expired });
    expect(seen.slice(1).map(({ token, route, answer }) => [token.n, route.id, answer.data])).toEqual([
      // Its expiry too (round 49).
      [2, BATCH, { verdict: 'live', depth: 21, expiresAt: '2027-03-01T12:00:00.000Z' }],
      [3, BATCH, { verdict: 'expired' }],
    ]);
  });

  // Round 41: the core couldn't read the batch on Gnosis (its own 4900, with
  // its own message's prefix): that batch unconfirmed. Another 4900, a
  // locked vault and bad params say nothing of the batch.
  test("the core's own failure to read the batch on Gnosis, and nothing else, says the batch is unconfirmed", async () => {
    const env = await setup({ rules: { storage: false } });
    const page = env.tab();
    const gnosis = { code: 4900, message: 'Could not read the batch from Gnosis: rpc timed out', data: { reason: 'node-not-ready' } };
    const asked = page.ask('swarm_addBatch', ADD);
    const described = await describeRequest(env);
    env.core().respond(described.id, { error_typed: writeTyped(gnosis) });
    expect(await asked).toEqual({ error: gnosis });
    expect(seen).toEqual([expect.objectContaining({ route: { name: 'coreBatch', id: BATCH }, answer: expect.objectContaining({ data: { verdict: 'unreadable' } }) })]);
    expect(coreBatchAnswer(BATCH, { error: { code: 4900, message: 'Swarm node is not ready', data: { reason: 'node-not-ready' } } })).toBeNull();
    expect(coreBatchAnswer(BATCH, { error: { code: 4100, message: 'The vault is locked', data: { reason: 'locked' } } })).toBeNull();
    expect(coreBatchAnswer(BATCH, { error: { code: -32602, message: 'Could not read the batch from Gnosis: x', data: { reason: 'invalid_params' } } })).toBeNull();
  });

  test('another batch in the answer, an answer with nothing of the batch, or an ID that is none: nothing recorded', async () => {
    const env = await setup();
    const page = env.tab();
    const other = page.ask('swarm_addBatch', ADD);
    const described = await describeRequest(env);
    env.core().respond(described.id, typedResult(description({ batchId: 'b8'.repeat(32) })));
    await until(() => env.prompts().length === 1, 'the add prompt');
    env.decide(env.prompts()[0].handle, false, { alwaysAllow: false });
    await other.catch(() => {});
    // An ID that is none: the core's params check refuses it, before any
    // description (freedom-core #766).
    env.core().paramsCheck = () => ({
      error_typed: writeTyped({ code: -32602, message: 'batchId must be 64 hex characters', data: { reason: 'invalid_batch_id' } }),
    });
    expect((await page.ask('swarm_addBatch', { batchId: 'x' })).error.data).toEqual({ reason: 'invalid_batch_id' });
    expect(env.core().requests('swarm.describe')).toHaveLength(1);
    expect(seen).toEqual([]);
    expect(coreBatchAnswer(BATCH, { error: { code: 1, message: 'm', data: { reason: 'wallet_mismatch' } } })).toBeNull();
    expect(coreBatchAnswer(BATCH, { result: { added: true, batch: { batchId: BATCH } } })).toBeNull();
    // No expiry given says nothing of one; a description's explicit null
    // (no whole block left) is kept apart (round 50).
    expect(coreBatchAnswer(BATCH, { result: { added: true, batch: { batchId: BATCH, depth: 22 } } })).toEqual({ verdict: 'live', depth: 22 });
    expect(coreBatchAnswer(BATCH, { result: description({ depth: 22, expiresAt: 5 }) })).toEqual({ verdict: 'live', depth: 22 });
    expect(coreBatchAnswer(BATCH, { result: description({ depth: 22, expiresAt: null }) })).toEqual({ verdict: 'live', depth: 22, expiresAt: null });
    // An add's nested batch comes from the node's stamp status, rounded
    // otherwise: its expiry is not the description's (round 51).
    expect(coreBatchAnswer(BATCH, { result: { added: true, batch: { batchId: BATCH, depth: 22, expiresAt: '2027-03-01T12:00:00.000Z' } } })).toEqual({ verdict: 'live', depth: 22 });
    expect(coreBatchAnswer(BATCH, { error: { code: 1, message: 'm', data: { reason: 'batch_not_found' } } })).toEqual({ verdict: 'absent' });
  });
});

describe("the core's answer as the page gets it", () => {
  test("an error with its data; a 4900 setup reason takes the user to the setup screen, as the JS backend's did", async () => {
    const env = await setup();
    const page = env.tab();
    const asked = page.ask('swarm_publishData', { data: 'x' });
    const request = await env.swarmRequest();
    const error = { code: 4900, message: 'Swarm node is not ready', data: { reason: 'node-not-ready' } };
    env.core().respond(request.id, { error_typed: writeTyped(error) });
    expect(await asked).toEqual({ error });
    expect(env.routeToSetup).toHaveBeenCalledWith(expect.objectContaining({ key: KEY }), 'node-not-ready');
    expect(env.vaultTimer).not.toHaveBeenCalled();
  });

  test.each([
    ['an untyped result', { result: 1 }],
    ['two members', { result_typed: { null: true }, error_typed: { null: true } }],
    ['bytes in a result', { result_typed: { bytes: 1, kind: 'Buffer', base64: 'YQ==' } }],
    ['an error without a code', { error_typed: writeTyped({ message: 'm' }) }],
    ['an error with more', { error_typed: writeTyped({ code: 1, message: 'm', stack: 's' }) }],
  ])('%s is -32603', async (_label, reply) => {
    const env = await setup();
    const asked = env.tab().ask('swarm_readChunk', { reference: REF });
    env.core().respond((await env.swarmRequest()).id, reply);
    expect(await asked).toEqual({
      error: { code: -32603, message: 'The identity core gave no answer for the page' },
    });
  });

  test('a protocol error is -32603 with its text', async () => {
    const env = await setup();
    const asked = env.tab().ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    env.core().send({ type: 'response', id: request.id, error: { code: 'internal', message: 'boom' } });
    expect(await asked).toEqual({ error: { code: -32603, message: 'boom' } });
  });

  // freedom-core #697: a change the core answered too large for one frame
  // may have been done. The site hears the outcome is unknown, never 4001.
  test("a change whose answer says its state is unknown is -32603 with outcome 'unknown'", async () => {
    const env = await setup();
    const asked = env.tab().ask('swarm_publishData', { data: 'x' });
    const request = await env.swarmRequest();
    env.core().send({
      type: 'response',
      id: request.id,
      result: { reply_too_large: true, state: 'unknown', reread: { site: KEY } },
    });
    expect(await asked).toEqual({
      error: { code: -32603, message: STATE_UNKNOWN_MESSAGE, data: { outcome: 'unknown' } },
    });
  });
});

describe("a result's charge (0015's Results for pages; PR 7.1's release)", () => {
  // A read's large answer: its data as base64 text, past 64 KiB.
  const large = { data: 'QUJD'.repeat(25 * KIB), encoding: 'base64' };

  test('held until page-requests has handed the page its answer, then released', async () => {
    const env = await setup();
    const page = await env.named();
    env.resolver.held = [];
    const asked = page.ask('swarm_readFeedEntry', { topic: TOPIC, owner: OWNER, index: 0 });
    let answered = false;
    asked.then(() => {
      answered = true;
    });
    // The name checked before the read.
    await until(() => env.resolver.held.length === 1, 'the first name check');
    env.resolver.held.shift()(IPNS_KEY);
    const request = await env.swarmRequest();
    env.core().respond(request.id, typedResult(large));
    // The dispatcher checks the name again after the read: the answer waits,
    // and its charge with it.
    await until(() => env.resolver.held.length === 1, 'the second name check');
    expect(env.pool.held).toBeGreaterThanOrEqual(2 * 100 * KIB);
    expect(answered).toBe(false);
    env.resolver.held.shift()(IPNS_KEY);
    expect(await asked).toEqual({ result: large });
    await until(() => env.pool.held === 0, 'the charge released');
  });

  test('released when the page gets another answer, or none (its document gone)', async () => {
    const env = await setup();
    const page = await env.named();
    env.resolver.held = [];
    const asked = page.ask('swarm_readFeedEntry', { topic: TOPIC, owner: OWNER, index: 0 });
    await until(() => env.resolver.held.length === 1, 'the first name check');
    env.resolver.held.shift()(IPNS_KEY);
    env.core().respond((await env.swarmRequest()).id, typedResult(large));
    await until(() => env.resolver.held.length === 1, 'the second name check');
    expect(env.pool.held).toBeGreaterThan(0);
    // The name moved meanwhile: the page hears it has no address.
    env.resolver.held.shift()(OTHER_IPNS_KEY);
    expect((await asked).error.code).toBe(4100);
    await until(() => env.pool.held === 0, 'the charge released');
  });

  test('a result main has no room for is dropped, and the page gets 4900 busy', async () => {
    const env = await setup({ poolBytes: 64 * KIB });
    const asked = env.tab().ask('swarm_readData', { reference: REF });
    env.core().respond((await env.swarmRequest()).id, typedResult(large));
    expect(await asked).toEqual({ error: { code: 4900, message: 'busy', data: { reason: 'busy' } } });
    expect(env.pool.held).toBe(0);
  });
});

describe("approval.recheck: one handler and one registry with the EIP-1193 relay (the amendment's point 7)", () => {
  test('live, read now; the Agent read live; crossed asks refused, and none once the request ends', async () => {
    const env = await setup();
    const page = env.tab();
    const asked = page.ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    const pc = request.context.page;
    const recheck = async (params) => env.answer(env.core().ask('approval.recheck', params));
    expect((await recheck({ request: request.id, page: pc })).result).toEqual({ live: true, agent: false });
    env.state.agent = true;
    expect((await recheck({ request: request.id, page: pc })).result).toEqual({ live: true, agent: true });
    env.state.agent = false;
    // Crossed: another PageContext, a member past the two, a request main
    // doesn't hold, and the relay's own asks for a Swarm request.
    const crossed = [
      ['approval.recheck', { request: request.id, page: { ...pc, navigation: pc.navigation + 1 } }],
      ['approval.recheck', { request: request.id, page: { ...pc, transport_key: `ipns://${IPNS_KEY}` } }],
      ['approval.recheck', { request: request.id, page: pc, extra: 1 }],
      ['approval.recheck', { request: request.id + 7, page: pc }],
      [
        'approval.request',
        { request: request.id, prompt: PROMPT, page: pc, kind: 'eth.connect', view: {}, choices: {} },
      ],
      ['eip1193.select_chain', { request: request.id, page: pc, chain_id: 100 }],
    ];
    for (const [method, params] of crossed) {
      const reply = await env.answer(env.core().ask(method, params));
      expect(reply.error).toMatchObject({ code: 'invalid_argument' });
    }
    env.core().respond(request.id, typedResult({ data: '' }));
    await asked;
    expect((await recheck({ request: request.id, page: pc })).error).toMatchObject({ code: 'invalid_argument' });
  });

  test("not live once the document no longer holds its key; a bound page's transport key echoed exactly", async () => {
    const env = await setup();
    const page = await env.named();
    const asked = page.ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    const pc = request.context.page;
    const recheck = async (params) => env.answer(env.core().ask('approval.recheck', params));
    expect((await recheck({ request: request.id, page: pc })).result).toEqual({ live: true, agent: false });
    const { transport_key: _dropped, ...unbound } = pc;
    expect((await recheck({ request: request.id, page: unbound })).error).toMatchObject({ code: 'invalid_argument' });
    // Main's own check of the name finds it moved: the binding ends.
    env.names.set(NAME, OTHER_IPNS_KEY);
    await env.documents.recheckName({ guest: page.guest.id, navigation: page.navigation, nonce: page.nonce, key: pc.origin });
    expect((await recheck({ request: request.id, page: pc })).result).toEqual({ live: false, agent: false });
    env.core().respond(request.id, typedResult({ data: '' }));
    await asked;
  });
});

describe("main's own: one registry for both dispatchers", () => {
  const page = { origin: KEY, top_origin: KEY, frame: 1001, navigation: 1, agent: false };

  test("main's relay serves the recheck of a Swarm request on the shared registry, and only the recheck", async () => {
    const { getEip1193Relay } = require('./page-eip1193');
    const { getCoreRequests } = require('./page-core-requests');
    const context = {
      signal: new AbortController().signal,
      isCurrent: () => true,
      holdsKey: () => true,
      pageContext: () => ({ agent: true }),
    };
    const remove = getCoreRequests().add(9, 4, { family: 'swarm', context, page });
    const relay = getEip1193Relay();
    expect(await relay.approvalRecheck({ request: 4, page }, { generation: 9 })).toEqual({ live: true, agent: true });
    await expect(
      relay.approvalRequest(
        { request: 4, prompt: PROMPT, page, kind: 'eth.connect', view: {}, choices: {} },
        { generation: 9 }
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(relay.running()).toBe(0);
    remove();
    await expect(relay.approvalRecheck({ request: 4, page }, { generation: 9 })).rejects.toMatchObject({
      code: 'invalid_argument',
    });
  });

  test('the dispatcher registers its requests there by default', async () => {
    const { getCoreRequests } = require('./page-core-requests');
    const env = await setup();
    const { coreRequests: _own, ...deps } = env.coreDeps;
    const execute = createSwarmCoreExecute(deps);
    const context = {
      requester: { key: KEY, topKey: KEY, transportKey: KEY, guest: 1, navigation: 1 },
      pageContext: () => page,
      signal: new AbortController().signal,
      isCurrent: () => true,
      holdsKey: () => true,
      whenAnswered: async () => ({ delivered: true }),
    };
    const out = execute('swarm_readChunk', { reference: REF }, KEY, undefined, { context });
    const request = await env.swarmRequest();
    expect(getCoreRequests().size('swarm')).toBe(1);
    const recheck = await env.answer(env.core().ask('approval.recheck', { request: request.id, page }));
    // The test's own relay serves its own registry only.
    expect(recheck.error).toMatchObject({ code: 'invalid_argument' });
    env.core().respond(request.id, typedResult({ data: '' }));
    expect(await out).toEqual({ result: { data: '' } });
    expect(getCoreRequests().size()).toBe(0);
  });
});

describe('cancel at each step (0015, Deadlines and cancel)', () => {
  test('before it is sent: nothing goes, and no parent opens', async () => {
    const env = await setup();
    const execute = createSwarmCoreExecute(env.coreDeps);
    const context = {
      requester: { key: KEY, topKey: KEY, transportKey: KEY, guest: 1, navigation: 1 },
      pageContext: () => ({ origin: KEY, top_origin: KEY, frame: 1001, navigation: 1, agent: false }),
      signal: AbortSignal.abort(),
      whenAnswered: async () => ({ delivered: false }),
    };
    const out = await execute('swarm_readChunk', { reference: REF }, KEY, undefined, { context });
    expect(out.error.code).toBe(-32603);
    await tick();
    expect(env.core().requests('swarm.request')).toHaveLength(0);
    expect(env.opened).toHaveLength(0);
    expect(env.coreRequests.size()).toBe(0);
  });

  test('while the core asks main: the request cancelled and its parent ended, the dial stopped; the ask answered cancelled at the core\'s cancel', async () => {
    const env = await setup();
    env.node.routes.set('/node', () => new Promise(() => {}));
    const page = env.tab();
    const asked = page.ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    const ready = env.core().ready(request.id, 'reachable');
    await until(() => env.node.dials.length === 1, 'the probe dialled');
    // The document goes.
    page.guest.commit(`${OTHER_KEY}/`);
    await asked;
    await until(
      () => env.core().messages.some((m) => m?.type === 'cancel' && m.id === request.id),
      "main's cancel of the request"
    );
    expect(env.node.dials[0].signal.aborted).toBe(true);
    expect(env.shell.stats().parents).toBe(0);
    expect(env.coreRequests.size()).toBe(0);
    for (let i = 0; i < 10; i += 1) await tick();
    expect(env.core().reply(ready)).toBeUndefined();
    env.core().cancel(ready);
    expect((await env.answer(ready)).error).toMatchObject({ code: 'cancelled' });
    expect(env.registry.cancelByDocument).not.toHaveBeenCalled();
  });

  test('while a body streams: the stream aborted, and the pool back at 0', async () => {
    const env = await setup();
    let controller;
    // A feed entry over one chunk: its SOC wraps a root of 5,000 bytes, whose
    // join streams (#1170: a feed read's only streamed call).
    const root = Buffer.concat([spanBytes(5000), Buffer.alloc(64, 7)]);
    const wrapped = wireAddress(root);
    const soc = feedUpdateAddress(TOPIC, OWNER, 0n);
    env.node.routes.set(
      `/chunks/${soc}`,
      () => new Response(Buffer.concat([Buffer.alloc(97), root]), { status: 200 })
    );
    env.node.routes.set(
      `/bytes/${wrapped}`,
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              controller = c;
              c.enqueue(new Uint8Array(1000).fill(1));
            },
          }),
          { status: 200 }
        )
    );
    const page = env.tab();
    const asked = page.ask('swarm_readFeedEntry', { topic: TOPIC, owner: OWNER, index: 0 });
    const request = await env.swarmRequest();
    expect(env.opened[0].capture.row).toBe('readFeedEntry_index');
    const ready = env.core().ready(request.id, 'reachable');
    expect((await env.answer(ready)).result).toEqual({ ok: true });
    const entry = env.core().api(request.id, {
      form: 'chunk',
      method: 'GET',
      path: `/chunks/${soc}`,
      query: [],
      headers: [],
      max_bytes: 4201,
      stream: false,
      feed: { owner: OWNER, index: 0 },
    });
    expect((await env.answer(entry)).result).toMatchObject({ status: 200 });
    const call = env.core().api(request.id, {
      form: 'bytes',
      method: 'GET',
      path: `/bytes/${wrapped}`,
      query: [],
      headers: [],
      max_bytes: 5000,
      stream: true,
    });
    expect((await env.answer(call)).result).toMatchObject({ status: 200 });
    await until(() => env.core().dataOf(call).length === 1000, 'the first bytes');
    expect(env.pool.held).toBeGreaterThan(0);
    page.guest.commit(`${OTHER_KEY}/`);
    await asked;
    await until(() => env.core().terminal(call), "the stream's terminal");
    expect(env.core().terminal(call)).toMatchObject({ kind: KIND_ABORT });
    expect(env.core().messages.some((m) => m?.type === 'cancel' && m.id === request.id)).toBe(true);
    await until(() => env.pool.held === 0 && env.shell.stats().calls === 0, 'the pool at 0');
    // The node's body was let go of.
    expect(() => controller.enqueue(new Uint8Array(1))).toThrow();
  });

  test('after the answer: nothing cancelled, and a late call for the ended parent refused', async () => {
    const env = await setup();
    const page = env.tab();
    const asked = page.ask('swarm_readChunk', { reference: REF });
    const request = await env.swarmRequest();
    env.core().respond(request.id, typedResult({ data: '' }));
    expect(await asked).toEqual({ result: { data: '' } });
    page.guest.commit(`${OTHER_KEY}/`);
    for (let i = 0; i < 10; i += 1) await tick();
    expect(env.core().messages.some((m) => m?.type === 'cancel')).toBe(false);
    const late = env.core().api(request.id, chunkCall(REF));
    expect((await env.answer(late)).error).toMatchObject({ code: 'invalid_argument', data: { rule: 'ended' } });
    expect(env.node.dials).toHaveLength(0);
  });
});

describe("main's own refusals and prompt views, before the core (#1157, #647, #991, #1155)", () => {
  test("a subscription's `history` that is no boolean, or a mailbox on a node known to be another's, is refused before any prompt", async () => {
    const env = await setup();
    env.state.messaging = false;
    const page = env.tab();
    expect(
      await page.ask('swarm_subscribe', { kind: 'pss', topic: 'chat', history: 'yes' })
    ).toEqual({
      error: {
        code: -32602,
        message: 'history must be a boolean',
        data: { reason: 'invalid_params' },
      },
    });
    // A node that has settled as one Freedom didn't start.
    mockAnt.bundled = false;
    try {
      expect(
        await page.ask('swarm_subscribe', { kind: 'pss', topic: 'chat', history: true })
      ).toEqual({
        error: {
          code: -32602,
          message: 'history is not available on this node',
          data: { reason: 'unsupported_option', option: 'history' },
        },
      });
    } finally {
      mockAnt.bundled = true;
    }
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toHaveLength(0);
  });

  test("a page-signed SOC's publish prompt shows its size, and its owner only as the method accepts one", async () => {
    const env = await setup({ rules: { ...RULES, publish: false } });
    const page = env.tab();
    const params = {
      owner: `0x${OWNER}`,
      identifier: ID,
      signature: SIG,
      data: new Uint8Array([1, 2, 3]),
    };
    const first = page.ask('swarm_publishSingleOwnerChunk', params);
    await until(() => env.prompts().length === 1, 'the publish prompt');
    expect(env.prompts()[0]).toMatchObject({
      kind: 'swarm.publish',
      view: { method: 'swarm_publishSingleOwnerChunk', kind: 'soc', size: 3, owner: `0x${OWNER}` },
    });
    env.decide(env.prompts()[0].handle, false);
    expect((await first).error).toMatchObject({ code: 4001 });
    page.ask('swarm_publishSingleOwnerChunk', { ...params, owner: 'not an owner' });
    await until(() => env.prompts().length === 2, 'the second prompt');
    expect(env.prompts()[1].view).toEqual({
      method: 'swarm_publishSingleOwnerChunk',
      kind: 'soc',
      size: 3,
    });
  });

  test('a shared-secrets request main would refuse gets its -32602 before any prompt, and nothing reaches the core', async () => {
    const env = await setup({ rules: { ...RULES, signing: false } });
    const page = env.tab();
    const refused = (message, data) => ({ error: { code: -32602, message, data } });
    for (const [params, answer] of [
      [
        { publicKeys: [] },
        refused('publicKeys must be a non-empty array', { reason: 'invalid_public_key' }),
      ],
      [
        { publicKeys: new Array(257).fill(PEER) },
        refused('publicKeys may hold at most 256 keys', {
          reason: 'payload_too_large',
          limit: 256,
          actual: 257,
        }),
      ],
      [
        { publicKeys: [PEER, `02${'ff'.repeat(32)}`] },
        refused('public key is not a point on secp256k1', {
          reason: 'invalid_public_key',
          index: 1,
        }),
      ],
      [
        { publicKeys: [PEER], options: { x: 1 } },
        refused('Unsupported option: x', { reason: 'unsupported_option', option: 'x' }),
      ],
    ]) {
      expect(await page.ask('swarm_deriveSharedSecrets', params)).toEqual(answer);
    }
    expect(env.prompts()).toEqual([]);
    expect(env.core().requests('swarm.request')).toHaveLength(0);
  });

  test("the encryption key's prompt names the keys as main's check reads them, and a new identity is the site's own next key", async () => {
    const env = await setup({ rules: { ...RULES, signing: false } });
    const page = env.tab();
    const params = { publicKeys: [PEER.slice(2).toUpperCase()] };
    const asked = page.ask('swarm_deriveSharedSecrets', params);
    await until(() => env.prompts().length === 1, 'the prompt');
    const [prompt] = env.prompts();
    expect(prompt.kind).toBe('swarm.feed');
    expect(prompt.view).toMatchObject({
      method: 'swarm_deriveSharedSecrets',
      mode: 'signing',
      publicKeys: [PEER],
      newIdentity: { id: 'app-scoped:site:0', stored: false },
    });
    env.decide(prompt.handle, true, { identity: 'app-scoped:site:0' });
    const request = await env.swarmRequest();
    // The number the prompt showed, and the page's own params to the core.
    expect(env.createIdentityAt).toHaveBeenCalledWith(KEY, 0);
    expect(request.params.approval).toBe('user');
    expect(readTyped(request.params.params)).toEqual(params);
    env.core().respond(request.id, typedResult({ sharedSecrets: ['ab'.repeat(32)] }));
    expect(await asked).toEqual({ result: { sharedSecrets: ['ab'.repeat(32)] } });

    page.ask('swarm_getEncryptionKey', {});
    await until(() => env.prompts().length === 2, 'the second prompt');
    expect(env.prompts()[1].view).toMatchObject({
      method: 'swarm_getEncryptionKey',
      mode: 'signing',
    });
    expect(env.prompts()[1].view.publicKeys).toBeUndefined();
  });

  // Picking another signer on a feed prompt changes it: the site's feed
  // rule goes off, confirmed, before the identity op, so a rule chosen for
  // the old signer can't answer a feed write by the new one. Picking the
  // active one (activated again) changes no signer, and the rule stands.
  test.each([
    ['another identity', 'bee-wallet', [['feed rule off', true], ['identity op', false]], false],
    ['a new one', 'app-scoped:site:0', [['feed rule off', true], ['identity op', false]], false],
    ['the active one', 'app-scoped:a', [['identity op', true]], true],
  ])("a signing prompt's pick of %s: the feed rule as it should stand when the signer changes", async (_name, identity, steps, feedsAfter) => {
    const env = await setup({ rules: { ...RULES, feeds: true, signing: false } });
    env.state.identities = {
      activeIdentityId: 'app-scoped:a',
      identities: [
        { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: '0xA' },
        { id: 'bee-wallet', mode: 'bee-wallet', label: 'Ant wallet', owner: '0xB' },
      ],
    };
    const page = env.tab();
    const asked = page.ask('swarm_getSigningIdentity', {});
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity });
    const request = await env.swarmRequest();
    env.core().respond(request.id, typedResult({ address: '0x00' }));
    await asked;
    expect({ steps: env.state.signerSteps, feeds: env.state.grants.get(KEY).autoApprove.feeds }).toEqual({ steps, feeds: feedsAfter });
  });

  // Codex's second look: the identity op before a feed grant can replay the
  // site's journal and fail (cored 0.48.0, freedom-core #704). The page hears
  // it, the feed grant is never sent, and nothing reaches the core's swarm.
  test("a feed prompt's identity op the core refuses: the page hears it, and no feed grant is sent", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false, signing: false } });
    env.state.feedGrant = false;
    env.state.identities = {
      activeIdentityId: 'app-scoped:a',
      identities: [
        { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: '0xA' },
        { id: 'app-scoped:b', mode: 'app-scoped', label: 'B', owner: '0xB' },
      ],
    };
    env.state.identityFails = Object.assign(
      new Error("Swarm couldn't apply this change yet. Check the site's permissions and try again."),
      { code: 'storage', data: { refusal: 'waits' } }
    );
    const page = env.tab();
    const asked = page.ask('swarm_getSigningIdentity', {});
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    expect(await asked).toEqual({
      error: { code: -32603, message: "Swarm couldn't apply this change yet. Check the site's permissions and try again." },
    });
    expect(env.state.feedGrants).toBe(0);
    expect(env.core().requests('swarm.request')).toHaveLength(0);
  });
});

// freedom-cored 0.49.0 (freedom-core #753): a site's feed and signing rules
// cover only the signer each was turned on for. Main sends `auto` only where
// the core's reading says the rule covers the active signer, turns the
// core's refusal of a write the rule answered into that write's prompt,
// names a fixed feed's publisher, checks the prompt's owner again under the
// site's lock, and unlocks where the core needs the vault to bind a rule.
describe("the rule's signer (freedom-cored 0.49.0, freedom-core #753)", () => {
  // Two publisher identities' owners, as the core's identity read gives them,
  // and a third that is none of the site's.
  const OWNER_A = '0xAaaAAaaaaAaaaAAaaaaAaaaaAAaaaAaAAaaAaAaA';
  const OWNER_B = `0x${'bb'.repeat(20)}`;
  const OWNER_C = `0x${'cc'.repeat(20)}`;
  const identities = (active) => ({
    activeIdentityId: active,
    identities: [
      { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: OWNER_A },
      { id: 'app-scoped:b', mode: 'app-scoped', label: 'B', owner: OWNER_B },
    ],
  });
  // The core's refusal of a write its rule answered: with the owners, or plain.
  const notCovered = (data = {}) => ({
    error_typed: writeTyped({
      code: 4100,
      message: 'The origin is not authorized for this operation',
      data: { reason: 'not_auto_approved', ...data },
    }),
  });
  const methodsOf = (env) => env.core().requests('swarm.request').map((request) => request.params.method.string);
  const SOC = ['swarm_writeSingleOwnerChunk', { identifier: ID, data: new Uint8Array([4]) }];
  const FEED = ['swarm_createFeed', { name: 'blog' }];

  test.each([
    ['feeds', 'on for another signer', false, FEED, SOC],
    ['feeds', "whose match the core can't tell", undefined, FEED, SOC],
    ['signing', 'on for another signer', false, SOC, FEED],
  ])("the %s rule %s: its write asks, and goes as `user`; the other rule's still answers", async (rule, _what, covers, [method, params], [otherMethod, otherParams]) => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    env.state.covers[rule] = covers;
    const page = env.tab();
    const asked = page.ask(method, params);
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].kind).toBe('swarm.feed');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    const request = await env.swarmRequest();
    expect(request.params.approval).toBe('user');
    env.core().respond(request.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
    // The rules are independent: the other covers its signer.
    const other = page.ask(otherMethod, otherParams);
    const second = await env.swarmRequest(1);
    expect(second.params.approval).toBe('auto');
    env.core().respond(second.id, typedResult({ reference: REF }));
    await other;
    expect(env.prompts()).toHaveLength(1);
  });

  test("an update the rule answered, refused for its feed's own owner: that publisher named, and once approved the write goes again as `user`", async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const asked = page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    const first = await env.swarmRequest();
    expect(first.params.approval).toBe('auto');
    expect(first.params.approved_owner).toBeUndefined();
    env.core().respond(first.id, notCovered({ rule: 'feeds', expected: OWNER_B, actual: OWNER_A.toLowerCase() }));
    await until(() => env.prompts().length === 1, 'the prompt');
    const [prompt] = env.prompts();
    expect(prompt.kind).toBe('swarm.feed');
    expect(prompt.view).toMatchObject({
      method: 'swarm_updateFeed',
      name: 'blog',
      activeIdentityId: 'app-scoped:b',
      publisher: { id: 'app-scoped:a', owner: OWNER_A },
    });
    // No identity is picked on a fixed feed's prompt.
    expect(await env.decide(prompt.handle, true, { identity: 'app-scoped:b' })).toMatchObject({ ok: false });
    env.decide(prompt.handle, true, {});
    const second = await env.swarmRequest(1);
    // As the user's, held to the publisher's owner the prompt showed.
    expect(second.params.approval).toBe('user');
    expect(second.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(second.id, typedResult({ feedId: 'blog', reference: REF }));
    expect(await asked).toEqual({ result: { feedId: 'blog', reference: REF } });
    // The signer stays: no identity op (feed access is held), the feed rule
    // left on, and no rule granted. The feed's signing identity was read for
    // the prompt and again under the lock.
    expect(env.state.feedSignerReads).toBe(2);
    expect({ steps: env.state.signerSteps, grants: env.state.ruleGrants, sent: methodsOf(env) }).toEqual({
      steps: [],
      grants: [],
      sent: ['swarm_updateFeed', 'swarm_updateFeed'],
    });
  });

  test.each([
    ['rejected', false, { error: { code: 4001, message: 'User rejected feed access' } }, ['swarm_writeSingleOwnerChunk']],
    ['approved', true, { result: { reference: REF } }, ['swarm_writeSingleOwnerChunk', 'swarm_writeSingleOwnerChunk']],
  ])("a plain refusal of a write the rule answered, its prompt %s: never sent again without the user", async (_what, approve, answer, sent) => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...SOC);
    const first = await env.swarmRequest();
    expect(first.params.approval).toBe('auto');
    env.core().respond(first.id, notCovered());
    await until(() => env.prompts().length === 1, 'the prompt');
    // The ordinary signing prompt: the identity is the user's pick.
    expect(env.prompts()[0].view).toMatchObject({ method: 'swarm_writeSingleOwnerChunk', activeIdentityId: 'app-scoped:b' });
    expect(Object.hasOwn(env.prompts()[0].view, 'publisher')).toBe(false);
    env.decide(env.prompts()[0].handle, approve, approve ? { identity: 'app-scoped:b' } : {});
    if (approve) {
      const second = await env.swarmRequest(1);
      expect(second.params.approval).toBe('user');
      env.core().respond(second.id, typedResult({ reference: REF }));
    }
    expect(await asked).toEqual(answer);
    expect(methodsOf(env)).toEqual(sent);
  });

  // The publisher is the identity the core's description names as the one
  // the feed's writes sign with (freedom-core #783), never the active one
  // for want of it.
  test.each([
    ['its identity', { blog: { identityId: 'app-scoped:a', owner: OWNER_A } }, { id: 'app-scoped:a', owner: OWNER_A }, OWNER_A.toLowerCase()],
  ])("a direct prompt for an entry of a feed whose signing identity is %s: that publisher, never the active one", async (_what, signers, publisher, approvedOwner) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = signers;
    const page = env.tab();
    const asked = page.ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    const { view } = env.prompts()[0];
    if (publisher) expect(view.publisher).toMatchObject(publisher);
    else expect(view.publisher).toBeNull();
    // "Always allow" only for a publisher Freedom names.
    if (!publisher) expect(await env.decide(env.prompts()[0].handle, true, { alwaysAllow: true })).toMatchObject({ ok: false });
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    expect(write.params.approved_owner).toBe(approvedOwner);
    env.core().respond(write.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
    // Approved once, with feed access held: no identity op.
    expect(env.state.signerSteps).toEqual([]);
  });

  // Codex's second look: a publisher that can sign is named only as a row of
  // the site's identities with that very owner. An identity the list
  // doesn't show, or shows with another owner, is read again together with
  // the list once, then refused, with nothing asked or sent.
  test.each([
    ['an identity the list doesn\'t show', { identityId: 'app-scoped:gone', owner: OWNER_C }],
    ['the shown identity with another owner', { identityId: 'app-scoped:a', owner: OWNER_C }],
  ])('a fixed feed whose signing identity is %s: read again, then refused', async (_what, signer) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: signer };
    const page = env.tab();
    const asked = page.ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    expect(await asked).toEqual({
      error: { code: -32603, message: "Freedom couldn't confirm this feed's publisher identity, so nothing was written. Try the request again." },
    });
    expect({ prompts: env.prompts().length, reads: env.state.feedSignerReads, sent: methodsOf(env) }).toEqual({ prompts: 0, reads: 2, sent: [] });
  });

  test('a fixed feed whose list and signing identity agree once read again: asked, and pinned to the row shown', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    let reads = 0;
    env.state.feedSigners = () => {
      reads += 1;
      return { identityId: 'app-scoped:a', owner: reads === 1 ? OWNER_C : OWNER_A };
    };
    const page = env.tab();
    const asked = page.ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.publisher).toMatchObject({ id: 'app-scoped:a', owner: OWNER_A });
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(write.id, typedResult({ index: 0 }));
    await asked;
  });

  // An update's id is any non-empty string the core looks up, so one with a
  // slash is described and pinned like any other.
  test.each([
    ['an update of a slashed id the site has', 'swarm_updateFeed', { feedId: 'a/b', reference: REF }, { 'a/b': { identityId: 'app-scoped:a', owner: OWNER_A } }, 1, OWNER_A.toLowerCase()],
  ])('%s: described %s times, its write pinned to the owner shown', async (_what, method, params, signers, reads, approvedOwner) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:a');
    env.state.feedSigners = signers;
    const page = env.tab();
    const asked = page.ask(method, params);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    expect(write.params.approved_owner).toBe(approvedOwner);
    env.core().respond(write.id, { error_typed: writeTyped({ code: -32602, message: 'refused', data: { reason: 'invalid_params' } }) });
    await asked;
    // Described for the prompt and again under the lock.
    expect(env.state.feedSignerReads).toBe(reads * 2);
  });

  // No such feed as the core describes the write (freedom-core #783): its
  // own refusal before any prompt, with nothing written or sent.
  test.each([
    ['swarm_writeFeedEntry', { name: 'news', data: 'entry' }, 'Feed not found: news. Create it with createFeed first.'],
    ['swarm_updateFeed', { feedId: 'news', reference: REF }, 'Feed not found: news'],
  ])('%s of a feed the site doesn\'t have: the core\'s refusal, with no prompt and nothing sent', async (method, params, message) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedGrant = false;
    const page = env.tab();
    expect(await page.ask(method, params)).toEqual({ error: { code: -32602, message, data: { reason: 'feed_not_found' } } });
    expect({
      prompts: env.prompts().length,
      reads: env.state.feedSignerReads,
      sent: methodsOf(env),
      feedGrants: env.state.feedGrants,
    }).toEqual({ prompts: 0, reads: 1, sent: [], feedGrants: 0 });
    // The page's params in the typed form, as its write would carry them.
    expect(env.core().descriptions().map((d) => d.params.params)).toEqual([writePageParams(method, params).typed]);
  });

  // Whatever the core's description refuses is the page's answer, as the
  // core gives it, in its order (the params', then the feed's): main reads
  // none of it itself.
  test.each([
    ['an update whose reference the core refuses', 'swarm_updateFeed', { feedId: 'news', reference: '0x12' }, { code: -32602, message: 'reference must be a 64-character hex string', data: { reason: 'invalid_reference' } }],
    ['an entry of a slashed name', 'swarm_writeFeedEntry', { name: 'a/b', data: 'x' }, { code: -32602, message: 'Feed name must not contain "/"', data: { reason: 'invalid_feed_name' } }],
    ['an entry of no bytes', 'swarm_writeFeedEntry', { name: 'news', data: '' }, { code: -32602, message: 'A feed entry needs at least 1 byte of data', data: { reason: 'payload_too_large' } }],
  ])("%s: the description's refusal, with no prompt and nothing sent", async (_what, method, params, refusal) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.core().describeWrite = () => ({ error_typed: writeTyped(refusal) });
    expect(await env.tab().ask(method, params)).toEqual({ error: refusal });
    expect({ prompts: env.prompts().length, sent: methodsOf(env), steps: env.state.signerSteps }).toEqual({ prompts: 0, sent: [], steps: [] });
  });

  test('a write main could get no description of: refused, with no prompt and nothing sent', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.core().describeWrite = () => ({ fail: { code: 'not_moved', message: 'The stores have not moved yet' } });
    const answer = await env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    expect(answer).toEqual({ error: { code: -32603, message: 'The stores have not moved yet' } });
    expect({ prompts: env.prompts().length, sent: methodsOf(env) }).toEqual({ prompts: 0, sent: [] });
  });

  test("a SOC whose picked identity's owner the prompt couldn't show: never sent unpinned", async () => {
    const env = await setup({ rules: { ...RULES, signing: false } });
    env.state.identities = {
      activeIdentityId: 'app-scoped:b',
      identities: [{ id: 'app-scoped:b', mode: 'app-scoped', label: 'B', owner: null }],
    };
    const page = env.tab();
    const asked = page.ask(...SOC);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    expect(await asked).toEqual({
      error: { code: -32603, message: "Freedom couldn't confirm the publisher identity's owner, so nothing was written. Try the request again." },
    });
    expect({ sent: methodsOf(env), steps: env.state.signerSteps }).toEqual({ sent: [], steps: [] });
  });

  test("a feed gone while its prompt was open: the description's refusal under the lock, nothing changed or sent", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedGrant = false;
    env.state.feedSigners = { news: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const page = env.tab();
    const asked = page.ask('swarm_writeFeedEntry', { name: 'news', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.publisher).toMatchObject({ id: 'app-scoped:a' });
    env.state.feedSigners = {};
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    expect(await asked).toEqual({
      error: { code: -32602, message: 'Feed not found: news. Create it with createFeed first.', data: { reason: 'feed_not_found' } },
    });
    expect({ sent: methodsOf(env), steps: env.state.signerSteps, feedGrants: env.state.feedGrants, rules: env.state.ruleGrants }).toEqual({
      sent: [],
      steps: [],
      feedGrants: 0,
      rules: [],
    });
  });

  // A publisher whose key the core can't sign with: the core's description
  // refuses the write in its own words (#89's, `resolveSwarmSigner`'s),
  // before any prompt, and nothing is sent or changed.
  test.each([
    ['an Ethereum wallet identity', 'ethereum-wallet:0', ETHEREUM_WALLET],
    ['an identity with no key', 'app-scoped:a', CANNOT_SIGN],
  ])('a fixed feed whose publisher is %s that can\'t sign: the core\'s refusal, with no prompt and nothing sent', async (_what, identityId, message) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = {
      activeIdentityId: 'app-scoped:b',
      identities: [
        { id: 'ethereum-wallet:0', mode: 'ethereum-wallet', label: 'Ethereum wallet', owner: OWNER_C, unavailable: true },
        ...identities('app-scoped:b').identities,
      ],
    };
    env.state.feedSigners = { blog: { identityId, owner: null } };
    const page = env.tab();
    expect(await page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF })).toEqual({ error: { code: -32603, message } });
    expect({ prompts: env.prompts().length, sent: methodsOf(env), steps: env.state.signerSteps }).toEqual({ prompts: 0, sent: [], steps: [] });
  });

  test("a fixed feed whose signing identity's owner changed while the prompt was open (another seed): asked again, nothing written", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const page = env.tab();
    const asked = page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the prompt');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_C } };
    env.state.identities.identities[0].owner = OWNER_C;
    env.decide(env.prompts()[0].handle, true, {});
    await until(() => env.prompts().length === 2, 'the prompt again');
    expect(env.prompts()[1].view.publisher).toMatchObject({ id: 'app-scoped:a', owner: OWNER_C });
    expect(methodsOf(env)).toEqual([]);
    env.decide(env.prompts()[1].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_C);
    env.core().respond(write.id, typedResult({ feedId: 'blog', reference: REF }));
    await asked;
  });

  test('a fixed feed whose signing identity reads no owner as the vault locked: unlocked, then read again', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = () => (env.state.unlocked ? { identityId: 'app-scoped:a', owner: OWNER_A } : { identityId: 'app-scoped:a', owner: null });
    // The vault locks just as the prompt's identities are read.
    const unlocked = env.state.unlocked;
    let reads = 0;
    const read = env.state.feedSigners;
    env.state.feedSigners = (name) => {
      reads += 1;
      if (reads === 1) env.state.unlocked = false;
      return read(name);
    };
    expect(unlocked).toBe(true);
    const page = env.tab();
    const asked = page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the unlock');
    expect(env.prompts()[0].kind).toBe('vault.unlock');
    env.decide(env.prompts()[0].handle, true, { password: 'pw' });
    await until(() => env.prompts().length === 2, 'the feed prompt');
    expect(env.prompts()[1].view.publisher).toMatchObject({ id: 'app-scoped:a', owner: OWNER_A, unavailable: false });
    env.decide(env.prompts()[1].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(write.id, typedResult({ feedId: 'blog', reference: REF }));
    await asked;
  });

  // Codex on freedom-core #787 (A1): the request a feed prompt would send
  // carries the owner it shows (`approved_owner`), so the description
  // measures that request with one at its width. An entry that fits one
  // frame without the owner but not with it is refused before the prompt:
  // nothing asked, granted or described. Two bytes under with the owner,
  // it is described and asked.
  test.each([
    ['past one frame only with its owner', 60, false],
    ['two bytes under one frame with its owner', -2, true],
  ])('an entry %s: %s', async (_what, over, fits) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedGrant = false;
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const page = env.tab();
    const pageContext = { origin: KEY, top_origin: KEY, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false };
    const OWNER = `0x${'0'.repeat(40)}`;
    const paramsOf = (note) => ({ name: 'blog', data: 'entry', note });
    const framed = (id, note, owner) =>
      Buffer.byteLength(
        JSON.stringify({
          type: 'request',
          id,
          method: 'swarm.request',
          params: {
            method: { string: 'swarm_writeFeedEntry' },
            params: writePageParams('swarm_writeFeedEntry', paramsOf(note)).typed,
            approval: 'user',
            ...(owner ? { approved_owner: OWNER } : {}),
            deadline_ms: methodRow('swarm', 'swarm_writeFeedEntry').timeoutMs,
          },
          context: { caller: 'page', page: pageContext },
        })
      );
    // Measured at an ID two past the next, the params check's and the
    // description's: with the owner, `over` bytes past one frame.
    const id = env.client.current.nextId + 2;
    const note = 'k'.repeat(MAX_PAYLOAD + over - framed(id, '', true));
    expect(framed(id, note, true)).toBe(MAX_PAYLOAD + over);
    expect(framed(env.client.current.nextId, note, false)).toBeLessThan(MAX_PAYLOAD);
    const params = paramsOf(note);
    const { ticket } = await page.reserve('swarm_writeFeedEntry', params);
    const asked = page.ask('swarm_writeFeedEntry', params, ticket);
    if (!fits) {
      expect(await asked).toEqual({ error: { code: -32603, message: 'Request too large' } });
      expect({
        prompts: env.prompts().length,
        checks: env.core().checks().length,
        descriptions: env.core().descriptions().length,
        feedGrants: env.state.feedGrants,
        sent: methodsOf(env),
      }).toEqual({ prompts: 0, checks: 1, descriptions: 0, feedGrants: 0, sent: [] });
      return;
    }
    await until(() => env.prompts().length === 1, 'the feed prompt');
    expect(env.core().descriptions()).toHaveLength(1);
    env.decide(env.prompts()[0].handle, false);
    expect((await asked).error).toMatchObject({ code: 4001 });
  }, 30_000);

  // Codex on #1664 (A1): a site disconnected while a fixed feed's write
  // is described is refused, never asked.
  test('a site disconnected while a fixed feed\'s write is described: refused, with no prompt and nothing written', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.core().describeWrite = () => undefined;
    const asked = env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.core().descriptions().length === 1, 'the description');
    env.state.grants.delete(KEY);
    env.core().respond(env.core().descriptions()[0].id, typedResult({ identityId: 'app-scoped:a', owner: OWNER_A }));
    expect(await asked).toEqual({
      error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
    });
    expect({ prompts: env.prompts().length, sent: methodsOf(env), steps: env.state.signerSteps, feedGrants: env.state.feedGrants }).toEqual({
      prompts: 0,
      sent: [],
      steps: [],
      feedGrants: 0,
    });
  });

  // Codex on freedom-core #787 (B2): the description measures the request
  // at the ID the client would give one now, not the ID the approved write
  // gets. An entry that fits one frame exactly at its description's ID is
  // asked and, approved, sent, where its own ID has as many digits; where
  // it gains one (99 to 100), the approved write is refused as too large
  // when it is sent, after its prompt wrote the feed grant: the limit the
  // measure leaves, as the params check's (freedom-browser #1651).
  test.each([
    ['its ID as wide', 95, true],
    ['its ID a digit wider (99 to 100)', 97, false],
  ])('an entry that fits one frame exactly as described, approved with %s', async (_what, start, sent) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedGrant = false;
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const page = env.tab();
    const pageContext = { origin: KEY, top_origin: KEY, frame: 1000 + page.guest.id, navigation: page.navigation, agent: false };
    const paramsOf = (note) => ({ name: 'blog', data: 'entry', note });
    const framed = (id, note) =>
      Buffer.byteLength(
        JSON.stringify({
          type: 'request',
          id,
          method: 'swarm.request',
          params: {
            method: { string: 'swarm_writeFeedEntry' },
            params: writePageParams('swarm_writeFeedEntry', paramsOf(note)).typed,
            approval: 'user',
            approved_owner: OWNER_A.toLowerCase(),
            deadline_ms: methodRow('swarm', 'swarm_writeFeedEntry').timeoutMs,
          },
          context: { caller: 'page', page: pageContext },
        })
      );
    // The params check takes `start`, the description `start + 1` (and
    // measures there), the one under the lock `start + 2`, the write
    // `start + 3`.
    env.client.current.nextId = start;
    const note = 'k'.repeat(MAX_PAYLOAD - framed(start + 1, ''));
    expect(framed(start + 1, note)).toBe(MAX_PAYLOAD);
    expect(framed(start + 3, note)).toBe(sent ? MAX_PAYLOAD : MAX_PAYLOAD + 1);
    const params = paramsOf(note);
    const { ticket } = await page.reserve('swarm_writeFeedEntry', params);
    const asked = page.ask('swarm_writeFeedEntry', params, ticket);
    await until(() => env.prompts().length === 1, 'the feed prompt');
    env.decide(env.prompts()[0].handle, true, {});
    if (sent) {
      const write = await env.swarmRequest();
      expect({ id: write.id, owner: write.params.approved_owner }).toEqual({ id: start + 3, owner: OWNER_A.toLowerCase() });
      env.core().respond(write.id, typedResult({ index: 0 }));
      expect(await asked).toEqual({ result: { index: 0 } });
    } else {
      expect(await asked).toEqual({ error: { code: -32603, message: 'Request too large' } });
      expect(methodsOf(env)).toEqual([]);
    }
    // The prompt's feed grant, written either way.
    expect(env.state.feedGrants).toBe(1);
  }, 30_000);

  // Codex on freedom-core #787 (A2): a lock the description meets is
  // unlocked once, on main's prompt, which asks nothing where another window
  // has unlocked the vault since, and the write is described again; a
  // publisher read again for a mismatch doesn't use that retry up. Both of
  // the core's lock refusals (fc-swarm-provider's writes.rs `owner`) are
  // read so.
  test.each([
    ['the Bee wallet\'s', 'Vault is locked'],
    ['a publisher key\'s', 'Vault must be unlocked to derive publisher keys'],
  ])("%s lock refusal, the vault unlocked by another window meanwhile: described again, then asked", async (_what, message) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const base = env.core().describeWrite;
    let described = 0;
    env.core().describeWrite = (body) => {
      described += 1;
      return described === 1 ? { error_typed: writeTyped({ code: -32603, message }) } : base(body);
    };
    const asked = env.tab().ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the feed prompt');
    expect(env.prompts().map((p) => p.kind)).toEqual(['swarm.feed']);
    expect(env.state.unlocks).toBe(0);
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(write.id, typedResult({ feedId: 'blog', reference: REF }));
    await asked;
    // The lock's, again before the prompt, and under the lock after it.
    expect(described).toBe(3);
  });

  test('a lock refusal after a publisher read again for a mismatch: still unlocked and described again', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const base = env.core().describeWrite;
    let described = 0;
    env.core().describeWrite = (body) => {
      described += 1;
      // A mismatch with the identities, then the vault locked as it is read
      // again, then the publisher.
      if (described === 1) return typedResult({ identityId: 'app-scoped:a', owner: OWNER_C });
      if (described === 2) {
        env.state.unlocked = false;
        return { error_typed: writeTyped({ code: -32603, message: 'Vault must be unlocked to derive publisher keys' }) };
      }
      env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
      return base(body);
    };
    const asked = env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the unlock');
    expect(env.prompts()[0].kind).toBe('vault.unlock');
    env.decide(env.prompts()[0].handle, true, { password: 'pw' });
    await until(() => env.prompts().length === 2, 'the feed prompt');
    expect(env.prompts()[1].view.publisher).toMatchObject({ id: 'app-scoped:a', owner: OWNER_A });
    env.decide(env.prompts()[1].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(write.id, typedResult({ index: 0 }));
    await asked;
  });

  test('a lock refusal met twice: the core\'s refusal, with one unlock and nothing sent', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const LOCKED = { code: -32603, message: 'Vault is locked' };
    env.core().describeWrite = () => ({ error_typed: writeTyped(LOCKED) });
    expect(await env.tab().ask('swarm_updateFeed', { feedId: 'blog', reference: REF })).toEqual({ error: LOCKED });
    expect({ prompts: env.prompts().length, descriptions: env.core().descriptions().length, sent: methodsOf(env) }).toEqual({
      prompts: 0,
      descriptions: 2,
      sent: [],
    });
  });

  // #756: a write the user approved that the core refuses `signer_changed`
  // (another window switched the identity while it waited) is asked once
  // more, from the site as it is, and sent once more; refused again, the
  // page hears another window changed it.
  const changedSigner = (expected, actual) => ({
    error_typed: writeTyped({
      code: 4100,
      message: 'The origin is not authorized for this operation',
      data: { reason: 'signer_changed', expected, actual },
    }),
  });
  test.each([
    ['once: asked again, the identity active now picked, and written', 1, { result: { reference: REF } }],
    [
      'twice: the page hears the publisher changed again',
      2,
      {
        error: {
          code: -32603,
          message: "The publisher changed again. This request didn't publish a signed update. Check your saved permissions and retry.",
        },
      },
    ],
  ])('a SOC the user approved, refused signer_changed %s', async (_what, refusals, answer) => {
    const env = await setup({ rules: { ...RULES, signing: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...SOC);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    const first = await env.swarmRequest();
    expect(first.params).toMatchObject({ approval: 'user', approved_owner: OWNER_B });
    // Another window makes A active while the write waits.
    env.state.identities.activeIdentityId = 'app-scoped:a';
    env.core().respond(first.id, changedSigner(OWNER_B, OWNER_A.toLowerCase()));
    await until(() => env.prompts().length === 2, 'the prompt again');
    expect(env.prompts()[1].view.activeIdentityId).toBe('app-scoped:a');
    env.decide(env.prompts()[1].handle, true, { identity: 'app-scoped:a' });
    const second = await env.swarmRequest(1);
    expect(second.params).toMatchObject({ approval: 'user', approved_owner: OWNER_A.toLowerCase() });
    env.core().respond(second.id, refusals === 1 ? typedResult({ reference: REF }) : changedSigner(OWNER_A.toLowerCase(), OWNER_B));
    expect(await asked).toEqual(answer);
    expect(methodsOf(env)).toEqual(['swarm_writeSingleOwnerChunk', 'swarm_writeSingleOwnerChunk']);
    expect(env.prompts()).toHaveLength(2);
  });

  // With "Always allow" on the second prompt: the rule it granted stays
  // (bound to the identity active then), which the page's message points to.
  test('a SOC refused signer_changed twice, "Always allow" on the second prompt: the grant left behind, and the message says to check it', async () => {
    const env = await setup({ rules: { ...RULES, signing: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...SOC);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    const first = await env.swarmRequest();
    env.state.identities.activeIdentityId = 'app-scoped:a';
    env.core().respond(first.id, changedSigner(OWNER_B, OWNER_A.toLowerCase()));
    await until(() => env.prompts().length === 2, 'the prompt again');
    env.decide(env.prompts()[1].handle, true, { identity: 'app-scoped:a', alwaysAllow: true });
    const second = await env.swarmRequest(1);
    env.core().respond(second.id, changedSigner(OWNER_A.toLowerCase(), OWNER_B));
    expect((await asked).error.message).toBe(
      "The publisher changed again. This request didn't publish a signed update. Check your saved permissions and retry."
    );
    expect(env.state.ruleGrants).toEqual([{ key: KEY, type: 'signing', enabled: true, extra: { signerActive: true } }]);
  });

  test("a new feed the user approved carries the picked identity's owner; a method the core holds to none carries none", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false, signing: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b' });
    const write = await env.swarmRequest();
    expect(write.params).toMatchObject({ approval: 'user', approved_owner: OWNER_B });
    env.core().respond(write.id, typedResult({ reference: REF }));
    await asked;
    // A method the core doesn't hold to an owner carries none.
    const identity = page.ask('swarm_getSigningIdentity', {});
    await until(() => env.prompts().length === 2, 'the signing prompt');
    env.decide(env.prompts()[1].handle, true, { identity: 'app-scoped:b' });
    const read = await env.swarmRequest(1);
    expect(read.params.approval).toBe('user');
    expect(read.params.approved_owner).toBeUndefined();
    env.core().respond(read.id, typedResult({ address: OWNER_B }));
    await identity;
  });

  test("\"Always allow\" on a fixed feed whose publisher isn't active: that publisher made active, the feed rule off first, and the rule granted for it", async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    env.state.covers.feeds = false;
    const page = env.tab();
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const asked = page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.publisher).toMatchObject({ id: 'app-scoped:a' });
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    const write = await env.swarmRequest();
    expect(write.params).toMatchObject({ approval: 'user', approved_owner: OWNER_A.toLowerCase() });
    env.core().respond(write.id, typedResult({ feedId: 'blog', reference: REF }));
    await asked;
    expect({ steps: env.state.signerSteps, grants: env.state.ruleGrants }).toEqual({
      steps: [
        ['feed rule off', true],
        ['identity op', false],
      ],
      grants: [{ key: KEY, type: 'feeds', enabled: true, extra: { signerActive: true } }],
    });
  });

  test("a pick whose owner changed while the prompt was open (another seed): asked again, nothing written until the user approves what is shown", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.identities.find((identity) => identity.id === 'app-scoped:b').owner).toBe(OWNER_B);
    env.state.identities.identities[1].owner = OWNER_C;
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    await until(() => env.prompts().length === 2, 'the prompt again');
    expect(env.state.signerSteps).toEqual([]);
    expect(env.state.ruleGrants).toEqual([]);
    expect(env.prompts()[1].view.identities.find((identity) => identity.id === 'app-scoped:b').owner).toBe(OWNER_C);
    env.decide(env.prompts()[1].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    env.core().respond(write.id, typedResult({ reference: REF }));
    await asked;
    expect(env.state.signerSteps).toEqual([['identity op', false]]);
    expect(env.state.ruleGrants).toEqual([{ key: KEY, type: 'feeds', enabled: true, extra: { signerActive: true } }]);
  });

  test("\"Always allow\" refused `rule_signer_locked` as the vault locked: main's unlock, then the grant again, the pick checked first, with no second feed prompt", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.state.unlocked = false;
    env.state.ruleGrantFails = Object.assign(new Error('The vault is locked'), {
      code: 'vault_locked',
      data: { reason: 'rule_signer_locked', rule: 'feeds' },
    });
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    await until(() => env.prompts().length === 2, 'the unlock');
    expect(env.prompts()[1]).toMatchObject({ kind: 'vault.unlock', view: { reason: 'feeds' } });
    env.decide(env.prompts()[1].handle, true, { password: 'pw' });
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    env.core().respond(write.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
    expect({
      kinds: env.prompts().map((prompt) => prompt.kind),
      unlocks: env.state.unlocks,
      steps: env.state.signerSteps,
      grants: env.state.ruleGrants,
    }).toEqual({
      kinds: ['swarm.feed', 'vault.unlock'],
      unlocks: 1,
      steps: [['identity op', false]],
      grants: [{ key: KEY, type: 'feeds', enabled: true, extra: { signerActive: true } }],
    });
  });

  // Codex's A4: a site disconnected while its write the rule answered was
  // out gets the connection's refusal, never a prompt that would give it
  // feed access or change its identity again.
  test('a site disconnected before the core refused its write: not_connected, no prompt, nothing changed', async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...SOC);
    const first = await env.swarmRequest();
    expect(first.params.approval).toBe('auto');
    env.state.grants.delete(KEY);
    env.state.feedGrant = false;
    env.core().respond(first.id, notCovered());
    expect(await asked).toEqual({
      error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
    });
    expect({ prompts: env.prompts().length, steps: env.state.signerSteps, feedGrants: env.state.feedGrants, sent: methodsOf(env) }).toEqual({
      prompts: 0,
      steps: [],
      feedGrants: 0,
      sent: ['swarm_writeSingleOwnerChunk'],
    });
  });

  test('a site disconnected while the fallback prompt was open: approved, still not_connected, nothing changed', async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...SOC);
    const first = await env.swarmRequest();
    env.core().respond(first.id, notCovered());
    await until(() => env.prompts().length === 1, 'the prompt');
    env.state.grants.delete(KEY);
    env.state.feedGrant = false;
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:a', alwaysAllow: true });
    expect(await asked).toEqual({
      error: { code: 4100, message: 'The origin is not authorized for this operation', data: { reason: 'not_connected' } },
    });
    expect({
      steps: env.state.signerSteps,
      feedGrants: env.state.feedGrants,
      grants: env.state.ruleGrants,
      active: env.state.identities.activeIdentityId,
      sent: methodsOf(env),
    }).toEqual({ steps: [], feedGrants: 0, grants: [], active: 'app-scoped:b', sent: ['swarm_writeSingleOwnerChunk'] });
  });

  // Codex's B1: "Always allow" on a fixed feed makes its publisher active
  // only where the prompt said so; a switch another window made necessary
  // meanwhile is asked again, the switch shown.
  test('"Always allow" on a fixed feed whose publisher stopped being active while the prompt was open: asked again, the switch shown', async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:a');
    env.state.covers.feeds = false;
    const page = env.tab();
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const asked = page.ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view).toMatchObject({ activeIdentityId: 'app-scoped:a', publisher: { id: 'app-scoped:a' } });
    env.state.identities.activeIdentityId = 'app-scoped:b';
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    await until(() => env.prompts().length === 2, 'the prompt again');
    expect(env.state.signerSteps).toEqual([]);
    expect(env.prompts()[1].view).toMatchObject({ activeIdentityId: 'app-scoped:b', publisher: { id: 'app-scoped:a' } });
    env.decide(env.prompts()[1].handle, true, { alwaysAllow: true });
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    env.core().respond(write.id, typedResult({ feedId: 'blog', reference: REF }));
    await asked;
    expect({ steps: env.state.signerSteps, grants: env.state.ruleGrants }).toEqual({
      steps: [
        ['feed rule off', true],
        ['identity op', false],
      ],
      grants: [{ key: KEY, type: 'feeds', enabled: true, extra: { signerActive: true } }],
    });
  });

  // Codex's B3: the typed `rule_signer_locked` wrote nothing, so the grant is
  // tried again once, the choice checked first, whether or not the vault is
  // still locked by then.
  test('`rule_signer_locked` with the vault already unlocked again: no unlock prompt, the grant tried again once', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.state.ruleGrantFails = Object.assign(new Error('The vault is locked'), {
      code: 'vault_locked',
      data: { reason: 'rule_signer_locked', rule: 'feeds' },
    });
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    env.core().respond(write.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
    expect({ kinds: env.prompts().map((p) => p.kind), unlocks: env.state.unlocks, steps: env.state.signerSteps, grants: env.state.ruleGrants.length }).toEqual({
      kinds: ['swarm.feed'],
      unlocks: 0,
      steps: [['identity op', false]],
      grants: 1,
    });
  });

  test('`rule_signer_locked`, and the pick\'s owner changed by the unlock (another seed): asked again', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the prompt');
    env.state.unlocked = false;
    env.state.ruleGrantFails = Object.assign(new Error('The vault is locked'), {
      code: 'vault_locked',
      data: { reason: 'rule_signer_locked', rule: 'feeds' },
    });
    env.decide(env.prompts()[0].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    await until(() => env.prompts().length === 2, 'the unlock');
    expect(env.prompts()[1].kind).toBe('vault.unlock');
    env.state.identities.identities[1].owner = OWNER_C;
    env.decide(env.prompts()[1].handle, true, { password: 'pw' });
    await until(() => env.prompts().length === 3, 'the feed prompt again');
    expect(env.prompts()[2].view.identities.find((identity) => identity.id === 'app-scoped:b').owner).toBe(OWNER_C);
    expect(env.state.ruleGrants).toEqual([]);
    env.decide(env.prompts()[2].handle, true, { identity: 'app-scoped:b', alwaysAllow: true });
    const write = await env.swarmRequest();
    env.core().respond(write.id, typedResult({ reference: REF }));
    await asked;
    expect(env.state.ruleGrants).toHaveLength(1);
  });

  // Codex's B4: approved once, a fixed feed's write with feed access held
  // changes no identity, so a legacy active identity that can't sign
  // doesn't block it; one without feed access still checks grantability.
  // Without feed access, the active identity can't take it: the publisher's
  // ways forward, not the core's "choose another publisher identity" the
  // fixed prompt has no choice for; nothing changed.
  test.each([
    ['held', true, { result: { reference: REF } }, 0],
    [
      'missing',
      false,
      {
        error: {
          code: -32603,
          message: 'This site\'s active identity can\'t publish, so nothing was written. To publish as A, make it the site\'s identity in its permissions, or approve with "Always allow".',
        },
      },
      1,
    ],
  ])('a fixed feed approved once, its feed access %s, a legacy active identity that can\'t sign', async (_what, feedGrant, answer, asked) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = {
      activeIdentityId: 'ethereum-wallet:0',
      identities: [
        { id: 'ethereum-wallet:0', mode: 'ethereum-wallet', label: 'Ethereum wallet', owner: OWNER_C, unavailable: true },
        { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: OWNER_A },
      ],
    };
    env.state.feedGrant = feedGrant;
    env.state.notGrantable = true;
    const page = env.tab();
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const request = page.ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.publisher).toMatchObject({ id: 'app-scoped:a' });
    env.decide(env.prompts()[0].handle, true, {});
    if (feedGrant) {
      const write = await env.swarmRequest();
      expect(write.params.approval).toBe('user');
      env.core().respond(write.id, typedResult({ reference: REF }));
    }
    expect(await request).toEqual(answer);
    expect({ steps: env.state.signerSteps, grantableAsked: env.state.grantableAsked }).toEqual({ steps: [], grantableAsked: asked });
  });

  test('the same with "Always allow": the publisher made active, feed access granted, the write pinned to it', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = {
      activeIdentityId: 'ethereum-wallet:0',
      identities: [
        { id: 'ethereum-wallet:0', mode: 'ethereum-wallet', label: 'Ethereum wallet', owner: OWNER_C, unavailable: true },
        { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: OWNER_A },
      ],
    };
    env.state.feedGrant = false;
    // Grantable once the publisher is active.
    env.state.notGrantable = () => !env.state.signerSteps.some(([step]) => step === 'identity op');
    const page = env.tab();
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A } };
    const request = page.ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    const write = await env.swarmRequest();
    expect(write.params).toMatchObject({ approval: 'user', approved_owner: OWNER_A.toLowerCase() });
    env.core().respond(write.id, typedResult({ reference: REF }));
    expect(await request).toEqual({ result: { reference: REF } });
    expect({ steps: env.state.signerSteps, feedGrants: env.state.feedGrants }).toEqual({
      steps: [
        ['feed rule off', false],
        ['identity op', false],
      ],
      feedGrants: 1,
    });
  });

  test('a new identity another window takes three times: the page hears another window changed it, nothing written', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.nextIndex = 0;
    const page = env.tab();
    const asked = page.ask(...FEED);
    for (let shown = 1; shown <= 3; shown += 1) {
      await until(() => env.prompts().length === shown, `prompt ${shown}`);
      env.decide(env.prompts()[shown - 1].handle, true, { identity: env.prompts()[shown - 1].view.newIdentity.id });
    }
    expect(await asked).toEqual({
      error: {
        code: -32603,
        message: "Another window changed this site's publisher identity while you were deciding, so nothing was written. Try the request again.",
      },
    });
    expect({ prompts: env.prompts().length, steps: env.state.signerSteps, sent: methodsOf(env) }).toEqual({ prompts: 3, steps: [], sent: [] });
  });

  // A manifest's "Allow all" binds the rules it turns on to the site's signer
  // only with the vault unlocked: main unlocks first, and a cancelled unlock
  // still decides (that rule then covers nothing until "Always allow").
  test.each([
    ['unlocked', { password: 'pw' }, true, true],
    ['cancelled', null, false, false],
  ])("an Allow all that turns on feed auto-approve, the vault locked, the unlock %s: decided after it", async (_what, unlock, unlockedAtDecide, unlocks) => {
    const consent = {
      kind: 'consent',
      token: 't',
      model: {
        origin: KEY,
        name: 'App',
        description: '',
        changed: [{ key: 'feeds', label: 'Feeds', detail: 'd', why: 'w' }],
        removed: [],
        createsIdentity: false,
        preservedIdentity: true,
        isUpdate: false,
      },
    };
    const env = await setup({ rules: { ...RULES, feeds: false }, manifest: consent });
    env.state.identities = identities('app-scoped:b');
    env.state.unlocked = false;
    const page = env.tab();
    const asked = page.ask(...FEED);
    await until(() => env.prompts().length === 1, 'the manifest');
    expect(env.prompts()[0].kind).toBe('swarm.manifest');
    env.decide(env.prompts()[0].handle, true, { outcome: 'allow' });
    await until(() => env.prompts().length === 2, 'the unlock');
    expect(env.prompts()[1]).toMatchObject({ kind: 'vault.unlock', view: { reason: 'feeds' } });
    if (unlock) env.decide(env.prompts()[1].handle, true, unlock);
    else env.decide(env.prompts()[1].handle, false, {});
    await until(() => env.state.decides.length === 1, 'the decide');
    expect(env.state.decides).toEqual([{ outcome: 'allow', unlocked: unlockedAtDecide }]);
    expect(env.state.unlocks).toBe(unlocks ? 1 : 0);
    // The write itself unlocks too, then asks (its rule is off here).
    if (!unlock) {
      await until(() => env.prompts().length === 3, "the write's unlock");
      env.decide(env.prompts()[2].handle, false, {});
      expect(await asked).toEqual({ error: { code: 4001, message: 'User cancelled unlock' } });
      return;
    }
    await until(() => env.prompts().length === 3, 'the feed prompt');
    env.decide(env.prompts()[2].handle, false, {});
    expect(await asked).toEqual({ error: { code: 4001, message: 'User rejected feed access' } });
  });
});

// freedom-cored 0.50.0 (freedom-core #744, deviation `feed-other-owner`): the
// core refuses every update and entry of a feed whose record names another
// owner than the key its writes sign with, `-32602` with
// `feed_owner_changed`, whoever approves it. The core's description of the
// write gives that refusal (freedom-core #783), so main refuses such a write
// in the core's words without asking, and never asks or sends again after
// the core's refusal.
describe("another wallet's feed (freedom-cored 0.50.0, freedom-core #744)", () => {
  const OWNER_A = '0xAaaAAaaaaAaaaAAaaaaAaaaaAAaaaAaAAaaAaAaA';
  const OWNER_B = `0x${'bb'.repeat(20)}`;
  const OWNER_C = `0x${'cc'.repeat(20)}`;
  const identities = (active) => ({
    activeIdentityId: active,
    identities: [
      { id: 'app-scoped:a', mode: 'app-scoped', label: 'A', owner: OWNER_A },
      { id: 'app-scoped:b', mode: 'app-scoped', label: 'B', owner: OWNER_B },
    ],
  });
  const OWNED_ELSEWHERE = {
    error: {
      code: -32602,
      message: 'This feed belongs to another wallet: blog',
      data: { reason: 'feed_owner_changed' },
    },
  };
  // The core's own refusal, as a write's answer.
  const refusedByCore = () => ({ error_typed: writeTyped(OWNED_ELSEWHERE.error) });
  const methodsOf = (env) => env.core().requests('swarm.request').map((request) => request.params.method.string);
  const WRITES = [
    ['an update', 'swarm_updateFeed', { feedId: 'blog', reference: REF }],
    ['an entry', 'swarm_writeFeedEntry', { name: 'blog', data: 'entry' }],
  ];

  test.each(WRITES)('%s of a feed whose record names another owner than its signer: refused in the core\'s words, nothing asked, sent or changed', async (_what, method, params) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_C } };
    const asked = env.tab().ask(method, params);
    expect(await asked).toEqual(OWNED_ELSEWHERE);
    expect({
      prompts: env.prompts().length,
      sent: methodsOf(env),
      steps: env.state.signerSteps,
      grants: env.state.ruleGrants,
      feedGrants: env.state.feedGrants,
    }).toEqual({ prompts: 0, sent: [], steps: [], grants: [], feedGrants: 0 });
  });

  test.each([
    ['the same owner in another case', OWNER_A.toLowerCase()],
    ['no stored owner', null],
    ['a stored owner that is no address', 'nobody'],
  ])('a fixed feed whose record names %s: asked, as before', async (_what, storedOwner) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner } };
    const asked = env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    expect(env.prompts()[0].view.publisher).toMatchObject({ id: 'app-scoped:a', owner: OWNER_A });
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approved_owner).toBe(OWNER_A.toLowerCase());
    env.core().respond(write.id, typedResult({ reference: REF }));
    expect(await asked).toEqual({ result: { reference: REF } });
  });

  // A write the core refuses before it looks the feed up (feed_write.rs's
  // `update` and `entry`, in their order) gets that refusal from the core's
  // description, before any prompt, not another wallet's: an update's
  // reference, and an entry's data, its size and its index. Main reads
  // none of them itself (freedom-core #783).
  const MiB = 1024 * 1024;
  test.each([
    [
      'an update whose reference isn\'t 64 hex digits',
      'swarm_updateFeed',
      { feedId: 'blog', reference: 'nope' },
      { code: -32602, message: 'reference must be a 64-character hex string', data: { reason: 'invalid_reference' } },
    ],
    [
      'an entry with no data',
      'swarm_writeFeedEntry',
      { name: 'blog' },
      { code: -32602, message: 'data is required', data: { reason: 'invalid_params' } },
    ],
    [
      'an entry whose data is a number',
      'swarm_writeFeedEntry',
      { name: 'blog', data: 42 },
      { code: -32602, message: 'data must be a string, Uint8Array, or ArrayBuffer', data: { reason: 'invalid_params' } },
    ],
    [
      'an entry of 10 MiB + 1',
      'swarm_writeFeedEntry',
      { name: 'blog', data: new Uint8Array(10 * MiB + 1) },
      {
        code: -32602,
        message: 'Payload exceeds maximum size of 10485760 bytes',
        data: { reason: 'payload_too_large', limit: 10485760, actual: 10485761 },
      },
    ],
    ...[-1, 1.5, '1', NaN].map((index) => [
      `an entry whose index is ${String(index)}`,
      'swarm_writeFeedEntry',
      { name: 'blog', data: 'text', index },
      { code: -32602, message: 'index must be a non-negative integer', data: { reason: 'invalid_params' } },
    ]),
  ])('%s, of another wallet\'s feed: the core\'s earlier refusal, not this one', async (_what, method, params, refusal) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_C } };
    const page = env.tab();
    const big = params.data instanceof Uint8Array;
    const ticket = big ? (await page.reserve(method, params)).ticket : undefined;
    if (big) expect(ticket).toMatch(/^[0-9a-f]{64}$/);
    // The core's description: the params' refusal, as its write gives it.
    env.core().describeWrite = () => ({ error_typed: writeTyped(refusal) });
    expect(await page.ask(method, params, ticket)).toEqual({ error: refusal });
    expect({ prompts: env.prompts().length, sent: methodsOf(env) }).toEqual({ prompts: 0, sent: [] });
    // The description carried the page's params as the write would, a large
    // entry's bytes as a part's descriptor.
    expect(env.core().descriptions().map((d) => d.params.method.string)).toEqual([method]);
  }, 30_000);

  test.each([
    ['an index of 0', 0],
    ['an index of 3', 3],
    ['a null index', null],
  ])('an entry with %s of another wallet\'s feed is refused, as any valid one', async (_what, index) => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_C } };
    expect(await env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: new Uint8Array([1]), index })).toEqual(OWNED_ELSEWHERE);
    expect({ prompts: env.prompts().length, sent: methodsOf(env) }).toEqual({ prompts: 0, sent: [] });
  });

  test('the vault locking as the signer is read: no owner, unlocked, then read again and refused, with no feed prompt', async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    // The first read finds the vault locked by then; the second, after the
    // unlock, the key's owner beside the record's other one.
    const reads = [];
    env.state.feedSigners = () => {
      if (reads.length === 0) env.state.unlocked = false;
      const read = { identityId: 'app-scoped:a', owner: env.state.unlocked ? OWNER_A : null, storedOwner: OWNER_C };
      reads.push(read);
      return read;
    };
    const asked = env.tab().ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    await until(() => env.prompts().length === 1, 'the unlock');
    expect(env.prompts()[0]).toMatchObject({ kind: 'vault.unlock', view: { reason: 'feeds' } });
    env.decide(env.prompts()[0].handle, true, { password: 'pw' });
    expect(await asked).toEqual(OWNED_ELSEWHERE);
    expect(reads).toEqual([
      { identityId: 'app-scoped:a', owner: null, storedOwner: OWNER_C },
      { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_C },
    ]);
    expect({ prompts: env.prompts().map((p) => p.kind), sent: methodsOf(env) }).toEqual({ prompts: ['vault.unlock'], sent: [] });
  });

  test("a record that names another owner by the time the choice is made: refused under the lock, the choice's steps not taken", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    // Each read, and whether a task held the site's lock as it was made.
    const reads = [];
    env.state.feedSigners = () => {
      reads.push(env.state.inLock > 0);
      return { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: reads.length === 1 ? OWNER_A : OWNER_C };
    };
    const asked = env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    // "Always allow" would make the publisher active and turn the rule on.
    env.decide(env.prompts()[0].handle, true, { alwaysAllow: true });
    expect(await asked).toEqual(OWNED_ELSEWHERE);
    // The prompt's read outside the lock, the one that refused under it.
    expect(reads).toEqual([false, true]);
    expect({ sent: methodsOf(env), steps: env.state.signerSteps, grants: env.state.ruleGrants }).toEqual({ sent: [], steps: [], grants: [] });
  });

  test("the core's refusal of a write its rule answered reaches the page: nothing asked, never sent again", async () => {
    const env = await setup();
    env.state.identities = identities('app-scoped:a');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_A } };
    const asked = env.tab().ask('swarm_updateFeed', { feedId: 'blog', reference: REF });
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('auto');
    env.core().respond(write.id, refusedByCore());
    expect(await asked).toEqual(OWNED_ELSEWHERE);
    expect({ prompts: env.prompts().length, sent: methodsOf(env) }).toEqual({ prompts: 0, sent: ['swarm_updateFeed'] });
  });

  test("the core's refusal of a write the user approved reaches the page: never asked or sent again", async () => {
    const env = await setup({ rules: { ...RULES, feeds: false } });
    env.state.identities = identities('app-scoped:b');
    env.state.feedSigners = { blog: { identityId: 'app-scoped:a', owner: OWNER_A, storedOwner: OWNER_A } };
    const asked = env.tab().ask('swarm_writeFeedEntry', { name: 'blog', data: 'entry' });
    await until(() => env.prompts().length === 1, 'the prompt');
    env.decide(env.prompts()[0].handle, true, {});
    const write = await env.swarmRequest();
    expect(write.params.approval).toBe('user');
    env.core().respond(write.id, refusedByCore());
    expect(await asked).toEqual(OWNED_ELSEWHERE);
    expect({ prompts: env.prompts().length, sent: methodsOf(env) }).toEqual({ prompts: 1, sent: ['swarm_writeFeedEntry'] });
  });
});

describe("a page's request names only its own parent", () => {
  test("another document's PageContext, part or address is refused", async () => {
    const env = await setup();
    const a = env.tab();
    const b = env.tab(`${OTHER_KEY}/app`);
    const askedA = a.ask('swarm_readChunk', { reference: REF });
    const reqA = await env.swarmRequest(0);
    const askedB = b.ask('swarm_publishData', { data: new Uint8Array(70 * KIB) });
    const reqB = await env.swarmRequest(1);
    expect(env.opened[1].capture.parts.size).toBe(1);
    // A's request under B's PageContext.
    const crossed = await env.answer(env.core().ask('approval.recheck', { request: reqA.id, page: reqB.context.page }));
    expect(crossed.error).toMatchObject({ code: 'invalid_argument' });
    // B's part, asked under A's parent: refused, and A's parent refuses
    // everything after it.
    const part = await env.answer(env.core().part(reqA.id, 0));
    expect(part.error).toMatchObject({ code: 'invalid_argument', data: { rule: 'value' } });
    const after = await env.answer(env.core().api(reqA.id, chunkCall(REF)));
    expect(after.error).toMatchObject({ code: 'invalid_argument', data: { rule: 'ended' } });
    // B's address under a parent of A's whose params name another.
    const askedA2 = a.ask('swarm_readChunk', { reference: REF });
    const reqA2 = await env.swarmRequest(2);
    expect((await env.answer(env.core().ready(reqA2.id, 'reachable'))).result).toEqual({ ok: true });
    const other = await env.answer(env.core().api(reqA2.id, chunkCall(OTHER_REF)));
    expect(other.error).toMatchObject({ code: 'invalid_argument', data: { rule: 'value' } });
    // Only the ready check's probe was dialled.
    expect(env.node.dials.map((d) => d.path)).toEqual(['/node']);
    env.core().respond(reqA.id, typedResult({ data: '' }));
    env.core().respond(reqA2.id, typedResult({ data: '' }));
    env.core().respond(reqB.id, typedResult({ reference: REF }));
    await Promise.all([askedA, askedA2, askedB]);
  });
});

describe('swarm_unsubscribe never reaches the core (D5)', () => {
  test("main ends one of the document's own subscriptions, with the JS backend's answers", async () => {
    const env = await setup();
    const page = env.tab();
    expect(await page.ask('swarm_unsubscribe', { subscriptionId: 's1' })).toEqual({ result: { unsubscribed: true } });
    expect(env.registry.unsubscribeDocument).toHaveBeenCalledWith(page.document, 's1');
    env.registry.unsubscribeDocument.mockImplementationOnce(() => {
      throw Object.assign(new Error('Subscription not found'), { reason: 'subscription_not_found' });
    });
    // Idempotent (#1157): an id that is already gone is unsubscribed.
    expect(await page.ask('swarm_unsubscribe', { subscriptionId: 's2' })).toEqual({
      result: { unsubscribed: true },
    });
    expect(await page.ask('swarm_unsubscribe', { subscriptionId: '' })).toEqual({
      error: { code: -32602, message: 'subscriptionId is required', data: { reason: 'invalid_params' } },
    });
    expect(env.core().requests('swarm.request')).toHaveLength(0);
  });
});

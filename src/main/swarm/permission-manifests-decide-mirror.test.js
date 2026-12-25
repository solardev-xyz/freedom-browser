/**
 * An allowed manifest decide on the core's store, then the connection
 * (freedom-core design 0015, D6; design 0012's amendment: the manifest's
 * projection is written inside the core). The core writes the site's
 * connection inside its `swarm.manifest` decide and tells main a moment
 * later (`approval.changed`), so main's grant mirror (core/grants.js) lags
 * the decide's answer. page-swarm.js's requestAccess reads the grant right
 * after the consent: decidePageManifest resolves only once main's mirror
 * has read the site's grant back, so the user is never asked to connect a
 * second time, and a mirror that doesn't catch up fails the request closed,
 * with no second prompt and no grant assumed.
 *
 * The scripted core here answers the decide and holds the grant reads; on
 * the real core, the window.swarm contract suite's
 * `request-access-manifest-allow` and `request-access-manifest-individual`
 * (page-swarm.contract.test.js) play
 * the same consent.
 *
 * The decide and that read back hold the site's lock (origin-mutation-lock.js),
 * as the reference's decide does, and a change made under the lock only if
 * the site holds something asks the core (swarm-permissions.js
 * `confirmPermission`), never a miss in the mirror, which a check that just
 * freed the lock may have caused with its `approval.changed`. Three
 * documents of one key, on main's real check, lock, mirror and the chrome's
 * real handlers, show that a Connect queued behind another document's
 * check, or behind the chrome's "Ask each time", sees the connection an
 * Allow made, and keeps its rule, and that the chrome's switch turned off
 * there reaches the core (freedom-core #704's review; freedom-browser
 * #1629's).
 */

// The handlers main registers with ipcMain, by channel.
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
jest.mock('./bzz-protocol', () => ({ handleBzzRequest: jest.fn() }));
const mockCore = { client: null };
jest.mock('../core/core-process', () => ({ getCoreClient: () => mockCore.client }));

const { useSimulatedGrantCore, attachedCoreClient } = require('../../../test/helpers/simulated-grant-core');
const { readPlain, writeTyped } = require('../core/swarm-typed');
const { createSwarmDispatchers } = require('../page/page-swarm');
const permissions = require('./swarm-permissions');
const { withOriginLock } = require('./origin-mutation-lock');
const IPC = require('../../shared/ipc-channels');

for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});

const SITE = 'https://app.example';
const TOKEN = 'consent-1';

let grants;
let events;

/**
 * The core's `swarm.manifest decide`: an allowed outcome writes the site's
 * connection into the grant store, then `approval.changed`, then the
 * answer; `onDecided` runs as it answers.
 */
function scriptedCore({ onDecided = () => {} } = {}) {
  const decides = [];
  return {
    decides,
    async request(method, params) {
      if (method !== 'swarm.manifest' || params.op !== 'decide') throw new Error(`no ${method} here`);
      const outcome = readPlain(params.outcome);
      const key = readPlain(params.key);
      decides.push({ key, outcome, live: readPlain(params.live) });
      const allowed = outcome !== 'deny';
      if (allowed) {
        await grants.grant({ store: 'swarm', change: { op: 'connect', key } }, null);
        events.changed('swarm', key);
      }
      onDecided();
      return { result_typed: writeTyped({ allowed, mode: outcome }) };
    },
  };
}

/** requestAccess as page-requests.js calls it, its consent the check's: each prompt it shows, and its answer. */
async function requestAccess({ outcome = 'allow' } = {}) {
  const prompts = [];
  const dispatchers = createSwarmDispatchers({
    identityWalletEnabled: () => true,
    checkManifest: async () => ({ kind: 'consent', token: TOKEN, model: { origin: SITE, name: 'Notes', changed: [] } }),
    releaseManifest: () => {},
    execute: async () => ({ result: { connected: true, origin: SITE } }),
    guestContents: () => ({ isDestroyed: () => false }),
    inCustody: () => false,
  });
  const requester = Object.freeze({
    guest: 1,
    window: 1,
    frame: 1,
    navigation: 1,
    url: `${SITE}/`,
    key: SITE,
    transportKey: SITE,
    topKey: SITE,
  });
  const context = {
    id: 1,
    requester,
    provider: 'swarm',
    method: 'swarm_requestAccess',
    params: {},
    isCurrent: () => true,
    nameHolds: async () => true,
    keylessOnceUnheld: () => {},
    holdsKey: () => true,
    prompt: async (spec) => {
      prompts.push(spec.kind);
      if (spec.kind === 'swarm.manifest') return { approve: outcome !== 'deny', choices: { outcome } };
      return { approve: true, choices: {} };
    },
    pageContext: () => ({ origin: SITE, top_origin: SITE, frame: 1, navigation: 1, agent: false }),
    signal: new AbortController().signal,
    afterAnswer: () => {},
    liveDocuments: () => [requester],
    sendEvent: async () => ({ ok: true }),
    onDocumentEnded: () => () => {},
    copied: () => {},
  };
  const answer = await dispatchers['swarm:swarm_requestAccess'](context);
  return { prompts, answer };
}

/** The grant writes main made itself (a page's connect, after a second prompt). */
const mainWrites = (core) => core.calls.filter((call) => call.method === 'approval.grant' && call.caller !== 'shell');

beforeEach(async () => {
  grants = await useSimulatedGrantCore();
  events = attachedCoreClient();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("an allowed manifest decide on the core's store waits for main's mirror", () => {
  test.each(['allow', 'individual'])(
    'outcome %s: the mirror reads the grant back later, and no second swarm.connect prompt shows',
    async (outcome) => {
      // The mirror lags: every read of the key is held until 20 ms after
      // the decide has answered.
      const reads = grants.holdKeyReads();
      mockCore.client = scriptedCore({ onDecided: () => setTimeout(() => reads.release(), 20) });
      const { prompts, answer } = await requestAccess({ outcome });
      expect(prompts).toEqual(['swarm.manifest']);
      expect(answer).toEqual({ result: { connected: true, origin: SITE } });
      expect(mockCore.client.decides).toEqual([{ key: SITE, outcome, live: true }]);
      expect(mainWrites(grants)).toEqual([]);
    }
  );

  test('a read back that fails answers an error: no second prompt, no grant written', async () => {
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      if (params.key !== undefined) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    mockCore.client = scriptedCore();
    const { prompts, answer } = await requestAccess();
    expect(prompts).toEqual(['swarm.manifest']);
    // The decide went: it's its read back that failed.
    expect(mockCore.client.decides).toEqual([{ key: SITE, outcome: 'allow', live: true }]);
    expect(answer.error).toBeDefined();
    expect(answer.error.code).toBe(-32603);
    expect(mainWrites(grants)).toEqual([]);
  });

  test('a mirror that never catches up fails closed after a grant read watchdog', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    grants.holdKeyReads();
    mockCore.client = scriptedCore();
    const pending = requestAccess();
    await jest.advanceTimersByTimeAsync(14_999);
    let done = false;
    pending.then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const { prompts, answer } = await pending;
    expect(prompts).toEqual(['swarm.manifest']);
    // The decide went: it's the mirror's read back that never landed.
    expect(mockCore.client.decides).toEqual([{ key: SITE, outcome: 'allow', live: true }]);
    expect(answer.error.code).toBe(-32603);
    expect(mainWrites(grants)).toEqual([]);
  });

  test('a denied decide waits for nothing and asks nothing more', async () => {
    const reads = grants.holdKeyReads();
    mockCore.client = scriptedCore();
    const { prompts, answer } = await requestAccess({ outcome: 'deny' });
    expect(prompts).toEqual(['swarm.manifest']);
    expect(answer.error.code).toBe(4001);
    expect(reads.count).toBe(0);
  });
});

describe("a manifest decide holds the site's lock until main's mirror has read its grant back", () => {
  const KEY = `bzz://${'a'.repeat(64)}`;
  const ANSWER = { result: { connected: true, origin: KEY } };
  const APPROVE = { approve: true, choices: {} };
  const UNCONFIRMED = "Couldn't read this site's Swarm permission from the identity core";
  const flush = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  beforeAll(() => {
    permissions.registerSwarmPermissionsIpc();
    require('./permission-manifests').registerPermissionManifestIpc();
  });

  /**
   * The core's `swarm.manifest` for three documents of the key, told apart
   * by their URLs. L's check needs no sheet. M's shows a sheet for the
   * capabilities in `allows`, which its Allow projects: the connection,
   * publish's rule, messaging's grant and rule, each owned and acknowledged
   * (`record`). C's fetch is held until `finishC()`. Then, in one drive as
   * the core's worker does, C's check drops the capabilities in `drops`
   * (their grants, rules, owners and acknowledgements), sends
   * `approval.changed` if it dropped any, `changed` 'with' its answer (main
   * handles it first) or 'after' it (on a later turn), and answers
   * `answers` (a consent, or `ready`). A decide sent while C's check is out
   * waits for it, then commits before main reads either answer. The
   * chrome's "Ask each time" (`use-individual`) is held until
   * `finishIndividual()`, then drops its capability, keeps it acknowledged
   * as one by one, and sends `approval.changed` with its answer. `log` is
   * the order the core saw.
   */
  function threeDocumentCore({ allows = ['publish'], drops = [], answers = 'consent', changed = 'with' } = {}) {
    const log = [];
    const decides = [];
    const afterC = [];
    const record = { owners: {}, acknowledged: {} };
    const sheet = { origin: KEY, name: 'Notes', changed: allows };
    let checking = false;
    let finish = null;
    let finishIndividual = null;
    const answer = (value) => ({ result_typed: writeTyped(value) });
    const allow = async (key) => {
      await grants.grant({ store: 'swarm', change: { op: 'connect', key } }, null);
      record.owners.connection = [...allows];
      for (const capability of allows) {
        if (capability === 'messaging') {
          await grants.grant({ store: 'swarm', change: { op: 'messaging', key } }, null);
          record.owners.messagingGrant = ['messaging'];
        }
        await grants.grant({ store: 'swarm', change: { op: 'flag', flag: capability, key } }, null);
        record.owners[`autoApprove.${capability}`] = [capability];
        record.acknowledged[capability] = 'managed';
      }
      events.changed('swarm', key);
    };
    const drop = async (key, capability) => {
      if (capability === 'messaging') {
        await grants.revoke({ store: 'swarm', key, what: 'messaging' }, null);
        delete record.owners.messagingGrant;
      } else {
        await grants.revoke({ store: 'swarm', key, what: { flag: capability } }, null);
      }
      delete record.owners[`autoApprove.${capability}`];
      delete record.acknowledged[capability];
      record.owners.connection = record.owners.connection.filter((owner) => owner !== capability);
    };
    return {
      log,
      decides,
      record,
      finishC: () => finish(),
      finishIndividual: () => finishIndividual(),
      async request(method, params) {
        if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
        if (params.op === 'release') return answer(null);
        if (params.op === 'use-individual') {
          const key = readPlain(params.origin);
          const capability = readPlain(params.capability);
          log.push(`use-individual ${capability}`);
          await new Promise((resolve) => (finishIndividual = resolve));
          await drop(key, capability);
          record.acknowledged[capability] = 'individual';
          events.changed('swarm', key);
          return answer({ origin: key, acknowledged: { ...record.acknowledged } });
        }
        if (params.op === 'check') {
          const doc = new URL(readPlain(params.url)).pathname.slice(1);
          log.push(`check ${doc}`);
          if (doc === 'l') return answer({ kind: 'ready' });
          if (doc === 'm') return answer({ kind: 'consent', token: 'm', model: sheet });
          checking = true;
          await new Promise((resolve) => (finish = resolve));
          checking = false;
          log.push('answer c');
          for (const commit of afterC.splice(0)) await commit();
          if (drops.length > 0) {
            const key = readPlain(params.key);
            for (const capability of drops) await drop(key, capability);
            // The worker queues the answer, then its change events
            // (freedom-cored's swarm/engine/store_ops.rs). 'with' is chosen
            // on purpose: a small answer and its event can arrive in one
            // read, and main handles the event before the check's promise
            // runs on, so the next task in the lock finds the key forgotten.
            // 'after' is the event on a later turn, once that task has
            // started.
            if (changed === 'after') setImmediate(() => events.changed('swarm', key));
            else events.changed('swarm', key);
          }
          return answer(answers === 'ready' ? { kind: 'ready' } : { kind: 'consent', token: 'c', model: sheet });
        }
        if (params.op !== 'decide') throw new Error(`no ${params.op} here`);
        const token = readPlain(params.token);
        const outcome = readPlain(params.outcome);
        decides.push({ token, outcome, live: readPlain(params.live) });
        log.push(`decide ${token}`);
        const key = readPlain(params.key);
        if (checking) await new Promise((resolve) => afterC.push(() => allow(key).then(resolve)));
        else await allow(key);
        return answer({ allowed: true, mode: outcome });
      },
    };
  }

  /**
   * One dispatcher for every document, as main has: the real check, lock,
   * decide and grant mirror, on `core`. `ask(requester)` is a requestAccess
   * from that document: its answer, and each prompt it shows, to decide; a
   * Connect prompt answers `connect` at once when it is given.
   */
  function world(core) {
    mockCore.client = core;
    const guest = { isDestroyed: () => false };
    const dispatchers = createSwarmDispatchers({
      identityWalletEnabled: () => true,
      execute: async () => ANSWER,
      guestContents: () => guest,
      inCustody: () => false,
    });
    const documentOf = (name, navigation) =>
      Object.freeze({
        guest: navigation,
        window: navigation,
        frame: 1,
        navigation,
        url: `${KEY}/${name}`,
        key: KEY,
        transportKey: KEY,
        topKey: KEY,
      });
    const ask = (requester, { connect = null } = {}) => {
      const prompts = [];
      const context = {
        id: requester.navigation,
        requester,
        provider: 'swarm',
        method: 'swarm_requestAccess',
        params: {},
        isCurrent: () => true,
        nameHolds: async () => true,
        keylessOnceUnheld: () => {},
        holdsKey: () => true,
        prompt: (spec) =>
          spec.kind === 'swarm.connect' && connect
            ? Promise.resolve(connect)
            : new Promise((decide) => prompts.push({ kind: spec.kind, decide })),
        pageContext: () => ({ origin: KEY, top_origin: KEY, frame: 1, navigation: requester.navigation, agent: false }),
        signal: new AbortController().signal,
        afterAnswer: () => {},
        liveDocuments: () => [],
        sendEvent: async () => ({ ok: true }),
        onDocumentEnded: () => () => {},
        copied: () => {},
      };
      return { prompts, answer: dispatchers['swarm:swarm_requestAccess'](context) };
    };
    return { ask, l: documentOf('l', 1), m: documentOf('m', 2), c: documentOf('c', 3) };
  }

  /**
   * L connected before, on the Connect prompt after a check that needed no
   * sheet, then was disconnected from the browser: L stays open, its eager
   * check cached. L asks again: the cached check, then a Connect prompt,
   * left open.
   */
  async function lConnectedThenDisconnected({ ask, l }) {
    const first = ask(l);
    await flush();
    first.prompts[0].decide(APPROVE);
    expect(await first.answer).toEqual(ANSWER);
    await withOriginLock(KEY, () => permissions.revokePermission(KEY));
    expect(permissions.getPermission(KEY)).toBeNull();
    const again = ask(l);
    await flush();
    expect(again.prompts.map((p) => p.kind)).toEqual(['swarm.connect']);
    return again;
  }

  /** M's request, its sheet shown: the request and its sheet. */
  async function mAsks({ ask, m }) {
    const access = ask(m);
    await flush();
    expect(access.prompts.map((p) => p.kind)).toEqual(['swarm.manifest']);
    return access;
  }

  const allowSheet = (access) => access.prompts[0].decide({ approve: true, choices: { outcome: 'allow' } });

  /** What the site holds of publish and messaging. */
  const held = (record) => ({
    publish: record?.autoApprove?.publish === true,
    messaging: Boolean(record?.messaging),
    messagingRule: record?.autoApprove?.messaging === true,
  });
  /** In the core's file. */
  const saved = () => held(JSON.parse(grants.file('swarm'))[KEY]);
  /** In main's mirror. */
  const mirrored = () => held(permissions.getPermission(KEY));

  test("a Connect queued behind another document's check, after an Allow there, sees the connection and keeps the rule", async () => {
    const core = threeDocumentCore();
    const docs = world(core);
    const lAgain = await lConnectedThenDisconnected(docs);
    // M asks: a publish sheet, left open.
    const mAccess = await mAsks(docs);
    // C asks: its eager check holds the site's lock while its fetch is out.
    const cAccess = docs.ask(docs.c);
    await flush();
    expect(core.log).toEqual(['check l', 'check m', 'check c']);
    const before = grants.calls.length;

    // The mirror lags: every read of the key is held. M's Allow, then L's
    // Connect, while C's fetch is out; then C finds the same manifest.
    const reads = grants.holdKeyReads();
    allowSheet(mAccess);
    await flush();
    lAgain.prompts[0].decide(APPROVE);
    await flush();
    core.finishC();
    await flush();
    reads.release();
    const answers = await Promise.all([mAccess.answer, lAgain.answer]);
    // C's own sheet is never decided: closed some other way.
    await flush();
    cAccess.prompts[0].decide({ closed: true });
    await cAccess.answer;

    expect({
      order: core.log,
      decides: core.decides,
      mainGrants: mainWrites({ calls: grants.calls.slice(before) }),
      answers,
      saved: saved(),
      mirror: mirrored(),
    }).toEqual({
      // M's decide goes only once C's check has answered.
      order: ['check l', 'check m', 'check c', 'answer c', 'decide m'],
      decides: [{ token: 'm', outcome: 'allow', live: true }],
      // L's Connect finds the site connected and writes nothing.
      mainGrants: [],
      answers: [ANSWER, ANSWER],
      // The publish rule M's Allow set stands.
      saved: { publish: true, messaging: false, messagingRule: false },
      mirror: { publish: true, messaging: false, messagingRule: false },
    });
  });

  test.each([
    ['with its answer', 'with'],
    ['after its answer', 'after'],
  ])('a check that drops one capability after a full Allow, its change event %s, a Connect queued behind it: no connect, and the other kept', async (_order, changed) => {
    const core = threeDocumentCore({ allows: ['publish', 'messaging'], drops: ['messaging'], answers: 'ready', changed });
    const docs = world(core);
    const lAgain = await lConnectedThenDisconnected(docs);
    // M allows publish and messaging, and its whole request answers.
    const mAccess = await mAsks(docs);
    allowSheet(mAccess);
    expect(await mAccess.answer).toEqual(ANSWER);
    expect(mirrored()).toEqual({ publish: true, messaging: true, messagingRule: true });
    // C checks a new version that keeps publish and drops messaging; its
    // fetch is out, holding the lock. Its own Connect, if it asks, is
    // approved too.
    const cAccess = docs.ask(docs.c, { connect: APPROVE });
    await flush();
    // L's Connect, approved while C fetches, queues behind C's check.
    lAgain.prompts[0].decide(APPROVE);
    await flush();
    const before = grants.calls.length;

    // The mirror lags: every read of the key is held. C drops messaging,
    // sends approval.changed with its answer, and frees the lock: main has
    // forgotten the key, and its read is out.
    const reads = grants.holdKeyReads();
    core.finishC();
    await flush();
    expect(permissions.getPermission(KEY)).toBeNull();
    reads.release();
    const answers = await Promise.all([lAgain.answer, cAccess.answer]);

    expect({
      order: core.log,
      mainGrants: mainWrites({ calls: grants.calls.slice(before) }),
      answers,
      saved: saved(),
      mirror: mirrored(),
      record: core.record,
    }).toEqual({
      order: ['check l', 'check m', 'decide m', 'check c', 'answer c'],
      // No Connect replaces the entry: the core answered it connected.
      mainGrants: [],
      answers: [ANSWER, ANSWER],
      // Publish stays on, as its owner and acknowledgement say it is.
      saved: { publish: true, messaging: false, messagingRule: false },
      mirror: { publish: true, messaging: false, messagingRule: false },
      record: {
        owners: { connection: ['publish'], 'autoApprove.publish': ['publish'] },
        acknowledged: { publish: 'managed' },
      },
    });
  });

  test('the chrome\'s "Ask each time" for messaging, a Connect queued behind it: no connect, and publish kept', async () => {
    // The site's content is unchanged: only the user's edit drops messaging.
    const core = threeDocumentCore({ allows: ['publish', 'messaging'] });
    const docs = world(core);
    const lAgain = await lConnectedThenDisconnected(docs);
    const mAccess = await mAsks(docs);
    allowSheet(mAccess);
    expect(await mAccess.answer).toEqual(ANSWER);
    // The user picks "Ask each time" for messaging: the chrome's real
    // handler, which the core is slow to answer, holding the site's lock.
    const individual = mockHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: KEY, capability: 'messaging' });
    await flush();
    // L's Connect, approved meanwhile, queues behind it.
    lAgain.prompts[0].decide(APPROVE);
    await flush();
    const before = grants.calls.length;

    // The mirror lags. The edit drops messaging, sends approval.changed
    // with its answer, and frees the lock: main has forgotten the key.
    const reads = grants.holdKeyReads();
    core.finishIndividual();
    await flush();
    expect(permissions.getPermission(KEY)).toBeNull();
    reads.release();
    await individual;
    const answer = await lAgain.answer;

    expect({
      order: core.log,
      mainGrants: mainWrites({ calls: grants.calls.slice(before) }),
      answer,
      saved: saved(),
      mirror: mirrored(),
      record: core.record,
    }).toEqual({
      order: ['check l', 'check m', 'decide m', 'use-individual messaging'],
      mainGrants: [],
      answer: ANSWER,
      saved: { publish: true, messaging: false, messagingRule: false },
      mirror: { publish: true, messaging: false, messagingRule: false },
      record: {
        owners: { connection: ['publish'], 'autoApprove.publish': ['publish'] },
        acknowledged: { publish: 'managed', messaging: 'individual' },
      },
    });
  });

  // The permission screen reads the site right after its own edit returns,
  // which can be before main's mirror has refilled. Its read is main's
  // confirmed one (swarm:get-permission), not the mirror's gap.
  test('the screen\'s read after "Ask each time" for publish, the mirror\'s read held: messaging still granted', async () => {
    const core = threeDocumentCore({ allows: ['publish', 'messaging'] });
    const docs = world(core);
    const mAccess = await mAsks(docs);
    allowSheet(mAccess);
    expect(await mAccess.answer).toEqual(ANSWER);
    const reads = grants.holdKeyReads();
    const individual = mockHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: KEY, capability: 'publish' });
    await flush();
    core.finishIndividual();
    await individual;
    // The edit has answered; its approval.changed made main forget the key.
    expect(permissions.getPermission(KEY)).toBeNull();
    const reading = mockHandlers.get(IPC.SWARM_GET_PERMISSION)({}, KEY);
    await flush();
    reads.release();
    expect(held(await reading)).toEqual({ publish: false, messaging: true, messagingRule: true });
  });

  /**
   * M's full Allow of publish and messaging, answered; then C's check out,
   * dropping messaging, with the chrome's handler turning publish's rule off
   * queued behind it. C's own Connect, if it asks, is closed: nothing but
   * the chrome's switch changes the site. Resolves the handler's answer and
   * C's request.
   */
  async function switchOffBehindCheck() {
    const core = threeDocumentCore({ allows: ['publish', 'messaging'], drops: ['messaging'], answers: 'ready' });
    const docs = world(core);
    const mAccess = await mAsks(docs);
    allowSheet(mAccess);
    expect(await mAccess.answer).toEqual(ANSWER);
    const cAccess = docs.ask(docs.c, { connect: { closed: true } });
    await flush();
    const off = mockHandlers.get(IPC.SWARM_SET_AUTO_APPROVE)({}, KEY, 'publish', false);
    await flush();
    return { core, off, cAccess };
  }

  test("the chrome's switch turned off behind such a check reaches the core, and stays off", async () => {
    const { core, off, cAccess } = await switchOffBehindCheck();
    const before = grants.calls.length;
    const reads = grants.holdKeyReads();
    core.finishC();
    await flush();
    reads.release();
    const result = await off;
    await cAccess.answer;
    await flush();

    expect({
      result,
      chrome: grants.calls.slice(before).filter((call) => call.caller === 'chrome'),
      saved: saved(),
      mirror: mirrored(),
    }).toEqual({
      result: true,
      chrome: [{ method: 'approval.revoke', params: { store: 'swarm', key: KEY, what: { flag: 'publish' } }, caller: 'chrome' }],
      saved: { publish: false, messaging: false, messagingRule: false },
      mirror: { publish: false, messaging: false, messagingRule: false },
    });
  });

  test("a switch turned off whose site the core can't be asked about fails, with nothing sent", async () => {
    const { core, off, cAccess } = await switchOffBehindCheck();
    const before = grants.calls.length;
    // From here every read of the key fails.
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      if (params.key !== undefined) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    core.finishC();
    await expect(off).rejects.toThrow(UNCONFIRMED);
    await cAccess.answer;

    expect(grants.calls.slice(before).filter((call) => call.caller === 'chrome')).toEqual([]);
    // Meanwhile main reads the site as holding nothing: no rule answers for it.
    expect(permissions.getAutoApprove(KEY, 'publish')).toBe(false);
  });
});

// cored 0.48.0 (freedom-core #701, #704): a manifest op the core answers
// `storage`, with or without `data.store`, may still have changed the
// site's grant (a Disconnect already waiting takes access away first). Main
// reads the grant back into its mirror, under the site's lock, before the
// error goes on, and sends nothing again. A Disconnect's refusal says what
// that read saw: removed, still there, or not known (the key then unread,
// never its old record). The core's refusals for an unread store or a
// waiting change, structured or typed, read in main's words.
describe("a manifest op answered storage: the site's grant read back first, nothing sent again", () => {
  const UNREAD = "Freedom can't read the permission files right now. Try again in a moment.";
  const WAITS = "Swarm couldn't apply this change yet. Check the site's permissions and try again.";
  const UNFINISHED =
    "The site was disconnected, but Freedom couldn't finish removing its manifest permissions or confirm the disconnect was saved: the connection could come back after a restart. Try again in a moment.";
  const NOT_SAVED = "The site was disconnected, but the change couldn't be saved: it would come back at the next start";
  const UNCONFIRMED = "Freedom couldn't confirm whether the site was disconnected. Check again in a moment.";

  beforeAll(() => {
    permissions.registerSwarmPermissionsIpc();
    require('./permission-manifests').registerPermissionManifestIpc();
  });
  afterEach(() => jest.useRealTimers());

  /**
   * The core's `swarm.manifest`: each op counted; `disconnect` takes the
   * grant away first when `removes`, then answers as `answer` says (a throw,
   * or an `error_typed` reply).
   */
  function refusingCore(answer, { removes = false } = {}) {
    const ops = [];
    return {
      ops,
      async request(method, params) {
        if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
        ops.push(params.op);
        const key = readPlain(params.origin ?? params.key);
        if (params.op === 'disconnect' && removes) await grants.revoke({ store: 'swarm', key, what: 'grant' }, 'chrome');
        return answer();
      },
    };
  }
  const structured = (message, data) => () => {
    throw Object.assign(new Error(message), { code: 'storage', data });
  };
  const typed = (code, message) => () => ({
    error_typed: writeTyped(code === undefined ? { name: 'Error', message } : { name: 'Error', message, code }),
  });

  async function connected() {
    await grants.grant({ store: 'swarm', change: { op: 'connect', key: SITE } }, null);
    expect(await permissions.readBack(SITE)).toBe(true);
    expect(permissions.getPermission(SITE)).not.toBeNull();
  }
  const disconnect = () => mockHandlers.get(IPC.SWARM_MANIFEST_DISCONNECT)({}, SITE).catch((err) => err);

  test("a Disconnect refused at admission, for a store the core can't read: still connected, said so", async () => {
    await connected();
    const core = refusingCore(structured('The Swarm feed store could not be read', { store: 'swarm_feeds' }));
    mockCore.client = core;
    const failed = await disconnect();
    expect(failed).toMatchObject({ code: 'storage', connection: 'present', message: `The site is still connected: ${UNREAD}` });
    expect(permissions.getPermission(SITE)).not.toBeNull();
    expect(core.ops).toEqual(['disconnect']);
  });

  test.each([
    ['the protocol error naming the store', structured('The Swarm manifest store could not be read', { store: 'swarm_manifests' })],
    ["a manifest step's own error, naming none", typed('storage', "The Swarm permissions can't be read yet; try again")],
  ])('a Disconnect that took access away, then failed (%s): disconnected, the rest unfinished', async (_what, answer) => {
    await connected();
    const core = refusingCore(answer, { removes: true });
    mockCore.client = core;
    const failed = await disconnect();
    expect(failed).toMatchObject({ code: 'storage', connection: 'removed', message: UNFINISHED });
    // Read back before it answered: the mirror holds the core's revoke.
    expect(permissions.getPermission(SITE)).toBeNull();
    expect(core.ops).toEqual(['disconnect']);
  });

  // Codex's second look: what a Disconnect's store throws after the revoke
  // can carry no code: its backup copy that couldn't be read (freedom-cored's
  // MANIFESTS_COPY_UNREAD), or a feed write that failed. The grant is read
  // back all the same, the connection said apart from the unfinished rest; a
  // change queued behind it reads the new state; nothing is sent again.
  test.each([
    ['its backup copy unread', typed(undefined, 'swarm-manifest-grants.json could not be read'), { refusal: 'unread' }],
    ['a feed write that failed', typed(undefined, 'The Swarm feed store could not be written'), undefined],
  ])("a Disconnect that took access away, then threw with no code (%s): read back, disconnected, the rest unfinished", async (_what, answer, data) => {
    await connected();
    const core = refusingCore(answer, { removes: true });
    mockCore.client = core;
    const seen = [];
    const refused = disconnect();
    const queued = withOriginLock(SITE, async () => seen.push(permissions.getPermission(SITE)));
    const failed = await refused;
    expect(failed).toMatchObject({ connection: 'removed', message: UNFINISHED });
    expect(failed.code).toBeUndefined();
    expect(failed.data).toEqual(data);
    await queued;
    expect(seen).toEqual([null]);
    expect(core.ops).toEqual(['disconnect']);
  });

  // Codex's third look (C): the Swarm grants' write failed after the core
  // took access away (freedom-cored's GRANTS_WRITE_FAILED, uncoded): the
  // removal stands in memory only, said as not saved, never as merely
  // unfinished, nor in the feed debt's words.
  test('a Disconnect whose grants write failed after the removal: disconnected, said not saved', async () => {
    await connected();
    const core = refusingCore(typed(undefined, 'The Swarm grants could not be written'), { removes: true });
    mockCore.client = core;
    const failed = await disconnect();
    expect(failed).toMatchObject({ connection: 'removed', message: NOT_SAVED });
    expect(failed.message).not.toMatch(/feed access/);
    expect(permissions.getPermission(SITE)).toBeNull();
    expect(core.ops).toEqual(['disconnect']);
  });

  test('a read back that stalls: not known, and the key left unread until a later read, never its old record', async () => {
    await connected();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const reads = grants.holdKeyReads();
    mockCore.client = refusingCore(structured('The Swarm feed store could not be read', { store: 'swarm_feeds' }));
    const pending = disconnect();
    await jest.advanceTimersByTimeAsync(15_000);
    const failed = await pending;
    expect(failed).toMatchObject({ code: 'storage', connection: 'unknown', message: UNCONFIRMED });
    expect(permissions.getPermission(SITE)).toBeNull();
    // The held read lands late: it can't bring the old record back.
    reads.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(permissions.getPermission(SITE)).toBeNull();
    // A later read does.
    expect(await permissions.readBack(SITE)).toBe(true);
    expect(permissions.getPermission(SITE)).not.toBeNull();
  });

  test("a change queued behind the refused Disconnect reads what the read back found, under the site's lock", async () => {
    await connected();
    mockCore.client = refusingCore(typed('storage', "The Swarm permissions can't be read yet; try again"), { removes: true });
    const seen = [];
    const refused = disconnect();
    const queued = withOriginLock(SITE, async () => seen.push(permissions.getPermission(SITE)));
    expect(await refused).toMatchObject({ connection: 'removed' });
    await queued;
    expect(seen).toEqual([null]);
  });

  test.each([
    ['busy', "Another change of this site's Swarm feed access waits for a signature; try again", WAITS],
    ['storage', "This site's last Swarm permission change waits to be written; try again", WAITS],
    ['storage', "The Swarm permissions can't be read yet; try again", UNREAD],
  ])('"Ask each time" refused with the typed %s "%s": main\'s words, through IPC', async (code, message, words) => {
    await connected();
    const core = refusingCore(typed(code, message));
    mockCore.client = core;
    const failed = await mockHandlers
      .get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
      .catch((err) => err);
    expect(failed).toMatchObject({ code, message: words, data: { refusal: words === UNREAD ? 'unread' : 'waits' } });
    expect(failed.cause.message).toBe(message);
    expect(core.ops).toEqual(['use-individual']);
  });

  // A page's check can replay a journal or prune the site's record before
  // the core refuses it; a user's feed grant can replay the journal first.
  test("a page's check answered storage: the grant read back before the check's error, under the site's lock", async () => {
    await connected();
    const core = refusingCore(() => {
      // The check pruned the record's projection, the connection with it.
      return grants.revoke({ store: 'swarm', key: SITE, what: 'grant' }, 'chrome').then(() => {
        throw Object.assign(new Error("The Swarm permissions can't be read yet; try again"), { code: 'storage' });
      });
    });
    mockCore.client = core;
    const guest = { isDestroyed: () => false };
    const failed = await require('./permission-manifests')
      .checkPageManifest({ key: SITE, url: `${SITE}/`, guest })
      .catch((err) => err);
    expect(failed).toMatchObject({ code: 'storage', message: "The Swarm permissions can't be read yet; try again" });
    expect(permissions.getPermission(SITE)).toBeNull();
    expect(core.ops).toEqual(['check']);
  });

  test("a user's feed grant answered storage: the site's grant read back first, sent once", async () => {
    await connected();
    const calls = [];
    mockCore.client = {
      async request(method, params) {
        calls.push([method, params.op]);
        await grants.revoke({ store: 'swarm', key: SITE, what: 'grant' }, 'chrome');
        return { error_typed: writeTyped({ name: 'Error', message: "This site's last Swarm permission change waits to be written; try again", code: 'storage' }) };
      },
    };
    const failed = await require('./feed-store').coreOps.grantFeedAccess(SITE).catch((err) => err);
    expect(failed).toMatchObject({ code: 'storage', message: WAITS, data: { refusal: 'waits' } });
    expect(permissions.getPermission(SITE)).toBeNull();
    expect(calls).toEqual([['swarm.identities', 'grantFeedAccess']]);
  });

  // Codex's second look: the identity changes before a feed grant (and the
  // chrome's own, its feed revoke among them) can replay the site's journal
  // and fail: the grant is read back before the next task under the lock.
  test("the chrome's identity change answered storage on its first step: the grant read back before the queued task, no grant sent", async () => {
    await connected();
    const calls = [];
    mockCore.client = {
      async request(method, params) {
        calls.push([method, params.op]);
        if (params.op === 'get-origin-identities') {
          return { result_typed: writeTyped({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped' }] }) };
        }
        // The journal's replay took the connection, then its save failed.
        await grants.revoke({ store: 'swarm', key: SITE, what: 'grant' }, 'chrome');
        return { error_typed: writeTyped({ name: 'Error', message: "This site's last Swarm permission change waits to be written; try again", code: 'storage' }) };
      },
    };
    require('./feed-store').registerFeedStoreIpc();
    const seen = [];
    const changing = mockHandlers.get(IPC.SWARM_ACTIVATE_FEED_IDENTITY)({}, SITE, 'a').catch((err) => err);
    const queued = withOriginLock(SITE, async () => seen.push(permissions.getPermission(SITE)));
    expect(await changing).toMatchObject({ code: 'storage', message: WAITS });
    await queued;
    expect(seen).toEqual([null]);
    expect(calls.filter(([method]) => method === 'swarm.identities').map(([, op]) => op)).toEqual(['get-origin-identities', 'activate-feed-identity']);
  });

  test("the feed prompt's identity op answered storage: read back, and the feed grant never sent", async () => {
    await connected();
    const ops = [];
    mockCore.client = {
      async request(_method, params) {
        ops.push(params.op);
        await grants.revoke({ store: 'swarm', key: SITE, what: 'grant' }, 'chrome');
        return { error_typed: writeTyped({ name: 'Error', message: "The Swarm feed store can't be read yet; try again", code: 'storage' }) };
      },
    };
    const { coreOps } = require('./feed-store');
    const seen = [];
    // As page-swarm.js's feed prompt runs it, under the site's lock: the
    // identity op, then the grant only if it went.
    const prompt = withOriginLock(SITE, () => Promise.resolve(coreOps.activateIdentity(SITE, 'a')).then(() => coreOps.grantFeedAccess(SITE))).catch((err) => err);
    const queued = withOriginLock(SITE, async () => seen.push(permissions.getPermission(SITE)));
    expect(await prompt).toMatchObject({ code: 'storage', message: UNREAD, data: { refusal: 'unread' } });
    await queued;
    expect(seen).toEqual([null]);
    expect(ops).toEqual(['activateIdentity']);
  });

  // Codex's third look (A): a change the store refused on its own checks
  // (here a label of 27 times 界, 81 UTF-8 bytes, which the core refuses
  // before writing) wrote nothing: nothing is read back, the grant is never
  // hidden, and the error keeps its words.
  test.each([
    ['an argument refused', { name: 'Error', message: 'Publisher identity label must be 80 bytes or less' }],
    ['a TypeError', { name: 'TypeError', message: 'Cannot convert object to primitive value' }],
    ['identity_taken', { name: 'Error', message: 'The publisher identity this prompt showed was taken by another one', code: 'identity_taken' }],
  ])("the chrome's identity change the store refused on its own checks (%s): nothing read back, the grant never hidden", async (_what, thrown) => {
    await connected();
    const reads = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      reads.push(params.key);
      return read(params);
    };
    const visible = [];
    mockCore.client = {
      async request(_method, params) {
        if (params.op === 'get-origin-identities') {
          return { result_typed: writeTyped({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped' }] }) };
        }
        visible.push(permissions.getPermission(SITE) !== null);
        return { error_typed: writeTyped(thrown) };
      },
    };
    try {
      require('./feed-store').registerFeedStoreIpc();
      const failed = await mockHandlers
        .get(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY)({}, SITE, { label: '界'.repeat(27), activate: false })
        .catch((err) => err);
      expect(failed).toMatchObject({ message: thrown.message });
      expect(failed.name).toBe(thrown.name);
      expect(failed).not.toHaveProperty('connection');
      expect(reads).toEqual([]);
      expect(visible).toEqual([true]);
      expect(permissions.getPermission(SITE)).not.toBeNull();
      expect(permissions.knownPermission(SITE)).toMatchObject({ known: true, permission: { origin: SITE } });
    } finally {
      grants.grants = read;
    }
  });

  test('another error reads nothing back, and keeps its words', async () => {
    await connected();
    mockCore.client = {
      async request() {
        throw Object.assign(new Error('Too many requests in flight'), { code: 'busy' });
      },
    };
    const reads = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      reads.push(params.key);
      return read(params);
    };
    try {
      await expect(
        mockHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
      ).rejects.toMatchObject({ code: 'busy', message: 'Too many requests in flight' });
      expect(reads).toEqual([]);
    } finally {
      grants.grants = read;
    }
  });
});

// Codex's third look at #1634 (A, B): while a refused change's read back is
// out (swarm-permissions.js `readBackAfterRefusal`), the site's grant is
// hidden in main's mirror. A page's request meanwhile waits for that read
// under the site's lock instead of reading the miss as no connection: a
// Connect of a site already connected asks nothing, replaces nothing and
// tells no page `connect`, whether its document's check is fresh or
// cached; a cached check's poll answers once the read lands, and, if it
// can't be had, says the permissions are unavailable, nothing opened.
describe("a page's request while a refused change's read back hides the site's grant", () => {
  const RESULT = { result: { connected: true, origin: SITE } };
  const JOURNAL_WAITS = "This site's last Swarm permission change waits to be written; try again";
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const until = async (ready) => {
    for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ready()).toBe(true);
  };

  beforeAll(() => {
    require('./feed-store').registerFeedStoreIpc();
    require('./permission-manifests').registerPermissionManifestIpc();
  });

  /**
   * One dispatcher for the site's documents, on main's real lock, mirror
   * and grant writes: a check that takes the site's lock and needs no
   * sheet, the core's method answered `RESULT`. `ask(navigation, method)`
   * is that document's request: its answer, each prompt it shows (a Connect
   * approved at once), and each event sent; two documents are live.
   */
  function world() {
    const executed = [];
    const sent = [];
    const checks = [];
    const dispatchers = createSwarmDispatchers({
      identityWalletEnabled: () => true,
      checkManifest: ({ key }) =>
        withOriginLock(key, async () => {
          checks.push(key);
          return { kind: 'ready' };
        }),
      execute: async (method) => {
        executed.push(method);
        return RESULT;
      },
      guestContents: () => ({ isDestroyed: () => false }),
      inCustody: () => false,
    });
    const documentOf = (navigation) =>
      Object.freeze({
        guest: navigation,
        window: 1,
        frame: 1,
        navigation,
        url: `${SITE}/`,
        key: SITE,
        transportKey: SITE,
        topKey: SITE,
      });
    const ask = async (navigation, method = 'swarm_requestAccess', params = {}) => {
      const prompts = [];
      const afterAnswer = [];
      const requester = documentOf(navigation);
      const context = {
        id: navigation,
        requester,
        provider: 'swarm',
        method,
        params,
        isCurrent: () => true,
        nameHolds: async () => true,
        keylessOnceUnheld: () => {},
        holdsKey: () => true,
        prompt: async (spec) => {
          prompts.push(spec.kind);
          return { approve: true, choices: {} };
        },
        pageContext: () => ({ origin: SITE, top_origin: SITE, frame: 1, navigation, agent: false }),
        signal: new AbortController().signal,
        afterAnswer: (fn) => afterAnswer.push(fn),
        liveDocuments: () => [documentOf(1), documentOf(2)],
        sendEvent: async (target, event, data) => {
          sent.push([target.navigation, event, data]);
          return { ok: true };
        },
        onDocumentEnded: () => () => {},
        copied: () => {},
      };
      const answer = await dispatchers[`swarm:${method}`](context);
      for (const fn of afterAnswer) await fn();
      return { answer, prompts };
    };
    return { ask, executed, sent, checks };
  }

  async function connected() {
    await grants.grant({ store: 'swarm', change: { op: 'connect', key: SITE } }, null);
    expect(await permissions.readBack(SITE)).toBe(true);
  }

  /**
   * The chrome's identity change, refused by the store after it may have
   * changed the site's grant (a journal not yet written): its read back
   * goes out under the site's lock, and is held (`reads`) until the test
   * releases it. `failReads` makes it, and every key read after it, fail.
   */
  async function refusedChange({ failReads = null } = {}) {
    let reads = null;
    mockCore.client = {
      async request(_method, params) {
        if (params.op === 'get-origin-identities') {
          return { result_typed: writeTyped({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped' }] }) };
        }
        if (failReads) failReads.on = true;
        else reads = grants.holdKeyReads();
        return { error_typed: writeTyped({ name: 'Error', message: JOURNAL_WAITS, code: 'storage' }) };
      },
    };
    const changing = mockHandlers
      .get(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY)({}, SITE, { activate: false })
      .catch((err) => err);
    if (!failReads) {
      await until(() => reads !== null && reads.count > 0);
      expect(permissions.getPermission(SITE)).toBeNull();
      expect(permissions.knownPermission(SITE)).toEqual({ known: false });
    }
    return { changing, release: () => reads.release() };
  }

  /** The grant writes a page made: a connect would replace the site's rules. */
  const pageGrants = () => grants.calls.filter((call) => call.method === 'approval.grant');

  test('a fresh document\'s Connect waits for the read back: no prompt, no new grant, no connect event', async () => {
    await connected();
    const { ask, executed, sent } = world();
    const before = pageGrants().length;
    const change = await refusedChange();
    const asking = ask(2);
    await flush();
    // The check waits behind the refused change, in the site's lock.
    expect(executed).toEqual([]);
    change.release();
    expect(await change.changing).toMatchObject({ code: 'storage' });
    const { answer, prompts } = await asking;
    expect(answer).toEqual(RESULT);
    expect(prompts).toEqual([]);
    expect(pageGrants().length).toBe(before);
    expect(sent).toEqual([]);
    expect(permissions.getPermission(SITE)).not.toBeNull();
  });

  test("a cached check's Connect waits for the read back: no prompt, no new grant, no connect event", async () => {
    await connected();
    const { ask, executed, sent, checks } = world();
    // The document connected already: its eager check is cached.
    expect((await ask(1)).answer).toEqual(RESULT);
    expect(checks).toEqual([SITE]);
    const before = pageGrants().length;
    const change = await refusedChange();
    const asking = ask(1);
    await flush();
    expect(executed).toEqual(['swarm_requestAccess']);
    change.release();
    await change.changing;
    const { answer, prompts } = await asking;
    expect(answer).toEqual(RESULT);
    expect(checks).toEqual([SITE]);
    expect(prompts).toEqual([]);
    expect(pageGrants().length).toBe(before);
    expect(sent).toEqual([]);
  });

  test('a site connected by the Connect prompt is still told, once to each document', async () => {
    const { ask, sent } = world();
    const { answer, prompts } = await ask(1);
    expect(answer).toEqual(RESULT);
    expect(prompts).toEqual(['swarm.connect']);
    expect(sent).toEqual([
      [1, 'connect', { origin: SITE }],
      [2, 'connect', { origin: SITE }],
    ]);
  });

  test("a cached check's upload status poll waits for the read back and answers, never 4100", async () => {
    await connected();
    const { ask, executed } = world();
    expect((await ask(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    const change = await refusedChange();
    const polling = ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
    await flush();
    expect(executed).toEqual(['swarm_getUploadStatus']);
    change.release();
    await change.changing;
    expect((await polling).answer).toEqual(RESULT);
    expect(executed).toEqual(['swarm_getUploadStatus', 'swarm_getUploadStatus']);
  });

  test("a poll whose grant can't be read back says the permissions are unavailable, nothing opened, until a read lands", async () => {
    await connected();
    const { ask, executed } = world();
    expect((await ask(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    const failReads = { on: false };
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      if (failReads.on && params.key !== undefined) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    try {
      const change = await refusedChange({ failReads });
      expect(await change.changing).toMatchObject({ code: 'storage' });
      // The read back failed: the key is left unread, no grant.
      expect(permissions.getPermission(SITE)).toBeNull();
      expect(permissions.knownPermission(SITE)).toEqual({ known: false });
      const { answer } = await ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
      expect(answer.error).toMatchObject({ code: 4900, data: { reason: 'grants_unavailable' } });
      expect(executed).toEqual(['swarm_getUploadStatus']);
      // A Connect asks nothing and grants nothing either.
      const connecting = await ask(2);
      expect(connecting.answer.error).toMatchObject({ code: 4900, data: { reason: 'grants_unavailable' } });
      expect(connecting.prompts).toEqual([]);
      // Once the core answers again, the next poll reads the grant back.
      failReads.on = false;
      expect((await ask(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    } finally {
      grants.grants = read;
    }
  });

  // Codex's fourth look at #1634: a `busy` the core returns at an admission
  // gate, before any journal replay or change, can't have moved the grant:
  // nothing is read back, and the grant is never hidden. A typed SITE_WAITS
  // ("Ask each time" while a feed identity change waits for its signature),
  // and the grant writes' `busy` with `manifest_journal` or `feed_identity`.
  const SITE_WAITS = "Another change of this site's Swarm feed access waits for a signature; try again";
  test.each([
    ['a typed SITE_WAITS', () => ({ error_typed: writeTyped({ name: 'Error', message: SITE_WAITS, code: 'busy' }) })],
    [
      'busy with manifest_journal',
      () => {
        throw Object.assign(new Error("This site's last Swarm permission change waits to be written; try again"), {
          code: 'busy',
          data: { store: 'swarm', reason: 'manifest_journal' },
        });
      },
    ],
    [
      'busy with feed_identity',
      () => {
        throw Object.assign(new Error(SITE_WAITS), { code: 'busy', data: { store: 'swarm', reason: 'feed_identity' } });
      },
    ],
  ])('"Ask each time" refused at admission (%s): nothing read back, and a page request meanwhile sees the grant throughout', async (_what, refusal) => {
    await connected();
    const { ask } = world();
    expect((await ask(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    let reads = null;
    let answer;
    const answered = new Promise((resolve) => (answer = resolve));
    const seen = [];
    mockCore.client = {
      async request() {
        await answered;
        // Any read back would be held here, and the grant hidden meanwhile.
        reads = grants.holdKeyReads();
        return refusal();
      },
    };
    const refusing = mockHandlers
      .get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
      .then(
        () => null,
        (err) => err
      );
    // A page's poll while the refusal is out: its gate reads the grant.
    const polling = ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
    await flush();
    seen.push(permissions.getPermission(SITE) !== null);
    answer();
    const failed = await refusing;
    seen.push(permissions.getPermission(SITE) !== null, permissions.knownPermission(SITE).known);
    expect(reads.count).toBe(0);
    reads.release();
    expect(failed).toMatchObject({ code: 'busy', message: "Swarm couldn't apply this change yet. Check the site's permissions and try again." });
    expect(failed).not.toHaveProperty('connection');
    expect((await polling).answer).toEqual(RESULT);
    expect(seen).toEqual([true, true, true]);
  });

  test('a typed CHANGED_WAITS, which can follow a journal replay, is still read back', async () => {
    await connected();
    const keys = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      keys.push(params.key);
      return read(params);
    };
    mockCore.client = {
      async request() {
        return {
          error_typed: writeTyped({ name: 'Error', message: "This site's Swarm access changed while the change waited; try again", code: 'busy' }),
        };
      },
    };
    try {
      const failed = await mockHandlers
        .get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
        .catch((err) => err);
      expect(failed).toMatchObject({ code: 'busy', data: { refusal: 'waits' } });
      expect(keys).toEqual([SITE]);
    } finally {
      grants.grants = read;
    }
  });

  test('a site the core answers has no grant is still refused 4100, with no read while the mirror knows', async () => {
    const { ask } = world();
    const reads = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      reads.push(params.key);
      return read(params);
    };
    try {
      const { answer } = await ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
      expect(answer.error).toMatchObject({ code: 4100, message: 'Origin not authorized. Call swarm_requestAccess first.' });
      expect(reads).toEqual([]);
    } finally {
      grants.grants = read;
    }
  });
});

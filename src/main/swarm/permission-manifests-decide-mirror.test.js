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

// cored 0.48.0 (freedom-core #701): a manifest op the core answers
// `storage`, with or without `data.store`, may still have changed the
// site's grant (a Disconnect already waiting can revoke access before it
// answers). Main reads the grant back into its mirror before the error goes
// on, sends nothing again, and says a refusal that wrote nothing in its own
// words.
describe("a manifest op answered storage: the site's grant read back first, nothing sent again", () => {
  beforeAll(() => {
    permissions.registerSwarmPermissionsIpc();
    require('./permission-manifests').registerPermissionManifestIpc();
  });

  /** The core's `swarm.manifest`: `disconnect` revokes the grant, then fails as `fail` says; every op counted. */
  function failingCore(fail) {
    const ops = [];
    return {
      ops,
      async request(method, params) {
        if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
        ops.push(params.op);
        const key = readPlain(params.origin);
        if (params.op === 'disconnect') await grants.revoke({ store: 'swarm', key, what: 'grant' }, 'chrome');
        return fail();
      },
    };
  }

  test.each([
    [
      'the protocol error naming a store it can\'t read',
      () => {
        throw Object.assign(new Error('The Swarm feed store could not be read'), { code: 'storage', data: { store: 'swarm_feeds' } });
      },
      require('../core/grants').STORE_UNREAD,
    ],
    [
      "a manifest step's own error, with no store named",
      () => ({ error_typed: writeTyped({ name: 'Error', message: "The Swarm permissions can't be read yet; try again", code: 'storage' }) }),
      "The Swarm permissions can't be read yet; try again",
    ],
  ])('%s', async (_what, fail, words) => {
    await grants.grant({ store: 'swarm', change: { op: 'connect', key: SITE } }, null);
    await permissions.readBack(SITE);
    expect(permissions.getPermission(SITE)).not.toBeNull();
    const core = failingCore(fail);
    mockCore.client = core;
    const reads = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      reads.push(params.key);
      return read(params);
    };
    try {
      const failed = await mockHandlers.get(IPC.SWARM_MANIFEST_DISCONNECT)({}, SITE).catch((err) => err);
      expect(failed).toMatchObject({ code: 'storage', message: words });
      // Read back before it answered: the mirror holds the core's revoke.
      expect(reads).toContain(SITE);
      expect(permissions.getPermission(SITE)).toBeNull();
      expect(core.ops).toEqual(['disconnect']);
    } finally {
      grants.grants = read;
    }
  });

  test('another error reads nothing back', async () => {
    await grants.grant({ store: 'swarm', change: { op: 'connect', key: SITE } }, null);
    await permissions.readBack(SITE);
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
      await expect(mockHandlers.get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })).rejects.toMatchObject({
        code: 'busy',
        message: 'Too many requests in flight',
      });
      expect(reads).toEqual([]);
    } finally {
      grants.grants = read;
    }
  });
});

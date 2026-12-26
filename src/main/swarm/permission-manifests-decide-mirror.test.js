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
const { createSwarmDispatchers, registerSwarmPageEvents } = require('../page/page-swarm');
const permissions = require('./swarm-permissions');
const { withOriginLock } = require('./origin-mutation-lock');
const IPC = require('../../shared/ipc-channels');

for (const method of ['log', 'warn', 'error']) jest.spyOn(console, method).mockImplementation(() => {});

const SITE = 'https://app.example';
const TOKEN = 'consent-1';
// A rule's recorded signer (freedom-cored 0.49.0): an owner, lowercase.
const OWNER_A = `0x${'a1'.repeat(20)}`;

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
  const life = lifecycle();
  const context = {
    id: 1,
    requester,
    provider: 'swarm',
    method: 'swarm_requestAccess',
    params: {},
    whenAnswered: life.whenAnswered,
    inGrantOrder: life.inGrantOrder,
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
  life.answered(answer);
  return { prompts, answer };
}

/**
 * page-requests.js's lifecycle for one fake request: `whenAnswered` opens
 * once `answered(out)` is called, with `{ delivered, ok }`; `inGrantOrder`
 * runs each job after the last, in one queue for the whole file, as main's
 * per-key event queue does.
 */
let grantQueue = Promise.resolve();
function lifecycle() {
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  return {
    whenAnswered: () => gate,
    inGrantOrder: (_key, job) => {
      grantQueue = grantQueue.then(job).catch(() => undefined);
      return grantQueue;
    },
    answered: (out, delivered = true) => open({ delivered, ok: Boolean(delivered && out && !out.error) }),
    drained: () => grantQueue,
  };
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
      const life = lifecycle();
      const context = {
        id: requester.navigation,
        requester,
        provider: 'swarm',
        method: 'swarm_requestAccess',
        params: {},
        whenAnswered: life.whenAnswered,
        inGrantOrder: life.inGrantOrder,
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
      const answer = dispatchers['swarm:swarm_requestAccess'](context);
      answer.then((out) => life.answered(out), () => life.answered(null));
      return { prompts, answer };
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
    // The feed store's settlement before the manifest save, failing after
    // the revoke, as the release words it (Codex's fourth look at #1634).
    [
      "the feed store's settlement that failed",
      typed(undefined, "the feed store's write failed: The Swarm feed store could not be written"),
      undefined,
    ],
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

// A page's requests while the chrome changes the site, on main's real lock,
// mirror, grant writes and handlers, with two live documents (Codex's third
// and fourth looks at #1634).
// - A change the store refused on its own checks (a label of 27 times 界,
//   81 UTF-8 bytes) reads nothing back; one the store failed reads the grant
//   back under the site's lock, the record as it was meanwhile. Either way,
//   a Connect of a site already connected asks nothing, writes no grant and
//   tells no page `connect`, whether its document's check is fresh or
//   cached, and a cached check's poll answers.
// - A `busy` refused at the store's admission gate (SITE_WAITS) reads
//   nothing back; CHANGED_WAITS, which can follow a replay, does.
// - A read back that fails leaves the key unread, failing closed: for a site
//   the core last confirmed connected, a poll asks the core under the lock
//   and answers 4900 while it can't be asked; a site never confirmed
//   connected answers 4100.
// - A redeploy whose check drops the connection in one tab while the other
//   tab connects tells each document `connect` once; a Publish switch while
//   a messaging or storage read waits for its name never prompts for, or
//   grants again, a tier the site holds.
describe("a page's requests while the chrome changes the site", () => {
  const RESULT = { result: { connected: true, origin: SITE } };
  const JOURNAL_WAITS = "This site's last Swarm permission change waits to be written; try again";
  const LABEL_TOO_LONG = 'Publisher identity label must be 80 bytes or less';
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const until = async (ready) => {
    for (let i = 0; i < 200 && !ready(); i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ready()).toBe(true);
  };

  beforeAll(() => {
    permissions.registerSwarmPermissionsIpc();
    require('./feed-store').registerFeedStoreIpc();
    require('./permission-manifests').registerPermissionManifestIpc();
  });

  /**
   * One dispatcher for the site's documents, on main's real lock, mirror
   * and grant writes, the core's method answered `RESULT`. Its manifest
   * check is a stand-in that takes the site's lock and needs no sheet, or,
   * with `realManifest`, main's own check and decide on `mockCore`, each
   * document at its own path. `ask(navigation, method, params, options)`
   * is that document's request: its answer and each prompt it shows
   * (approved at once, or, with `manual`, left in `prompts` to decide);
   * `options.nameHolds` stands in for the name's check. Two documents are
   * live; every event sent is in `sent`.
   */
  function world({ realManifest = false } = {}) {
    const executed = [];
    const sent = [];
    const checks = [];
    const dispatchers = createSwarmDispatchers({
      identityWalletEnabled: () => true,
      ...(realManifest
        ? {}
        : {
            checkManifest: ({ key }) =>
              withOriginLock(key, async () => {
                checks.push(key);
                return { kind: 'ready' };
              }),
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
        url: realManifest ? `${SITE}/${['', 'one', 'two'][navigation]}` : `${SITE}/`,
        key: SITE,
        transportKey: SITE,
        topKey: SITE,
      });
    const ask = (navigation, method = 'swarm_requestAccess', params = {}, options = {}) => {
      const prompts = [];
      const life = lifecycle();
      const requester = documentOf(navigation);
      const context = {
        id: navigation,
        requester,
        provider: 'swarm',
        method,
        params,
        whenAnswered: life.whenAnswered,
        inGrantOrder: life.inGrantOrder,
        isCurrent: () => true,
        nameHolds: options.nameHolds ?? (async () => true),
        keylessOnceUnheld: () => {},
        holdsKey: () => true,
        prompt: (spec) => {
          if (!options.manual) {
            prompts.push(spec.kind);
            return Promise.resolve({ approve: true, choices: options.choices ?? {} });
          }
          return new Promise((decide) => prompts.push({ kind: spec.kind, decide }));
        },
        pageContext: () => ({ origin: SITE, top_origin: SITE, frame: 1, navigation, agent: false }),
        signal: new AbortController().signal,
        afterAnswer: () => {},
        liveDocuments: () => [documentOf(1), documentOf(2)],
        sendEvent: async (target, event, data) => {
          sent.push([target.navigation, event, data]);
          return { ok: true };
        },
        onDocumentEnded: () => () => {},
        copied: () => {},
      };
      const answer = (async () => {
        const out = await dispatchers[`swarm:${method}`](context);
        life.answered(out);
        // The answer's waiters run first (a claimed `connect` queues its
        // delivery once its answer is in), then the queue is read.
        await Promise.resolve();
        await life.drained();
        return out;
      })();
      return { answer, prompts };
    };
    const run = async (...args) => {
      const { answer, prompts } = ask(...args);
      return { answer: await answer, prompts };
    };
    return { ask, run, executed, sent, checks };
  }

  async function connected() {
    await grants.grant({ store: 'swarm', change: { op: 'connect', key: SITE } }, null);
    expect(await permissions.readBack(SITE)).toBe(true);
  }

  // A page of the site, as a grant write's PageContext.
  const pageOf = () => ({ origin: SITE, top_origin: SITE, frame: 1, navigation: 1, agent: false });

  /**
   * The chrome's identity change, refused while the test holds it, under the
   * site's lock throughout: `store`, a failure of the store's (a journal
   * not yet written), whose read back is held until `release()`; or
   * `argument`, the label refused on the store's own checks, its answer held
   * until `release()`. The grant reads as it was meanwhile. `failReads`, for
   * a store refusal, makes its read back, and every key read after it, fail.
   */
  async function refusedChange(kind, { failReads = null } = {}) {
    let reads = null;
    let answer = null;
    const answered = new Promise((resolve) => (answer = resolve));
    let asked = false;
    mockCore.client = {
      async request(_method, params) {
        if (params.op === 'get-origin-identities') {
          return { result_typed: writeTyped({ activeIdentityId: 'a', identities: [{ id: 'a', mode: 'app-scoped' }] }) };
        }
        asked = true;
        if (kind === 'argument') {
          await answered;
          return { error_typed: writeTyped({ name: 'Error', message: LABEL_TOO_LONG }) };
        }
        if (failReads) failReads.on = true;
        else reads = grants.holdKeyReads();
        return { error_typed: writeTyped({ name: 'Error', message: JOURNAL_WAITS, code: 'storage' }) };
      },
    };
    const changing = mockHandlers
      .get(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY)({}, SITE, { label: '界'.repeat(27), activate: false })
      .catch((err) => err);
    if (kind === 'argument') await until(() => asked);
    else if (!failReads) await until(() => reads !== null && reads.count > 0);
    // The grant as it was while the change is out.
    if (!failReads) expect(permissions.getPermission(SITE)).not.toBeNull();
    return {
      changing,
      release: () => (kind === 'argument' ? answer() : reads.release()),
      held: () => reads?.count ?? 0,
    };
  }

  /** The grant writes a page or main made: a connect would replace the site's rules. */
  const grantWrites = () => grants.calls.filter((call) => call.method === 'approval.grant');

  test.each(['store', 'argument'])(
    "a fresh document's Connect while the chrome's identity change is refused (%s): no prompt, no new grant, no connect event",
    async (kind) => {
      await connected();
      const { ask, executed, sent } = world();
      const before = grantWrites().length;
      const change = await refusedChange(kind);
      const asking = ask(2);
      await flush();
      // The check waits behind the refused change, in the site's lock.
      expect(executed).toEqual([]);
      change.release();
      expect(await change.changing).toMatchObject({ message: kind === 'argument' ? LABEL_TOO_LONG : expect.any(String) });
      expect(await asking.answer).toEqual(RESULT);
      expect(asking.prompts).toEqual([]);
      expect(grantWrites().length).toBe(before);
      expect(sent).toEqual([]);
      expect(permissions.getPermission(SITE)).not.toBeNull();
    }
  );

  test.each(['store', 'argument'])(
    "a cached check's Connect while the chrome's identity change is refused (%s): no prompt, no new grant, no connect event",
    async (kind) => {
      await connected();
      const { ask, run, sent, checks } = world();
      // The document connected already: its eager check is cached.
      expect((await run(1)).answer).toEqual(RESULT);
      const before = grantWrites().length;
      const change = await refusedChange(kind);
      const asking = ask(1);
      await flush();
      change.release();
      await change.changing;
      expect(await asking.answer).toEqual(RESULT);
      expect(checks).toEqual([SITE]);
      expect(asking.prompts).toEqual([]);
      expect(grantWrites().length).toBe(before);
      expect(sent).toEqual([]);
    }
  );

  test.each(['store', 'argument'])(
    "a cached check's upload status poll while the chrome's identity change is refused (%s): it answers, never 4100",
    async (kind) => {
      await connected();
      const { ask, run, executed } = world();
      expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
      const change = await refusedChange(kind);
      const polling = ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
      await flush();
      change.release();
      await change.changing;
      expect(await polling.answer).toEqual(RESULT);
      expect(executed).toEqual(['swarm_getUploadStatus', 'swarm_getUploadStatus']);
    }
  );

  test('a site connected by the Connect prompt is still told, once to each document', async () => {
    const { run, sent } = world();
    const { answer, prompts } = await run(1);
    expect(answer).toEqual(RESULT);
    expect(prompts).toEqual(['swarm.connect']);
    expect(sent).toEqual([
      [1, 'connect', { origin: SITE }],
      [2, 'connect', { origin: SITE }],
    ]);
  });

  // The events follow-up to #1634: a key left unread after a read back
  // that failed was last confirmed connected, so a page's request asks the
  // core under the site's lock: unavailable (4900) while it can't answer,
  // nothing opened, and answered again once it can.
  test('a read back that fails leaves the key unread: a poll says the permissions are unavailable until the core answers again', async () => {
    await connected();
    const { run, executed } = world();
    expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    const failReads = { on: false };
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      if (failReads.on && params.key !== undefined) throw Object.assign(new Error('the store is unreadable'), { code: 'storage' });
      return read(params);
    };
    try {
      const change = await refusedChange('store', { failReads });
      expect(await change.changing).toMatchObject({ code: 'storage' });
      // Failing closed: no grant in the mirror, and nothing opened for it.
      expect(permissions.getPermission(SITE)).toBeNull();
      expect(permissions.wasConnected(SITE)).toBe(true);
      const { answer } = await run(1, 'swarm_getUploadStatus', { tagUid: 1 });
      expect(answer.error).toMatchObject({ code: 4900, data: { reason: 'grants_unavailable' } });
      expect(executed).toEqual(['swarm_getUploadStatus']);
      // A Connect asks nothing and grants nothing either.
      const connecting = await run(2);
      expect(connecting.answer.error).toMatchObject({ code: 4900, data: { reason: 'grants_unavailable' } });
      expect(connecting.prompts).toEqual([]);
      // Once the core answers again, the next poll reads the grant back itself.
      failReads.on = false;
      expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
      expect(permissions.getPermission(SITE)).not.toBeNull();
    } finally {
      grants.grants = read;
    }
  });

  test('a site the core holds no grant for is refused 4100, with no read', async () => {
    const { run } = world();
    const reads = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      reads.push(params.key);
      return read(params);
    };
    try {
      const { answer } = await run(1, 'swarm_getUploadStatus', { tagUid: 1 });
      expect(answer.error).toMatchObject({ code: 4100, message: 'Origin not authorized. Call swarm_requestAccess first.' });
      expect(reads).toEqual([]);
    } finally {
      grants.grants = read;
    }
  });

  // Codex's fourth look at #1634: a typed SITE_WAITS ("Ask each time"
  // while a feed identity change waits for its signature), which the core
  // returns at its admission gate before any journal replay or change, reads
  // nothing back; a page's request meanwhile sees the grant throughout.
  test('"Ask each time" refused with a typed SITE_WAITS: nothing read back, and a page request meanwhile sees the grant throughout', async () => {
    await connected();
    const { ask, run } = world();
    expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    let reads = null;
    let answer;
    const answered = new Promise((resolve) => (answer = resolve));
    const seen = [];
    mockCore.client = {
      async request() {
        await answered;
        // Any read back would be held here.
        reads = grants.holdKeyReads();
        return {
          error_typed: writeTyped({
            name: 'Error',
            message: "Another change of this site's Swarm feed access waits for a signature; try again",
            code: 'busy',
          }),
        };
      },
    };
    const refusing = mockHandlers
      .get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
      .then(
        () => null,
        (err) => err
      );
    const polling = ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
    await flush();
    seen.push(permissions.getPermission(SITE) !== null);
    answer();
    const failed = await refusing;
    seen.push(permissions.getPermission(SITE) !== null);
    expect(reads.count).toBe(0);
    reads.release();
    expect(failed).toMatchObject({ code: 'busy', message: "Swarm couldn't apply this change yet. Check the site's permissions and try again." });
    expect(failed).not.toHaveProperty('connection');
    expect(await polling.answer).toEqual(RESULT);
    expect(seen).toEqual([true, true]);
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

  // Codex's fourth look at #1634 (A): tab 1 is connected through a manifest
  // and its eager check is cached. The site redeploys: tab 2's check drops
  // the old connection's last owner and asks a sheet for the new manifest,
  // its change event in the same read; the sheet stays open. Tab 1 asks
  // again: its cached check, a Connect prompt, one grant, `connect` to both.
  // Tab 2 then picks "Connect, but ask each time", which the core allows
  // without connecting anything. One grant: one `connect` per document.
  test('a redeploy whose sheet waits while the other tab connects: one connect per live document for one grant', async () => {
    await connected();
    const decides = [];
    mockCore.client = {
      async request(method, params) {
        if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
        const answer = (value) => ({ result_typed: writeTyped(value) });
        if (params.op === 'release') return answer(null);
        const key = readPlain(params.key);
        if (params.op === 'check') {
          const doc = new URL(readPlain(params.url)).pathname.slice(1);
          if (doc === 'one') return answer({ kind: 'ready' });
          await grants.revoke({ store: 'swarm', key, what: 'grant' }, null);
          events.changed('swarm', key);
          return answer({ kind: 'consent', token: 'two', model: { origin: key, name: 'Notes', changed: ['messaging'] } });
        }
        const outcome = readPlain(params.outcome);
        decides.push(outcome);
        // Ask each time connects only a site still disconnected.
        if (!JSON.parse(grants.file('swarm'))[key]) {
          await grants.grant({ store: 'swarm', change: { op: 'connect', key } }, null);
          events.changed('swarm', key);
        }
        return answer({ allowed: true, mode: outcome });
      },
    };
    const { ask, run, sent } = world({ realManifest: true });
    expect((await run(1)).answer).toEqual(RESULT);
    expect(sent).toEqual([]);
    const two = ask(2, 'swarm_requestAccess', {}, { manual: true });
    await until(() => two.prompts.length === 1);
    expect(two.prompts[0].kind).toBe('swarm.manifest');
    expect(permissions.getPermission(SITE)).toBeNull();
    const one = await run(1);
    expect(one.prompts).toEqual(['swarm.connect']);
    expect(one.answer).toEqual(RESULT);
    two.prompts[0].decide({ approve: true, choices: { outcome: 'individual' } });
    expect(await two.answer).toEqual(RESULT);
    expect(decides).toEqual(['individual']);
    expect(grantWrites().filter((call) => call.caller === 'page')).toHaveLength(1);
    expect(sent).toEqual([
      [1, 'connect', { origin: SITE }],
      [2, 'connect', { origin: SITE }],
    ]);
  });

  // Codex's fourth look at #1634 (A): the site holds the messaging or the
  // storage grant, and Publish auto-approval. A messaging identity or
  // storage owner read waits on its name's check; the chrome turns Publish
  // off meanwhile, its revoke held. The read shows no prompt and grants its
  // tier no second time.
  test.each([
    ['swarm_getMessagingIdentity', 'messaging'],
    ['swarm_getStorageOwner', 'storage'],
  ])('a Publish switch while %s waits on its name: no prompt, no second %s grant', async (method, tier) => {
    await connected();
    await grants.grant({ store: 'swarm', change: { op: 'flag', flag: 'publish', key: SITE } }, null);
    if (tier === 'messaging') await grants.grant({ store: 'swarm', change: { op: 'messaging', key: SITE } }, null);
    else grants.entries.swarm[SITE].storage = { grantedAt: 1 };
    expect(await permissions.readBack(SITE)).toBe(true);
    expect(permissions.getPermission(SITE).autoApprove.publish).toBe(true);
    const before = grantWrites().length;
    // The switch's revoke, held once it reaches the core.
    let revoking = false;
    let letRevoke;
    const revokeHeld = new Promise((resolve) => (letRevoke = resolve));
    const revoke = grants.revoke.bind(grants);
    grants.revoke = async (params, caller) => {
      if (params.what?.flag === 'publish') {
        revoking = true;
        await revokeHeld;
      }
      return revoke(params, caller);
    };
    // The third check of the name, held.
    let names = 0;
    let letName;
    const nameHeld = new Promise((resolve) => (letName = resolve));
    const nameHolds = async () => {
      names += 1;
      if (names === 3) await nameHeld;
      return true;
    };
    try {
      const { run } = world();
      const reading = run(1, method, {}, { nameHolds });
      await until(() => names >= 3);
      const switching = mockHandlers.get(IPC.SWARM_SET_AUTO_APPROVE)({}, SITE, 'publish', false);
      await flush();
      letName();
      await flush();
      letRevoke();
      await switching;
      const { answer, prompts } = await reading;
      expect(answer).toEqual(RESULT);
      expect(prompts).toEqual([]);
      expect(grantWrites().length).toBe(before);
      expect(revoking).toBe(true);
      expect(permissions.getPermission(SITE).autoApprove.publish).toBe(false);
    } finally {
      grants.revoke = revoke;
    }
  });

  // The events follow-up to #1634: a page's grant-dependent request, and a
  // Connect, while the site's record is missing from the mirror for a
  // moment but the core still holds it: a Publish switch's revoke held, or
  // an `approval.changed` whose read is held. The request waits for the
  // core's answer under the site's lock: the poll answers, the Connect asks
  // nothing, writes nothing and tells nothing.
  test.each(['a Publish switch whose revoke is held', "an approval.changed whose read is held"])(
    'while %s: a cached poll answers, and a Connect asks, writes and tells nothing',
    async (what) => {
      await connected();
      await grants.grant({ store: 'swarm', change: { op: 'flag', flag: 'publish', key: SITE } }, null);
      expect(await permissions.readBack(SITE)).toBe(true);
      const { ask, run, executed, sent } = world();
      expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
      expect((await run(1)).answer).toEqual(RESULT);
      const before = grantWrites().length;
      let release;
      const revoke = grants.revoke.bind(grants);
      if (what.startsWith('a Publish')) {
        let letRevoke;
        const held = new Promise((resolve) => (letRevoke = resolve));
        grants.revoke = async (params, caller) => {
          if (params.what?.flag === 'publish') await held;
          return revoke(params, caller);
        };
        const switching = mockHandlers.get(IPC.SWARM_SET_AUTO_APPROVE)({}, SITE, 'publish', false);
        release = async () => {
          letRevoke();
          await switching;
        };
      } else {
        const reads = grants.holdKeyReads();
        events.changed('swarm', SITE);
        release = async () => reads.release();
      }
      try {
        await flush();
        // The record is missing from the mirror, but the core still holds it.
        expect(permissions.getPermission(SITE)).toBeNull();
        expect(permissions.wasConnected(SITE)).toBe(true);
        const polling = ask(1, 'swarm_getUploadStatus', { tagUid: 1 });
        const connecting = ask(1);
        await flush();
        expect(executed).toEqual(['swarm_getUploadStatus', 'swarm_requestAccess']);
        await release();
        expect(await polling.answer).toEqual(RESULT);
        expect(await connecting.answer).toEqual(RESULT);
        expect(polling.prompts).toEqual([]);
        expect(connecting.prompts).toEqual([]);
        expect(grantWrites().length).toBe(before);
        expect(sent).toEqual([]);
      } finally {
        grants.revoke = revoke;
      }
    }
  );

  /** Swarm `disconnect` as main dispatches it to the site's two live documents (page-swarm.js `registerSwarmPageEvents`). */
  function pageEvents() {
    const told = [];
    const documentOf = (navigation) => ({ navigation, key: SITE });
    const stop = registerSwarmPageEvents({
      inGrantOrder: lifecycle().inGrantOrder,
      liveDocuments: () => [documentOf(1), documentOf(2), { navigation: 3, key: 'https://other.example' }],
      sendEvent: async (doc, provider, event, data) => {
        told.push([doc.navigation, provider, event, data]);
        return { ok: true };
      },
    });
    return { told, stop };
  }
  const DISCONNECTED = [
    [1, 'swarm', 'disconnect', { origin: SITE }],
    [2, 'swarm', 'disconnect', { origin: SITE }],
  ];

  // The events follow-up to #1634: `disconnect` once per connection the core
  // confirms gone, whichever route removed it, through main's own handlers.
  test.each([
    ['the banner\'s manifest Disconnect', 'manifest'],
    ["a direct revoke, the core's change event after it", 'direct'],
    ["a check's prune", 'prune'],
  ])('%s: one disconnect to each live document of the site', async (_what, route) => {
    await connected();
    const { told, stop } = pageEvents();
    try {
      mockCore.client = {
        async request(method, params) {
          if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
          const key = readPlain(params.origin ?? params.key);
          await grants.revoke({ store: 'swarm', key, what: 'grant' }, null);
          // The core's change event, queued after its answer.
          setImmediate(() => events.changed('swarm', key));
          return { result_typed: writeTyped(params.op === 'check' ? { kind: 'ready' } : { origin: key }) };
        },
      };
      if (route === 'manifest') await mockHandlers.get(IPC.SWARM_MANIFEST_DISCONNECT)({}, SITE);
      else if (route === 'prune') {
        await require('./permission-manifests').checkPageManifest({ key: SITE, url: `${SITE}/`, guest: { isDestroyed: () => false } });
      } else {
        await mockHandlers.get(IPC.SWARM_REVOKE_PERMISSION)({}, SITE);
        events.changed('swarm', SITE);
      }
      await flush();
      await flush();
      expect(permissions.getPermission(SITE)).toBeNull();
      expect(told).toEqual(DISCONNECTED);
    } finally {
      stop();
    }
  });

  test('a tier revoked alone, or the site read again, tells nothing', async () => {
    await connected();
    await grants.grant({ store: 'swarm', change: { op: 'messaging', key: SITE } }, null);
    expect(await permissions.readBack(SITE)).toBe(true);
    const { told, stop } = pageEvents();
    try {
      await mockHandlers.get(IPC.SWARM_REVOKE_MESSAGING)({}, SITE);
      const reads = grants.holdKeyReads();
      events.changed('swarm', SITE);
      await flush();
      expect(permissions.getPermission(SITE)).toBeNull();
      reads.release();
      await flush();
      expect(permissions.getPermission(SITE)).not.toBeNull();
      expect(told).toEqual([]);
    } finally {
      stop();
    }
  });

  // Codex's fifth look at #1634: SITE_WAITS where the release raises it. A
  // same-site identity activation holds the site's lock; "Ask each time"
  // queues behind it, and once the activation answers (its signature still
  // pending in the core) the core refuses it at its admission gate: nothing
  // read back.
  test('"Ask each time" queued behind a same-site identity activation, refused SITE_WAITS: nothing read back', async () => {
    await connected();
    const ops = [];
    let letActivation;
    const activationHeld = new Promise((resolve) => (letActivation = resolve));
    mockCore.client = {
      async request(method, params) {
        ops.push(params.op);
        if (params.op === 'get-origin-identities') {
          return {
            result_typed: writeTyped({
              activeIdentityId: 'a',
              identities: [
                { id: 'a', mode: 'app-scoped' },
                { id: 'b', mode: 'app-scoped' },
              ],
            }),
          };
        }
        if (params.op === 'activate-feed-identity') {
          await activationHeld;
          return { result_typed: writeTyped({ activeIdentityId: 'b', identities: [] }) };
        }
        return {
          error_typed: writeTyped({
            name: 'Error',
            message: "Another change of this site's Swarm feed access waits for a signature; try again",
            code: 'busy',
          }),
        };
      },
    };
    const activating = mockHandlers.get(IPC.SWARM_ACTIVATE_FEED_IDENTITY)({}, SITE, 'b');
    await until(() => ops.includes('activate-feed-identity'));
    const individual = mockHandlers
      .get(IPC.SWARM_MANIFEST_USE_INDIVIDUAL)({}, { origin: SITE, capability: 'publish' })
      .catch((err) => err);
    await flush();
    // Queued behind the activation, in the site's lock.
    expect(ops).not.toContain('use-individual');
    const keys = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      keys.push(params.key);
      return read(params);
    };
    try {
      letActivation();
      await activating;
      const failed = await individual;
      expect(ops.slice(-1)).toEqual(['use-individual']);
      expect(failed).toMatchObject({ code: 'busy', message: "Swarm couldn't apply this change yet. Check the site's permissions and try again." });
      expect(keys).toEqual([]);
      expect(permissions.getPermission(SITE)).not.toBeNull();
    } finally {
      grants.grants = read;
    }
  });

  // Codex's fifth look at #1634: CHANGED_WAITS where the release raises it,
  // the feed grant's ordering check after a possible replay: read back once.
  test("the feed grant refused CHANGED_WAITS, under the site's lock: its grant read back once, in main's words", async () => {
    await connected();
    mockCore.client = {
      async request() {
        return {
          error_typed: writeTyped({ name: 'Error', message: "This site's Swarm access changed while the change waited; try again", code: 'busy' }),
        };
      },
    };
    const keys = [];
    const read = grants.grants.bind(grants);
    grants.grants = async (params) => {
      keys.push(params.key);
      return read(params);
    };
    try {
      const { coreOps } = require('./feed-store');
      const failed = await withOriginLock(SITE, () => coreOps.grantFeedAccess(SITE)).catch((err) => err);
      expect(failed).toMatchObject({
        code: 'busy',
        message: "Swarm couldn't apply this change yet. Check the site's permissions and try again.",
        data: { refusal: 'waits' },
      });
      expect(keys).toEqual([SITE]);
    } finally {
      grants.grants = read;
    }
  });

  // Codex's review of #1636 (A2): the site allows an ACT publisher, holds
  // messaging, and both switches are on; the document's check is cached.
  // Turning Messaging off overlaps swarm_openAct, whose uncertain miss waits
  // for it under the lock; its name check after that is held while Publish
  // is turned off, which hides the record again. The ACT decision comes from
  // the core's current record, and a write under the lock skips a publisher
  // the core holds: no prompt, and no second `approval.grant { op: "act" }`.
  test('an ACT publisher allowed already, while two switches turn off around openAct: no prompt, no second ACT grant', async () => {
    const PUBLISHER = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
    const ACT = { reference: 'a1'.repeat(32), publisher: `0x${PUBLISHER}`, historyAddress: 'b2'.repeat(32) };
    await connected();
    await grants.grant({ store: 'swarm', change: { op: 'messaging', key: SITE } }, null);
    for (const flag of ['messaging', 'publish']) await grants.grant({ store: 'swarm', change: { op: 'flag', flag, key: SITE } }, null);
    grants.entries.swarm[SITE].act = { [PUBLISHER]: { grantedAt: 1 } };
    expect(await permissions.readBack(SITE)).toBe(true);
    const { ask, run } = world();
    expect((await run(1, 'swarm_getUploadStatus', { tagUid: 1 })).answer).toEqual(RESULT);
    const actGrants = () => grants.calls.filter((call) => call.method === 'approval.grant' && call.params.change?.op === 'act');
    const before = actGrants().length;
    // Each switch's revoke, held until let go.
    const held = new Map();
    const revoke = grants.revoke.bind(grants);
    grants.revoke = async (params, caller) => {
      const flag = params.what?.flag;
      if (flag === 'messaging' || flag === 'publish') {
        await new Promise((resolve) => held.set(flag, resolve));
      }
      return revoke(params, caller);
    };
    // The third check of the name (after the locked confirmation), held.
    let names = 0;
    let letName;
    const nameHeld = new Promise((resolve) => (letName = resolve));
    const nameHolds = async () => {
      names += 1;
      if (names === 3) await nameHeld;
      return true;
    };
    try {
      const messagingOff = mockHandlers.get(IPC.SWARM_SET_AUTO_APPROVE)({}, SITE, 'messaging', false);
      await until(() => held.has('messaging'));
      const opening = ask(1, 'swarm_openAct', ACT, { nameHolds, choices: { alwaysAllow: true } });
      await flush();
      held.get('messaging')();
      await messagingOff;
      await until(() => names >= 3);
      const publishOff = mockHandlers.get(IPC.SWARM_SET_AUTO_APPROVE)({}, SITE, 'publish', false);
      await until(() => held.has('publish'));
      expect(permissions.getPermission(SITE)).toBeNull();
      letName();
      await flush();
      held.get('publish')();
      await publishOff;
      const { answer, prompts } = { answer: await opening.answer, prompts: opening.prompts };
      expect(answer).toEqual(RESULT);
      expect(prompts).toEqual([]);
      expect(actGrants().length).toBe(before);
      expect(permissions.getPermission(SITE).act).toEqual({ [PUBLISHER]: { grantedAt: 1 } });
    } finally {
      grants.revoke = revoke;
    }
  });

  // Every tier write checks the core's record under the site's lock: one the
  // site holds already is not written again (its time reset, a widening
  // counted), whatever prompt led to it.
  test.each([
    ['The messaging grant', () => permissions.grantMessaging(SITE, { page: pageOf() }), (r) => r.messaging],
    ['The storage grant', () => permissions.grantStorage(SITE, { page: pageOf() }), (r) => r.storage?.grantedAt],
    // A feed rule the core reads as covering the active signer, for a write
    // that signs with it (freedom-cored 0.49.0).
    [
      'The feed rule',
      () => permissions.setAutoApprove(SITE, 'feeds', true, { page: pageOf(), signerActive: true }),
      (r) => r.autoApprove?.feeds,
    ],
    [
      'An ACT publisher',
      () => permissions.grantActPublisher(SITE, '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', { page: pageOf() }),
      (r) => r.act,
    ],
  ])('%s, written for a site that holds it already, under the lock: nothing written', async (_what, write, held) => {
    await connected();
    Object.assign(grants.entries.swarm[SITE], {
      messaging: { grantedAt: 1 },
      storage: { grantedAt: 1, batches: {} },
      act: { '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798': { grantedAt: 1 } },
    });
    grants.entries.swarm[SITE].autoApprove.feeds = true;
    Object.assign(grants.entries.swarm[SITE], { feedsSigner: OWNER_A, feedsSignerMatches: true });
    expect(await permissions.readBack(SITE)).toBe(true);
    const writes = grants.calls.length;
    expect(await withOriginLock(SITE, write)).toBe(true);
    expect(grants.calls.slice(writes).filter((call) => call.method === 'approval.grant')).toEqual([]);
    expect(held(permissions.getPermission(SITE))).toBeTruthy();
  });

  // A feed or signing rule covers only the signer it was turned on for
  // (freedom-cored 0.49.0, freedom-core #753): "Always allow" grants it
  // again, which binds it to the active signer, unless the core's reading
  // confirms it covers that signer and the write signs with the active
  // identity.
  test.each([
    ['for another owner', { feedsSigner: OWNER_A, feedsSignerMatches: false }, true],
    ['for no owner', { feedsSigner: null, feedsSignerMatches: false }, true],
    ['with no recorded owner', {}, true],
    ['whose match the core can\'t tell (the vault locked)', { feedsSigner: OWNER_A }, true],
    ['covering the active signer, for a write of another identity', { feedsSigner: OWNER_A, feedsSignerMatches: true }, false],
  ])('The feed rule on %s: granted again, under the lock', async (_what, fields, signerActive) => {
    await connected();
    grants.entries.swarm[SITE].autoApprove.feeds = true;
    Object.assign(grants.entries.swarm[SITE], fields);
    expect(await permissions.readBack(SITE)).toBe(true);
    const writes = grants.calls.length;
    expect(await withOriginLock(SITE, () => permissions.setAutoApprove(SITE, 'feeds', true, { page: pageOf(), signerActive }))).toBe(true);
    expect(grants.calls.slice(writes).filter((call) => call.method === 'approval.grant')).toEqual([
      expect.objectContaining({ caller: 'page', params: { store: 'swarm', change: { op: 'flag', flag: 'feeds' } } }),
    ]);
  });
});

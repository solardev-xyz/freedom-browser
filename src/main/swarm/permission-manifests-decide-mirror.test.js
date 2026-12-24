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
 * as the reference's decide does: three documents of one key, on main's real
 * check, lock and mirror, show that a Connect queued behind another
 * document's check sees the connection an Allow made, and keeps its rule
 * (freedom-core #704's review).
 */

jest.mock('electron', () => ({
  app: { getPath: () => require('os').tmpdir() },
  ipcMain: { handle: () => {}, removeHandler: () => {} },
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
  const SHEET = { origin: KEY, name: 'Notes', changed: ['publish'] };
  const ANSWER = { result: { connected: true, origin: KEY } };
  const flush = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  /**
   * The core's `swarm.manifest` for three documents of the key, told apart
   * by their URLs: L's check needs no sheet, M's shows a publish sheet, and
   * C's fetch is held until `finishC()`, then finds the same manifest. As
   * the core's decide does, one sent while an earlier check of the site is
   * still out waits for it, then commits in the same drive, before main
   * reads either answer: the connection and the publish rule, then
   * `approval.changed`. `log` is the order the core saw.
   */
  function threeDocumentCore() {
    const log = [];
    const decides = [];
    const afterC = [];
    let checking = false;
    let finish = null;
    const answer = (value) => ({ result_typed: writeTyped(value) });
    const allow = async (key) => {
      await grants.grant({ store: 'swarm', change: { op: 'connect', key } }, null);
      await grants.grant({ store: 'swarm', change: { op: 'flag', flag: 'publish', key } }, null);
      events.changed('swarm', key);
    };
    return {
      log,
      decides,
      finishC: () => finish(),
      async request(method, params) {
        if (method !== 'swarm.manifest') throw new Error(`no ${method} here`);
        if (params.op === 'release') return answer(null);
        if (params.op === 'check') {
          const doc = new URL(readPlain(params.url)).pathname.slice(1);
          log.push(`check ${doc}`);
          if (doc === 'l') return answer({ kind: 'ready' });
          if (doc === 'm') return answer({ kind: 'consent', token: 'm', model: SHEET });
          checking = true;
          await new Promise((resolve) => (finish = resolve));
          checking = false;
          log.push('answer c');
          for (const commit of afterC.splice(0)) await commit();
          return answer({ kind: 'consent', token: 'c', model: SHEET });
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

  test("a Connect queued behind another document's check, after an Allow there, sees the connection and keeps the rule", async () => {
    const core = threeDocumentCore();
    mockCore.client = core;
    const guest = { isDestroyed: () => false };
    // One dispatcher for every document, as main has: the real check, lock,
    // decide and grant mirror, on the scripted core.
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
    /** A requestAccess from `requester`'s document: its answer, and each prompt it shows, to decide. */
    const ask = (requester) => {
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
        prompt: (spec) => new Promise((decide) => prompts.push({ kind: spec.kind, decide })),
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
    const [l, m, c] = [documentOf('l', 1), documentOf('m', 2), documentOf('c', 3)];

    // L connected before, on the Connect prompt after a check that needed no sheet.
    const first = ask(l);
    await flush();
    first.prompts[0].decide({ approve: true, choices: {} });
    expect(await first.answer).toEqual(ANSWER);
    // Disconnected from the browser: L stays open, its eager check cached.
    await withOriginLock(KEY, () => permissions.revokePermission(KEY));
    expect(permissions.getPermission(KEY)).toBeNull();

    // L asks again: the cached check, then a Connect prompt, left open.
    const lAgain = ask(l);
    await flush();
    // M asks: a publish sheet, left open.
    const mAccess = ask(m);
    await flush();
    // C asks: its eager check holds the site's lock while its fetch is out.
    const cAccess = ask(c);
    await flush();
    expect(core.log).toEqual(['check l', 'check m', 'check c']);
    expect([lAgain.prompts.map((p) => p.kind), mAccess.prompts.map((p) => p.kind)]).toEqual([
      ['swarm.connect'],
      ['swarm.manifest'],
    ]);
    const before = grants.calls.length;

    // The mirror lags: every read of the key is held. M's Allow, then L's
    // Connect, while C's fetch is out; then C finds the same manifest.
    const reads = grants.holdKeyReads();
    mAccess.prompts[0].decide({ approve: true, choices: { outcome: 'allow' } });
    await flush();
    lAgain.prompts[0].decide({ approve: true, choices: {} });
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
      saved: JSON.parse(grants.file('swarm'))[KEY]?.autoApprove?.publish,
      mirror: permissions.getPermission(KEY)?.autoApprove?.publish,
    }).toEqual({
      // M's decide goes only once C's check has answered.
      order: ['check l', 'check m', 'check c', 'answer c', 'decide m'],
      decides: [{ token: 'm', outcome: 'allow', live: true }],
      // L's Connect finds the site connected and writes nothing.
      mainGrants: [],
      answers: [ANSWER, ANSWER],
      // The publish rule M's Allow set stands.
      saved: true,
      mirror: true,
    });
  });
});

/**
 * window.swarm's contract, at main's dispatcher, on the core's backend, the
 * only Swarm backend (freedom-core design 0015, SWM-7's Done-when: "the
 * provider suites pass against both backends as one contract suite,
 * deviations marked", and its 2026-11-28 amendment: "SWM-7's contract
 * suite sits at the dispatcher"; the SWM-6 to SWM-9 plan's point 9 and PR
 * 7.6). The JS reference is gone; its recording, the vectors, stays the
 * reference (test/helpers/swarm-contract-backends.js).
 *
 * - **The vectors' `methods` cases** (the pinned core's
 *   `vectors/swarm.json`, recorded from the JS reference through this same
 *   dispatcher): every case whose steps are page requests through main's
 *   dispatcher, each step's answer, the node requests it made (method,
 *   path, query, body, headers as the caller set them, status), the
 *   prompts it showed, the WebSockets opened, and the stores after (the
 *   feed store's text, the publish history's rows), against the
 *   reference's (test/helpers/swarm-contract-compare.js). The cases in the
 *   file's `deviations` map are asserted as the deviation each names;
 *   main's executor sends its own headers first, which aren't compared;
 *   the core's clock writes its times (store timestamps, a tar's mtimes, a
 *   feed update's time and so its signature, which the node checks), held
 *   to the run's window; and the core's vault always holds its main
 *   wallet, which the generator's listed none of.
 * - **Known core-vectors differences** (`KNOWN_CORE_VECTOR_DIFFERENCES`):
 *   a case whose recorded `core` answer main's own route test now reads
 *   otherwise is held to the reference; the test below fails once
 *   freedom-core's vectors change it, so the entry goes then.
 * - **Left out on the core** (`LEFT_OUT_ON_CORE`), each with why, the
 *   cases that call `executeSwarmMethod` with no page, and #1416's adds
 *   that read Gnosis (`readsChain`: the core's chain thread reads its own
 *   sources, which this suite doesn't script; fc-swarm-provider's
 *   `storage_vectors` plays them). A sign-in the core signs at its own
 *   clock is held to the reference's message but for `Issued At`, its
 *   signature recovered to the node wallet (`signInFixed`).
 * - **Main's own changes since the recording** (freedom-cored 0.49.0,
 *   freedom-core #753): each rule's signer is recorded in the grants as a
 *   user's grant through the core records it (swarm-contract-backends.js
 *   `withSigners`). A feed's update or entry prompt names the feed's
 *   publisher and picks no identity, held to the recorded prompt without
 *   the two (`withoutFixedPublisher`). Where main now asks in place of the
 *   rule (`MAIN_ASKS`: a rule that covers no signer, a rule turned off
 *   mid-write), the harness closes the prompt and the case is held to
 *   main's answer, the recorded requests or none, and the recorded stores.
 *
 * - **The reference's provider suites' behaviour the vectors lack**
 *   (test/helpers/swarm-contract-cases.js `contractCases`): feed writes to
 *   one feed at once and to two, every subscription frame delivered, the
 *   node's subscription limit, GSOC's per-origin topic budget and its cache,
 *   a feed read on a node that is down, and two blob reads at once past the
 *   read budget: each with the reference's answers, every request held to
 *   compareCase's per-request checks, and each step's requests to the
 *   reference's as the vectors record them.
 * - **SW-1 through the pipe** (`SW1`): the vectors' raw-SOC cases under the
 *   Bee wallet, a shared index and an index only this site holds, each held
 *   to its recorded answer, each reaching the backend as one `swarm.request`
 *   the core answered, so the answer is the core's own check's. A missing
 *   index and an Ethereum wallet identity give the site no signer, so main
 *   asks for them instead (`MAIN_ASKS`).
 *
 * Runs whenever it finds the binary and the vectors, as the other Swarm
 * suites do: FREEDOM_CORED_PATH names freedom-cored, or
 * FREEDOM_CORED_SWARM_TEST=1 asks for the one `npm run core:download`
 * fetched; the vectors are found as the other Swarm vector suites find
 * them (test/helpers/swarm-vectors.js), FREEDOM_CORE_SWARM_VECTORS naming
 * freedom-core's `vectors` directory, as CI does at the pinned commit.
 * Skipped without them, unless FREEDOM_CORED_SWARM_TEST=1 (CI), which
 * fails without either, or FREEDOM_CORE_SWARM_VECTORS names a directory
 * without the vectors.
 */

const {
  contractVectors,
  coredBinary,
  removeCoreTemplate,
  runCase,
  viaDispatcher,
} = require('../../../test/helpers/swarm-contract-backends');
const {
  KNOWN_CORE_VECTOR_DIFFERENCES,
  LEFT_OUT_ON_CORE,
  compareCase,
  readsChain,
  requestProblems,
  summary,
  timeFixer,
} = require('../../../test/helpers/swarm-contract-compare');
const { SW1, contractCases } = require('../../../test/helpers/swarm-contract-cases');

const binary = coredBinary();
const vectors = contractVectors();
const skipped = (!binary && 'no freedom-cored: set FREEDOM_CORED_PATH, or FREEDOM_CORED_SWARM_TEST=1') || (!vectors && 'no vectors');
const describeIf = skipped ? (name, fn) => describe.skip(`${name} (skipped: ${skipped})`, fn) : describe;

// A core per case, and 10 MiB uploads.
jest.setTimeout(120_000);

const env = vectors ? { keys: vectors.keys, trees: new Map(), binary } : null;
const cases = (vectors?.swarm.methods || []).filter(
  (kase) => kase.steps.some(viaDispatcher) && !Object.hasOwn(LEFT_OUT_ON_CORE, kase.id) && !readsChain(kase)
);
const outside = (vectors?.swarm.methods || []).filter((kase) => !kase.steps.some(viaDispatcher));
const chainCases = (vectors?.swarm.methods || []).filter(readsChain);
const seen = { played: 0, deviations: new Map(), chain: chainCases.length };

describeIf("window.swarm's contract on the core: vectors/swarm.json's methods", () => {
  afterAll(() => {
    removeCoreTemplate();
    process.stdout.write(`${summary(seen, outside)}\n`);
  });

  test('the cases outside the dispatcher are only executeSwarmMethod with no page', () => {
    expect(outside.every((kase) => kase.steps.every((step) => step.page === false))).toBe(true);
  });

  test("each known core-vectors difference is still the vectors' refusal", () => {
    for (const id of Object.keys(KNOWN_CORE_VECTOR_DIFFERENCES)) {
      const kase = vectors.swarm.methods.find((one) => one.id === id);
      expect(kase?.deviation).toBe('subscribe-proxy');
      expect(kase.core?.error?.data).toEqual({ reason: 'proxy-or-tor' });
    }
  });

  // #1416's add reads the batch on Gnosis (readsChain): only adds, each
  // through the dispatcher, are left out for it.
  test("the cases left out for reading Gnosis are swarm_addBatch's alone", () => {
    expect(chainCases.length).toBeGreaterThan(0);
    for (const kase of chainCases) expect({ id: kase.id, methods: kase.steps.map((step) => step.method) }).toEqual({ id: kase.id, methods: ['swarm_addBatch'] });
  });

  test('each case left out on the core is in the vectors', () => {
    const ids = new Set(vectors.swarm.methods.map((kase) => kase.id));
    expect(Object.keys(LEFT_OUT_ON_CORE).filter((id) => !ids.has(id))).toEqual([]);
  });

  test.each(cases.map((kase) => [kase.id, kase]))('%s', async (_id, kase) => {
    const record = await runCase(kase, env);
    const verdict = compareCase(kase, record);
    seen.played += 1;
    for (const id of verdict.deviations) seen.deviations.set(id, (seen.deviations.get(id) || 0) + 1);
    expect(verdict.problems).toEqual([]);
  });
});

describeIf("window.swarm's contract on the core: the reference's provider suites' behaviour beyond the vectors", () => {
  let extra;

  beforeAll(async () => {
    extra = await contractCases(vectors.swarm, vectors.keys);
  });

  afterAll(() => {
    removeCoreTemplate();
    process.stdout.write(`[swarm contract] core: ${extra?.length ?? 0} behaviour cases played\n`);
  });

  test.each([
    'contract/feed-writes-one-feed-at-once',
    'contract/feed-writes-two-feeds-at-once',
    'contract/subscribe-frames-delivered',
    'contract/subscribe-node-limit',
    'contract/gsoc-budget-cache-hit-and-other-site',
    'contract/read-feed-node-unreachable',
    'contract/read-data-two-at-once-past-the-budget',
    'contract/publish-data-streamed-node-redirect',
  ])('%s', async (id) => {
    const kase = extra.find((one) => one.id === id);
    const record = await runCase(kase, env);
    // compareCase's checks of every request (main's headers, framing, a
    // SOC's signature), then the case's own, its requests' wire forms
    // among them, and the WebSockets its base case opens.
    const problems = record.steps.flatMap((step, k) => requestProblems(k, step.requests));
    problems.push(...kase.check(record, { fixAt: timeFixer(kase, record) }));
    const sockets = kase.websockets || [];
    if (JSON.stringify(record.websockets) !== JSON.stringify(sockets)) {
      problems.push(`websockets: ${JSON.stringify(record.websockets)} against ${JSON.stringify(sockets)}`);
    }
    if (record.exits?.length) problems.push(`the core exited: ${JSON.stringify(record.exits)}`);
    expect(problems).toEqual([]);
  });

  test('every behaviour case is played', () => {
    expect(extra.map((kase) => kase.id).sort()).toEqual(
      [
        'contract/feed-writes-one-feed-at-once',
        'contract/feed-writes-two-feeds-at-once',
        'contract/subscribe-frames-delivered',
        'contract/subscribe-node-limit',
        'contract/gsoc-budget-cache-hit-and-other-site',
        'contract/read-feed-node-unreachable',
        'contract/read-data-two-at-once-past-the-budget',
        'contract/publish-data-streamed-node-redirect',
      ].sort()
    );
  });
});

describeIf("window.swarm's contract on the core: SW-1 through the pipe", () => {
  afterAll(() => removeCoreTemplate());

  test.each(Object.entries(SW1))('%s (%s)', async (id) => {
    const kase = vectors.swarm.methods.find((one) => one.id === id);
    const record = await runCase(kase, env);
    const verdict = compareCase(kase, record);
    const step = record.steps[0];
    // It reached the backend: the refusal is the backend's own.
    expect(step.events.filter((e) => e.service)).toEqual([{ service: 'swarm_writeSingleOwnerChunk' }]);
    // One swarm.request, which the core answered.
    expect(step.sent).toEqual([
      { method: 'swarm_writeSingleOwnerChunk', approval: 'auto', answer: 'error' in step ? 'error_typed' : 'result_typed' },
    ]);
    expect(verdict.problems).toEqual([]);
  });
});

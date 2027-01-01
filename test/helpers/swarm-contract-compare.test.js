/**
 * The contract harness's clock fixer (swarm-contract-compare.js
 * `timeFixer`): a refusal's wait the core's running clock shortened within
 * the run is taken as the reference's, in `data.retryAfterMs` and in the
 * text's "Retry in N s", and nothing else is. The vectors'
 * send-gsoc-topic-budget step 16, as a slow Windows runner answered it.
 */

const { sameAnswer, timeFixer } = require('./swarm-contract-compare');

const TEXT = (limit, seconds) =>
  `Too many new messaging topics: at most ${limit} new topics per 60 s per origin. Retry in ${seconds} s.`;
const refusal = (message, retryAfterMs) => ({
  error: {
    code: -32602,
    message,
    data: { reason: 'rate_limited', limit: 16, windowMs: 60000, retryAfterMs },
  },
});
const WANT = refusal(TEXT(16, 60), 60000);
// A run of 4.9 s: waits down to 60000 - (4900 + 1000) ms are within it.
const RUN = { window: { from: 1_000_000, to: 1_004_900 } };
const KASE = { clock: 1_700_000_000_000, steps: [] };

const holds = (got, record = RUN) => sameAnswer(timeFixer(KASE, record)(got, WANT), WANT);

describe("the contract harness's clock fixer, a refusal's wait", () => {
  test("the reference's own answer holds", () => {
    expect(holds(WANT)).toBe(true);
  });

  test("a wait shortened within the run, in its data and its text, is the reference's", () => {
    expect(holds(refusal(TEXT(16, 56), 55366))).toBe(true);
    // Down to the run's edge: 54100 ms, written as 55 s.
    expect(holds(refusal(TEXT(16, 55), 54100))).toBe(true);
  });

  test("a text whose wait isn't the data's, rounded up, still differs", () => {
    expect(holds(refusal(TEXT(16, 57), 55366))).toBe(false);
    expect(holds(refusal(TEXT(16, 55), 55366))).toBe(false);
  });

  test("a text whose wait is past the reference's still differs", () => {
    expect(holds(refusal(TEXT(16, 61), 60000))).toBe(false);
  });

  test('a wait shortened past the run still differs, in the text and the data', () => {
    // 54099 ms, written as 55 s: more than the run's 5.9 s gone.
    const late = refusal(TEXT(16, 55), 54099);
    expect(holds(late)).toBe(false);
    // Neither is taken as the reference's: the text stays the core's too.
    expect(timeFixer(KASE, RUN)(late, WANT)).toEqual(late);
    // The same answer from a run of 0.5 s.
    const short = { window: { from: 1_000_000, to: 1_000_500 } };
    const slow = refusal(TEXT(16, 56), 55366);
    expect(holds(slow, short)).toBe(false);
    expect(timeFixer(KASE, short)(slow, WANT)).toEqual(slow);
    expect(holds(refusal(TEXT(16, 59), 58600), short)).toBe(true);
  });

  test('a text that differs elsewhere too still differs', () => {
    expect(holds(refusal(TEXT(17, 56), 55366))).toBe(false);
    expect(holds(refusal(`${TEXT(16, 56)}!`, 55366))).toBe(false);
    expect(holds(refusal(TEXT(16, 56).replace('Retry in', 'Retry after'), 55366))).toBe(false);
  });

  test('a text without a retryAfterMs beside it is never fixed', () => {
    const plain = (message) => ({
      error: { code: -32602, message, data: { reason: 'rate_limited' } },
    });
    const want = plain(TEXT(16, 60));
    const fixed = timeFixer(KASE, RUN)(plain(TEXT(16, 56)), want);
    expect(sameAnswer(fixed, want)).toBe(false);
  });
});

// Codex's A3 on the 0.49.0 pin: a fixed feed's prompt (an update or entry,
// told from the step's method) is held to the publisher the case's feed
// store records, a missing `publisher` and a wrong one each fail, an
// identity picked on it fails, and the swarm.requests main sent are held
// to their methods and approvals, a MAIN_ASKS case's closed prompt among
// them. Synthetic records against a one-step case, each control changing
// one thing from a record that holds.
// The comparison models a case's identities from keys.json
// (swarm-identity-model.js): these run where the vectors are found, as the
// other Swarm vector suites do. Jest runs a skipped block's callback too, so
// without them the block is one that reads nothing.
const { swarmVectors } = require('./swarm-vectors');
function describeWithVectors(names, name, fn) {
  if (names.every((file) => swarmVectors(file))) return describe(name, fn);
  return describe.skip(name, () => test(`needs freedom-core's ${names.join(' and ')}`, () => {}));
}

describeWithVectors(['keys.json'], "a fixed feed's prompt and the requests main sent", () => {
  const { compareCase } = require('./swarm-contract-compare');
  const ORIGIN = 'https://app.example';
  const OWNER = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
  const BEE = { id: 'bee-wallet', mode: 'bee-wallet', label: 'Bee wallet identity', owner: OWNER, shared: true, stored: true, unavailable: false };
  const OTHER = { id: 'app-scoped:0', mode: 'app-scoped', label: 'App', owner: `0x${'a2'.repeat(20)}`, shared: false, stored: true, unavailable: false };
  const NEW = { id: 'app-scoped:site:0', mode: 'app-scoped', label: 'App-scoped identity 1', owner: `0x${'a3'.repeat(20)}`, shared: false, stored: false, unavailable: false };
  const FEEDS = JSON.stringify(
    {
      version: 2,
      origins: {
        [ORIGIN]: {
          activeIdentityId: 'bee-wallet',
          identities: { 'bee-wallet': { id: 'bee-wallet', mode: 'bee-wallet', label: 'Bee wallet identity', createdAt: 1 } },
          feeds: { blog: { owner: OWNER, identityId: 'bee-wallet', topic: 'ab'.repeat(32) } },
        },
      },
    },
    null,
    2
  );
  const VIEW = { method: 'swarm_updateFeed', mode: 'feeds', name: 'blog', identities: [BEE, OTHER], newIdentity: NEW, activeIdentityId: 'bee-wallet' };
  const PARAMS = { object: [['feedId', { string: 'blog' }], ['reference', { string: 'ef'.repeat(32) }]] };
  const RESULT = { feedId: 'blog', index: 0 };

  function kaseOf(id = 'synthetic-update', { error = null, service = { key: ORIGIN, page: true } } = {}) {
    return {
      id,
      origin: ORIGIN,
      clock: 1_767_225_600_000,
      feeds: FEEDS,
      node: { rules: [] },
      websockets: [],
      steps: [
        {
          method: 'swarm_updateFeed',
          params: PARAMS,
          ...(error ? { error } : { result: RESULT }),
          events: [
            { prompt: { kind: 'swarm.feed', view: VIEW, answer: { approve: true, choices: { identity: 'bee-wallet' } } } },
            ...(service ? [{ service }] : []),
          ],
          requests: [],
        },
      ],
      after: { feeds: FEEDS, history: [] },
    };
  }
  function recordOf({ view = { ...VIEW, publisher: BEE }, answer = { approve: true, choices: { identity: 'bee-wallet' } }, submitted = {}, sent, outcome = { result: RESULT } } = {}) {
    const now = Date.now();
    return {
      window: { from: now, to: now },
      websockets: [],
      after: { feeds: FEEDS, history: [] },
      steps: [
        {
          ...outcome,
          requests: [],
          prompts: [{ kind: 'swarm.feed', view, answer, submitted }],
          sent: sent ?? [{ method: 'swarm_updateFeed', approval: 'user' }],
        },
      ],
    };
  }
  const problemsOf = (kase, record) => compareCase(kase, record).problems;

  test('a record that holds: no problem', () => {
    expect(problemsOf(kaseOf(), recordOf())).toEqual([]);
  });

  test('a view with no publisher of its own fails, even with the old pick', () => {
    expect(problemsOf(kaseOf(), recordOf({ view: VIEW, submitted: { identity: 'bee-wallet' } }))).toEqual([
      'step 0: the feed prompt for swarm_updateFeed names no publisher',
      'step 0: an identity was picked on the fixed feed prompt: {"identity":"bee-wallet"}',
    ]);
  });

  test('another publisher, or none where one is recorded, fails', () => {
    for (const publisher of [OTHER, null]) {
      const problems = problemsOf(kaseOf(), recordOf({ view: { ...VIEW, publisher } }));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^step 0: the feed prompt named .* as the publisher, against /);
    }
  });

  test('an identity submitted on the prompt fails', () => {
    expect(problemsOf(kaseOf(), recordOf({ submitted: { identity: 'bee-wallet' } }))).toEqual([
      'step 0: an identity was picked on the fixed feed prompt: {"identity":"bee-wallet"}',
    ]);
  });

  test('the requests main sent: none, another approval, or one more, fail', () => {
    for (const sent of [
      [],
      [{ method: 'swarm_updateFeed', approval: 'auto' }],
      [
        { method: 'swarm_updateFeed', approval: 'auto' },
        { method: 'swarm_updateFeed', approval: 'user' },
      ],
    ]) {
      const problems = problemsOf(kaseOf(), recordOf({ sent }));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^step 0 sent: /);
    }
  });

});


// Codex's second look at the 0.49.0 pin: the late refusal (the rule turned
// off at stamps, then main asks) and the page's timeout on an entry, each
// from the vectors with a synthetic run record. The expected publisher and
// the late prompt's whole view come from the case alone, so a wrong row
// moves neither; and the timeout's special answer no longer skips the
// prompt and send checks. A record that holds passes; each wrong one fails.
// Codex's third look: a feed an Ethereum wallet identity publishes, its
// publisher shown as the core's main wallet while its row in the list shows
// the reference's form, passed as either form was taken there.
describeWithVectors(['keys.json', 'swarm.json'], 'the late refusal, the timeout and the Ethereum wallet feeds, against the case alone', () => {
  const { CLOSED_BY_THE_USER, MAIN_HEADERS, afterWanted, compareCase, coreWants, publisherWanted, viewWanted } = require('./swarm-contract-compare');
  const swarm = swarmVectors('swarm.json');
  const keys = swarmVectors('keys.json').vectors.find((v) => v.id === 'abandon-12');
  const MAIN_WALLET = keys.userWallets.find((w) => w.accountIndex === 0).address;
  const caseOf = (id) => swarm.methods.find((one) => one.id === id);
  // The node requests main's executor makes for the recorded ones: main's
  // own headers first, the rest as recorded.
  const requestsOf = (step, upTo = Infinity) =>
    coreWants(step.requests || [])
      .slice(0, upTo)
      .map((r) => ({ ...r, framing: 'none', headers: [...MAIN_HEADERS, ...(r.headers || [])] }));
  const run = (kase, step, { outcome, prompts, sent, requests, deviated = null }) => {
    const now = Date.now();
    return {
      window: { from: now, to: now },
      websockets: kase.websockets || [],
      mainWallet: MAIN_WALLET,
      after: afterWanted(kase, deviated),
      steps: [{ ...outcome, requests, prompts, sent }],
    };
  };
  const problemsOf = (kase, record) => compareCase(kase, record).problems;

  describe("write-feed-rule-off-before-write: main's prompt after the late refusal", () => {
    const kase = caseOf('write-feed-rule-off-before-write');
    const [step] = kase.steps;
    const REJECTED = { error: { code: 4001, message: 'User rejected feed access' } };
    const view = viewWanted(kase, step, MAIN_WALLET);
    const publisher = publisherWanted(kase, step, MAIN_WALLET);
    const record = (shown) =>
      run(kase, step, {
        outcome: REJECTED,
        requests: requestsOf(step),
        prompts: [{ kind: 'swarm.feed', view: shown, answer: { closed: CLOSED_BY_THE_USER }, submitted: null }],
        sent: [{ method: 'swarm_writeFeedEntry', approval: 'auto' }],
      });

    test('the prompt as the case models it holds', () => {
      expect(publisher).toMatchObject({ id: 'bee-wallet', owner: keys.beeWallet.address });
      expect(problemsOf(kase, record({ ...view, publisher }))).toEqual([]);
    });

    test('the owner replaced on the Bee row and its publisher alike fails', () => {
      const owner = view.newIdentity.owner;
      const wrong = { ...publisher, owner };
      const shown = { ...view, identities: view.identities.map((identity) => (identity.id === 'bee-wallet' ? wrong : identity)), publisher: wrong };
      expect(problemsOf(kase, record(shown)).length).toBeGreaterThan(0);
    });

    test('the stored identity left out, the publisher null, fails', () => {
      const shown = { ...view, identities: view.identities.filter((identity) => identity.id !== 'bee-wallet'), publisher: null };
      expect(problemsOf(kase, record(shown)).length).toBeGreaterThan(0);
    });

    test('a view with no publisher of its own fails', () => {
      expect(problemsOf(kase, record(view))).toContain('step 0: the feed prompt for swarm_writeFeedEntry names no publisher');
    });

    test('an app-scoped identity listed, active and named the publisher, fails', () => {
      const other = { id: 'app-scoped:0', mode: 'app-scoped', label: 'App-scoped identity 1', owner: keys.publisherKeys[0].address, shared: false, stored: true, unavailable: false };
      const shown = { ...view, identities: [other], activeIdentityId: other.id, publisher: other };
      expect(problemsOf(kase, record(shown)).length).toBeGreaterThan(0);
    });
  });

  describe("write-feed-explicit-index-timeout: the page's timeout after the user approved", () => {
    const kase = caseOf('write-feed-explicit-index-timeout');
    const [step] = kase.steps;
    const CANCELLED = { error: { code: -32603, message: 'Cancelled' } };
    const recorded = step.events.find((event) => event.prompt).prompt;
    const publisher = publisherWanted(kase, step, MAIN_WALLET);
    // The requests until the page gave up, the last unanswered.
    const hit = (kase.node.rules || []).filter((rule) => rule.reply?.abortPage).length;
    const upTo = requestsOf(step);
    const takes = (match, r) =>
      (match.method === undefined || match.method === r.method) &&
      (match.path === undefined || match.path === r.path) &&
      (match.prefix === undefined || r.path.startsWith(match.prefix));
    const cut = upTo.findIndex((r) => (kase.node.rules || []).some((rule) => rule.reply?.abortPage && takes(rule.match || {}, r)));
    const requests = upTo.slice(0, cut + 1).map((r, i, all) => (i === all.length - 1 ? { ...r, status: null } : r));
    const record = ({ prompts, sent = [{ method: 'swarm_writeFeedEntry', approval: 'user' }] }) =>
      run(kase, step, { outcome: CANCELLED, requests, prompts, sent, deviated: CANCELLED });
    const good = { kind: 'swarm.feed', view: { ...recorded.view, publisher }, answer: recorded.answer, submitted: {} };

    test('the approved prompt and its one user write hold', () => {
      expect(hit).toBeGreaterThan(0);
      expect(cut).toBeGreaterThanOrEqual(0);
      expect(problemsOf(kase, record({ prompts: [good] }))).toEqual([]);
    });

    test('a wrong publisher, the old picker with a pick, an extra automatic write, or no prompt each fail', () => {
      const variants = [
        { prompts: [{ ...good, view: { ...good.view, publisher: { ...publisher, id: 'app-scoped:9' } } }] },
        { prompts: [{ ...good, view: recorded.view, submitted: recorded.answer.choices }] },
        {
          prompts: [good],
          sent: [
            { method: 'swarm_writeFeedEntry', approval: 'auto' },
            { method: 'swarm_writeFeedEntry', approval: 'user' },
          ],
        },
        { prompts: [] },
      ];
      for (const variant of variants) expect(problemsOf(kase, record(variant)).length).toBeGreaterThan(0);
    });
  });
  // freedom-core #783 (deviation `feed-write-before-prompt`): the core's
  // description refuses a write whose publisher can't sign before its
  // prompt, so main shows none, writes nothing and sends nothing.
  describe.each(['update-feed-ethereum-wallet-feed', 'write-feed-ethereum-wallet-feed'])('%s: a publisher that can\'t sign', (id) => {
    const kase = caseOf(id);
    const [step] = kase.steps;
    const recorded = step.events.find((event) => event.prompt).prompt;
    const view = viewWanted(kase, step, MAIN_WALLET);
    const publisher = publisherWanted(kase, step, MAIN_WALLET);
    const record = ({ prompts = [], sent = [], after = { feeds: kase.feeds ?? null, history: [] } } = {}) => ({
      ...run(kase, step, { outcome: { error: step.error }, requests: [], prompts, sent }),
      after,
    });

    test("the description's refusal, with no prompt, nothing sent and nothing written, holds", () => {
      expect(recorded.kind).toBe('swarm.feed');
      expect(publisher).toMatchObject({ id: 'ethereum-wallet:0', unavailable: true });
      expect(problemsOf(kase, record())).toEqual([]);
    });

    test("the feed prompt as the reference showed it, a request sent, or the reference's stores each fail", () => {
      const prompt = { kind: 'swarm.feed', view: { ...view, publisher }, answer: { approve: true, choices: {} }, submitted: {} };
      expect(problemsOf(kase, record({ prompts: [prompt] })).length).toBeGreaterThan(0);
      expect(problemsOf(kase, record({ sent: [{ method: step.method, approval: 'user' }] })).length).toBeGreaterThan(0);
      if (kase.after.feeds !== (kase.feeds ?? null)) {
        expect(problemsOf(kase, record({ after: kase.after })).length).toBeGreaterThan(0);
      }
    });
  });
});

// freedom-core #766 (cored 0.51.0): the steps main refuses before any
// prompt or hand-off, the core's params check answering them, by
// fc-swarm-provider's `tests/check_vectors.rs` classification
// (`refusedByCheck`): its counts, as that test pins them.
describeWithVectors(['swarm.json'], "the steps the core's params check refuses first", () => {
  const { OWNER_FIRST, PARAMS_CHECKED, refusedByCheck } = require('./swarm-contract-compare');
  const cases = [];
  (function walk(x) {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      if (x.id && Array.isArray(x.steps)) cases.push(x);
      else Object.values(x).forEach(walk);
    }
  })(swarmVectors('swarm.json'));

  test('173 prompted steps, 21 upload statuses and subscriptions, and the nine SOCs', () => {
    const counts = { prompted: 0, handedOver: 0, ownerFirst: 0 };
    const methods = new Set();
    for (const kase of cases) {
      kase.steps.forEach((step, k) => {
        const prompted = (step.events || []).some((event) => event.prompt);
        const checked = refusedByCheck(kase, k);
        if (!checked) return;
        methods.add(step.method);
        expect(checked.answer.error.code).toBe(-32602);
        if (OWNER_FIRST.has(`${kase.id}/${k}`)) counts.ownerFirst += 1;
        else if (prompted) counts.prompted += 1;
        else counts.handedOver += 1;
      });
    }
    expect({ prompted: counts.prompted, handedOver: counts.handedOver, ownerFirst: counts.ownerFirst }).toEqual({
      prompted: 173,
      handedOver: 21,
      ownerFirst: OWNER_FIRST.size,
    });
    for (const method of methods) expect(PARAMS_CHECKED.has(method)).toBe(true);
  });
});

// freedom-core #783: the fixed feed writes main refuses before their prompt,
// the core's description answering them (design 0015's deviation
// `feed-write-before-prompt`; `refusedByDescription`): the five the
// reference prompted for and then refused on the feed's state.
describeWithVectors(['swarm.json', 'keys.json'], "the feed writes the core's description refuses before their prompt", () => {
  const { refusedByCheck, refusedByDescription } = require('./swarm-contract-compare');
  const cases = [];
  (function walk(x) {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') {
      if (x.id && Array.isArray(x.steps)) cases.push(x);
      else Object.values(x).forEach(walk);
    }
  })(swarmVectors('swarm.json'));

  test('no feed of that name, or an Ethereum wallet publisher: five steps, each its recorded refusal', () => {
    const refused = [];
    for (const kase of cases) {
      kase.steps.forEach((step, k) => {
        const described = refusedByDescription(kase, k);
        if (!described) return;
        // Never one the params check refuses first.
        expect(refusedByCheck(kase, k)).toBeNull();
        refused.push([`${kase.id}/${k}`, described.answer.error.data?.reason ?? described.answer.error.code]);
      });
    }
    expect(refused.sort()).toEqual([
      ['update-feed-ethereum-wallet-feed/0', -32603],
      ['update-feed-feed-id-invalid-name/0', 'feed_not_found'],
      ['update-feed-feed-not-found/0', 'feed_not_found'],
      ['write-feed-ethereum-wallet-feed/0', -32603],
      ['write-feed-feed-not-found/0', 'feed_not_found'],
    ]);
  });
});

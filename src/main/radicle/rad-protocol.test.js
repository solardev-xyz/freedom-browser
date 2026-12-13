jest.mock('../radicle-manager', () => ({
  isDisabledForProfile: jest.fn(() => false),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The service node's reads, scripted: the visibility check's collected
// `repo_info` (callScoped) and each path's `rad.read` (callStream). The
// handlers over a real node on the fake service are
// radicle-service-handlers.test.js's.
jest.mock('../radicle-embedded', () => ({
  callScoped: jest.fn(),
  callStream: jest.fn(),
  callBlob: jest.fn(),
}));
// The real serving core and admission, with what rad: hands the core seen.
jest.mock('../radicle-api-protocol', () => {
  const actual = jest.requireActual('../radicle-api-protocol');
  return { ...actual, serveRepoApi: jest.fn(actual.serveRepoApi) };
});

const { isDisabledForProfile } = require('../radicle-manager');
const embedded = require('../radicle-embedded');
const { serveRepoApi } = require('../radicle-api-protocol');
const admission = require('../dweb/fetch-admission');
const log = require('../logger');
const {
  buildRadReference,
  handleRadRequest,
  registerRadProtocol,
  tagRadRequest,
  endRadRequest,
  HANDOFF_HEADER,
  radReadStats,
} = require('./rad-protocol');
const { LIMITS } = require('./rad-read-shares');

const { serveRepoApi: realServeRepoApi } = jest.requireActual('../radicle-api-protocol');

const RID = 'z3gqcJUoA1n9HaHKufZs5FCSGazv5';
const REV = 'c'.repeat(40);

// An Electron session, as the webRequest dispatcher names it to handlers.
const newSession = () => ({});
let nextId = 1;
// A request as onBeforeSendHeaders tags it: its webRequest id, and the
// headers the protocol handler's Request then carries.
function sent(
  webSession,
  url,
  webContentsId,
  { id = nextId++, headers = {}, initiatorOrigin } = {}
) {
  const { requestHeaders } = tagRadRequest(
    { id, url, webContentsId, initiatorOrigin, requestHeaders: headers },
    { session: webSession }
  );
  return { id, url, headers: new Headers(requestHeaders) };
}
const fromTab = (webSession, tagged, extra = {}) =>
  handleRadRequest({ url: tagged.url, method: 'GET', headers: tagged.headers, ...extra }, {
    webSession,
  });
/** Lets the admission, the visibility read and the route's read run. */
const settle = async (turns = 20) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A service body: `text`'s bytes as a stream. */
function streamed(text) {
  const bytes = new TextEncoder().encode(text);
  return {
    head: { content_type: 'application/json', bytes: bytes.length },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
}

// The collected values the visibility read hands its scope.
let collected;
// While an array, each route read waits in it for its release, or fails
// `cancelled` when its signal aborts, as the service's does.
let holding;

/** The ops the service was asked to read, in order. */
const opsRead = () =>
  [...embedded.callScoped.mock.calls, ...embedded.callStream.mock.calls].map(([op]) => op);

beforeEach(() => {
  jest.clearAllMocks();
  isDisabledForProfile.mockReturnValue(false);
  serveRepoApi.mockImplementation(realServeRepoApi);
  collected = { repo_info: { visibility: { type: 'public' } } };
  holding = null;
  embedded.callScoped.mockImplementation(async (op, _args, scope, { signal = null } = {}) =>
    scope(collected[op], { signal, bytes: 0 })
  );
  embedded.callStream.mockImplementation((op, args, { signal = null } = {}) => {
    if (!holding) return Promise.resolve(streamed(JSON.stringify({ op, args })));
    return new Promise((resolve, reject) => {
      const cancelled = () =>
        reject(Object.assign(new Error('Cancelled'), { code: 'cancelled' }));
      if (signal?.aborted) return cancelled();
      signal?.addEventListener('abort', cancelled, { once: true });
      holding.push(() => {
        signal?.removeEventListener('abort', cancelled);
        resolve(streamed('{}'));
      });
    });
  });
});

afterEach(() => {
  // Every request in a test has given its admission slot back, and its
  // share.
  expect(admission.dwebFetchStats()).toEqual({ active: 0, waiting: 0 });
  expect(radReadStats()).toEqual({ running: 0, waiting: 0 });
});

describe('buildRadReference', () => {
  test.each([
    [`rad://${RID}`, 'rad:' + RID, '', ''],
    [`rad:${RID}/tree/main/src?x=1`, 'rad:' + RID, '/tree/main/src', '?x=1'],
  ])('parses %s without changing RID case', (input, rid, path, search) => {
    expect(buildRadReference(input)).toEqual({ ok: true, rid, path, search });
  });

  test('rejects a profile-disabled Radicle node', () => {
    isDisabledForProfile.mockReturnValue(true);
    expect(buildRadReference(`rad://${RID}`)).toMatchObject({ ok: false, status: 403 });
  });

  test.each([
    ['rad://z0OIl+invalid/tree'],
    [`rad://${RID}/../secrets`],
    [`rad://${RID}/%2e%2e/secrets`],
    [`rad://${RID}/tree/main/..%2F..%2Fsecrets`],
    [`rad://${RID}/tree/main/%5csecrets`],
    [`rad://${RID}//tree`],
    [`rad://${RID}/tree\\main`],
  ])('rejects malformed or unsafe reference %s', (input) => {
    expect(buildRadReference(input)).toBeNull();
  });
});

describe('handleRadRequest', () => {
  test('serves repository reads through the service, in an admission slot', async () => {
    const response = await handleRadRequest({ url: `rad://${RID}/tree/${REV}`, method: 'GET' });
    expect(serveRepoApi).toHaveBeenCalledWith(`rad:${RID}`, `/tree/${REV}`, {
      method: 'GET',
      search: '',
      admitted: { signal: expect.any(AbortSignal), stream: expect.any(Function) },
      range: null,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    await expect(response.json()).resolves.toEqual({
      op: 'tree_at',
      args: { rid: `rad:${RID}`, revision: REV, path: '' },
    });
    // The visibility read, then the route's, each in the request's slot.
    expect(opsRead()).toEqual(['repo_info', 'tree_at']);
    for (const [, , , options] of embedded.callScoped.mock.calls) {
      expect(options).toEqual({ signal: expect.any(AbortSignal), admitted: true });
    }
  });

  test('passes the query and the Range header on', async () => {
    serveRepoApi.mockImplementationOnce(async () => new Response('{}'));
    await handleRadRequest({
      url: `rad:${RID}/raw/${REV}/logo.png?x=1`,
      method: 'GET',
      headers: new Headers({ Range: 'bytes=0-9' }),
    });
    expect(serveRepoApi).toHaveBeenCalledWith(`rad:${RID}`, `/raw/${REV}/logo.png`, {
      method: 'GET',
      search: '?x=1',
      admitted: { signal: expect.any(AbortSignal), stream: expect.any(Function) },
      range: 'bytes=0-9',
    });
  });

  test('rejects writes and malformed references', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const refused = await handleRadRequest({ url: `rad://${RID}`, method });
      expect([method, refused.status]).toEqual([method, 405]);
      await expect(refused.json()).resolves.toEqual({ code: 405, message: 'method not allowed' });
    }
    await expect(
      handleRadRequest({ url: 'rad://invalid', method: 'GET' }).then((r) => r.status)
    ).resolves.toBe(400);
    expect(serveRepoApi).not.toHaveBeenCalled();
    expect(opsRead()).toEqual([]);
  });

  test('a profile with Radicle disabled is a 403, and nothing is read', async () => {
    isDisabledForProfile.mockReturnValue(true);
    const refused = await handleRadRequest({ url: `rad://${RID}`, method: 'GET' });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
    await expect(refused.json()).resolves.toEqual({
      code: 403,
      message: 'Radicle is disabled for this profile',
    });
    expect(serveRepoApi).not.toHaveBeenCalled();
    expect(opsRead()).toEqual([]);
  });

  // freedom-core design 0008, "The raw endpoint": the refusals handleRadRequest
  // makes itself, before serveRepoApi, are raw answers for a raw request.
  test("a raw request's own refusals carry the raw headers; a HEAD has no body", async () => {
    const raw = `/raw/${'a'.repeat(40)}/logo.png`;
    const security = (res) => [
      res.headers.get('x-content-type-options'),
      res.headers.get('content-security-policy'),
      res.headers.get('access-control-expose-headers'),
      res.headers.get('access-control-allow-origin'),
    ];
    const RAW = ['nosniff', 'sandbox', 'Accept-Ranges, Content-Range, ETag', '*'];
    const posted = await handleRadRequest({ url: `rad://${RID}${raw}`, method: 'POST' });
    expect([posted.status, ...security(posted)]).toEqual([405, ...RAW]);
    for (const method of ['GET', 'HEAD']) {
      const invalid = await handleRadRequest({ url: `rad://invalid${raw}`, method });
      expect([method, invalid.status, ...security(invalid)]).toEqual([method, 400, ...RAW]);
      expect(invalid.body === null).toBe(method === 'HEAD');
      isDisabledForProfile.mockReturnValue(true);
      const disabled = await handleRadRequest({ url: `rad://${RID}${raw}`, method });
      isDisabledForProfile.mockReturnValue(false);
      expect([method, disabled.status, ...security(disabled)]).toEqual([method, 403, ...RAW]);
      expect(disabled.body === null).toBe(method === 'HEAD');
    }
    // And what serveRepoApi answers is passed through as a raw answer too.
    serveRepoApi.mockImplementationOnce(async () => new Response('{}', { status: 200 }));
    const served = await handleRadRequest({ url: `rad://${RID}${raw}`, method: 'GET' });
    expect([served.status, ...security(served).slice(0, 3)]).toEqual([200, ...RAW.slice(0, 3)]);
    // Other paths are left as they are.
    const other = await handleRadRequest({ url: 'rad://invalid/blob/x', method: 'GET' });
    expect([other.status, ...security(other)]).toEqual([400, null, null, null, '*']);
    expect(opsRead()).toEqual([]);
  });
});

describe('the handoff from webRequest (R-3, #948 round 1)', () => {
  // Electron gives a protocol.handle handler no request id, and aborts no
  // AbortSignal for it. onBeforeSendHeaders tags each `rad:` request with a
  // token the handler reads back; webRequest's cancellation
  // (net::ERR_ABORTED) comes under the request's id, and cancels that
  // request's read at the service.
  const held = () => {
    holding = [];
    return holding;
  };

  test("same-URL reads from two tabs keep their own tab, whatever order the handler sees", async () => {
    const pending = held();
    const web = newSession();
    const url = `rad://${RID}/tree/${'d'.repeat(40)}`;
    const first = sent(web, url, 61);
    const second = sent(web, url, 62);
    // The handler sees the second tab's request first.
    const secondRead = fromTab(web, second);
    const firstRead = fromTab(web, first);
    await settle();
    expect(embedded.callStream).toHaveBeenCalledTimes(2);

    // Tab 61 navigates away: its read ends, and only its read.
    endRadRequest({ id: first.id, url, error: 'net::ERR_ABORTED' }, { session: web });
    expect((await firstRead).status).toBe(503);
    pending.forEach((resolve) => resolve());
    const served = await secondRead;
    expect(served.status).toBe(200);
    await served.text();
  });

  test('a request id in one session never cancels another session\'s read', async () => {
    const pending = held();
    const web = newSession();
    const privateWeb = newSession();
    const url = `rad://${RID}/tree/${'e'.repeat(40)}`;
    // The same id in both sessions: ids are only unique within one.
    const a = sent(web, url, 71, { id: 5 });
    const b = sent(privateWeb, url, 72, { id: 5 });
    const bRead = fromTab(privateWeb, b);
    const aRead = fromTab(web, a);
    await settle();
    expect(embedded.callStream).toHaveBeenCalledTimes(2);

    // The private window navigates: its read ends; the other tab's runs on.
    endRadRequest({ id: 5, url, error: 'net::ERR_ABORTED' }, { session: privateWeb });
    expect((await bRead).status).toBe(503);
    let aDone = false;
    aRead.then(() => {
      aDone = true;
    });
    await settle();
    expect(aDone).toBe(false);

    // Then the first tab navigates too.
    endRadRequest({ id: 5, url, error: 'net::ERR_ABORTED' }, { session: web });
    expect((await aRead).status).toBe(503);
    pending.forEach((resolve) => resolve());
  });

  test('a queued read whose page navigated away leaves the queue, and reads nothing', async () => {
    const web = newSession();
    // Every slot of main's dweb admission taken.
    const slots = [];
    for (let i = 0; i < admission.MAX_ACTIVE; i += 1) {
      slots.push(await admission.acquireDwebFetch({}));
    }
    try {
      const gone = sent(web, `rad://${RID}/blob/${'a'.repeat(40)}/big.bin`, 82);
      const goneRead = fromTab(web, gone);
      await settle();
      expect(admission.dwebFetchStats().waiting).toBe(1);
      endRadRequest({ id: gone.id, url: gone.url, error: 'net::ERR_ABORTED' }, { session: web });
      const refused = await goneRead;
      expect(refused.status).toBe(503);
      await expect(refused.json()).resolves.toEqual({ code: 503, message: 'request cancelled' });
      expect(admission.dwebFetchStats().waiting).toBe(0);
    } finally {
      for (const slot of slots) slot.release();
    }
    expect(serveRepoApi).not.toHaveBeenCalled();
    expect(opsRead()).toEqual([]);
  });

  test('a request that ended before its handler ran reads nothing', async () => {
    const web = newSession();
    const url = `rad://${RID}`;
    const cancelled = sent(web, url, 91);
    // Another webRequest handler cancelled it, or its page left first.
    endRadRequest({ id: cancelled.id, url, error: 'net::ERR_BLOCKED_BY_CLIENT' }, { session: web });
    expect((await fromTab(web, cancelled)).status).toBe(503);
    // A token this session never issued (a page's own header, reaching a
    // handler the tracker didn't tag) reads nothing either.
    const forged = { url, headers: new Headers({ [HANDOFF_HEADER]: 'not-a-token' }) };
    expect((await fromTab(web, forged)).status).toBe(503);
    expect(serveRepoApi).not.toHaveBeenCalled();
    expect(opsRead()).toEqual([]);

    // Errors other than ERR_ABORTED end a request without aborting its read.
    const pending = held();
    const served = sent(web, url, 92);
    const read = fromTab(web, served);
    await settle();
    endRadRequest({ id: served.id, url, error: 'net::ERR_FAILED' }, { session: web });
    pending.forEach((resolve) => resolve());
    const answer = await read;
    expect(answer.status).toBe(200);
    await answer.text();
  });

  test('the tag replaces a page\'s own header, and a request that comes again is tagged again', () => {
    const web = newSession();
    const url = `rad://${RID}`;
    const tagged = sent(web, url, 93, {
      id: 40,
      headers: { 'X-Freedom-Rad-Req': 'chosen-by-the-page', Accept: '*/*' },
    });
    const token = tagged.headers.get(HANDOFF_HEADER);
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(tagged.headers.get('accept')).toBe('*/*');
    const again = sent(web, url, 93, { id: 40 });
    expect(again.headers.get(HANDOFF_HEADER)).not.toBe(token);
    // Not a rad: URL, or no session: untouched.
    expect(tagRadRequest({ id: 41, url: 'https://example.com/' }, { session: web })).toBeNull();
    expect(tagRadRequest({ id: 42, url })).toBeNull();
  });

  test('a request without a token falls back to its own signal', async () => {
    const response = await handleRadRequest(
      { url: `rad://${RID}`, method: 'GET', headers: new Headers() },
      { webSession: newSession() }
    );
    expect(response.status).toBe(200);
    await response.text();

    // Its own signal's abort cancels its read.
    held();
    const controller = new AbortController();
    const read = handleRadRequest(
      { url: `rad://${RID}`, method: 'GET', headers: new Headers(), signal: controller.signal },
      { webSession: newSession() }
    );
    await settle();
    expect(embedded.callStream).toHaveBeenCalledTimes(2);
    controller.abort();
    expect((await read).status).toBe(503);
  });
});

describe("shares of the service's read pool (#948)", () => {
  // Each read holds one of freedom-radicled's read threads until its body is
  // over. A requester (its tab in its session; without one, its initiator's
  // origin; failing that, the session) runs at most its share, and tabs
  // take turns.
  const held = () => {
    holding = [];
    return holding;
  };
  /** Ends every held read, then each answer's body, until all are over. */
  async function drain(reads) {
    const statuses = [];
    for (let i = 0; i < 40 && statuses.length < reads.length; i += 1) {
      while (holding.length) holding.shift()();
      await settle();
      for (const read of reads) {
        if (read.done) continue;
        const answered = await Promise.race([read, null]);
        if (!answered) continue;
        read.done = true;
        await answered.text();
        statuses.push(answered.status);
      }
    }
    return statuses;
  }

  test("a tab runs at most its share; another tab's read runs beside it", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const greedy = [];
    for (let i = 0; i < LIMITS.PER_REQUESTER_RUNNING + 1; i += 1) {
      greedy.push(fromTab(web, sent(web, url, 101)));
    }
    await settle();
    expect(embedded.callStream).toHaveBeenCalledTimes(LIMITS.PER_REQUESTER_RUNNING);
    expect(radReadStats()).toEqual({ running: LIMITS.PER_REQUESTER_RUNNING, waiting: 1 });

    const other = fromTab(web, sent(web, url, 102));
    await settle();
    expect(embedded.callStream).toHaveBeenCalledTimes(LIMITS.PER_REQUESTER_RUNNING + 1);
    expect(radReadStats()).toEqual({ running: LIMITS.PER_REQUESTER_RUNNING + 1, waiting: 1 });

    const statuses = await drain([...greedy, other]);
    expect(statuses).toEqual(Array(greedy.length + 1).fill(200));
  });

  test("a share refused is rad:'s busy 503, and reads nothing", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const greedy = [];
    for (let i = 0; i < LIMITS.PER_REQUESTER_RUNNING + LIMITS.PER_REQUESTER; i += 1) {
      greedy.push(fromTab(web, sent(web, url, 111)));
    }
    await settle();
    const before = opsRead().length;
    const refused = await fromTab(web, sent(web, url, 111));
    expect(refused.status).toBe(503);
    await expect(refused.json()).resolves.toEqual({
      code: 503,
      message: 'Radicle is busy; try again',
    });
    expect(opsRead()).toHaveLength(before);
    expect(await drain(greedy)).toEqual(Array(greedy.length).fill(200));
  });

  test('a read whose page goes away while it waits for its share leaves, and reads nothing', async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const running = [];
    for (let i = 0; i < LIMITS.PER_REQUESTER_RUNNING; i += 1) {
      running.push(fromTab(web, sent(web, url, 121)));
    }
    const gone = sent(web, url, 121);
    const goneRead = fromTab(web, gone);
    await settle();
    expect(radReadStats().waiting).toBe(1);
    const before = opsRead().length;
    endRadRequest({ id: gone.id, url, error: 'net::ERR_ABORTED' }, { session: web });
    const answer = await goneRead;
    expect(answer.status).toBe(503);
    await expect(answer.json()).resolves.toEqual({ code: 503, message: 'request cancelled' });
    expect(radReadStats().waiting).toBe(0);
    expect(opsRead()).toHaveLength(before);
    expect(await drain(running)).toEqual(Array(running.length).fill(200));
  });

  test("a tagged read without a tab waits in its initiator origin's queue (main R3-M1)", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const untabbed = (initiatorOrigin, extra) =>
      fromTab(web, sent(web, url, undefined, { initiatorOrigin }), extra);
    const greedy = [];
    for (let i = 0; i < LIMITS.UNTABBED_RUNNING + LIMITS.PER_REQUESTER; i += 1) {
      greedy.push(untabbed('bzz://greedy'));
    }
    await settle();
    // Its own origin's queue is full; a referrer can't move it to another.
    const refused = await untabbed('bzz://greedy', { referrer: 'https://other.example/' });
    expect(refused.status).toBe(503);
    await refused.text();
    // Another origin still queues. No origin at all, or an opaque one, queue
    // in the session's bucket, apart from greedy's.
    const others = [untabbed('bzz://other'), untabbed(undefined), untabbed('null')];
    await settle();
    expect(radReadStats()).toEqual({
      running: LIMITS.UNTABBED_RUNNING,
      waiting: LIMITS.PER_REQUESTER + 3,
    });
    expect(await drain([...greedy, ...others])).toEqual(Array(greedy.length + 3).fill(200));
  });

  test("a read without a token waits in its referrer's queue, else the session's", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    // A worker's fetch: no token, so no tab and no initiator.
    const untagged = (referrer) =>
      handleRadRequest(
        { url, method: 'GET', headers: new Headers(), referrer },
        { webSession: web }
      );
    const reads = [];
    for (let i = 0; i < LIMITS.UNTABBED_RUNNING + LIMITS.PER_REQUESTER; i += 1) {
      reads.push(untagged('https://page.example/app'));
    }
    await settle();
    expect(radReadStats()).toEqual({ running: 1, waiting: LIMITS.PER_REQUESTER });
    const refused = await untagged('https://page.example/other');
    expect(refused.status).toBe(503);
    await refused.text();
    // A dweb page's worker has no referrer: the session's bucket.
    reads.push(untagged(''));
    await settle();
    expect(radReadStats()).toEqual({ running: 1, waiting: LIMITS.PER_REQUESTER + 1 });
    expect(await drain(reads)).toEqual(Array(reads.length).fill(200));
  });

  test("a page's worker can't add its reads to its tab's share (Codex rad1)", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const worker = (referrer) =>
      handleRadRequest(
        { url, method: 'GET', headers: new Headers(), referrer },
        { webSession: web }
      );
    // The page's tab runs its share.
    const tab = [];
    for (let i = 0; i < LIMITS.PER_REQUESTER_RUNNING; i += 1) {
      tab.push(fromTab(web, sent(web, url, 131)));
    }
    // Its worker's reads, with its referrer or with none, wait.
    const workers = [worker('https://page.example/app'), worker('')];
    await settle();
    expect(radReadStats()).toEqual({ running: LIMITS.PER_REQUESTER_RUNNING, waiting: 2 });
    // Another page's read takes the slot left.
    const other = fromTab(web, sent(web, url, 132));
    await settle();
    expect(radReadStats()).toEqual({ running: LIMITS.IN_FLIGHT, waiting: 2 });
    expect(await drain([...tab, ...workers, other])).toEqual(Array(5).fill(200));
  });

  test("while a worker's read runs, each tab runs one", async () => {
    held();
    const web = newSession();
    const url = `rad://${RID}/tree/${REV}`;
    const workerRead = handleRadRequest(
      { url, method: 'GET', headers: new Headers(), referrer: '' },
      { webSession: web }
    );
    await settle();
    const first = [fromTab(web, sent(web, url, 141)), fromTab(web, sent(web, url, 141))];
    const second = fromTab(web, sent(web, url, 142));
    await settle();
    // The worker's, one of tab 141's and tab 142's.
    expect(radReadStats()).toEqual({ running: LIMITS.IN_FLIGHT, waiting: 1 });
    expect(await drain([workerRead, ...first, second])).toEqual(Array(4).fill(200));
  });
});

describe('private-session logging', () => {
  function fakeSession() {
    const handlers = new Map();
    return { handlers, protocol: { handle: (scheme, fn) => handlers.set(scheme, fn) } };
  }

  function loggedText() {
    return [log.info, log.warn, log.error]
      .flatMap((fn) => fn.mock.calls)
      .map((call) => call.join(' '))
      .join('\n');
  }

  test('redacts failed private rad URLs', async () => {
    isDisabledForProfile.mockReturnValue(true);
    const session = fakeSession();
    registerRadProtocol(session, { privatePartition: 'private-test' });
    await session.handlers.get('rad')({ url: `rad://${RID}/secret.md`, method: 'GET' });
    expect(loggedText()).not.toContain(RID);
    expect(loggedText()).toContain('rad://<private>');
  });
});

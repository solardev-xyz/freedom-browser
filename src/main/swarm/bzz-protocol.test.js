// The handler asks the core for a plan (freedom-core design 0006,
// `dweb.open`) and executes it. The URL, host and header decisions are the
// core's, pinned by fc-dweb's vectors; here the core is played by
// `test/helpers/fake-dweb-core.js`, which plans as fc-dweb does, and these
// cases cover what main does with the plans: the dial, the retry loop, the
// response operations and the log.
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external' },
  getAntApiUrl: jest.fn(() => 'http://127.0.0.1:1633'),
  getService: () => ({ mode: 'bundled' }),
}));

jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

// Prefix required by Jest's mock-factory hoisting: the factory runs before
// regular `const` initialisation, so any captured variable must start with
// `mock` to survive the static analyser.
const mockResolveEnsContent = jest.fn();
const {
  createFakeDwebDriver,
  BZZ_RETRY_DELAYS_MS: RETRY_DELAYS_MS,
  BZZ_HEADERS_MS,
} = require('../../../test/helpers/fake-dweb-core');
const mockDriver = createFakeDwebDriver({
  resolveContent: (...args) => mockResolveEnsContent(...args),
});
jest.mock('../core/naming', () => ({ namingDriver: () => mockDriver }));

// A remote Ant is dialled on the session's stack (Chromium's `net.request`).
const mockNetGatewayFetch = jest.fn();
jest.mock('../ipfs/gateway-transport', () => ({
  ...jest.requireActual('../ipfs/gateway-transport'),
  netGatewayFetch: (...args) => mockNetGatewayFetch(...args),
}));

// Chromium's `net.request`, for the transport's own path: no test dials it.
const mockNetRequest = jest.fn(() => {
  throw new Error('no dial expected');
});
// A remote Ant's write goes on a write session (`ant-write-sessions.js`).
const mockWriteSessions = [];
jest.mock('electron', () => ({
  net: { request: (...args) => mockNetRequest(...args) },
  session: {
    fromPartition: (partition) => {
      let proxy = 'DIRECT';
      const ses = {
        partition,
        guard: null,
        webRequest: { onBeforeRequest: (listener) => (ses.guard = listener) },
        setSpellCheckerLanguages: jest.fn(),
        setSpellCheckerEnabled: jest.fn(),
        setProxy: jest.fn(async ({ pacScript }) => {
          const script = Buffer.from(pacScript.split(',')[1], 'base64').toString('utf-8');
          proxy = JSON.parse(script.match(/return (".*");/)[1]);
        }),
        forceReloadProxyConfig: jest.fn(async () => {}),
        closeAllConnections: jest.fn(async () => {}),
        resolveProxy: jest.fn(async () => proxy),
      };
      mockWriteSessions.push(ses);
      return ses;
    },
  },
}));

const {
  handleBzzRequest,
  antBackend,
  abandonedAntDials,
  MAX_ABANDONED_DIALS,
} = require('./bzz-protocol');
const { getAntApiUrl } = require('../service-registry');
const { isMainProcessAntDial } = require('./ant-api-main-dials');
const { closeDwebSession } = require('../dweb/fetch-admission');
const actualTransport = jest.requireActual('../ipfs/gateway-transport');
const { OnionGateRefusal } = actualTransport;

const HASH = 'a'.repeat(64);

describe('handleBzzRequest', () => {
  beforeEach(() => {
    mockResolveEnsContent.mockReset();
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
  });

  const makeRequest = (url, { method = 'GET', headers = {} } = {}) => ({
    url,
    method,
    headers: new Headers(headers),
    body: null,
    signal: new AbortController().signal,
  });

  test('returns 400 for invalid bzz refs without calling fetch', async () => {
    const fetchImpl = jest.fn();
    const res = await handleBzzRequest(makeRequest('bzz://not-a-hash/'), { fetchImpl });
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('resolves ENS-host bzz URLs and proxies to the gateway', async () => {
    mockResolveEnsContent.mockResolvedValue({
      type: 'ok',
      protocol: 'bzz',
      decoded: HASH,
      uri: `bzz://${HASH}`,
    });
    const fetchImpl = jest.fn().mockResolvedValue(new Response('hello', { status: 200 }));

    const res = await handleBzzRequest(makeRequest('bzz://meinhard.eth/index.html'), { fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe(`http://127.0.0.1:1633/bzz/${HASH}/index.html`);
  });

  test('returns 404 with explanatory body when ENS host has IPFS contenthash', async () => {
    mockResolveEnsContent.mockResolvedValue({
      type: 'ok',
      protocol: 'ipfs',
      decoded: 'QmFakeCid',
    });
    const fetchImpl = jest.fn();

    const res = await handleBzzRequest(makeRequest('bzz://vitalik.eth/'), { fetchImpl });
    expect(res.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.code).toBe(404);
    expect(body.message).toMatch(/resolves to ipfs/);
  });

  test('returns 502 when the ENS resolver throws (no fetch issued)', async () => {
    mockResolveEnsContent.mockRejectedValue(new Error('rpc down'));
    const fetchImpl = jest.fn();

    const res = await handleBzzRequest(makeRequest('bzz://offline.eth/x'), { fetchImpl });
    expect(res.status).toBe(502);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('proxies a 200 through untouched', async () => {
    const body = new Response('hello').body;
    const fetchImpl = jest.fn().mockResolvedValue(new Response(body, { status: 200 }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/file.txt`), { fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0];
    expect(calledUrl).toBe(`http://127.0.0.1:1633/bzz/${HASH}/file.txt`);
    expect(init.method).toBe('GET');
    expect(init.headers.get('Swarm-Chunk-Retrieval-Timeout')).toBe('30s');
  });

  // bee-js uploads a `.md` file as application/octet-stream, which Chromium
  // would download; a navigation to one opens as Markdown instead (#1035).
  test('a .md navigation served as octet-stream opens as Markdown', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(new TextEncoder().encode('# Notes\n'), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })
    );
    const res = await handleBzzRequest(
      makeRequest(`bzz://${HASH}/notes/post.md`, {
        headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      }),
      { fetchImpl }
    );
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await res.text()).toBe('# Notes\n');
  });

  test('does not retry 404 — fails fast so SPAs can fall back', async () => {
    // 404 used to be retryable to absorb cold-Bee transient misses, but the
    // navigation probe in swarm-probe.js now handles cold-start upstream,
    // so subresource 404s should surface immediately. Otherwise an SPA
    // that feature-detects a missing endpoint hangs ~50s per miss.
    const fetchImpl = jest.fn().mockResolvedValue(new Response('', { status: 404 }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });
    expect(res.status).toBe(404);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('retries transient 5xx', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const p = handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + 10);
      const res = await p;
      expect(res.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  // Security audit O-2 (#429): `bzz:` is read-only, like `rad:`. Chromium
  // enforces no CORS on a custom scheme, so any page could otherwise POST /
  // PUT / DELETE through this handler with the node's authority.
  test.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'post'])(
    'refuses %s with 405 without contacting the node',
    async (method) => {
      const fetchImpl = jest.fn();
      const req = {
        url: `bzz://${HASH}/x`,
        method,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body: new Response('{"x":1}').body,
        signal: new AbortController().signal,
      };
      const res = await handleBzzRequest(req, { fetchImpl });
      expect(res.status).toBe(405);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  );

  test('forwards HEAD (and GET) to the node', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/x`, { method: 'HEAD' }), {
      fetchImpl,
    });
    expect(res.status).toBe(200);
    expect(fetchImpl.mock.calls[0][1].method).toBe('HEAD');
    expect(fetchImpl.mock.calls[0][1].body).toBeUndefined();
  });

  // O-2: an encoded separator could steer the node's router out of
  // `/bzz/<ref>/` after we already picked the ref.
  test.each([
    `bzz://${HASH}/..%2F..%2Fstamps`,
    `bzz://${HASH}/a%2fb`,
    `bzz://${HASH}/a%5Cb`,
    `bzz://${HASH}/a%5cb`,
    'bzz://meinhard.eth/..%2Fwallet',
  ])('refuses encoded path separators: %s', async (url) => {
    const fetchImpl = jest.fn();
    const res = await handleBzzRequest(makeRequest(url), { fetchImpl });
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mockResolveEnsContent).not.toHaveBeenCalled();
  });

  test('still serves ordinary percent-encoded paths', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/my%20file%2Etxt?q=%2F`), {
      fetchImpl,
    });
    expect(res.status).toBe(200);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      `http://127.0.0.1:1633/bzz/${HASH}/my%20file%2Etxt?q=%2F`
    );
  });

  test('forwards only allowlisted request headers to the node', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('ok', { status: 206 }));
    await handleBzzRequest(
      makeRequest(`bzz://${HASH}/video.mp4`, {
        headers: {
          Range: 'bytes=0-99',
          'If-None-Match': '"abc"',
          'If-Modified-Since': 'Tue, 01 Sep 2026 00:00:00 GMT',
          Accept: 'video/*',
          'Accept-Language': 'de',
          'Swarm-Act': 'true',
          'Swarm-Act-Publisher': '02ab',
          'Swarm-Act-History-Address': 'ff',
          'Swarm-Postage-Batch-Id': 'deadbeef',
          'Swarm-Pin': 'true',
          'X-Custom': '1',
          'Content-Type': 'text/plain',
        },
      }),
      { fetchImpl }
    );
    const sent = fetchImpl.mock.calls[0][1].headers;
    expect(sent.get('range')).toBe('bytes=0-99');
    expect(sent.get('if-none-match')).toBe('"abc"');
    expect(sent.get('if-modified-since')).toBe('Tue, 01 Sep 2026 00:00:00 GMT');
    expect(sent.get('accept')).toBe('video/*');
    expect(sent.get('accept-language')).toBe('de');
    const names = [...sent.keys()];
    expect(names.filter((n) => n.startsWith('swarm-')).sort()).toEqual([
      'swarm-chunk-retrieval-timeout',
      'swarm-redundancy-fallback-mode',
      'swarm-redundancy-strategy',
    ]);
    expect(sent.has('x-custom')).toBe(false);
    expect(sent.has('content-type')).toBe(false);
  });

  test('a page cannot override the retrieval hints we set', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    await handleBzzRequest(
      makeRequest(`bzz://${HASH}/x`, {
        headers: { 'Swarm-Chunk-Retrieval-Timeout': '999h', 'Swarm-Redundancy-Strategy': '0' },
      }),
      { fetchImpl }
    );
    const sent = fetchImpl.mock.calls[0][1].headers;
    expect(sent.get('swarm-chunk-retrieval-timeout')).toBe('30s');
    expect(sent.get('swarm-redundancy-strategy')).toBe('3');
  });

  // O-12 (#439): a user-configured external Ant gateway's cookies and
  // service-worker scope never reach the bzz:// page.
  test('strips Set-Cookie and Service-Worker-Allowed from the upstream response', async () => {
    const upstreamHeaders = new Headers({
      'Content-Type': 'text/html',
      'Service-Worker-Allowed': '/',
      ETag: '"v1"',
    });
    upstreamHeaders.append('Set-Cookie', 'track=1; Path=/');
    upstreamHeaders.append('Set-Cookie', 'other=2');
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(new Response('<p>hi</p>', { status: 200, headers: upstreamHeaders }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/index.html`), { fetchImpl });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('service-worker-allowed')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('etag')).toBe('"v1"');
    await expect(res.text()).resolves.toBe('<p>hi</p>');
  });

  test('strips page-state headers from a 304 and a rewritten redirect too', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { 'Set-Cookie': 'a=1' } }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: `/bzz/${HASH}/blog/`, 'Set-Cookie': 'a=1' },
        })
      );
    const notModified = await handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('set-cookie')).toBeNull();
    const redirect = await handleBzzRequest(makeRequest(`bzz://${HASH}/blog`), { fetchImpl });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get('location')).toBe('./blog/');
    expect(redirect.headers.get('set-cookie')).toBeNull();
  });

  test('does not retry permanent non-retryable statuses (e.g. 403)', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('', { status: 403 }));
    const res = await handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });
    expect(res.status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('returns 503 when Bee is unreachable (ECONNREFUSED)', async () => {
    const err = new Error('connect failed');
    err.code = 'ECONNREFUSED';
    // Fail forever with ECONNREFUSED so every retry slot gets used.
    const fetchImpl = jest.fn().mockRejectedValue(err);

    jest.useFakeTimers();
    try {
      const p = handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });
      // Drain each retry delay.
      for (const d of RETRY_DELAYS_MS) {
        await Promise.resolve();
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(d + 1);
      }
      const res = await p;
      expect(res.status).toBe(503);
    } finally {
      jest.useRealTimers();
    }
  });

  test('per-attempt timeout aborts a stalled fetch and advances the retry loop', async () => {
    jest.useFakeTimers();
    try {
      // First attempt: fetch hangs forever unless its signal aborts.
      // Second attempt: succeeds immediately.
      const fetchImpl = jest
        .fn()
        .mockImplementationOnce(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener(
                'abort',
                () => {
                  const err = new Error('aborted');
                  err.name = 'AbortError';
                  reject(err);
                },
                { once: true }
              );
            })
        )
        .mockResolvedValueOnce(new Response('ok', { status: 200 }));

      const p = handleBzzRequest(makeRequest(`bzz://${HASH}/x`), { fetchImpl });

      // Drain microtasks, then trip the plan's per-attempt timeout.
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(BZZ_HEADERS_MS + 100);
      // The error from the aborted fetch should now be flowing through the
      // retry loop. Advance past the first retry delay.
      await Promise.resolve();
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + 10);
      const res = await p;

      expect(res.status).toBe(200);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('aborted request bails out without exhausting all retries', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = jest.fn().mockResolvedValue(new Response('', { status: 503 }));
      const controller = new AbortController();
      const req = {
        url: `bzz://${HASH}/x`,
        method: 'GET',
        headers: new Headers(),
        body: null,
        signal: controller.signal,
      };
      const p = handleBzzRequest(req, { fetchImpl });
      // First attempt runs, schedules a retry, then we abort before it fires.
      while (fetchImpl.mock.calls.length === 0) await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();
      await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + 10);
      const res = await p;
      // The handler returns the last observed 503 since abort interrupts
      // the backoff but doesn't synthesize a new response.
      expect(res.status).toBe(503);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

// PRIVATE MODE GUARD (request logging). The handler is registered once per
// session, so a private window's session gets its own registration — these
// assert that registration is what decides whether the persistent
// <userData>/logs/main.log records where the tab went.
describe('registerBzzProtocol private sessions', () => {
  const log = require('../logger');
  const { registerBzzProtocol } = require('./bzz-protocol');

  function fakeSession() {
    const handlers = new Map();
    return {
      handlers,
      protocol: { handle: (scheme, fn) => handlers.set(scheme, fn) },
    };
  }

  function loggedText() {
    return [log.info, log.warn, log.error]
      .flatMap((fn) => fn.mock.calls)
      .map((call) => call.join(' '))
      .join('\n');
  }

  const makeRequest = (url) => ({
    url,
    method: 'GET',
    headers: new Headers(),
    body: null,
    signal: new AbortController().signal,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveEnsContent.mockReset();
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
  });

  test('a private session redacts the request URL and the resolved name', async () => {
    mockResolveEnsContent.mockRejectedValue(new Error('rpc down'));
    const session = fakeSession();
    registerBzzProtocol(session, { privatePartition: 'private-abcd' });

    await session.handlers.get('bzz')(makeRequest('bzz://secret-site.eth/page.html'));

    const text = loggedText();
    expect(text).not.toContain('secret-site.eth');
    expect(text).not.toContain('page.html');
    expect(text).not.toContain('rpc down');
    // Still says a bzz request failed — just not which one. (The resolver
    // runs in the core now, which logs no URL.)
    expect(text).toContain('502 for bzz://<private>: <private>');
  });

  // Every resolution failure whose page-facing message names the site. The
  // request URL is redacted at the log site, so these are the branches that
  // could still smuggle the destination into main.log via the message.
  const NAME_BEARING_FAILURES = [
    ['no contenthash', { type: 'not_found', reason: 'NO_CONTENTHASH' }, 404],
    ['a non-Swarm contenthash', { type: 'ok', protocol: 'ipfs', decoded: 'QmX' }, 404],
    ['an unsupported codec', { type: 'unsupported', reason: 'UNSUPPORTED' }, 415],
    ['disagreeing providers', { type: 'conflict', groups: [] }, 502],
    [
      'a resolver error naming the site',
      { type: 'error', error: 'no provider answered for secret-site.eth' },
      502,
    ],
  ];

  test.each(NAME_BEARING_FAILURES)(
    'a private session keeps the name out of the log on %s',
    async (_label, resolution, status) => {
      mockResolveEnsContent.mockResolvedValue(resolution);
      const session = fakeSession();
      registerBzzProtocol(session, { privatePartition: 'private-abcd' });

      const res = await session.handlers.get('bzz')(makeRequest('bzz://secret-site.eth/page.html'));

      expect(res.status).toBe(status);
      // The page still gets the full explanation — it already knows where
      // it went; only the persistent log must not.
      await expect(res.json()).resolves.toMatchObject({ code: status });
      const text = loggedText();
      expect(text).not.toContain('secret-site.eth');
      expect(text).not.toContain('page.html');
      expect(text).toContain(`${status} for bzz://<private>`);
    }
  );

  test.each(NAME_BEARING_FAILURES)(
    'a normal session keeps the full diagnostic on %s',
    async (_label, resolution) => {
      mockResolveEnsContent.mockResolvedValue(resolution);
      const session = fakeSession();
      registerBzzProtocol(session);

      await session.handlers.get('bzz')(makeRequest('bzz://public-site.eth/page.html'));

      const text = loggedText();
      expect(text).toContain('bzz://public-site.eth/page.html');
      expect(text).toContain('public-site.eth');
    }
  );

  test('a normal session keeps the full diagnostic URL', async () => {
    mockResolveEnsContent.mockRejectedValue(new Error('rpc down'));
    const session = fakeSession();
    registerBzzProtocol(session);

    await session.handlers.get('bzz')(makeRequest('bzz://public-site.eth/page.html'));

    expect(loggedText()).toContain('bzz://public-site.eth/page.html');
  });

  test('a private session redacts a Swarm ref that only the message carries', async () => {
    getAntApiUrl.mockReturnValue(null);
    const hash = 'c'.repeat(64);
    const session = fakeSession();
    registerBzzProtocol(session, { privatePartition: 'private-abcd' });

    const res = await session.handlers.get('bzz')(makeRequest(`bzz://${hash}/index.html`));

    expect(res.status).toBe(503);
    const text = loggedText();
    expect(text).not.toContain(hash);
    // A failure with nothing browsing-identifying to hide still logs its
    // reason, so "node not ready" stays diagnosable in a private window.
    expect(text).toContain('503 for bzz://<private>: Swarm node is not ready');
  });

  test('the gateway URL is redacted to its origin when the fetch fails', async () => {
    const { runWithPrivateLogContext } = require('../private/private-log-context');
    const hash = 'b'.repeat(64);
    const err = new Error('connect failed');
    err.code = 'ECONNREFUSED';
    const fetchImpl = jest.fn().mockRejectedValue(err);

    jest.useFakeTimers();
    try {
      const p = runWithPrivateLogContext(true, () =>
        handleBzzRequest(makeRequest(`bzz://${hash}/index.html`), { fetchImpl })
      );
      for (const d of RETRY_DELAYS_MS) {
        await Promise.resolve();
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(d + 1);
      }
      await p;
    } finally {
      jest.useRealTimers();
    }

    const text = loggedText();
    expect(text).not.toContain(hash);
    expect(text).toContain('fetch failed for http://127.0.0.1:1633/<private>');
  });
});

// Bee canonicalises a directory URL with a redirect written in its own gateway
// URL space (`/bzz/<ref>/blog/`). Chromium resolves that against the `bzz://`
// request URL it issued, so passing it through verbatim commits
// `bzz://meinhard.eth/bzz/<resolved-hash>/blog/` — a doubled path that 404s and
// leaks the resolved manifest hash into the address bar, `window.location` and
// the storage origin (#95). The handler re-expresses the target as a relative
// reference, which resolves identically in gateway space and in `bzz://` space.
describe('handleBzzRequest redirect canonicalisation', () => {
  beforeEach(() => {
    mockResolveEnsContent.mockReset();
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
  });

  const ensResolvesTo = (decoded, extra = {}) =>
    mockResolveEnsContent.mockResolvedValue({
      type: 'ok',
      protocol: 'bzz',
      decoded,
      uri: `bzz://${decoded}`,
      ...extra,
    });

  // Drive the real handler and report what Chromium would commit: the
  // `Location` it hands back, resolved against the `bzz://` URL that was
  // requested — the exact resolution step the bug report reproduces.
  const redirectCase = async (bzzUrl, { status = 301, location, headers = {} } = {}) => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(new Response(null, { status, headers: { location, ...headers } }));
    const res = await handleBzzRequest(
      {
        url: bzzUrl,
        method: 'GET',
        headers: new Headers(),
        body: null,
        signal: new AbortController().signal,
      },
      { fetchImpl }
    );
    const out = res.headers.get('location');
    return {
      status: res.status,
      location: out,
      committed: out ? new URL(out, bzzUrl).toString() : null,
      gatewayUrl: fetchImpl.mock.calls[0][0],
    };
  };

  test("rewrites Bee's hash-rooted directory 301 back into ENS space", async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { location: `/bzz/${HASH}/blog/` })
    ).resolves.toEqual({
      status: 301,
      location: './blog/',
      committed: 'bzz://meinhard.eth/blog/',
      gatewayUrl: `http://127.0.0.1:1633/bzz/${HASH}/blog`,
    });
  });

  // Bee's own directory canonicalisation is a 308, not a 301 (`pkg/api/bzz.go`
  // calls `http.Redirect(..., StatusPermanentRedirect)`), so the status Bee
  // actually sends is covered explicitly rather than only the 301 shape the
  // issue's report named.
  test("rewrites Bee's 308 directory canonicalisation", async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { status: 308, location: `/bzz/${HASH}/blog/` })
    ).resolves.toMatchObject({
      status: 308,
      location: './blog/',
      committed: 'bzz://meinhard.eth/blog/',
    });
  });

  test('rewrites a nested directory redirect', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog/2026/posts', {
        location: `/bzz/${HASH}/blog/2026/posts/`,
      })
    ).resolves.toMatchObject({
      location: './posts/',
      committed: 'bzz://meinhard.eth/blog/2026/posts/',
    });
  });

  // Go escapes `!'()*[]|^` in a path where Chromium leaves them literal, and
  // Bee's canonicalisation re-escapes through `EscapedPath()` because appending
  // the slash invalidates the request's `RawPath`. So the `Location` for a
  // directory under such a parent is spelled differently from the gateway path
  // the handler asked for (verified against go1.26.5's own `net/url` +
  // `net/http.Redirect`), and a raw-bytes prefix test reads it as leaving the
  // request's directory and passes it through — back to the doubled path and
  // leaked hash for exactly these names.
  test('rewrites a redirect whose parent segment Bee re-escaped', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/photos(2024)/blog', {
        status: 308,
        location: `/bzz/${HASH}/photos%282024%29/blog/`,
      })
    ).resolves.toEqual({
      status: 308,
      location: './blog/',
      committed: 'bzz://meinhard.eth/photos(2024)/blog/',
      gatewayUrl: `http://127.0.0.1:1633/bzz/${HASH}/photos(2024)/blog`,
    });
  });

  test('keeps the query string on the rewritten Location', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog?page=2', { location: `/bzz/${HASH}/blog/?page=2` })
    ).resolves.toMatchObject({
      location: './blog/?page=2',
      committed: 'bzz://meinhard.eth/blog/?page=2',
    });
  });

  test('rewrites a same-origin absolute Location too', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', {
        status: 302,
        location: `http://127.0.0.1:1633/bzz/${HASH}/blog/`,
      })
    ).resolves.toMatchObject({
      status: 302,
      location: './blog/',
      committed: 'bzz://meinhard.eth/blog/',
    });
  });

  test('accounts for a contenthash base path, which never belongs in the URL', async () => {
    ensResolvesTo(HASH, { basePath: '/site' });

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { location: `/bzz/${HASH}/site/blog/` })
    ).resolves.toEqual({
      status: 301,
      location: './blog/',
      committed: 'bzz://meinhard.eth/blog/',
      gatewayUrl: `http://127.0.0.1:1633/bzz/${HASH}/site/blog`,
    });
  });

  // A hash host is its own canonical form: there is no name to restore, and the
  // rewrite must not invent one or drop the trailing slash Bee is asking for.
  test('leaves a hash-host redirect pointing at the same hash host', async () => {
    await expect(
      redirectCase(`bzz://${HASH}/blog`, { location: `/bzz/${HASH}/blog/` })
    ).resolves.toEqual({
      status: 301,
      location: './blog/',
      committed: `bzz://${HASH}/blog/`,
      gatewayUrl: `http://127.0.0.1:1633/bzz/${HASH}/blog`,
    });
  });

  // Already expressed relative to the request: the rewrite is a no-op, and
  // re-running it must not double up the `./` prefix.
  test('is idempotent on an already-canonical relative Location', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { location: './blog/' })
    ).resolves.toMatchObject({
      location: './blog/',
      committed: 'bzz://meinhard.eth/blog/',
    });
  });

  // `:` is a legal Swarm manifest path segment, and a *bare* relative reference
  // starting with one parses as an absolute URL with that segment as its scheme
  // (RFC 3986 §4.2), so the `./` prefix is load-bearing, not cosmetic.
  test('keeps a colon-bearing first segment from parsing as a scheme', async () => {
    ensResolvesTo(HASH);

    const { location, committed } = await redirectCase('bzz://meinhard.eth/re:port', {
      location: `/bzz/${HASH}/re:port/`,
    });
    expect(location).toBe('./re:port/');
    expect(committed).toBe('bzz://meinhard.eth/re:port/');
  });

  // Can't be expressed relative to the request's directory without knowing how
  // deep the `/bzz/<ref>` prefix goes, so it is passed through exactly as Bee
  // wrote it rather than guessed at.
  test('leaves a Location that climbs out of the requested path untouched', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { location: `/bzz/${'b'.repeat(64)}/blog/` })
    ).resolves.toMatchObject({ location: `/bzz/${'b'.repeat(64)}/blog/` });
  });

  // A hostile or MITM'd gateway must not get its cross-origin target rewritten
  // into the bzz:// origin — Chromium applies the normal cross-origin rules.
  test('leaves a cross-origin Location untouched', async () => {
    ensResolvesTo(HASH);

    await expect(
      redirectCase('bzz://meinhard.eth/blog', { location: 'http://127.0.0.1:5000/secret' })
    ).resolves.toMatchObject({ location: 'http://127.0.0.1:5000/secret' });
  });

  test('drops upstream body framing headers on the rewritten redirect', async () => {
    ensResolvesTo(HASH);
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response('moved', {
        status: 301,
        headers: {
          location: `/bzz/${HASH}/blog/`,
          'content-length': '5',
          'content-type': 'text/plain',
        },
      })
    );
    const res = await handleBzzRequest(
      {
        url: 'bzz://meinhard.eth/blog',
        method: 'GET',
        headers: new Headers(),
        body: null,
        signal: new AbortController().signal,
      },
      { fetchImpl }
    );
    expect(res.headers.get('location')).toBe('./blog/');
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/plain');
    await expect(res.text()).resolves.toBe('');
  });

  test('leaves a non-3xx response with a Location header alone', async () => {
    ensResolvesTo(HASH);
    const body = 'created';
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        new Response(body, { status: 201, headers: { location: `/bzz/${HASH}/blog/` } })
      );
    const res = await handleBzzRequest(
      {
        url: 'bzz://meinhard.eth/blog',
        method: 'GET',
        headers: new Headers(),
        body: null,
        signal: new AbortController().signal,
      },
      { fetchImpl }
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toBe(`/bzz/${HASH}/blog/`);
    await expect(res.text()).resolves.toBe(body);
  });

  test('passes a 3xx without a Location through untouched', async () => {
    ensResolvesTo(HASH);
    const fetchImpl = jest.fn().mockResolvedValue(new Response(null, { status: 304 }));
    const res = await handleBzzRequest(
      {
        url: 'bzz://meinhard.eth/blog',
        method: 'GET',
        headers: new Headers(),
        body: null,
        signal: new AbortController().signal,
      },
      { fetchImpl }
    );
    expect(res.status).toBe(304);
    expect(res.headers.get('location')).toBeNull();
  });
});

// Design 0006, deviation `transport` (#360): a non-loopback Ant is dialled on
// the request's session, with manual redirects and the onion refusal, and the
// exact dial is announced to the Ant API guard for its lifetime.
describe('a non-loopback Ant', () => {
  const REMOTE = 'https://ant.example:1633';
  const session = { id: 'the request session' };
  const request = (url) => ({
    url,
    method: 'GET',
    headers: new Headers({ accept: '*/*' }),
    body: null,
    signal: new AbortController().signal,
  });

  beforeEach(() => {
    mockNetGatewayFetch.mockReset();
    getAntApiUrl.mockReturnValue(REMOTE);
  });
  afterEach(() => {
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
    jest.useRealTimers();
  });

  test("goes out on the request's session, announced to the guard only while it dials", async () => {
    const dialled = `${REMOTE}/bzz/${HASH}/index.html`;
    let announced = null;
    mockNetGatewayFetch.mockImplementation(async (url) => {
      announced = isMainProcessAntDial(url, 'GET');
      return new Response('remote content');
    });
    const fetchImpl = jest.fn();

    const res = await handleBzzRequest(request(`bzz://${HASH}/index.html`), {
      session,
      fetchImpl,
    });

    await expect(res.text()).resolves.toBe('remote content');
    expect(fetchImpl).not.toHaveBeenCalled();
    const [url, init, deps] = mockNetGatewayFetch.mock.calls[0];
    expect(url).toBe(dialled);
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect(deps).toEqual({ session });
    expect(announced).toBe(true);
    // Released once the dial settled: nothing frameless is let through after.
    expect(isMainProcessAntDial(dialled, 'GET')).toBe(false);
  });

  test("a refused connection is Chromium's, read as undici's: 503 after the schedule", async () => {
    jest.useFakeTimers();
    mockNetGatewayFetch.mockImplementation(async (url) => {
      expect(isMainProcessAntDial(url, 'GET')).toBe(true);
      throw new Error('net::ERR_CONNECTION_REFUSED');
    });
    const pending = handleBzzRequest(request(`bzz://${HASH}/x`), { session });
    await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS.reduce((a, b) => a + b));
    const res = await pending;
    expect(mockNetGatewayFetch).toHaveBeenCalledTimes(10);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: 503, message: 'bee gateway unreachable' });
    expect(isMainProcessAntDial(`${REMOTE}/bzz/${HASH}/x`, 'GET')).toBe(false);
  });

  test('an onion Ant the session would resolve DIRECT is never dialled, and is retried', async () => {
    jest.useFakeTimers();
    getAntApiUrl.mockReturnValue('http://antnode.onion:1633');
    mockNetGatewayFetch
      .mockRejectedValueOnce(new OnionGateRefusal('not routed'))
      .mockResolvedValueOnce(new Response('over tor'));
    const pending = handleBzzRequest(request(`bzz://${HASH}/x`), { session });
    await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    await expect((await pending).text()).resolves.toBe('over tor');
  });

  test('a HEAD is announced as a HEAD: an announcement names the method its dial sends', async () => {
    const dialled = `${REMOTE}/bzz/${HASH}/x`;
    const seen = {};
    mockNetGatewayFetch.mockImplementation(async (url, init) => {
      for (const method of ['GET', 'HEAD', 'POST'])
        seen[method] = isMainProcessAntDial(url, method);
      expect(init.method).toBe('HEAD');
      return new Response(null);
    });
    const res = await handleBzzRequest(
      { ...request(`bzz://${HASH}/x`), method: 'HEAD' },
      { session }
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual({ GET: false, HEAD: true, POST: false });
    expect(isMainProcessAntDial(dialled, 'HEAD')).toBe(false);
  });

  // Design 0015, point 6 (#1344): Chromium sends a request again when a
  // reused connection closes before its headers, below the guard. A write
  // goes on a write session of its own, its connections closed first, on the
  // request session's proxy: it is sent once (swarm-shell-proxy.test.js).
  describe('a POST goes once, on a write session of its own', () => {
    const SOCKS = 'SOCKS5 127.0.0.1:9150';
    const writeSource = () => ({ resolveProxy: jest.fn(async () => SOCKS) });
    const post = (source, body, extra = {}) =>
      antBackend({ session: source }).request({
        path: '/bzz?name=site.tar',
        method: 'POST',
        headers: new Headers({ 'content-type': 'application/x-tar' }),
        body,
        signal: new AbortController().signal,
        headersTimeoutMs: null,
        ...extra,
      });

    beforeEach(() => {
      mockWriteSessions.length = 0;
    });

    test("on the request session's proxy, connections closed, its own guard admitting it alone, the stream written by the stack", async () => {
      const dialled = `${REMOTE}/bzz?name=site.tar`;
      const source = writeSource();
      const body = new ReadableStream({ pull: (controller) => controller.close() });
      const seen = {};
      // What the write session's guard lets through, asked as Chromium would.
      const sends = (ses, method, url) =>
        new Promise((resolve) => ses.guard({ method, url }, ({ cancel }) => resolve(!cancel)));
      mockNetGatewayFetch.mockImplementation(async (url, init, deps) => {
        for (const method of ['GET', 'HEAD', 'POST'])
          seen[method] = isMainProcessAntDial(url, method);
        seen.init = init;
        seen.proxy = await deps.session.resolveProxy(url);
        seen.guard = {
          get: await sends(deps.session, 'GET', url),
          other: await sends(deps.session, 'POST', `${REMOTE}/bzz?name=other.tar`),
          write: await sends(deps.session, 'POST', url),
          again: await sends(deps.session, 'POST', url),
        };
        return new Response('{"reference":"ab"}', { status: 201 });
      });
      const fetchImpl = jest.fn();

      const res = await antBackend({ session: source, fetchImpl }).request({
        path: '/bzz?name=site.tar',
        method: 'POST',
        headers: new Headers({ 'content-type': 'application/x-tar' }),
        body,
        signal: new AbortController().signal,
        headersTimeoutMs: null,
      });
      expect(res.status).toBe(201);
      await expect(res.json()).resolves.toEqual({ reference: 'ab' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(mockWriteSessions).toHaveLength(1);
      const [ses] = mockWriteSessions;
      const [url, init, deps] = mockNetGatewayFetch.mock.calls[0];
      expect(url).toBe(dialled);
      expect(deps).toEqual({ session: ses, onRequest: expect.any(Function) });
      expect(source.resolveProxy).toHaveBeenCalledWith(dialled);
      expect(seen.proxy).toBe(SOCKS);
      expect(ses.closeAllConnections).toHaveBeenCalledTimes(1);
      // Its own guard admits the write once, and nothing else; nothing is
      // announced to the request session's Ant guard.
      expect(seen.guard).toEqual({ get: false, other: false, write: true, again: false });
      expect(ses.setSpellCheckerLanguages).toHaveBeenCalledWith([]);
      expect(seen).toMatchObject({ GET: false, HEAD: false, POST: false });
      expect(seen.init).toMatchObject({ method: 'POST', redirect: 'manual', body });
      expect(init.duplex).toBeUndefined();
    });

    test('whole bytes, or none, go as they are: a new connection is what stops the resend', async () => {
      const source = writeSource();
      const bodies = [];
      mockNetGatewayFetch.mockImplementation(async (_url, init) => {
        bodies.push(init.body);
        return new Response(null, { status: 201 });
      });
      const bytes = new Uint8Array([1, 2, 3]);
      await post(source, bytes);
      await post(source, null);
      expect(bodies).toEqual([bytes, undefined]);
      expect(bodies[0]).toBe(bytes);
    });

    test("it holds its session until its reply's body is over; the next write closes the connection it left", async () => {
      const source = writeSource();
      mockNetGatewayFetch.mockImplementation(
        async () => new Response('{"reference":"ab"}', { status: 201 })
      );
      const first = await post(source, new Uint8Array(1));
      // The first reply is unread: a second write needs a session of its own.
      const second = await post(source, new Uint8Array(1));
      expect(mockWriteSessions).toHaveLength(2);
      await first.text();
      await second.body.cancel();
      // Both back: a third write takes one of them, its connections closed again.
      await post(source, new Uint8Array(1)).then((res) => res.text());
      expect(mockWriteSessions).toHaveLength(2);
      const closes = mockWriteSessions.map((ses) => ses.closeAllConnections.mock.calls.length);
      expect(closes.sort()).toEqual([1, 2]);
    });

    test('a failed dial hands its session back', async () => {
      const source = writeSource();
      mockNetGatewayFetch.mockRejectedValueOnce(new Error('net::ERR_EMPTY_RESPONSE'));
      await expect(post(source, new Uint8Array(1))).rejects.toThrow('net::ERR_EMPTY_RESPONSE');
      mockNetGatewayFetch.mockResolvedValueOnce(new Response(null, { status: 201 }));
      await post(source, new Uint8Array(1));
      expect(mockWriteSessions).toHaveLength(1);
    });

    test('a write session that cannot be prepared fails the write undialled, its stream cancelled', async () => {
      const source = writeSource();
      let cancelled = null;
      const body = new ReadableStream({ cancel: (reason) => (cancelled = reason) });
      const pending = post(source, body);
      // The write session reads back another proxy than its request session's.
      while (mockWriteSessions.length === 0) await Promise.resolve();
      mockWriteSessions[0].resolveProxy.mockResolvedValueOnce('DIRECT');
      await expect(pending).rejects.toMatchObject({
        name: 'AntNotDialled',
        message: expect.stringContaining('not dialled'),
      });
      expect(mockNetGatewayFetch).not.toHaveBeenCalled();
      expect(cancelled).toBeInstanceOf(Error);
    });

    test('a read stays on the request session, announced as it dials', async () => {
      let deps = null;
      let announced = null;
      mockNetGatewayFetch.mockImplementation(async (url, _init, d) => {
        deps = d;
        announced = isMainProcessAntDial(url, 'GET');
        return new Response('chunk');
      });
      await antBackend({ session }).request({
        path: `/chunks/${HASH}`,
        method: 'GET',
        signal: new AbortController().signal,
      });
      expect(deps).toEqual({ session });
      expect(announced).toBe(true);
      expect(mockWriteSessions).toHaveLength(0);
    });

    // Codex round 2 on #1369: a write that ends before its session is ready
    // has no request, and never gets one.
    describe('a write that ends before it was dialled', () => {
      const { MAX_WRITE_SESSIONS } = jest.requireActual('./ant-write-sessions');
      // A reply whose body never ends: its write holds its session.
      const openReply = () =>
        new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 201 });

      test(`while it waits for one of the ${MAX_WRITE_SESSIONS} sessions, all held: not dialled, the abort its cause`, async () => {
        const source = writeSource();
        mockNetGatewayFetch.mockImplementation(async () => openReply());
        const held = [];
        for (let n = 0; n < MAX_WRITE_SESSIONS; n++)
          held.push(await post(source, new Uint8Array(1)));
        expect(mockNetGatewayFetch).toHaveBeenCalledTimes(MAX_WRITE_SESSIONS);
        const cancel = new AbortController();
        let cancelled = null;
        const body = new ReadableStream({ cancel: (reason) => (cancelled = reason) });
        const queued = post(source, body, { signal: cancel.signal });
        await new Promise(setImmediate);
        cancel.abort();
        try {
          await expect(queued).rejects.toMatchObject({
            name: 'AntNotDialled',
            code: 'ERR_ANT_NOT_DIALLED',
            cause: expect.objectContaining({ name: 'AbortError' }),
          });
          expect(mockNetGatewayFetch).toHaveBeenCalledTimes(MAX_WRITE_SESSIONS);
          expect(mockWriteSessions).toHaveLength(MAX_WRITE_SESSIONS);
          expect(cancelled).not.toBeNull();
        } finally {
          // A session coming back later dials nothing for it.
          for (const reply of held) await reply.body.cancel();
          await new Promise(setImmediate);
        }
        expect(mockNetGatewayFetch).toHaveBeenCalledTimes(MAX_WRITE_SESSIONS);
      });

      test('while its session is prepared: not dialled, at once, and not once the preparation ends', async () => {
        let lookedUp;
        const source = {
          resolveProxy: jest.fn(() => new Promise((resolve) => (lookedUp = resolve))),
        };
        const cancel = new AbortController();
        const pending = post(source, new Uint8Array(1), { signal: cancel.signal });
        while (!lookedUp) await new Promise(setImmediate);
        cancel.abort();
        try {
          await expect(pending).rejects.toMatchObject({ name: 'AntNotDialled' });
        } finally {
          // The preparation ends, and its abandoned dial settles.
          lookedUp('DIRECT');
          await new Promise(setImmediate);
          await new Promise(setImmediate);
        }
        expect(mockNetGatewayFetch).not.toHaveBeenCalled();
        expect(abandonedAntDials()).toBe(0);
      });

      test('before its request exists (the onion gate still asking), not dialled either', async () => {
        const source = writeSource();
        // The transport waits on the write session's lookup, the request not made yet.
        mockNetGatewayFetch.mockImplementation(
          (_url, init) =>
            new Promise((_resolve, reject) =>
              init.signal.addEventListener('abort', () => reject(init.signal.reason))
            )
        );
        const cancel = new AbortController();
        const pending = post(source, new Uint8Array(1), { signal: cancel.signal });
        while (mockNetGatewayFetch.mock.calls.length === 0) await new Promise(setImmediate);
        cancel.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AntNotDialled' });
      });

      test('once dialled, its end is the abort itself: it may have been sent', async () => {
        const source = writeSource();
        // The transport makes the request (`onRequest`), which the node never answers.
        mockNetGatewayFetch.mockImplementation((_url, init, deps) => {
          deps.onRequest();
          return new Promise((_resolve, reject) =>
            init.signal.addEventListener('abort', () => reject(init.signal.reason))
          );
        });
        const cancel = new AbortController();
        const pending = post(source, new Uint8Array(1), { signal: cancel.signal });
        while (mockNetGatewayFetch.mock.calls.length === 0) await new Promise(setImmediate);
        cancel.abort();
        const err = await pending.catch((e) => e);
        expect(err.name).toBe('AbortError');
      });
    });

    test("a PUT (ant-storage-api's swap switch) goes the same way; another write method is refused undialled", async () => {
      const source = writeSource();
      const seen = [];
      mockNetGatewayFetch.mockImplementation(async (url, init, deps) => {
        seen.push({
          url,
          method: init.method,
          session: deps.session,
          announced: ['GET', 'HEAD', 'POST', 'PUT'].some((m) => isMainProcessAntDial(url, m)),
        });
        return new Response('{"swapEnabled":true}', { status: 200 });
      });
      const send = (method) =>
        antBackend({ session: source }).request({
          path: '/v0/settlement/swap',
          method,
          headers: { 'Content-Type': 'application/json' },
          body: new TextEncoder().encode('{"swapEnabled":true}'),
          signal: new AbortController().signal,
          headersTimeoutMs: null,
        });
      await expect((await send('PUT')).json()).resolves.toEqual({ swapEnabled: true });
      expect(seen).toEqual([
        {
          url: `${REMOTE}/v0/settlement/swap`,
          method: 'PUT',
          session: mockWriteSessions[0],
          announced: false,
        },
      ]);
      expect(source.resolveProxy).toHaveBeenCalledWith(`${REMOTE}/v0/settlement/swap`);
      for (const method of ['DELETE', 'PATCH']) {
        await expect(send(method)).rejects.toThrow(
          `a write session carries a POST or a PUT (got ${method})`
        );
      }
      expect(seen).toHaveLength(1);
      expect(mockWriteSessions).toHaveLength(1);
    });
  });

  test('a body on a GET is refused before anything is announced or dialled', async () => {
    await expect(
      antBackend({ session }).request({
        path: `/chunks/${HASH}`,
        method: 'GET',
        body: new Uint8Array(1),
        signal: new AbortController().signal,
      })
    ).rejects.toThrow('a GET request cannot carry a body');
    expect(mockNetGatewayFetch).not.toHaveBeenCalled();
  });

  test("a loopback Ant keeps Node's fetch, outside the session", async () => {
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
    const fetchImpl = jest.fn(async () => new Response('local'));
    const res = await handleBzzRequest(request(`bzz://${HASH}/x`), { session, fetchImpl });
    await expect(res.text()).resolves.toBe('local');
    expect(mockNetGatewayFetch).not.toHaveBeenCalled();
  });

  test('the backend is captured with its mode, and the core learns no URL', () => {
    expect(antBackend().ref).toEqual({ ant: 'bundled', up: true });
    getAntApiUrl.mockReturnValue(null);
    expect(antBackend().ref).toEqual({ ant: 'bundled', up: false });
  });
});

// The remote Ant's dial is waited on only while its attempt lives: the
// header deadline, the page's abort and the session's close each end the
// wait at once, even while the session's proxy lookup ignores them. That
// work is abandoned: what it brings is discarded, and it is bounded.
describe("a remote Ant's dial is bounded by its attempt", () => {
  const ONION = 'http://antnode.onion:1633';
  const session = { id: 'the request session' };
  const held = () => {
    let settle;
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, ...settle };
  };
  const request = (signal) => ({
    url: `bzz://${HASH}/x`,
    method: 'GET',
    headers: new Headers({ accept: '*/*' }),
    body: null,
    signal: signal ?? new AbortController().signal,
  });

  beforeEach(() => {
    mockNetGatewayFetch.mockReset();
    mockNetRequest.mockClear();
    getAntApiUrl.mockReturnValue(ONION);
  });
  afterEach(() => {
    getAntApiUrl.mockReturnValue('http://127.0.0.1:1633');
    jest.useRealTimers();
  });

  test('a proxy wait spanning the header deadline ends the attempt; a late answer is discarded', async () => {
    jest.useFakeTimers();
    const stalled = held();
    mockNetGatewayFetch
      .mockImplementationOnce(() => stalled.promise)
      .mockResolvedValueOnce(new Response('second attempt'));
    const dialled = `${ONION}/bzz/${HASH}/x`;

    const pending = handleBzzRequest(request(), { session });
    while (mockNetGatewayFetch.mock.calls.length === 0) await Promise.resolve();
    expect(isMainProcessAntDial(dialled, 'GET')).toBe(true);
    await jest.advanceTimersByTimeAsync(BZZ_HEADERS_MS);
    // The attempt is over though its transport isn't: abandoned, unannounced.
    expect(abandonedAntDials()).toBe(1);
    expect(isMainProcessAntDial(dialled, 'GET')).toBe(false);
    await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    await expect((await pending).text()).resolves.toBe('second attempt');

    let lateCancelled = false;
    stalled.resolve(new Response(new ReadableStream({ cancel: () => (lateCancelled = true) })));
    await jest.advanceTimersByTimeAsync(0);
    expect(lateCancelled).toBe(true);
    expect(abandonedAntDials()).toBe(0);
  });

  test("the page's abort settles a pending proxy wait at once", async () => {
    const stalled = held();
    mockNetGatewayFetch.mockImplementation(() => stalled.promise);
    const page = new AbortController();
    const pending = handleBzzRequest(request(page.signal), { session });
    while (mockNetGatewayFetch.mock.calls.length === 0) await Promise.resolve();
    page.abort();
    const res = await pending;
    expect(res.status).toBe(502);
    expect(isMainProcessAntDial(`${ONION}/bzz/${HASH}/x`, 'GET')).toBe(false);
    stalled.reject(new Error('aborted'));
    await new Promise(setImmediate);
    expect(abandonedAntDials()).toBe(0);
  });

  test("the session's close settles a pending proxy wait at once", async () => {
    const stalled = held();
    mockNetGatewayFetch.mockImplementation(() => stalled.promise);
    const pending = handleBzzRequest(request(), {
      session,
      partition: 'private-proxy',
      isPrivate: true,
    });
    while (mockNetGatewayFetch.mock.calls.length === 0) await Promise.resolve();
    closeDwebSession('private-proxy');
    expect((await pending).status).toBe(502);
    stalled.reject(new Error('aborted'));
    await new Promise(setImmediate);
    expect(abandonedAntDials()).toBe(0);
  });

  test("through the real transport: a session's held proxy lookup never dials once abandoned", async () => {
    jest.useFakeTimers();
    const lookups = [];
    const lookingUp = {
      resolveProxy: () => new Promise((resolve) => lookups.push(resolve)),
    };
    mockNetGatewayFetch.mockImplementation((...args) => actualTransport.netGatewayFetch(...args));
    const page = new AbortController();
    const pending = handleBzzRequest(request(page.signal), { session: lookingUp });
    while (lookups.length === 0) await Promise.resolve();
    // The header deadline passes with the lookup still held: the next
    // attempt starts, and the page then leaves.
    await jest.advanceTimersByTimeAsync(BZZ_HEADERS_MS + RETRY_DELAYS_MS[0]);
    expect(lookups).toHaveLength(2);
    page.abort();
    expect((await pending).status).toBe(502);

    // The lookups come back routed: an aborted attempt is never dialled.
    for (const resolve of lookups) resolve('SOCKS5 127.0.0.1:9150');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockNetRequest).not.toHaveBeenCalled();
    expect(abandonedAntDials()).toBe(0);
  });

  test('abandoned dials are bounded: past the bound a new one fails at once', async () => {
    const stalled = held();
    mockNetGatewayFetch.mockImplementation(() => stalled.promise);
    const aborted = new AbortController();
    aborted.abort();
    const backend = antBackend({ session });
    const attempt = () =>
      backend
        .request({
          path: `/bzz/${HASH}/x`,
          method: 'GET',
          headers: new Headers(),
          signal: aborted.signal,
          headersTimeoutMs: BZZ_HEADERS_MS,
        })
        .catch((err) => err);
    for (let n = 0; n < MAX_ABANDONED_DIALS; n++) await attempt();
    expect(abandonedAntDials()).toBe(MAX_ABANDONED_DIALS);
    const calls = mockNetGatewayFetch.mock.calls.length;

    // Refused before any request exists: nothing of it was sent.
    expect(await attempt()).toMatchObject({
      name: 'AntNotDialled',
      code: 'ERR_ANT_NOT_DIALLED',
      message: 'too many abandoned Ant dials',
    });
    expect(mockNetGatewayFetch.mock.calls).toHaveLength(calls);
    stalled.reject(new Error('aborted'));
    await new Promise(setImmediate);
    expect(abandonedAntDials()).toBe(0);
  });
});

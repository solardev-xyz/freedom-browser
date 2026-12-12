/**
 * `bzz:` — the real handler against a fake Ant over real loopback HTTP.
 *
 * Roadmap 4.7, design 0006 ("Tests first"): before the handler's logic moves
 * into the Rust core, pin what it does today with nothing mocked between it
 * and the node but the node itself. `bzz-protocol.test.js` covers the URL and
 * redirect logic against a mocked `fetch`; here the handler registered on a
 * session (`registerBzzProtocol`) is driven with real `Request` objects and
 * talks to a fake Ant with Node's real `fetch`, so Range/206, HEAD, cancel,
 * mid-body errors and backpressure are the transport's real behaviour rather
 * than whatever a mock returns.
 *
 * Since design 0006 step 4 the handler asks the core for a plan
 * (`dweb.open`) and executes it. The core is played by
 * `test/helpers/fake-dweb-core.js`, which plans as fc-dweb does (checked
 * against the core's own vectors); only the name resolution it asks for is
 * mocked, as before. `dweb.integration.test.js` drives the real core.
 *
 * Timing cases (the retry schedule, the 30 s attempt deadline) run under
 * Jest's fake timers: the handler's own timers are fake, the sockets are not.
 */

const mockGetAntApiUrl = jest.fn();
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external' },
  getAntApiUrl: (...args) => mockGetAntApiUrl(...args),
  getService: () => ({ mode: 'bundled' }),
}));

jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mockResolveEnsContent = jest.fn();
const {
  createFakeDwebDriver,
  BZZ_RETRY_DELAYS_MS: RETRY_DELAYS_MS,
  BZZ_HEADERS_MS: ATTEMPT_TIMEOUT_MS,
  BODY_IDLE_MS,
} = require('../../../test/helpers/fake-dweb-core');
// The core's planner, resolving names through the mock.
const mockDriver = createFakeDwebDriver({
  resolveContent: (...args) => mockResolveEnsContent(...args),
});
jest.mock('../core/naming', () => ({ namingDriver: () => mockDriver }));

const { antBackend, registerBzzProtocol } = require('./bzz-protocol');
const {
  closedLoopbackPort,
  nextTurn,
  rangeResponder,
  readAll,
  readUntilError,
  startFakeHttpNode,
  streamBody,
  waitFor,
  waitUntilStable,
} = require('../../../test/helpers/fake-http-node');

const HASH = 'ab'.repeat(32);
const ETAG = '"v1"';
// 1000 distinct-ish bytes, so a wrong slice can't pass by accident.
const CONTENT = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const MIB = 1024 * 1024;

const realFetch = global.fetch;
let ant;
let handle;

const bzz = (path, init) => new Request(`bzz://${HASH}${path}`, init);

function useFakeClock() {
  // Only the handler's timers: Node's sockets and the helpers' waits stay real.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
}

// Counts the handler's fetch attempts, stamped with the (fake) clock, and how
// many are still waiting for headers. The real fetch does the work.
function instrumentFetch() {
  const attempts = { calls: [], inflight: 0 };
  global.fetch = (...args) => {
    attempts.calls.push({ at: Date.now(), url: String(args[0]) });
    attempts.inflight += 1;
    return realFetch(...args).finally(() => {
      attempts.inflight -= 1;
    });
  };
  return attempts;
}

const gaps = ({ calls }) => calls.slice(1).map((call, i) => call.at - calls[i].at);

// The handler is asleep in its backoff after `count` attempts: the last fetch
// has settled and the one timer left is the sleep.
function inBackoff(attempts, count) {
  return waitFor(
    () => attempts.calls.length === count && attempts.inflight === 0 && jest.getTimerCount() === 1,
    { what: `the backoff after attempt ${count}` }
  );
}

// After attempt `count`: nothing `delay - 1` ms into the backoff, the next
// attempt at `delay`.
async function expectNextAttemptAfter(attempts, count, delay) {
  await inBackoff(attempts, count);
  await jest.advanceTimersByTimeAsync(delay - 1);
  expect(attempts.calls).toHaveLength(count);
  await jest.advanceTimersByTimeAsync(1);
  expect(attempts.calls).toHaveLength(count + 1);
}

// Answers HEAD the way Ant does: no `Accept-Ranges` (see `withHeadAcceptRanges`).
const rangeOrigin = rangeResponder({
  content: CONTENT,
  etag: ETAG,
  contentType: 'video/mp4',
  headAcceptRanges: false,
});

beforeEach(async () => {
  ant = await startFakeHttpNode();
  mockGetAntApiUrl.mockReset();
  mockGetAntApiUrl.mockReturnValue(ant.origin);
  mockResolveEnsContent.mockReset();
  const handlers = new Map();
  registerBzzProtocol({ protocol: { handle: (scheme, fn) => handlers.set(scheme, fn) } });
  handle = handlers.get('bzz');
});

afterEach(async () => {
  jest.useRealTimers();
  global.fetch = realFetch;
  await ant.close();
});

describe('bzz: Range and conditional requests over HTTP', () => {
  beforeEach(() => ant.handle(rangeOrigin));

  test('forwards Range and passes the 206 and its Content-Range through unmodified', async () => {
    const res = await handle(bzz('/video.mp4', { headers: { Range: 'bytes=100-199' } }));

    expect(ant.requests).toHaveLength(1);
    expect(ant.requests[0].url).toBe(`/bzz/${HASH}/video.mp4`);
    expect(ant.requests[0].headers.range).toBe('bytes=100-199');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(res.headers.get('content-length')).toBe('100');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('etag')).toBe(ETAG);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT.subarray(100, 200));
  });

  test.each([
    ['an open-ended range', 'bytes=990-', 'bytes 990-999/1000', [990, 1000]],
    ['a suffix range', 'bytes=-10', 'bytes 990-999/1000', [990, 1000]],
    ['a suffix longer than the content', 'bytes=-2000', 'bytes 0-999/1000', [0, 1000]],
    [
      'a range past the end, clamped by the node',
      'bytes=995-5000',
      'bytes 995-999/1000',
      [995, 1000],
    ],
  ])('passes %s through as the node answered it', async (_label, range, contentRange, slice) => {
    const res = await handle(bzz('/video.mp4', { headers: { Range: range } }));

    expect(ant.requests[0].headers.range).toBe(range);
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(contentRange);
    expect(res.headers.get('content-length')).toBe(String(slice[1] - slice[0]));
    expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT.subarray(...slice));
  });

  test('passes a 416 through with its Content-Range and does not retry it', async () => {
    useFakeClock();
    const res = await handle(bzz('/video.mp4', { headers: { Range: 'bytes=5000-' } }));

    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */1000');
    expect(ant.requests).toHaveLength(1);
    // Answered without any backoff being scheduled.
    expect(jest.getTimerCount()).toBe(0);
  });

  test('forwards If-Range: a matching validator keeps the 206, a stale one gets the whole 200', async () => {
    const fresh = await handle(
      bzz('/video.mp4', { headers: { Range: 'bytes=0-9', 'If-Range': ETAG } })
    );
    expect(ant.requests[0].headers['if-range']).toBe(ETAG);
    expect(fresh.status).toBe(206);
    expect(fresh.headers.get('content-range')).toBe('bytes 0-9/1000');
    expect(Buffer.from(await fresh.arrayBuffer())).toEqual(CONTENT.subarray(0, 10));

    const stale = await handle(
      bzz('/video.mp4', { headers: { Range: 'bytes=0-9', 'If-Range': '"v0"' } })
    );
    expect(ant.requests[1].headers['if-range']).toBe('"v0"');
    expect(stale.status).toBe(200);
    expect(stale.headers.get('content-range')).toBeNull();
    expect(Buffer.from(await stale.arrayBuffer())).toEqual(CONTENT);
  });

  test('passes a multi-range 206 multipart/byteranges body through byte for byte', async () => {
    const res = await handle(bzz('/video.mp4', { headers: { Range: 'bytes=0-9,20-29' } }));

    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('multipart/byteranges; boundary=BOUNDARY');
    const body = Buffer.from(await res.arrayBuffer());
    // The whole multipart body, built here independently of the fake.
    const part = (start, end) => [
      Buffer.from(
        `--BOUNDARY\r\nContent-Type: video/mp4\r\nContent-Range: bytes ${start}-${end}/1000\r\n\r\n`
      ),
      CONTENT.subarray(start, end + 1),
      Buffer.from('\r\n'),
    ];
    const expected = Buffer.concat([
      ...part(0, 9),
      ...part(20, 29),
      Buffer.from('--BOUNDARY--\r\n'),
    ]);
    expect(body.equals(expected)).toBe(true);
    expect(Number(res.headers.get('content-length'))).toBe(expected.length);
  });

  test('passes a 304 for a matching If-None-Match through with no body', async () => {
    const res = await handle(bzz('/video.mp4', { headers: { 'If-None-Match': ETAG } }));

    expect(ant.requests[0].headers['if-none-match']).toBe(ETAG);
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
  });
});

// #169: the read pattern of a lazy page reader such as swarmlite's SQLite VFS
// — size the file from a 1-byte probe's Content-Range total, then read 4 KiB
// pages — against an Ant-shaped node, end to end through the handler.
describe('bzz: the single-range contract (#169) over HTTP', () => {
  const DB = Buffer.from(Array.from({ length: 64 * 1024 + 123 }, (_, i) => (i * 7) % 253));
  const PAGE = 4096;
  const dbOrigin = rangeResponder({
    content: DB,
    etag: ETAG,
    contentType: 'application/vnd.sqlite3',
    headAcceptRanges: false,
  });

  const read = (range) => handle(bzz('/db.sqlite', { headers: { Range: range } }));

  test('a 1-byte probe gives the total size, then each page read is its exact slice', async () => {
    ant.handle(dbOrigin);

    const probe = await read('bytes=0-0');
    expect(probe.status).toBe(206);
    expect(probe.headers.get('accept-ranges')).toBe('bytes');
    const total = Number(probe.headers.get('content-range').match(/^bytes 0-0\/(\d+)$/)[1]);
    expect(total).toBe(DB.length);
    expect(Buffer.from(await probe.arrayBuffer())).toEqual(DB.subarray(0, 1));

    // First page, a middle page, and the short last page.
    const lastPage = Math.floor((total - 1) / PAGE);
    for (const page of [0, 7, lastPage]) {
      const start = page * PAGE;
      const end = Math.min(start + PAGE, total) - 1;
      const res = await read(`bytes=${start}-${start + PAGE - 1}`);
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${total}`);
      expect(res.headers.get('content-length')).toBe(String(end - start + 1));
      expect(Buffer.from(await res.arrayBuffer())).toEqual(DB.subarray(start, end + 1));
    }
    expect(ant.requests.map((r) => r.headers.range)).toEqual([
      'bytes=0-0',
      'bytes=0-4095',
      'bytes=28672-32767',
      `bytes=${lastPage * PAGE}-${lastPage * PAGE + PAGE - 1}`,
    ]);
  });

  test('a ranged read retried after a cold 503 resends the same Range and gets its slice', async () => {
    ant.handle((req, res, entry) => {
      if (ant.requests.length === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('cold');
        return;
      }
      dbOrigin(req, res, entry);
    });
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = read('bytes=8192-12287');
    await expectNextAttemptAfter(attempts, 1, RETRY_DELAYS_MS[0]);
    const res = await pending;

    expect(ant.requests.map((r) => r.headers.range)).toEqual([
      'bytes=8192-12287',
      'bytes=8192-12287',
    ]);
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 8192-12287/${DB.length}`);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(DB.subarray(8192, 12288));
  });

  test('a 404 on a ranged read is final, like any other 404', async () => {
    ant.handle((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"code":404,"message":"Not Found"}');
    });
    useFakeClock();

    const res = await read('bytes=0-0');

    expect(res.status).toBe(404);
    expect(ant.requests).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
    await res.arrayBuffer();
  });
});

describe('bzz: HEAD and redirects over HTTP', () => {
  test('HEAD reaches the node as HEAD and comes back with its headers and no body', async () => {
    ant.handle(rangeOrigin);
    const res = await handle(bzz('/video.mp4', { method: 'HEAD' }));

    expect(ant.requests[0].method).toBe('HEAD');
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get('content-length')).toBe('1000');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('etag')).toBe(ETAG);
  });

  test('HEAD with a Range is answered like Ant: the whole 200, never a 206', async () => {
    ant.handle(rangeOrigin);
    const res = await handle(
      bzz('/video.mp4', { method: 'HEAD', headers: { Range: 'bytes=0-0' } })
    );

    expect(ant.requests[0].headers.range).toBe('bytes=0-0');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-range')).toBeNull();
    expect(res.headers.get('content-length')).toBe('1000');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
  });

  test("a node's own HEAD Accept-Ranges passes through as the node sent it", async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, { 'Accept-Ranges': 'none', 'Content-Length': '1000' });
      res.end();
    });
    const res = await handle(bzz('/video.mp4', { method: 'HEAD' }));

    expect(res.headers.get('accept-ranges')).toBe('none');
  });

  test.each([
    ['a GET 200', 'GET', 200],
    ['a HEAD 404', 'HEAD', 404],
    ['a HEAD 304', 'HEAD', 304],
  ])('Accept-Ranges is not added to %s', async (_label, method, status) => {
    ant.handle((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 304 || method === 'HEAD' ? undefined : 'body');
    });
    const res = await handle(bzz('/x', { method }));

    expect(res.status).toBe(status);
    expect(res.headers.get('accept-ranges')).toBeNull();
    if (res.body) await res.arrayBuffer();
  });

  test('canonicalises a directory redirect into bzz: space and drops (cancels) its body', async () => {
    mockResolveEnsContent.mockResolvedValue({
      type: 'ok',
      protocol: 'bzz',
      decoded: HASH,
      uri: `bzz://${HASH}`,
    });
    // Ant's directory canonicalisation, written in its own gateway URL space.
    // The body never ends, so only a cancel can finish this response.
    ant.handle((_req, res, entry) => {
      res.writeHead(308, {
        Location: `/bzz/${HASH}/blog/`,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(1024 * MIB),
      });
      streamBody(entry);
    });

    const res = await handle(new Request('bzz://meinhard.eth/blog'));

    expect(mockResolveEnsContent).toHaveBeenCalledWith('meinhard.eth');
    expect(ant.requests.map((r) => r.url)).toEqual([`/bzz/${HASH}/blog`]);
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('./blog/');
    expect(new URL(res.headers.get('location'), 'bzz://meinhard.eth/blog').href).toBe(
      'bzz://meinhard.eth/blog/'
    );
    // The rewritten redirect describes the empty body it carries now.
    expect(res.body).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    // …and the upstream body was cancelled, not left streaming into nothing.
    await waitFor(() => ant.requests[0].closed, { what: 'the redirect body to be cancelled' });
    expect(ant.requests[0].aborted).toBe(true);
  });

  test('passes a cross-origin redirect through untouched, body and all, and never follows it', async () => {
    ant.handle((_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/elsewhere', 'Content-Length': '5' });
      res.end('moved');
    });

    const res = await handle(bzz('/x'));

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://127.0.0.1:9/elsewhere');
    expect(res.headers.get('content-length')).toBe('5');
    await expect(res.text()).resolves.toBe('moved');
    expect(ant.requests).toHaveLength(1);
  });
});

describe('bzz: header policy over HTTP', () => {
  // What a page may send on (O-2, #429): content negotiation, validators,
  // Range, User-Agent. Values must arrive verbatim.
  const ALLOWED = {
    Accept: 'video/*',
    'Accept-Encoding': 'gzip',
    'Accept-Language': 'de',
    'If-Match': '"m"',
    'If-Modified-Since': 'Tue, 01 Sep 2026 00:00:00 GMT',
    'If-None-Match': '"n"',
    'If-Range': '"r"',
    'If-Unmodified-Since': 'Wed, 02 Sep 2026 00:00:00 GMT',
    'User-Agent': 'FreedomTest/1.0',
  };
  // What must never reach the node: credentials, page identity, and every
  // node-authority `Swarm-*` header (ACT, stamps, pinning, tags …).
  const DROPPED = {
    Authorization: 'Bearer secret',
    Cookie: 'session=1',
    Origin: 'https://evil.example',
    Referer: 'https://evil.example/page',
    'Content-Type': 'application/json',
    'Proxy-Authorization': 'Basic eA==',
    'Sec-Fetch-Dest': 'document',
    'Swarm-Act': 'true',
    'Swarm-Act-History-Address': 'ff',
    'Swarm-Act-Publisher': '02ab',
    'Swarm-Cache': 'false',
    'Swarm-Pin': 'true',
    'Swarm-Postage-Batch-Id': 'deadbeef',
    'Swarm-Tag': '1',
    'X-Custom': '1',
    'X-Forwarded-For': '10.0.0.1',
  };
  const HINTS = {
    'swarm-chunk-retrieval-timeout': '30s',
    'swarm-redundancy-strategy': '3',
    'swarm-redundancy-fallback-mode': 'true',
  };
  // Set by Node's HTTP client itself, never from the page's values. The fetch
  // spec has it add `Cache-Control`/`Pragma: no-cache` to any request that
  // carries an `If-*` validator.
  const CLIENT_OWN = new Set(['host', 'connection', 'sec-fetch-mode', 'cache-control', 'pragma']);

  test('forwards only the allowlist, verbatim, plus the retrieval hints', async () => {
    const res = await handle(
      bzz('/x', {
        headers: {
          ...ALLOWED,
          ...DROPPED,
          Host: 'evil.example',
          // A page cannot loosen the hints the handler sets.
          'Swarm-Chunk-Retrieval-Timeout': '999h',
          'Swarm-Redundancy-Strategy': '0',
          'Swarm-Redundancy-Fallback-Mode': 'false',
        },
      })
    );
    await res.arrayBuffer();
    const seen = ant.requests[0].headers;

    for (const [name, value] of Object.entries(ALLOWED)) {
      expect([name, seen[name.toLowerCase()]]).toEqual([name, value]);
    }
    for (const [name, value] of Object.entries(HINTS)) {
      expect([name, seen[name]]).toEqual([name, value]);
    }
    for (const name of Object.keys(DROPPED)) {
      expect([name, seen[name.toLowerCase()]]).toEqual([name, undefined]);
    }
    expect(seen.host).toBe(`127.0.0.1:${ant.port}`);
    const allowed = new Set([
      ...Object.keys(ALLOWED).map((name) => name.toLowerCase()),
      ...Object.keys(HINTS),
      ...CLIENT_OWN,
    ]);
    expect(Object.keys(seen).filter((name) => !allowed.has(name))).toEqual([]);
  });

  test('forwards Range alongside the allowlist', async () => {
    ant.handle(rangeOrigin);
    await (await handle(bzz('/video.mp4', { headers: { Range: 'bytes=1-2' } }))).arrayBuffer();
    expect(ant.requests[0].headers.range).toBe('bytes=1-2');
  });

  // O-12 (#439): an external Ant's cookies and service-worker scope never
  // reach the bzz:// page, whatever the status and method.
  test.each([
    ['a 200', {}, 200],
    ['a HEAD', { method: 'HEAD' }, 200],
    ['a 206', { headers: { Range: 'bytes=0-9' } }, 206],
    ['a 304', { headers: { 'If-None-Match': ETAG } }, 304],
  ])('strips page-state headers from %s and keeps everything else', async (_l, init, status) => {
    ant.handle((req, res) => {
      res.setHeader('Set-Cookie', ['track=1; Path=/', 'other=2']);
      res.setHeader('Set-Cookie2', 'legacy=1');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-Ant-Header', 'kept');
      rangeOrigin(req, res);
    });

    const res = await handle(bzz('/video.mp4', init));

    expect(res.status).toBe(status);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('set-cookie2')).toBeNull();
    expect(res.headers.get('service-worker-allowed')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('x-ant-header')).toBe('kept');
    expect(res.headers.get('etag')).toBe(ETAG);
    if (status === 200 && !init.method) {
      expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT);
    } else if (status === 206) {
      expect(res.headers.get('content-range')).toBe('bytes 0-9/1000');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(CONTENT.subarray(0, 10));
    } else {
      expect(res.body).toBeNull();
    }
  });
});

describe('bzz: the retry loop over HTTP', () => {
  test('retries 5xx after the documented delays, then serves the answer that worked', async () => {
    const statuses = [500, 502, 503, 504];
    ant.handle((_req, res) => {
      const status = statuses.shift() || 200;
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(status === 200 ? 'served' : `status ${status}`);
    });
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = handle(bzz('/x'));
    for (const [i, delay] of RETRY_DELAYS_MS.slice(0, 4).entries()) {
      await expectNextAttemptAfter(attempts, i + 1, delay);
    }
    const res = await pending;

    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('served');
    expect(ant.requests).toHaveLength(5);
    expect(gaps(attempts)).toEqual([500, 1000, 2000, 3000]);
  });

  // The whole schedule: 10 attempts, 51.5 s of backoff, then the outcome of
  // the last attempt. Also pins the status mapping for transport errors.
  test.each([
    [
      'a node that keeps answering 503: the last 503 is passed through',
      'busy',
      (res) => {
        expect(res.status).toBe(503);
        return expect(res.text()).resolves.toBe('still busy');
      },
    ],
    [
      'a refused connection: 503 "bee gateway unreachable"',
      'refused',
      async (res) => {
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ code: 503, message: 'bee gateway unreachable' });
      },
    ],
    [
      'a connection reset before headers: 502 "bee gateway error"',
      'reset',
      async (res) => {
        expect(res.status).toBe(502);
        expect(await res.json()).toEqual({ code: 502, message: 'bee gateway error' });
      },
    ],
  ])('%s, after the full schedule', async (_label, mode, check) => {
    if (mode === 'refused') {
      mockGetAntApiUrl.mockReturnValue(`http://127.0.0.1:${await closedLoopbackPort()}`);
    } else if (mode === 'reset') {
      ant.handle((req) => req.socket.destroy());
    } else {
      ant.handle((_req, res) => {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('still busy');
      });
    }
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = handle(bzz('/x'));
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      await expectNextAttemptAfter(attempts, i + 1, delay);
    }
    const res = await pending;

    expect(RETRY_DELAYS_MS).toEqual([500, 1000, 2000, 3000, 5000, 5000, 10000, 10000, 15000]);
    expect(attempts.calls).toHaveLength(10);
    expect(gaps(attempts)).toEqual(RETRY_DELAYS_MS);
    expect(attempts.calls[9].at - attempts.calls[0].at).toBe(51_500);
    expect(ant.requests).toHaveLength(mode === 'refused' ? 0 : 10);
    await check(res);
  });

  test('a connection reset before headers is retried like a 5xx', async () => {
    ant.handle((req, res) => {
      if (ant.requests.length === 1) {
        req.socket.destroy();
        return;
      }
      res.end('second try');
    });
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = handle(bzz('/x'));
    await expectNextAttemptAfter(attempts, 1, RETRY_DELAYS_MS[0]);
    const res = await pending;

    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('second try');
  });

  test('404 is final: one request, passed straight through', async () => {
    ant.handle((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('path address not found');
    });
    useFakeClock();

    const res = await handle(bzz('/missing.js'));

    expect(res.status).toBe(404);
    await expect(res.text()).resolves.toBe('path address not found');
    expect(ant.requests).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('cancelling the request during the backoff ends it at once', async () => {
    ant.handle((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('busy');
    });
    const attempts = instrumentFetch();
    useFakeClock();
    const controller = new AbortController();

    const pending = handle(bzz('/x', { signal: controller.signal }));
    await inBackoff(attempts, 1);
    const sleptAt = Date.now();
    controller.abort();
    const res = await pending;

    // No fake time had to pass, and the backoff timer is gone.
    expect(Date.now()).toBe(sleptAt);
    expect(jest.getTimerCount()).toBe(0);
    expect(attempts.calls).toHaveLength(1);
    expect(ant.requests).toHaveLength(1);
    // What comes back is the last 503's head, its body cancelled before the
    // loop went to sleep, so it carries none (every answer goes through the
    // response operations, and a cancelled body can't be re-streamed). Nobody
    // reads it: the request it answers is gone.
    expect(res.status).toBe(503);
    expect(res.body).toBeNull();
  });

  test("a retried attempt's body is cancelled before the backoff, freeing its connection", async () => {
    ant.handle((_req, res, entry) => {
      if (ant.requests.length === 1) {
        // A 503 whose body never ends: only a cancel can finish it.
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        streamBody(entry);
        return;
      }
      res.end('second try');
    });
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = handle(bzz('/x'));
    await inBackoff(attempts, 1);
    // Still asleep, and the first response is already torn down.
    await waitFor(() => ant.requests[0].closed, { what: 'the 503 body to be cancelled' });
    expect(ant.requests[0].aborted).toBe(true);
    expect(attempts.calls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    const res = await pending;
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('second try');
  });

  test('cancelling while an attempt waits for headers aborts it and does not retry', async () => {
    ant.handle(() => {}); // never answers
    const controller = new AbortController();

    const pending = handle(bzz('/x', { signal: controller.signal }));
    await waitFor(() => ant.requests.length === 1, { what: 'the attempt to reach the node' });
    controller.abort();
    const res = await pending;

    await waitFor(() => ant.requests[0].closed, { what: 'the attempt to be aborted' });
    expect(ant.requests[0].aborted).toBe(true);
    expect(ant.requests).toHaveLength(1);
    // TODAY: the AbortError maps to the generic 502; nobody reads it.
    expect(res.status).toBe(502);
  });
});

describe('bzz: the 30 s attempt deadline over HTTP', () => {
  test('aborts an attempt with no headers after exactly 30 s, then retries it', async () => {
    ant.handle((_req, res) => {
      if (ant.requests.length === 1) return; // accepted, never answered
      res.end('second try');
    });
    const attempts = instrumentFetch();
    useFakeClock();

    const pending = handle(bzz('/x'));
    await waitFor(() => ant.requests.length === 1, { what: 'the first attempt' });
    await jest.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS - 1);
    await nextTurn(20);
    expect(ant.requests[0].closed).toBe(false);
    expect(attempts.inflight).toBe(1);

    await jest.advanceTimersByTimeAsync(1);
    await waitFor(() => ant.requests[0].closed, { what: 'the stalled attempt to be aborted' });
    expect(ant.requests[0].aborted).toBe(true);
    await expectNextAttemptAfter(attempts, 1, RETRY_DELAYS_MS[0]);
    const res = await pending;

    expect(ATTEMPT_TIMEOUT_MS).toBe(30_000);
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('second try');
  });

  // Design 0006 deviation `body-idle`: the body's own clock runs only while a
  // read is pending, so a reader that has paused (a paused video) is never
  // cut off; see the next case for a read left pending.
  test('stops applying once headers arrive: a paused reader is never timed out', async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, { 'Content-Length': '200000' });
      res.write(Buffer.alloc(1000, 0x61));
    });
    useFakeClock();

    const res = await handle(bzz('/x'));
    const reader = res.body.getReader();
    const first = await reader.read();

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await nextTurn(20);
    expect(ant.requests[0].closed).toBe(false);

    ant.requests[0].res.end(Buffer.alloc(199_000, 0x62));
    const rest = await readAll(reader);
    expect(first.value.byteLength + rest.length).toBe(200_000);
  });

  // Design 0006 deviation `body-idle`: today a body that stops mid-way, with a
  // read pending, hangs; now it fails as truncated after 60 s and the
  // upstream is aborted.
  test('a read left pending for 60 s fails the body as truncated and aborts the upstream', async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, { 'Content-Length': '200000' });
      res.write(Buffer.alloc(1000, 0x61));
    });
    useFakeClock();

    const res = await handle(bzz('/x'));
    const reader = res.body.getReader();
    await reader.read();
    const stalled = readUntilError(reader);
    await nextTurn(20);
    await jest.advanceTimersByTimeAsync(BODY_IDLE_MS - 1);
    expect(ant.requests[0].closed).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    const { error } = await stalled;
    expect(error.name).toBe('BodyIdleError');
    await waitFor(() => ant.requests[0].closed, { what: 'the upstream to be aborted' });
    expect(ant.requests[0].aborted).toBe(true);
  });
});

describe('bzz: mid-body over HTTP', () => {
  test('cancelling the body stops the upstream transfer', async () => {
    ant.handle((_req, res, entry) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      streamBody(entry);
    });

    const res = await handle(bzz('/video.mp4'));
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();

    await waitFor(() => ant.requests[0].closed, { what: 'the upstream to stop' });
    expect(ant.requests[0].aborted).toBe(true);
  });

  // TODAY: `fetchOnce` unhooks the request's signal as soon as the headers are
  // in (bzz-protocol.js `finally`), so after that only a body cancel stops the
  // transfer; the request's own abort no longer reaches it.
  test('TODAY: aborting the request after its headers does not reach the upstream body', async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('first ');
    });
    const controller = new AbortController();

    const res = await handle(bzz('/x', { signal: controller.signal }));
    const reader = res.body.getReader();
    await reader.read();
    controller.abort();
    await nextTurn(20);

    expect(ant.requests[0].closed).toBe(false);
    ant.requests[0].res.end('second');
    await expect(readAll(reader).then(String)).resolves.toBe('second');
  });

  test.each([
    ['with a Content-Length', { 'Content-Length': '100000' }],
    ['chunked', {}],
  ])(
    'an upstream that dies mid-body (%s) errors the stream: truncated, not a short success',
    async (_label, headers) => {
      ant.handle((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', ...headers });
        res.write(Buffer.alloc(10_000, 0x61), () => req.socket.destroy());
      });

      const res = await handle(bzz('/file.bin'));
      expect(res.status).toBe(200);
      const { bytes, error } = await readUntilError(res.body.getReader());

      // Node's fetch lives in another realm, so compare by name.
      expect(error.name).toBe('TypeError');
      expect(error.message).toBe('terminated');
      expect(bytes).toBeLessThanOrEqual(10_000);
      // No retry once the headers were in.
      expect(ant.requests).toHaveLength(1);
    }
  );
});

describe('bzz: backpressure over HTTP', () => {
  test('a paused reader holds the node back instead of the handler buffering the body', async () => {
    const TOTAL = 64 * MIB;
    ant.handle((_req, res, entry) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(TOTAL),
      });
      streamBody(entry, { total: TOTAL });
    });

    const res = await handle(bzz('/big.bin'));
    const reader = res.body.getReader();
    const first = await reader.read();
    const sentWhilePaused = await waitUntilStable(() => ant.requests[0].bytesSent);

    // Generous: loopback socket buffers (a few MiB) plus the HTTP client's
    // queue. What matters is that it is bounded, far below the body.
    expect(sentWhilePaused).toBeLessThan(16 * MIB);
    expect(ant.requests[0].closed).toBe(false);

    // Nothing was lost: the rest arrives once the reader resumes.
    let received = first.value.byteLength;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    expect(received).toBe(TOTAL);
  });
});

// A streamed upload to the bundled node (the core's `swarm.body`, which
// swarm-shell.js's Upload pipes through `antBackend().request`), on Node's
// http client (loopback-upload.js; freedom-core design 0015, The
// transport). Not on Node's fetch: undici clones a request whose redirect
// mode isn't 'error', and the clone tees the body, whose branch the
// original keeps is never read and holds every chunk until the dial ends, a
// whole copy of the upload in main past its charge (design 0011, "Measured,
// not assumed"; test-e2e/page-swarm-publish.spec.js measures it); under
// 'error' a node's 3xx fails the dial, where 0015 wants its status to reach
// the core (`session-transport`).
describe('bzz: a streamed upload to the bundled node over HTTP', () => {
  const CHUNK = 64 * 1024;
  // Every chunk the stream hands out, `chunkBytes` each, held weakly: what
  // is still alive is what something kept.
  const pulled = (chunks, { chunkBytes = CHUNK, onCancel = () => {} } = {}) => {
    const handed = [];
    const stream = new ReadableStream(
      {
        pull(controller) {
          if (handed.length >= chunks) {
            controller.close();
            return;
          }
          const chunk = new Uint8Array(chunkBytes).fill(handed.length + 1);
          handed.push(new WeakRef(chunk));
          controller.enqueue(chunk);
        },
        cancel: (reason) => onCancel(reason),
      },
      { highWaterMark: 0 }
    );
    return { stream, handed };
  };
  const upload = (body, { fetchImpl = realFetch, signal = new AbortController().signal, headers } = {}) =>
    antBackend({ fetchImpl }).request({
      path: '/bzz?name=site.tar',
      method: 'POST',
      headers: headers || new Headers({ 'content-type': 'application/x-tar' }),
      body,
      signal,
      headersTimeoutMs: null,
    });
  // The real fetch, each dial it was given kept.
  const spiedFetch = () => {
    const inits = [];
    return { inits, fetchImpl: (url, init) => (inits.push(init), realFetch(url, init)) };
  };
  // A node that reads the whole body, then answers `status` with `body`.
  const answering = (status, headers = {}, body = '') => {
    const seen = { bytes: 0 };
    ant.handle((req, res) => {
      req.on('data', (chunk) => (seen.bytes += chunk.length));
      req.on('end', () => {
        res.writeHead(status, headers);
        res.end(body);
      });
    });
    return seen;
  };

  test("goes chunked on Node's http client, not fetch, and its answer comes back", async () => {
    const seen = answering(201, { 'Content-Type': 'application/json', 'swarm-tag': '7' }, '{"reference":"ab"}');
    const { inits, fetchImpl } = spiedFetch();

    const res = await upload(pulled(8).stream, { fetchImpl });
    expect([res.status, res.statusText, res.headers.get('swarm-tag')]).toEqual([201, 'Created', '7']);
    await expect(res.json()).resolves.toEqual({ reference: 'ab' });
    expect(seen.bytes).toBe(8 * CHUNK);
    expect(inits).toHaveLength(0);
    const { headers } = ant.requests[0];
    expect([headers['transfer-encoding'], headers['content-length']]).toEqual(['chunked', undefined]);
    expect([headers['content-type'], ant.requests[0].method, ant.requests[0].url]).toEqual([
      'application/x-tar',
      'POST',
      '/bzz?name=site.tar',
    ]);
  });

  // Main holds the one chunk being written: once the node has the whole
  // body, and before it answers, every chunk sent is garbage. A teeing
  // transport (fetch under 'manual' or 'follow') keeps them all until the
  // dial ends.
  test('holds no second copy of the body: no chunk outlives its write', async () => {
    const v8 = require('v8');
    v8.setFlagsFromString('--expose-gc');
    const gc = require('vm').runInNewContext('gc');
    const CHUNKS = 64;
    const BIG = 256 * 1024;
    let received = 0;
    let taken;
    const allTaken = new Promise((resolve) => (taken = resolve));
    let answer;
    ant.handle((req, res) => {
      req.on('data', (chunk) => (received += chunk.length));
      req.on('end', () => {
        answer = () => {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end('{"reference":"ab"}');
        };
        taken();
      });
    });
    const body = pulled(CHUNKS, { chunkBytes: BIG });

    const dial = upload(body.stream);
    await allTaken;
    expect(received).toBe(CHUNKS * BIG);
    let alive = CHUNKS;
    for (let round = 0; round < 5 && alive > 1; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
      alive = body.handed.filter((ref) => ref.deref() !== undefined).length;
    }
    expect({ handed: body.handed.length, alive: alive <= 1 }).toEqual({ handed: CHUNKS, alive: true });
    answer();
    const res = await dial;
    expect(res.status).toBe(201);
    await res.text();
  });

  test.each([301, 302, 303, 307, 308])(
    'a %i answer reaches the caller as its status, its Location never dialled',
    async (status) => {
      const elsewhere = await startFakeHttpNode();
      try {
        const seen = answering(status, { Location: `${elsewhere.origin}/bzz?name=site.tar` });
        const { inits, fetchImpl } = spiedFetch();

        const res = await upload(pulled(4).stream, { fetchImpl });
        expect([res.status, res.headers.get('location')]).toEqual([status, `${elsewhere.origin}/bzz?name=site.tar`]);
        expect(await res.text()).toBe('');
        expect(seen.bytes).toBe(4 * CHUNK);
        expect(inits).toHaveLength(0);
        expect(ant.requests).toHaveLength(1);
        expect(elsewhere.requests).toHaveLength(0);
      } finally {
        await elsewhere.close();
      }
    }
  );

  test('pairs (swarm-shell.js\'s, the row\'s order) go in their order, as undici sends a Headers\' own', async () => {
    answering(201, {}, '{}');
    const pairs = [
      ['content-type', 'text/plain'],
      ['swarm-postage-batch-id', 'a1'.repeat(32)],
      ['swarm-pin', 'true'],
      ['swarm-deferred-upload', 'false'],
    ];
    const res = await upload(pulled(1).stream, { headers: pairs });
    await res.text();
    const raw = ant.requests[0].req.rawHeaders;
    const names = raw.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase());
    expect(names.filter((name) => pairs.some(([n]) => n === name))).toEqual(pairs.map(([n]) => n));
  });

  test("a header value's characters go one byte each, as undici sends them", async () => {
    answering(201, {}, '{}');
    const name = `caf${String.fromCharCode(0xe9)}.html`;
    const res = await upload(pulled(1).stream, {
      headers: new Headers({ 'content-type': 'application/x-tar', 'swarm-index-document': name }),
    });
    await res.text();
    // Node's server reads a header as latin1: one byte 0xE9 reads back as it.
    expect(ant.requests[0].headers['swarm-index-document']).toBe(name);
  });

  test("an answer compressed despite identity is decoded, as undici's", async () => {
    const zlib = require('zlib');
    answering(201, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' }, zlib.gzipSync('{"reference":"ab"}'));
    const res = await upload(pulled(2).stream);
    await expect(res.json()).resolves.toEqual({ reference: 'ab' });
  });

  // Electron 45.2.1's own undici (7.30.1, Node 24.22.1) decodes zstd too,
  // and fails a fetch whose answer names more than five codings
  // (loopback-upload.js `decoders`).
  test("a zstd answer is decoded, as Electron's undici decodes one", async () => {
    const zlib = require('zlib');
    answering(201, { 'Content-Encoding': 'zstd', 'Content-Type': 'application/json' }, zlib.zstdCompressSync('{"reference":"ab"}'));
    const res = await upload(pulled(2).stream);
    await expect(res.json()).resolves.toEqual({ reference: 'ab' });
  });

  // A zstd frame names its window; one past 8 MiB (RFC 9659's limit, undici
  // 8.x's ZSTD_d_windowLogMax 23) fails the answer's body, as the decoder's
  // memory isn't charged (Codex round 3 on #1400). Hand-made frames: magic,
  // a header with a window descriptor and no content size, one raw block.
  const zstdFrame = (windowDescriptor, body) =>
    Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, windowDescriptor, (body.length << 3) | 1, 0, 0]), body]);

  test('a zstd frame naming an 8 MiB window decodes; one naming 128 MiB fails its body', async () => {
    const json = Buffer.from('{"reference":"ab"}');
    answering(201, { 'Content-Encoding': 'zstd', 'Content-Type': 'application/json' }, zstdFrame(0x68, json));
    const ok = await upload(pulled(2).stream);
    await expect(ok.json()).resolves.toEqual({ reference: 'ab' });
    answering(201, { 'Content-Encoding': 'zstd', 'Content-Type': 'application/json' }, zstdFrame(0x88, json));
    const big = await upload(pulled(2).stream);
    await expect(big.arrayBuffer()).rejects.toThrow();
  });

  test.each([
    ['five gzip', ['gzip', 'gzip', 'gzip', 'gzip', 'gzip']],
    ['each coding once', ['zstd', 'gzip', 'br', 'deflate', 'x-gzip']],
  ])('five codings (%s) are decoded, last first', async (_label, codings) => {
    const zlib = require('zlib');
    const encode = {
      zstd: zlib.zstdCompressSync,
      gzip: zlib.gzipSync,
      'x-gzip': zlib.gzipSync,
      br: zlib.brotliCompressSync,
      deflate: zlib.deflateSync,
    };
    const body = codings.reduce((bytes, coding) => encode[coding](bytes), Buffer.from('{"reference":"ab"}'));
    answering(201, { 'Content-Encoding': codings.join(', '), 'Content-Type': 'application/json' }, body);
    const res = await upload(pulled(2).stream);
    await expect(res.json()).resolves.toEqual({ reference: 'ab' });
  });

  test.each([
    ['six gzip', 'gzip, gzip, gzip, gzip, gzip, gzip'],
    ['six empty', ',,,,,'],
  ])("more than five codings (%s) fail the dial as Electron's undici fails it", async (_label, contentEncoding) => {
    answering(201, { 'Content-Encoding': contentEncoding }, 'x');
    let cancelled = null;
    const body = pulled(2, { onCancel: (reason) => (cancelled = reason) });
    await expect(upload(body.stream)).rejects.toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { message: 'too many content-encodings in response: 6, maximum allowed is 5' },
    });
    expect(ant.requests).toHaveLength(1);
    // The body was sent whole before the answer: nothing left to cancel.
    expect(cancelled).toBeNull();
  });

  test("an answer before the whole body went: the rest is cancelled, never drained, once the answer's over", async () => {
    ant.handle((req, res) => {
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.end('too big');
    });
    let cancelled = null;
    const body = pulled(4_000, { onCancel: (reason) => (cancelled = reason ?? 'cancelled') });

    const res = await upload(body.stream);
    expect(res.status).toBe(413);
    expect(await res.text()).toBe('too big');
    await nextTurn();
    expect(cancelled).not.toBeNull();
    expect(body.handed.length).toBeLessThan(1000);
  });

  test("the dial's abort while its head is awaited: rejected, the request gone, the body cancelled", async () => {
    let gotRequest;
    const requested = new Promise((resolve) => (gotRequest = resolve));
    // It takes none of the body, so the body is still going at the abort.
    ant.handle(() => gotRequest());
    let cancelled = null;
    const body = pulled(4_000, { onCancel: (reason) => (cancelled = reason) });
    const ctl = new AbortController();

    const dial = upload(body.stream, { signal: ctl.signal });
    await requested;
    ctl.abort();
    await expect(dial).rejects.toMatchObject({ name: 'AbortError' });
    // The node, reading again, finds the request ended unfinished.
    ant.requests[0].req.resume();
    await ant.requests[0].done;
    expect(ant.requests[0].aborted).toBe(true);
    expect(cancelled).toMatchObject({ name: 'AbortError' });
    expect(body.handed.length).toBeLessThan(1000);
  });

  test('a node that hangs up with no answer fails the dial as undici does: other side closed', async () => {
    ant.handle((req) => {
      req.on('end', () => req.socket.end());
      req.resume();
    });
    await expect(upload(pulled(2).stream)).rejects.toMatchObject({
      name: 'TypeError',
      message: 'fetch failed',
      cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' },
    });
  });

  test('a closed port fails the dial unreachable: ECONNREFUSED, the body cancelled', async () => {
    mockGetAntApiUrl.mockReturnValue(`http://127.0.0.1:${await closedLoopbackPort()}`);
    let cancelled = null;
    const body = pulled(2, { onCancel: (reason) => (cancelled = reason) });
    await expect(upload(body.stream)).rejects.toMatchObject({
      message: 'fetch failed',
      cause: { code: 'ECONNREFUSED' },
    });
    expect(cancelled).not.toBeNull();
  });
});

describe('bzz: node not ready', () => {
  test.each([
    ['a hash host', `bzz://${HASH}/index.html`],
    ['a name host', 'bzz://meinhard.eth/'],
  ])('%s gets an immediate 503 when the Swarm node is not up', async (_label, url) => {
    mockGetAntApiUrl.mockReturnValue(null);
    useFakeClock();

    const res = await handle(new Request(url));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: 503, message: 'Swarm node is not ready' });
    expect(ant.requests).toHaveLength(0);
    expect(mockResolveEnsContent).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

// freedom-core design 0009, Labels: the handler registered on a session
// labels each response for the trust panel, and no node names its own label.
describe('bzz: the content label', () => {
  const LABEL = 'x-freedom-content-trust';

  test("the bundled Ant's answer is node_asserted, whatever label the node sent", async () => {
    ant.handle((req, res) => {
      res.writeHead(req.url.endsWith('/missing') ? 404 : 200, {
        'Content-Type': 'text/html',
        [LABEL]: 'verified',
      });
      res.end('<p>hi</p>');
    });
    const page = await handle(bzz('/index.html'));
    expect(page.headers.get(LABEL)).toBe('node_asserted');
    expect(await page.text()).toBe('<p>hi</p>');
    // A 404 the node answers is still its content.
    const missing = await handle(bzz('/missing'));
    expect(missing.status).toBe(404);
    expect(missing.headers.get(LABEL)).toBe('node_asserted');
    await missing.arrayBuffer();
  });

  test("main's own answer carries none", async () => {
    mockResolveEnsContent.mockResolvedValue({ type: 'not_found', reason: 'NO_CONTENTHASH' });
    const res = await handle(new Request('bzz://no-content.eth/'));
    expect(res.status).toBe(404);
    expect(res.headers.has(LABEL)).toBe(false);
    expect(ant.requests).toHaveLength(0);
  });
});

// browser_read_markdown (page-markdown.js) reaches bzz: through the main
// process's session.fetch, not a page. The e2e spec swaps this handler for a
// harness fixture, so pin here that the real handler serves that exact
// request shape (credential-free, no referrer, no redirects, Markdown Accept).
describe('bzz: site-provided Markdown read through the real handler', () => {
  const { readPageMarkdown } = require('../automation/adapters/page-markdown');

  test('serves an advertised alternate, even under a generic type, and forwards the Markdown Accept', async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('# Swarm guide');
    });
    const result = await readPageMarkdown({
      pageUrl: `bzz://${HASH}/docs/`,
      links: { alternate: ['guide.md'] },
      fetch: (url, init) => handle(new Request(url, init)),
    });

    expect(result).toMatchObject({ available: true, url: `bzz://${HASH}/docs/guide.md`, text: '# Swarm guide' });
    expect(ant.requests.map((r) => r.url)).toEqual([`/bzz/${HASH}/docs/guide.md`]);
    expect(ant.requests[0].headers.accept).toBe('text/markdown, text/plain;q=0.5');
    expect(ant.requests[0].headers.cookie).toBeUndefined();
    expect(ant.requests[0].headers.referer).toBeUndefined();
  });
});

// Ant v0.5.80 (freedom-hq/ant#319, #338): the gateway answers only a loopback
// `Host`, refuses writes and sockets from web pages, and marks every response
// `nosniff` except a manifest entry stored with an empty Content-Type.
describe('bzz: against Ant v0.5.80’s browser guards over HTTP', () => {
  test('reaches the node with its own loopback Host and nothing that reads as a web page', async () => {
    ant.handle(rangeOrigin);
    const res = await handle(
      bzz('/video.mp4', {
        headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      })
    );
    await res.arrayBuffer();

    const { headers } = ant.requests[0];
    expect(headers.host).toBe(new URL(ant.origin).host);
    expect(headers.origin).toBeUndefined();
    expect(headers['sec-fetch-site']).toBeUndefined();
  });

  test("passes the node's nosniff through, and leaves an untyped entry sniffable", async () => {
    ant.handle((req, res) => {
      if (req.url.endsWith('/app.js')) {
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
      } else {
        // An entry stored with an empty Content-Type: no type, no nosniff.
        res.writeHead(200, {});
      }
      res.end('void 0;');
    });

    const typed = await handle(bzz('/app.js'));
    expect(typed.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(typed.headers.get('x-content-type-options')).toBe('nosniff');
    await typed.arrayBuffer();

    const untyped = await handle(bzz('/LICENSE'));
    expect(untyped.headers.get('x-content-type-options')).toBeNull();
    await untyped.arrayBuffer();
  });

  test('a Markdown document is still labelled for the reader under nosniff', async () => {
    ant.handle((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('# Title\n');
    });
    const res = await handle(
      bzz('/README.md', { headers: { Accept: 'text/html,application/xhtml+xml' } })
    );

    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe('# Title\n');
  });
});

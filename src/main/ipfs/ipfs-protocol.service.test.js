/**
 * `ipfs:` on the bundled node — the real handler, ipfs-manager and
 * `FreedomIpfsdNode` (its service client, frames and stream rings) against
 * an in-process freedom-ipfsd (`test/helpers/fake-ipfsd.js`) that streams
 * bodies under the service's credit rules.
 *
 * Roadmap 4.7, design 0006 ("Tests first"); freedom-core design 0007,
 * "Main's side". Everything from the `ipfs:` handler down to the frames on
 * the service's pipes is the production code, but the core's planner
 * (`test/helpers/fake-dweb-core.js`, which plans as fc-dweb does) and the
 * process itself. The same contract against the real binary is
 * `ipfs-backend.contract.test.js`; external-gateway mode is in
 * `ipfs-protocol.http.test.js`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');
const { fakeIpfsd } = require('../../../test/helpers/fake-ipfsd');
const { createFakeDwebDriver } = require('../../../test/helpers/fake-dweb-core');
const {
  nextTurn,
  readAll,
  readUntilError,
  waitFor,
} = require('../../../test/helpers/fake-http-node');

const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const CONTENT = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const NAVIGATION_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,' +
  'image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
const FIXTURE = 'Hello from IPFS Gateway Checker\n';
// More than a stream's credit window, so a body this long is never all
// written before its consumer reads.
const ENDLESS_BYTES = 8 * 1024 * 1024;

let root;
let service;
let onRequest;
let onStart;
let stack;
// Settings > Appearance, as the not-saved page (#30) reads it.
let appearance = 'system';

// ipfs-manager in bundled mode, the real FreedomIpfsdNode spawning the fake
// service, and the protocol module, all in one module registry.
async function loadServiceStack() {
  onRequest = null;
  onStart = null;
  service = fakeIpfsd({
    request: (message, child) =>
      onRequest ? onRequest(message, child) : child.error(message.id, 'internal', 'unscripted'),
    start: (message, child) =>
      onStart
        ? onStart(message, child)
        : child.result(message.id, { instance: message.params.instance }),
  });
  const driver = createFakeDwebDriver();
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const nodePath = require.resolve('./freedom-ipfsd-node');
  const { mod: manager } = loadMainModule(require.resolve('../ipfs-manager'), {
    app: { isPackaged: false, getVersion: () => '0.0.0-test', getPath: () => root },
    extraMocks: {
      // Production's node, with the fake service's spawn in place of the
      // binary's.
      [nodePath]: () => {
        const actual = jest.requireActual(nodePath);
        class FakeServiceNode extends actual.FreedomIpfsdNode {
          constructor(options) {
            super({ ...options, command: 'freedom-ipfsd', spawn: service.spawn, log });
          }

          static isAvailable() {
            return true;
          }
        }
        return { ...actual, FreedomIpfsdNode: FakeServiceNode };
      },
      [require.resolve('../logger')]: () => log,
      [require.resolve('../service-registry')]: () => ({
        MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', DISABLED: 'disabled', NONE: 'none' },
        updateService: jest.fn(),
        setStatusMessage: jest.fn(),
        setErrorState: jest.fn(),
        clearErrorState: jest.fn(),
        clearService: jest.fn(),
      }),
      [require.resolve('../service-locks')]: () => ({
        getLockDir: () => path.join(root, 'locks'),
      }),
      [require.resolve('../service-grant')]: () => ({ ipfsGrantRefusal: () => null }),
      [require.resolve('../settings-store')]: () => ({
        loadSettings: () => ({ theme: appearance }),
        onSettingsChanged: () => () => {},
      }),
      [require.resolve('../profile-resolver')]: () => ({ getActiveProfile: () => null }),
      [require.resolve('../profile-paths')]: () => ({
        getIpfsDataDir: () => path.join(root, 'ipfs-data'),
      }),
      [require.resolve('../core/naming')]: () => ({ namingDriver: () => driver }),
    },
  });
  const { registerIpfsProtocol, registerIpnsProtocol, handleRequest } = require('./ipfs-protocol');
  const handlers = new Map();
  const session = { protocol: { handle: (scheme, fn) => handlers.set(scheme, fn) } };
  registerIpfsProtocol(session);
  registerIpnsProtocol(session);
  await manager.startIpfs();
  return { manager, log, ipfs: handlers.get('ipfs'), ipns: handlers.get('ipns'), handleRequest };
}

const ipfs = (urlPath, init) => stack.ipfs(new Request(`ipfs://${CID}${urlPath}`, init));
const child = () => service.children[0];
const sentRequests = () => child().sent('ipfs.request');

/** The service's answer: a head of `headers` (an object), then `body`. */
function serve(message, svc, { status = 200, headers = {}, body = null, abort = null } = {}) {
  const pairs = Object.entries(headers).map(([name, value]) => [name, String(value)]);
  svc.head(message.id, { status, headers: pairs, body: body !== null });
  if (body !== null) svc.body(message.id, Buffer.from(body), { abort });
}

// A body longer than any credit window: the service writes only as far as
// main credits it.
function endlessBody(message, svc) {
  serve(message, svc, {
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.alloc(ENDLESS_BYTES, 0x61),
  });
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-ipfs-service-protocol-'));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  stack = await loadServiceStack();
});

afterEach(async () => {
  await stack.manager.stopIpfs();
});

describe('ipfs: on freedom-ipfsd, streaming', () => {
  test('streams the body through, Range in and 206 with Content-Range out', async () => {
    onRequest = (message, svc) =>
      serve(message, svc, {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 100-199/1000',
          'content-length': 100,
        },
        body: CONTENT.subarray(100, 200),
      });

    const res = await ipfs('/video.mp4', { headers: { Range: 'bytes=100-199' } });
    const [request] = sentRequests();

    expect(request.params).toMatchObject({
      instance: 'p-1',
      method: 'GET',
      path: `/ipfs/${CID}/video.mp4`,
      headers_ms: 30_000,
    });
    expect(new Headers(request.params.headers).get('range')).toBe('bytes=100-199');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(res.headers.get('content-length')).toBe('100');
    expect(await readAll(res.body)).toEqual(CONTENT.subarray(100, 200));
    // A body read to its end needs no cancel.
    expect(child().cancels).toEqual([]);
  });

  // Design 0006 deviation `native-page-state`: the bundled node's answers
  // lose their page state like Ant's and the external gateway's (O-12).
  test("strips Set-Cookie, Set-Cookie2 and Service-Worker-Allowed from the node's answer", async () => {
    onRequest = (message, svc) =>
      serve(message, svc, {
        headers: {
          'content-type': 'text/html',
          'set-cookie': 'track=1',
          'set-cookie2': 'legacy=1',
          'service-worker-allowed': '/',
          'cache-control': 'public, max-age=29030400, immutable',
        },
        body: 'page',
      });

    const res = await ipfs('/');

    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('set-cookie2')).toBeNull();
    expect(res.headers.get('service-worker-allowed')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('public, max-age=29030400, immutable');
    expect((await readAll(res.body)).toString()).toBe('page');
  });

  test('HEAD gets the headers and no body', async () => {
    onRequest = (message, svc) =>
      serve(message, svc, { headers: { 'content-type': 'video/mp4', 'content-length': 1000 } });

    const res = await ipfs('/video.mp4', { method: 'HEAD' });

    expect(sentRequests()[0].params.method).toBe('HEAD');
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get('content-length')).toBe('1000');
  });

  test("a failure before the head is a 502 with today's text", async () => {
    onRequest = (message, svc) => svc.error(message.id, 'internal', 'block not found');

    const res = await ipfs('/missing');

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: 502, message: 'freedom-ipfs native gateway error' });
  });

  test('a body that fails mid-way errors the stream: truncated, not a short success', async () => {
    onRequest = (message, svc) =>
      serve(message, svc, {
        headers: { 'content-type': 'application/octet-stream', 'content-length': 100_000 },
        body: Buffer.alloc(100_000, 0x61),
        abort: { at: 10_000, code: 'internal' },
      });

    const res = await ipfs('/file.bin');
    const { bytes, error } = await readUntilError(res.body.getReader());

    // An abort errors the body at once, dropping what its ring still holds
    // (design 0007, "End of a body"): never the whole length.
    expect(bytes).toBeLessThanOrEqual(10_000);
    expect(error?.message).toBe('freedom-ipfs native read failed');
  });
});

describe('ipfs: on freedom-ipfsd, cancel', () => {
  test('aborting the request mid-body cancels it at the service and errors the stream', async () => {
    onRequest = endlessBody;
    const controller = new AbortController();

    const res = await ipfs('/big.bin', { signal: controller.signal });
    const [request] = sentRequests();
    const reader = res.body.getReader();
    await reader.read();
    controller.abort();
    const { error } = await readUntilError(reader);

    expect(error?.message).toBe('freedom-ipfs native request cancelled');
    await waitFor(() => child().cancels.includes(request.id), { what: 'the cancel' });
  });

  // An abort on Chromium's side cancels the handler's body stream this way
  // (the bzz: equivalent is in __tests__/integration/dweb-range-electron.test.js).
  test('cancelling the body cancels the request at the service', async () => {
    onRequest = endlessBody;

    const res = await ipfs('/big.bin');
    const [request] = sentRequests();
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();

    await waitFor(() => child().cancels.includes(request.id), { what: 'the cancel' });
  });

  // An abort mid-body ends a paused body too: nothing waits for the
  // consumer to pull.
  test('aborting a paused body cancels it at once', async () => {
    onRequest = endlessBody;
    const controller = new AbortController();

    const res = await ipfs('/big.bin', { signal: controller.signal });
    const [request] = sentRequests();
    const reader = res.body.getReader();
    await reader.read();
    // The consumer stops pulling; the ring fills to its window.
    await nextTurn(20);
    controller.abort();

    await waitFor(() => child().cancels.includes(request.id), { what: 'the cancel' });
    const { error } = await readUntilError(reader);
    expect(error?.message).toBe('freedom-ipfs native request cancelled');
  });

  // A request aborted before it reaches the node sends the service nothing.
  // Since design 0006 it isn't planned either: the abort cancels
  // `dweb.open`, and the answer goes to nobody.
  test('a request aborted before it starts sends nothing', async () => {
    const controller = new AbortController();
    controller.abort();

    const res = await ipfs('/x', { signal: controller.signal });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ code: 502, message: 'Cancelled' });
    expect(sentRequests()).toHaveLength(0);
  });

  test('aborting before the head cancels it at the service and answers at once', async () => {
    onRequest = () => {}; // no head: the service is still looking
    const controller = new AbortController();

    const pending = ipfs('/x', { signal: controller.signal });
    await waitFor(() => sentRequests().length === 1, { what: 'the request' });
    const [request] = sentRequests();
    controller.abort();
    const res = await pending;

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      code: 502,
      message: 'freedom-ipfs native request aborted',
    });
    await waitFor(() => child().cancels.includes(request.id), { what: 'the cancel' });
  });
});

// IPFS off (#30): the profile's loads go to a cache-only node on the same
// store, a second process spawned on the first request that needs it.
describe('ipfs: IPFS off serves saved content (#30)', () => {
  const CACHE_ONLY = 'socks5:127.0.0.1:1';
  const networkArg = (c) => c.args[c.args.indexOf('--network') + 1];
  const cacheChildren = () => service.children.filter((c) => networkArg(c) === CACHE_ONLY);
  const page = (urlPath = '/') => ipfs(urlPath, { headers: { Accept: NAVIGATION_ACCEPT } });

  test('switched off, nothing is spawned until a page asks', async () => {
    await stack.manager.stopIpfs();

    expect(service.children).toHaveLength(1);
    expect(child().exited).toBe(true);
  });

  test('a page opened before loads from the store, through a cache-only node with no way out and an offline instance', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) =>
      serve(message, svc, { headers: { 'content-type': 'text/html' }, body: '<p>saved</p>' });

    const res = await page('/index.html');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<p>saved</p>');
    // The node's answer keeps the bundled node's content label.
    expect(res.headers.get('x-freedom-content-trust')).toBe('node_asserted');
    expect(service.children).toHaveLength(2);
    const [cache] = cacheChildren();
    expect(cache).toBe(service.children[1]);
    expect(cache.args).toEqual([
      'serve',
      '--data-dir',
      path.join(root, 'ipfs-data', 'freedom-ipfs'),
      '--lock-dir',
      path.join(root, 'locks'),
      '--network',
      CACHE_ONLY,
      '--parent-pid',
      String(process.pid),
    ]);
    // The whole of what is asked of the service: offline routing on the
    // profile's store, no router, no DoH server.
    expect(cache.sent('ipfs.start').map((message) => message.params)).toEqual([
      {
        instance: 'p-1',
        store: { kind: 'disk', max_bytes: 268435456 },
        routing: {
          mode: 'offline',
          delegated_routers: [],
          dht_query_timeout_s: 3,
          dht_max_providers: 32,
          doh_endpoint: 'https://doh.invalid/dns-query',
        },
        gateway: { max_concurrent_requests: 8, request_queue_timeout_ms: 15000 },
      },
    ]);
    expect(cache.sent('ipfs.request')[0].params).toMatchObject({
      instance: 'p-1',
      path: `/ipfs/${CID}/index.html`,
    });
    // The profile's process had let the store go.
    expect(service.children[0].exited).toBe(true);
  });

  test('a page load the store cannot serve gets a page that says so; other requests get the answer as is', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) =>
      serve(message, svc, {
        status: 502,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<title>502 Bad Gateway</title>',
      });

    const res = await page('/');
    const image = await ipfs('/logo.png', { headers: { Accept: 'image/avif,image/webp,*/*' } });

    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'"
    );
    // Main's own answer: no content label.
    expect(res.headers.get('x-freedom-content-trust')).toBeNull();
    const html = await res.text();
    expect(html).toContain('<title>Not saved on this device</title>');
    expect(html).toContain('Turn IPFS on in the Nodes menu, then reload.');
    expect(html).not.toMatch(/<script/i);
    expect(image.status).toBe(502);
    expect(await image.text()).toBe('<title>502 Bad Gateway</title>');
  });

  test.each(['dark', 'light'])(
    'the not-saved page follows Settings > Appearance (%s), not the OS scheme',
    async (theme) => {
      appearance = theme;
      await stack.manager.stopIpfs();
      onRequest = (message, svc) => serve(message, svc, { status: 502, body: 'missing' });

      const html = await (await page('/')).text();

      expect(html).toContain(`<meta name="color-scheme" content="${theme}">`);
      expect(html).toContain(`:root { color-scheme: ${theme}; }`);
      appearance = 'system';
    }
  );

  test('a name never resolved before is not saved either: an /ipns/ 404 gets the page', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) => serve(message, svc, { status: 404, body: 'not found' });
    const key = 'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8';

    const res = await stack.ipns(
      new Request(`ipns://${key}/`, { headers: { Accept: NAVIGATION_ACCEPT } })
    );

    expect(res.status).toBe(503);
    expect(await res.text()).toContain('<title>Not saved on this device</title>');
    expect(cacheChildren()[0].sent('ipfs.request')[0].params.path).toBe(`/ipns/${key}/`);
  });

  test("a path a saved name's content does not have stays a 404; an unsaved name's path gets the page", async () => {
    await stack.manager.stopIpfs();
    const key = 'k51qzi5uqu5dlvj2baxnqndepeb86cbk3ng7n3i46uzyxzyqj2xjonzllnv0v8';
    let rootSaved = true;
    // The gateway's 404 for a missing path; the name's root served from the
    // store, or not.
    onRequest = (message, svc) =>
      message.params?.path === `/ipns/${key}/`
        ? serve(message, svc, rootSaved ? { status: 200, body: '' } : { status: 404, body: 'not found' })
        : serve(message, svc, { status: 404, headers: { 'content-type': 'text/plain' }, body: 'no link' });
    const load = () =>
      stack.ipns(new Request(`ipns://${key}/missing.html`, { headers: { Accept: NAVIGATION_ACCEPT } }));

    const saved = await load();
    expect(saved.status).toBe(404);
    expect(await saved.text()).toBe('no link');
    const asked = cacheChildren()[0].sent('ipfs.request').map((m) => [m.params.path, m.params.method]);
    expect(asked).toEqual([
      [`/ipns/${key}/missing.html`, 'GET'],
      [`/ipns/${key}/`, 'HEAD'],
    ]);

    rootSaved = false;
    const unsaved = await load();
    expect(unsaved.status).toBe(503);
    expect(await unsaved.text()).toContain('<title>Not saved on this device</title>');
  });

  test('a path the saved content does not have stays a 404', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) =>
      serve(message, svc, {
        status: 404,
        headers: { 'content-type': 'text/plain' },
        body: 'no link',
      });

    const res = await page('/missing.html');

    expect(res.status).toBe(404);
    expect(await res.text()).toBe('no link');
  });

  test('a page load the store can serve is never replaced', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) => serve(message, svc, { body: 'saved' });

    const res = await page('/');

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('saved');
  });

  test('a cache-only node that cannot open the store gets a page too, not the raw 503 JSON', async () => {
    await stack.manager.stopIpfs();
    onStart = (message, svc) =>
      networkArg(svc) === CACHE_ONLY
        ? svc.error(message.id, 'storage', "the store won't open")
        : svc.result(message.id, { instance: message.params.instance });

    const res = await page('/');
    // Inside the retry back-off: no second start, still the page.
    const again = await page('/');
    const image = await ipfs('/logo.png', { headers: { Accept: 'image/avif,image/webp,*/*' } });

    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'"
    );
    const html = await res.text();
    expect(html).toContain('<title>Saved pages are unavailable</title>');
    expect(html).toContain('turn IPFS on in the Nodes menu');
    expect(html).not.toMatch(/<script/i);
    expect(again.status).toBe(503);
    expect(await again.text()).toContain('<title>Saved pages are unavailable</title>');
    expect(cacheChildren()).toHaveLength(1);
    // A subresource keeps the plain answer.
    expect(image.status).toBe(503);
    expect(await image.json()).toEqual({ code: 503, message: 'freedom-ipfs node is not running' });
  });

  test('a private window gets nothing from the store: 503, and nothing is spawned', async () => {
    await stack.manager.stopIpfs();

    const res = await stack.handleRequest(
      'ipfs',
      new Request(`ipfs://${CID}/`, { headers: { Accept: 'application/json' } }),
      { partition: 'private-saved', isPrivate: true }
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: 503, message: 'freedom-ipfs node is not running' });
    expect(service.children).toHaveLength(1);
  });

  test('switching IPFS back on shuts the cache-only process down before the profile node is spawned', async () => {
    await stack.manager.stopIpfs();
    onRequest = (message, svc) => serve(message, svc, { body: 'saved' });
    await (await page('/')).text();
    const [cache] = cacheChildren();
    let spawnedAtExit = null;
    cache.once('exit', () => (spawnedAtExit = service.children.length));

    await stack.manager.startIpfs();

    expect(service.children).toHaveLength(3);
    expect(cache.sent('ipfs.shutdown')).toHaveLength(1);
    // It had exited, and let the store's lock go, before the next spawn.
    expect(spawnedAtExit).toBe(2);
    const profile = service.children[2];
    expect(networkArg(profile)).toBe('direct');
    expect(profile.sent('ipfs.start')[0].params.routing.mode).toBe('auto');
  });
});

describe('ipfs: on freedom-ipfsd, a node that is not serving', () => {
  test('a process that exits fails its in-flight body and answers 503 after', async () => {
    onRequest = endlessBody;
    const res = await ipfs('/big.bin');
    const reader = res.body.getReader();
    await reader.read();

    child().exit(1);
    const { error } = await readUntilError(reader);
    const next = await ipfs('/index.html');

    expect(error?.message).toBe('freedom-ipfs service exited');
    expect(next.status).toBe(503);
    expect(await next.json()).toEqual({ code: 503, message: 'freedom-ipfs node is not running' });
    expect(sentRequests()).toHaveLength(1);
  });
});

// `small_text` (dweb/response-operations.js): a bare UnixFS file has no name
// to take a MIME type from, so a small UTF-8 `application/octet-stream`
// document load is relabelled `text/plain` + `nosniff` (rendered, never as
// HTML). Every other response streams through untouched, and a response the
// rule buffered but then declined is replayed byte for byte.
describe('ipfs: on freedom-ipfsd, the small-text navigation rule', () => {
  // Serve `body` with the given response headers (`null` deletes a default)
  // to a request with `accept` / `method`, and read what the page gets.
  async function navigate({
    body = FIXTURE,
    status = 200,
    headers = {},
    method = 'GET',
    accept = NAVIGATION_ACCEPT,
  } = {}) {
    const merged = {
      'content-type': 'application/octet-stream',
      'content-length': Buffer.byteLength(body),
      ...headers,
    };
    for (const [name, value] of Object.entries(merged)) if (value === null) delete merged[name];
    onRequest = (message, svc) =>
      serve(message, svc, {
        status,
        headers: merged,
        body: message.params.method === 'HEAD' ? null : body,
      });
    const res = await ipfs('/', { method, headers: accept === null ? {} : { Accept: accept } });
    return { res, upstream: merged, bytes: res.body ? await readAll(res.body) : null };
  }

  test.each([
    ['the gateway checker fixture', {}],
    ['HTML-looking text, still only text', { body: '<script>alert(1)</script>' }],
    ['tab, LF, FF and CR', { body: 'a\tb\nc\fd\re' }],
    [
      'multi-byte UTF-8',
      { body: `caf${String.fromCharCode(0xe9)} ${String.fromCodePoint(0x1f680)}\n` },
    ],
    ['exactly 4096 bytes', { body: 'a'.repeat(4096) }],
    [
      'octet-stream with a parameter',
      { headers: { 'content-type': 'application/octet-stream; charset=binary' } },
    ],
    ['an Accept whose first type is text/html in any case', { accept: ' TEXT/HTML ,*/*;q=0.8' }],
  ])('relabels %s as text/plain + nosniff, bytes intact', async (_label, options) => {
    const { res, bytes } = await navigate(options);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(bytes).toEqual(Buffer.from(options.body ?? FIXTURE));
  });

  test.each([
    // Not a navigation (Chromium's subresource Accepts), or not the first type.
    ['a q-valued text/html (text/html;q=0.9 first)', { accept: 'text/html;q=0.9,*/*;q=0.8' }],
    ['text/html that is not the first type', { accept: 'application/xhtml+xml,text/html' }],
    ['a script/fetch Accept', { accept: '*/*' }],
    ['no Accept at all', { accept: null }],
    ['HEAD', { method: 'HEAD' }],
    // Not a whole small 200.
    [
      'a 206 with its Content-Range',
      { status: 206, headers: { 'content-range': 'bytes 0-31/64' } },
    ],
    ['a 206 without a Content-Range', { status: 206 }],
    ['a 404', { status: 404 }],
    ['a 200 with a Content-Range', { headers: { 'content-range': 'bytes 0-31/32' } }],
    ['no Content-Length', { headers: { 'content-length': null } }],
    ['Content-Length 0', { body: '' }],
    ['a non-integer Content-Length', { headers: { 'content-length': '31.5' } }],
    ['4097 bytes', { body: 'a'.repeat(4097) }],
    // Explicit metadata wins.
    ['a Content-Disposition', { headers: { 'content-disposition': 'attachment' } }],
    ['an X-Content-Type-Options', { headers: { 'x-content-type-options': 'nosniff' } }],
    ['text/plain already', { headers: { 'content-type': 'text/plain' } }],
    ['no Content-Type', { headers: { 'content-type': null } }],
    // Buffered, then declined: not text, or not the length it claimed.
    ['a NUL byte', { body: Buffer.from([0x61, 0x00, 0x62]) }],
    ['a DEL byte', { body: Buffer.from([0x61, 0x7f, 0x62]) }],
    ['an ESC byte', { body: Buffer.from([0x61, 0x1b, 0x62]) }],
    ['invalid UTF-8', { body: Buffer.from([0xff, 0xfe, 0x41]) }],
    ['a truncated UTF-8 sequence', { body: Buffer.from([0x41, 0xc3]) }],
    [
      'an understated length (5000 bytes sent)',
      { body: 'a'.repeat(5000), headers: { 'content-length': 32 } },
    ],
    ['an overstated length', { headers: { 'content-length': 100 } }],
  ])('leaves %s as it was, bytes replayed intact', async (_label, options) => {
    const { res, upstream, bytes } = await navigate(options);

    expect(res.status).toBe(options.status ?? 200);
    expect(res.headers.get('content-type')).toBe(upstream['content-type'] ?? null);
    expect(res.headers.get('x-content-type-options')).toBe(
      upstream['x-content-type-options'] ?? null
    );
    if (options.method === 'HEAD') {
      expect(bytes).toBeNull();
    } else {
      expect(bytes).toEqual(Buffer.from(options.body ?? FIXTURE));
    }
  });
});

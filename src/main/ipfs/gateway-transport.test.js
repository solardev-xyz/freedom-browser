const {
  FakeClientRequest,
  FakeIncomingMessage,
  emitRedirect,
  emitResponse,
} = require('../../../test/helpers/fake-electron-net');

const {
  gatewayFetch,
  netGatewayFetch,
  isLoopbackHostname,
  isLoopbackGatewayUrl,
  isOnionHostname,
  isOnionGatewayUrl,
  isGatewayTransportRequest,
  OnionGateRefusal,
} = require('./gateway-transport');

// What the Tor PAC resolves an onion URL to once Arti is up. Dials in these
// tests hand it in through the `resolveProxy` seam, because a `.onion` URL is
// only dialled when the session proves it is proxied (see the onion block).
const ONION_ROUTED = 'SOCKS5 127.0.0.1:9150';
const routedProxy = () => jest.fn(async () => ONION_ROUTED);

function startNetFetch(url, init = {}) {
  let request = null;
  const requestImpl = jest.fn((options) => {
    request = new FakeClientRequest(options);
    return request;
  });
  const promise = netGatewayFetch(url, init, { requestImpl });
  // The request is built synchronously inside the promise executor.
  return { promise, requestImpl, request };
}

async function readAll(response) {
  const reader = response.body.getReader();
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const REMOTE = 'http://gateway.example:8080/ipfs/bafkqaaa';

describe('isLoopbackHostname / isLoopbackGatewayUrl', () => {
  test.each([
    ['127.0.0.1', true],
    ['127.1.2.3', true],
    ['localhost', true],
    ['LOCALHOST', true],
    ['::1', true],
    ['[::1]', true],
    // A `127.` prefix test would accept these; they resolve wherever their
    // owner points them, so they are remote and must be proxied like any
    // other remote host.
    ['127.evil.example', false],
    ['127.0.0.1.evil.example', false],
    ['127x0x0x1', false],
    ['gateway.example', false],
    ['1.2.3.4', false],
    ['abc.onion', false],
    ['', false],
  ])('isLoopbackHostname(%s) === %s', (hostname, expected) => {
    expect(isLoopbackHostname(hostname)).toBe(expected);
  });

  test('a URL that cannot be parsed is not treated as loopback (fail closed)', () => {
    expect(isLoopbackGatewayUrl('not a url')).toBe(false);
    expect(isLoopbackGatewayUrl(null)).toBe(false);
    expect(isLoopbackGatewayUrl('http://127.0.0.1:8080/ipfs/bafkqaaa')).toBe(true);
  });
});

describe('gatewayFetch transport selection', () => {
  // #355: a remote gateway must go through Chromium so the session's proxy
  // policy (the `.onion` PAC tor-proxy.js installs) applies. Node's fetch has
  // its own socket stack and never sees `session.setProxy`.
  test.each([
    'http://gateway.example:8080/ipfs/bafkqaaa',
    'https://ipfs.io/ipfs/bafkqaaa',
    'http://abcdefgh.onion:8080/ipfs/bafkqaaa',
    'http://192.168.1.9:8080/ipfs/bafkqaaa',
    'http://127.evil.example:8080/ipfs/bafkqaaa',
  ])('a remote gateway (%s) is dialled through Electron net', async (url) => {
    const nodeFetch = jest.fn();
    const requestImpl = jest.fn((options) => {
      const request = new FakeClientRequest(options);
      setImmediate(() => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })));
      return request;
    });

    const response = await gatewayFetch(
      url,
      { redirect: 'manual' },
      { nodeFetch, requestImpl, resolveProxy: routedProxy() }
    );

    expect(response.status).toBe(204);
    expect(requestImpl).toHaveBeenCalledTimes(1);
    expect(requestImpl.mock.calls[0][0].url).toBe(url);
    expect(nodeFetch).not.toHaveBeenCalled();
  });

  // The documented Kubo/IPFS Desktop setup. Chromium bypasses proxies for
  // loopback anyway (measured), so nothing is gained by moving it — and the
  // local path stays exactly what it was before this change.
  test.each([
    'http://127.0.0.1:8080/ipfs/bafkqaaa',
    'http://localhost:8080/ipfs/bafkqaaa',
    'http://127.1.2.3:8080/ipfs/bafkqaaa',
    'http://[::1]:8080/ipfs/bafkqaaa',
  ])('a loopback gateway (%s) keeps Node fetch', async (url) => {
    const nodeFetch = jest.fn(async () => new Response('local', { status: 200 }));
    const requestImpl = jest.fn();

    const response = await gatewayFetch(url, { redirect: 'manual' }, { nodeFetch, requestImpl });

    expect(await response.text()).toBe('local');
    expect(nodeFetch).toHaveBeenCalledWith(url, { redirect: 'manual' });
    expect(requestImpl).not.toHaveBeenCalled();
  });
});

// R2-F1: moving this path onto Chromium only stops the onion-hostname leak
// once the session actually carries the Tor PAC. At launch it does not —
// `startIpfs()` probes the configured gateway within ~1s while Arti is still
// bootstrapping (seconds to ~120s) — and an unproxied `.onion` dial hands the
// name straight to the system resolver (measured on Electron 44.3.0:
// `resolveProxy` → `DIRECT`, dial → `net::ERR_NAME_NOT_RESOLVED` in 12ms). So
// the dial is refused unless the session proves the URL is proxied.
describe('an .onion gateway is only dialled when the session proxies it', () => {
  const ONION = 'http://freedomgatewayprobe.onion:8080/ipfs/bafkqaaa';

  test.each([
    ['abc.onion', true],
    ['ABC.ONION', true],
    ['sub.abc.onion', true],
    // The PAC matches a bare `onion` host too (`host === "onion"`), and a
    // trailing root dot is the same name to Chromium and to the resolver.
    ['onion', true],
    ['abc.onion.', true],
    // More than one root dot: still onion, so the gate fails closed (and
    // agrees with the redirect checks, which ask this same test).
    ['abc.onion..', true],
    ['abc.onion...', true],
    ['abc.onion.example', false],
    ['onionsite.example', false],
    ['gateway.example', false],
    ['127.0.0.1', false],
    ['', false],
  ])('isOnionHostname(%s) === %s', (hostname, expected) => {
    expect(isOnionHostname(hostname)).toBe(expected);
  });

  test('a name with trailing root dots is gated like the bare name', async () => {
    const requestImpl = jest.fn();
    for (const url of ['https://hidden.onion./x', 'https://hidden.onion../x']) {
      expect(isOnionGatewayUrl(url)).toBe(true);
      await expect(
        netGatewayFetch(
          url,
          { redirect: 'manual' },
          { requestImpl, resolveProxy: async () => 'DIRECT' }
        )
      ).rejects.toBeInstanceOf(OnionGateRefusal);
    }
    expect(requestImpl).not.toHaveBeenCalled();
  });

  test('a URL that cannot be parsed is not onion (it takes the ordinary path)', () => {
    expect(isOnionGatewayUrl('not a url')).toBe(false);
    expect(isOnionGatewayUrl(null)).toBe(false);
    expect(isOnionGatewayUrl(ONION)).toBe(true);
  });

  // Every one of these resolutions ends up asking the system resolver for the
  // onion name — either immediately (DIRECT) or on the proxy's first failure
  // (a `;DIRECT` fallback chain) — so none of them may be dialled.
  test.each([
    ['DIRECT', 'DIRECT'],
    ['a lower-cased DIRECT', 'direct'],
    ['a proxy chain that can fall back to DIRECT', `${ONION_ROUTED};DIRECT`],
    ['an empty resolution', ''],
  ])('%s is refused before any request exists', async (_label, resolved) => {
    const requestImpl = jest.fn();
    const resolveProxy = jest.fn(async () => resolved);

    const refusal = netGatewayFetch(ONION, { redirect: 'manual' }, { requestImpl, resolveProxy });
    await expect(refusal).rejects.toThrow('not routed through a proxy');
    // The gate's own refusal: evidence that no request was made.
    await expect(refusal).rejects.toBeInstanceOf(OnionGateRefusal);

    expect(resolveProxy).toHaveBeenCalledWith(ONION);
    // The point of the whole guard: Chromium is never handed the name.
    expect(requestImpl).not.toHaveBeenCalled();
  });

  // Fail closed, like the unusable-`net` case: a session we cannot ask is not
  // a session we can trust to proxy.
  test('a session that cannot be asked is refused, not dialled anyway', async () => {
    const requestImpl = jest.fn();
    const resolveProxy = jest.fn(async () => {
      throw new Error('session gone');
    });

    const refusal = netGatewayFetch(ONION, { redirect: 'manual' }, { requestImpl, resolveProxy });
    await expect(refusal).rejects.toThrow('proxy route could not be resolved: session gone');
    await expect(refusal).rejects.toBeInstanceOf(OnionGateRefusal);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  test('only the gate refuses: a failure once the request exists is none, whatever it says', async () => {
    const requests = [];
    const requestImpl = jest.fn((options) => {
      const request = new FakeClientRequest(options);
      requests.push(request);
      setImmediate(() => request.emit('error', new Error('.onion gateway connection lost')));
      return request;
    });
    const err = await netGatewayFetch(
      'https://gateway.example/rpc',
      { method: 'POST', body: '{"id":1}', redirect: 'manual' },
      { requestImpl }
    ).catch((e) => e);
    expect(requests[0].written.length).toBeGreaterThan(0);
    expect(err.message).toContain('.onion gateway');
    expect(err).not.toBeInstanceOf(OnionGateRefusal);
  });

  // The bzz: handler's dial of a remote Ant goes out on the request's own
  // session (freedom-core design 0006, deviation `transport`): that session's
  // proxy policy decides, and the onion gate asks it, not the default one.
  test("a dial on a request's own session asks that session and goes out on it", async () => {
    const session = { resolveProxy: jest.fn(async () => 'DIRECT') };
    const requestImpl = jest.fn((options) => {
      const request = new FakeClientRequest(options);
      setImmediate(() => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })));
      return request;
    });
    await expect(
      netGatewayFetch(ONION, { redirect: 'manual' }, { requestImpl, session })
    ).rejects.toBeInstanceOf(OnionGateRefusal);
    expect(session.resolveProxy).toHaveBeenCalledWith(ONION);
    expect(requestImpl).not.toHaveBeenCalled();

    session.resolveProxy.mockResolvedValue(ONION_ROUTED);
    const response = await netGatewayFetch(ONION, { redirect: 'manual' }, { requestImpl, session });
    expect(response.status).toBe(204);
    expect(requestImpl.mock.calls[0][0]).toMatchObject({ session, redirect: 'manual' });
  });

  test('with no session at all (no resolveProxy on it) the dial is refused', async () => {
    // The default seam reads `session.defaultSession.resolveProxy`, which the
    // Jest electron mock does not provide — the same shape as a main process
    // whose session cannot answer.
    await expect(netGatewayFetch(ONION, { redirect: 'manual' })).rejects.toThrow(
      'proxy route could not be resolved'
    );
  });

  test.each([ONION_ROUTED, 'PROXY 127.0.0.1:3128', `${ONION_ROUTED};SOCKS5 127.0.0.1:9151`])(
    'a session that resolves %s dials the onion name itself (remote DNS at the proxy)',
    async (resolved) => {
      const requestImpl = jest.fn((options) => {
        const request = new FakeClientRequest(options);
        setImmediate(() => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })));
        return request;
      });

      const response = await netGatewayFetch(
        ONION,
        { redirect: 'manual' },
        { requestImpl, resolveProxy: jest.fn(async () => resolved) }
      );

      expect(response.status).toBe(204);
      expect(requestImpl.mock.calls[0][0].url).toBe(ONION);
    }
  );

  // R3-F1: that session round-trip is awaited, so a caller's deadline (the
  // gateway probe's 2s timer) can land while `resolveProxy` is in flight. An
  // already-aborted signal never fires `addEventListener('abort')`, so dialling
  // at that point would create a request nothing can cancel and leave the
  // promise pending until the network settled it — with the probe's caller
  // (startExternalIpfs, inside the serialized op queue) stalled behind it.
  test('an abort that lands while the proxy is resolving is honoured, not dialled', async () => {
    const controller = new AbortController();
    const requestImpl = jest.fn();
    const resolveProxy = jest.fn(async () => {
      controller.abort();
      return ONION_ROUTED;
    });

    await expect(
      netGatewayFetch(
        ONION,
        { redirect: 'manual', signal: controller.signal },
        { requestImpl, resolveProxy }
      )
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(resolveProxy).toHaveBeenCalledWith(ONION);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  // Main's Ant writes are "possibly sent" from this point only (#1369).
  test('`onRequest` runs once, as the request is made, never for a gate refusal or an abort before it', async () => {
    const order = [];
    const onRequest = jest.fn(() => order.push('onRequest'));
    const requestImpl = jest.fn((options) => {
      order.push('request');
      const request = new FakeClientRequest(options);
      setImmediate(() => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })));
      return request;
    });
    await netGatewayFetch(
      ONION,
      { redirect: 'manual' },
      { requestImpl, resolveProxy: async () => ONION_ROUTED, onRequest }
    );
    expect(order).toEqual(['onRequest', 'request']);

    onRequest.mockClear();
    const refused = netGatewayFetch(
      ONION,
      { redirect: 'manual' },
      { requestImpl, resolveProxy: async () => 'DIRECT', onRequest }
    );
    await expect(refused).rejects.toBeInstanceOf(OnionGateRefusal);
    const controller = new AbortController();
    const aborted = netGatewayFetch(
      ONION,
      { redirect: 'manual', signal: controller.signal },
      {
        requestImpl,
        resolveProxy: async () => {
          controller.abort();
          return ONION_ROUTED;
        },
        onRequest,
      }
    );
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(onRequest).not.toHaveBeenCalled();
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });

  // The check costs a session round-trip, so it stays on the one host class
  // that needs it: everything else dials exactly as before.
  test.each([
    'http://gateway.example:8080/ipfs/bafkqaaa',
    'https://ipfs.io/ipfs/bafkqaaa',
    'http://192.168.1.9:8080/ipfs/bafkqaaa',
  ])('a non-onion gateway (%s) never consults the session', async (url) => {
    const resolveProxy = jest.fn();
    const requestImpl = jest.fn((options) => {
      const request = new FakeClientRequest(options);
      setImmediate(() => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })));
      return request;
    });

    await netGatewayFetch(url, { redirect: 'manual' }, { requestImpl, resolveProxy });

    expect(resolveProxy).not.toHaveBeenCalled();
    expect(requestImpl).toHaveBeenCalledTimes(1);
  });
});

describe('netGatewayFetch', () => {
  test('dials with the options that keep the request identical to the undici one', () => {
    const headers = new Headers({ range: 'bytes=0-10', accept: 'text/html' });
    const { requestImpl, request } = startNetFetch(REMOTE, { method: 'GET', headers });

    expect(requestImpl.mock.calls[0][0]).toMatchObject({
      method: 'GET',
      url: REMOTE,
      // Never followed — see the SSRF note in ipfs-manager.js's requestExternalGateway.
      redirect: 'manual',
      // Nothing of the session travels to a third-party gateway but its proxy
      // policy: no cookies, no stored credentials.
      credentials: 'omit',
      useSessionCookies: false,
      // undici had no HTTP cache; Chromium's default one would both answer the
      // reachability probe from a stale 200 (Kubo marks `/ipfs/<cid>`
      // `immutable, max-age=29030400`) and write private-window `ipfs://`
      // bytes into the default profile's on-disk cache.
      cache: 'no-store',
      // Straight to the network, never into a registered http(s) protocol
      // handler (the e2e harness registers one).
      bypassCustomProtocolHandlers: true,
    });
    expect(request.sentHeaders).toEqual({ accept: 'text/html', range: 'bytes=0-10' });
    expect(request.ended).toBe(true);
  });

  test('forwards a plain-object headers bag too, rather than sending none', () => {
    const { request } = startNetFetch(REMOTE, { headers: { range: 'bytes=0-10' } });

    expect(request.sentHeaders).toEqual({ range: 'bytes=0-10' });
  });

  test('aborts the request it created when a header cannot be set', async () => {
    let request = null;
    const requestImpl = jest.fn((options) => {
      request = new FakeClientRequest(options);
      request.setHeader = () => {
        throw new TypeError('Invalid header name');
      };
      return request;
    });

    await expect(
      netGatewayFetch(REMOTE, { headers: { 'bad header': 'x' } }, { requestImpl })
    ).rejects.toThrow('Invalid header name');
    // The only exit path that used to leave the created request neither
    // ended nor aborted.
    expect(request.ended).toBe(false);
    expect(request.aborted).toBe(true);
  });

  test('refuses redirect: follow (and anything but manual/error) before dialling', async () => {
    const requestImpl = jest.fn();
    for (const redirect of ['follow', 'MANUAL', '']) {
      await expect(netGatewayFetch(REMOTE, { redirect }, { requestImpl })).rejects.toThrow(
        /redirect: 'manual' or 'error' only/
      );
    }
    expect(requestImpl).not.toHaveBeenCalled();
  });

  // #359: CCIP-Read's contract. Chromium still gets `manual`, so the hop is
  // reported and dropped exactly as in manual mode — only what the caller sees
  // differs: a rejection (undici's `redirect: 'error'`) instead of the 3xx.
  test("redirect: 'error' rejects on a 3xx and never takes the hop", async () => {
    const { promise, requestImpl, request } = startNetFetch(REMOTE, { redirect: 'error' });
    expect(requestImpl.mock.calls[0][0].redirect).toBe('manual');
    request.emit('redirect', 302, 'GET', 'http://127.0.0.1:1633/', {
      location: ['http://127.0.0.1:1633/'],
    });

    await expect(promise).rejects.toThrow(TypeError);
    await expect(promise).rejects.toThrow(/redirect refused \(status 302\)/);
    expect(request.aborted).toBe(true);
  });

  test("redirect: 'error' still answers an ordinary response", async () => {
    const { promise, request } = startNetFetch(REMOTE, { redirect: 'error' });
    const upstream = new FakeIncomingMessage({ statusCode: 200 });
    request.emit('response', upstream);
    const response = await promise;
    const read = readAll(response);
    upstream.emit('data', Buffer.from('ok'));
    upstream.emit('end');

    expect((await read).toString()).toBe('ok');
  });

  test('writes a POST body before ending the request', () => {
    const { request } = startNetFetch(REMOTE, {
      method: 'POST',
      redirect: 'error',
      body: '{"sender":"0x","data":"0x"}',
    });

    expect(request.options.method).toBe('POST');
    expect(Buffer.concat(request.written).toString()).toBe('{"sender":"0x","data":"0x"}');
    expect(request.ended).toBe(true);
  });

  test('writes a bytes body that is no Buffer as it is', () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 5]).subarray(1, 4);
    const { request } = startNetFetch(REMOTE, { method: 'POST', body: bytes });

    expect(request.written).toEqual([Buffer.from([1, 2, 3])]);
    expect(request.chunkedEncoding).toBe(false);
    expect(request.ended).toBe(true);
  });

  test.each([
    ['a GET with a body', { method: 'GET', body: 'x' }, /GET request cannot carry a body/],
    ['a HEAD with a body', { method: 'HEAD', body: 'x' }, /HEAD request cannot carry a body/],
    [
      'a GET with a stream body',
      { method: 'GET', body: new ReadableStream() },
      /GET request cannot carry a body/,
    ],
    ['an object body', { method: 'POST', body: { a: 1 } }, /a string, bytes or a stream body/],
    [
      'a locked stream body',
      (() => {
        const body = new ReadableStream();
        body.getReader();
        return { method: 'POST', body };
      })(),
      /stream body is locked/,
    ],
  ])('refuses %s before dialling', async (_label, init, message) => {
    const requestImpl = jest.fn();
    await expect(netGatewayFetch(REMOTE, init, { requestImpl })).rejects.toThrow(message);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  test('surfaces a 3xx with its Location instead of following it', async () => {
    const { promise, request } = startNetFetch(REMOTE, { redirect: 'manual' });
    request.emit('redirect', 301, 'GET', 'http://gateway.example:8080/ipfs/bafkqaaa/', {
      location: ['/ipfs/bafkqaaa/'],
      'x-ipfs-path': ['/ipfs/bafkqaaa'],
      'content-length': ['0'],
    });

    const response = await promise;

    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('/ipfs/bafkqaaa/');
    expect(response.headers.get('x-ipfs-path')).toBe('/ipfs/bafkqaaa');
    expect(response.body).toBeNull();
    // Aborting the request is what stops Chromium from taking the hop.
    expect(request.aborted).toBe(true);
  });

  test('streams a body and reports the headers the proxy hop has to strip', async () => {
    const { promise, request } = startNetFetch(REMOTE);
    const upstream = new FakeIncomingMessage({
      statusCode: 200,
      statusMessage: 'OK',
      headers: {
        // Chromium hands back a *decoded* body while still reporting the
        // upstream encoding and its compressed length — exactly like undici,
        // which is why strip_decoded_encoding is still needed.
        'content-encoding': 'gzip',
        'content-length': '41',
        'content-type': 'text/plain',
        'set-cookie': ['a=1', 'b=2'],
      },
    });
    request.emit('response', upstream);
    const response = await promise;

    expect(response.status).toBe(200);
    expect(response.statusText).toBe('OK');
    expect(response.headers.get('content-encoding')).toBe('gzip');
    expect(response.headers.get('content-length')).toBe('41');
    expect(response.headers.get('set-cookie')).toContain('a=1');
    expect(response.headers.get('set-cookie')).toContain('b=2');

    const read = readAll(response);
    upstream.emit('data', Buffer.from('hello '));
    upstream.emit('data', Buffer.from('world'));
    upstream.emit('end');
    expect((await read).toString()).toBe('hello world');
  });

  test.each([
    ['a 204', { statusCode: 204, statusMessage: 'No Content' }, 'GET'],
    ['a 304', { statusCode: 304, statusMessage: 'Not Modified' }, 'GET'],
    ['a HEAD', { statusCode: 200, statusMessage: 'OK' }, 'HEAD'],
  ])('%s response carries no body', async (_label, resInit, method) => {
    const { promise, request } = startNetFetch(REMOTE, { method });
    const upstream = new FakeIncomingMessage({ ...resInit, headers: { 'x-ipfs-path': '/ipfs/x' } });
    request.emit('response', upstream);

    const response = await promise;

    expect(response.status).toBe(resInit.statusCode);
    expect(response.body).toBeNull();
    expect(response.headers.get('x-ipfs-path')).toBe('/ipfs/x');
  });

  // An Electron IncomingMessage is an EventEmitter: an 'error' emitted on one
  // with no listener is an uncaught main-process exception. Both responses the
  // transport abandons (drained for a null body, destroyed after the promise
  // already settled) have to keep one attached.
  test('a drained null-body response tolerates a late socket error', async () => {
    const { promise, request } = startNetFetch(REMOTE, { method: 'HEAD' });
    const upstream = new FakeIncomingMessage({ statusCode: 200, statusMessage: 'OK' });
    request.emit('response', upstream);
    await promise;

    expect(() => upstream.emit('error', new Error('net::ERR_CONNECTION_RESET'))).not.toThrow();
  });

  test('a response arriving after the request settled tolerates a late socket error', async () => {
    const controller = new AbortController();
    const { promise, request } = startNetFetch(REMOTE, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });

    const upstream = new FakeIncomingMessage({ statusCode: 200 });
    request.emit('response', upstream);
    expect(upstream.destroyed).toBe(true);
    expect(() => upstream.emit('error', new Error('net::ERR_CONNECTION_RESET'))).not.toThrow();
  });

  // `new Response(…, { status })` accepts 200-599 only, so an informational
  // status would throw a RangeError inside the 'response' handler — an uncaught
  // main-process exception rather than a failed request. Chromium does not
  // surface one as a final response today; this is the guard for if it ever does.
  test.each([
    ['101', 101, 'GET'],
    ['103', 103, 'GET'],
    ['103 on HEAD', 103, 'HEAD'],
  ])(
    'a %s final response fails the request instead of throwing',
    async (_label, status, method) => {
      const { promise, request } = startNetFetch(REMOTE, { method });
      const upstream = new FakeIncomingMessage({
        statusCode: status,
        statusMessage: 'Early Hints',
      });

      expect(() => request.emit('response', upstream)).not.toThrow();
      await expect(promise).rejects.toThrow(/could not be represented \(status 10[13]\)/);
      expect(request.aborted).toBe(true);
    }
  );

  test('rejects with an AbortError when the signal fires before the response', async () => {
    const controller = new AbortController();
    const { promise, request } = startNetFetch(REMOTE, { signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(request.aborted).toBe(true);
  });

  test('an already-aborted signal never opens a connection', async () => {
    const controller = new AbortController();
    controller.abort();
    const requestImpl = jest.fn();

    await expect(
      netGatewayFetch(REMOTE, { signal: controller.signal }, { requestImpl })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestImpl).not.toHaveBeenCalled();
  });

  test('aborting mid-stream tears down the request and errors the body', async () => {
    const controller = new AbortController();
    const { promise, request } = startNetFetch(REMOTE, { signal: controller.signal });
    const upstream = new FakeIncomingMessage({});
    request.emit('response', upstream);
    const response = await promise;

    const reader = response.body.getReader();
    upstream.emit('data', Buffer.from('partial'));
    expect(Buffer.from((await reader.read()).value).toString()).toBe('partial');

    controller.abort();

    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    expect(request.aborted).toBe(true);
  });

  test('cancelling the body stream aborts the upstream request', async () => {
    const { promise, request } = startNetFetch(REMOTE);
    const upstream = new FakeIncomingMessage({});
    request.emit('response', upstream);
    const response = await promise;

    await response.body.cancel();

    expect(request.aborted).toBe(true);
  });

  test('a connection failure rejects with the network error', async () => {
    const { promise, request } = startNetFetch(REMOTE);
    request.emit('error', new Error('net::ERR_CONNECTION_REFUSED'));

    await expect(promise).rejects.toThrow('net::ERR_CONNECTION_REFUSED');
  });

  test('a stream that dies mid-body errors the reader', async () => {
    const { promise, request } = startNetFetch(REMOTE);
    const upstream = new FakeIncomingMessage({});
    request.emit('response', upstream);
    const response = await promise;
    const reader = response.body.getReader();
    upstream.emit('data', Buffer.from('half'));
    await reader.read();

    upstream.emit('error', new Error('net::ERR_CONNECTION_RESET'));

    await expect(reader.read()).rejects.toThrow('net::ERR_CONNECTION_RESET');
  });

  test('applies backpressure instead of buffering the whole gateway response', async () => {
    const { promise, request } = startNetFetch(REMOTE);
    const upstream = new FakeIncomingMessage({});
    request.emit('response', upstream);
    const response = await promise;

    // Nobody has read yet: one chunk fills the default queue.
    upstream.emit('data', Buffer.alloc(64 * 1024));
    expect(upstream.paused).toBe(true);

    const reader = response.body.getReader();
    await reader.read();
    await new Promise((resolve) => setImmediate(resolve));
    expect(upstream.paused).toBe(false);
  });

  // Fail closed: with no usable `net`, the request must fail rather than fall
  // back to a transport that ignores the session proxy.
  test('fails when Electron net is unavailable rather than dialling around it', async () => {
    await expect(netGatewayFetch(REMOTE)).rejects.toThrow('Electron net.request is unavailable');
  });
});

// What a `session.webRequest` listener sees for a `net.request` dial: no
// webContents. adblock and x402-detect skip exactly these (R1-M1/M2 on #462).
const ownDial = (url) => ({ url, webContentsId: undefined, resourceType: 'other' });

// Design 0015, The transport: main's Swarm executor POSTs an upload streamed
// from the core to a remote node. Electron gathers a body written without
// `chunkedEncoding` whole before it starts the request, so a stream goes
// chunked, each chunk written only once Chromium has taken the last.
describe('netGatewayFetch with a stream body', () => {
  const CHUNK = 64 * 1024;
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  // A source the transport pulls: `pulls` counts its reads, each a fresh
  // 64 KiB chunk of `fill`; `cancelled` is the reason it was cancelled with.
  function source({ chunks = 4, fill = (i) => i, failAt = null, empty = false } = {}) {
    const state = { pulls: 0, cancelled: null };
    state.stream = new ReadableStream(
      {
        pull(controller) {
          if (empty || state.pulls === chunks) {
            controller.close();
            return;
          }
          if (state.pulls === failAt) {
            controller.error(new Error('body_stream_error'));
            return;
          }
          state.pulls += 1;
          controller.enqueue(new Uint8Array(CHUNK).fill(fill(state.pulls)));
        },
        cancel(reason) {
          state.cancelled = reason;
        },
      },
      { highWaterMark: 0 }
    );
    return state;
  }

  function startStreaming(body, init = {}) {
    let request = null;
    const requestImpl = jest.fn((options) => {
      request = new FakeClientRequest(options);
      request.holdWrites = true;
      return request;
    });
    const promise = netGatewayFetch(
      REMOTE,
      { method: 'POST', redirect: 'manual', body, ...init },
      { requestImpl }
    );
    return { promise, request };
  }

  test('a stopped reader holds one chunk: the next is pulled only once Chromium takes the last', async () => {
    const body = source({ chunks: 3 });
    const dial = startStreaming(body.stream);
    await flush();
    const { request } = dial;
    expect(request.chunkedEncoding).toBe(true);
    // Chromium hasn't taken the first chunk (the node doesn't read): one
    // chunk pulled, one written, and nothing more however long it waits.
    for (let i = 0; i < 5; i += 1) await flush();
    expect(body.pulls).toBe(1);
    expect(request.written).toHaveLength(1);
    expect(request.ended).toBe(false);

    request.takeWrite();
    await flush();
    expect(body.pulls).toBe(2);
    expect(request.written).toHaveLength(2);
    request.takeWrite();
    await flush();
    request.takeWrite();
    await flush();
    expect(body.pulls).toBe(3);
    expect(request.written.map((chunk) => [chunk.length, chunk[0]])).toEqual([
      [CHUNK, 1],
      [CHUNK, 2],
      [CHUNK, 3],
    ]);
    expect(request.ended).toBe(true);

    emitResponse(request, { status: 201, chunks: ['{"reference":"r"}'] });
    const response = await dial.promise;
    expect(response.status).toBe(201);
    await expect(response.text()).resolves.toBe('{"reference":"r"}');
    expect(body.cancelled).toBeNull();
  });

  test('an empty stream goes as no body, unchunked', async () => {
    const body = source({ empty: true });
    const dial = startStreaming(body.stream);
    await flush();
    expect(dial.request.chunkedEncoding).toBe(false);
    expect(dial.request.written).toEqual([]);
    expect(dial.request.ended).toBe(true);
  });

  test('empty chunks are skipped, never written', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(Buffer.from('ab'));
        controller.enqueue(new Uint8Array(0));
        controller.close();
      },
    });
    const dial = startStreaming(stream);
    await flush();
    dial.request.takeWrite();
    await flush();
    expect(dial.request.written).toEqual([Buffer.from('ab')]);
    expect(dial.request.ended).toBe(true);
  });

  test('a body that fails mid-upload aborts the request with its error', async () => {
    const body = source({ chunks: 4, failAt: 1 });
    const dial = startStreaming(body.stream);
    await flush();
    dial.request.takeWrite();
    await expect(dial.promise).rejects.toThrow('body_stream_error');
    expect(dial.request.aborted).toBe(true);
    expect(dial.request.ended).toBe(false);
  });

  test('a chunk that is not bytes fails the request', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue('text');
        controller.close();
      },
    });
    const dial = startStreaming(stream);
    await expect(dial.promise).rejects.toThrow('a stream body yields bytes only');
    expect(dial.request.aborted).toBe(true);
  });

  test('a body that fails after the answer errors the answer body', async () => {
    let fail;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('first'));
        fail = (err) => controller.error(err);
      },
    });
    const dial = startStreaming(stream);
    await flush();
    dial.request.takeWrite();
    await flush();
    // The node answers before the body is over (an early 413, say).
    emitResponse(dial.request, { status: 413, end: false });
    const response = await dial.promise;
    const reader = response.body.getReader();
    const read = reader.read();
    fail(new Error('body_stream_error'));
    await expect(read).rejects.toThrow('body_stream_error');
    expect(dial.request.aborted).toBe(true);
  });

  test('an abort mid-upload cancels the body and the request', async () => {
    const body = source({ chunks: 4 });
    const controller = new AbortController();
    const dial = startStreaming(body.stream, { signal: controller.signal });
    await flush();
    expect(body.pulls).toBe(1);
    controller.abort();
    await expect(dial.promise).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(dial.request.aborted).toBe(true);
    expect(body.cancelled).toMatchObject({ name: 'AbortError' });
    // Chromium taking the held chunk late pulls nothing more.
    dial.request.takeWrite();
    await flush();
    expect(body.pulls).toBe(1);
  });

  test('a request that fails while a chunk is held cancels the body', async () => {
    const body = source({ chunks: 4 });
    const dial = startStreaming(body.stream);
    await flush();
    // The guard's cancel, or the connection's failure.
    dial.request.emit('error', new Error('net::ERR_BLOCKED_BY_CLIENT'));
    await expect(dial.promise).rejects.toThrow('net::ERR_BLOCKED_BY_CLIENT');
    await flush();
    expect(body.cancelled).toMatchObject({ name: 'AbortError' });
    expect(body.pulls).toBe(1);
  });

  test("the node's answer ending before the body cancels what is left of it", async () => {
    const body = source({ chunks: 4 });
    const dial = startStreaming(body.stream);
    await flush();
    emitResponse(dial.request, { status: 400, chunks: ['{"message":"bad"}'] });
    const response = await dial.promise;
    await expect(response.text()).resolves.toBe('{"message":"bad"}');
    await flush();
    expect(body.cancelled).toMatchObject({ name: 'AbortError' });
    expect(body.pulls).toBe(1);
  });

  test.each([
    [
      'the onion gate refuses the dial',
      () => ({
        url: 'http://antnode.onion:1633/bytes',
        deps: { requestImpl: jest.fn(), resolveProxy: async () => 'DIRECT' },
      }),
      OnionGateRefusal,
    ],
    [
      'the call was aborted before it',
      () => {
        const controller = new AbortController();
        controller.abort();
        return { init: { signal: controller.signal }, deps: { requestImpl: jest.fn() } };
      },
      /aborted/,
    ],
    [
      'the request cannot be made',
      () => ({
        deps: {
          requestImpl: () => {
            throw new Error('Electron net.request is unavailable');
          },
        },
      }),
      /unavailable/,
    ],
    [
      'a header cannot be set',
      () => ({
        init: { headers: { 'bad header': 'x' } },
        deps: {
          requestImpl: (options) => {
            const request = new FakeClientRequest(options);
            request.setHeader = () => {
              throw new TypeError('Invalid header name');
            };
            return request;
          },
        },
      }),
      /Invalid header name/,
    ],
  ])('a body the dial never wrote is cancelled when %s', async (_label, setup, error) => {
    const body = source({ chunks: 4 });
    const { url = REMOTE, init = {}, deps } = setup();
    await expect(
      netGatewayFetch(url, { method: 'POST', body: body.stream, ...init }, deps)
    ).rejects.toThrow(error);
    await flush();
    expect(body.pulls).toBe(0);
    expect(body.cancelled).not.toBeNull();
  });

  test('a redirect ends the upload: the hop is never taken, the body cancelled', async () => {
    const body = source({ chunks: 4 });
    const dial = startStreaming(body.stream);
    await flush();
    emitRedirect(dial.request, { status: 307, location: 'http://127.0.0.1:1633/bytes' });
    const response = await dial.promise;
    expect(response.status).toBe(307);
    await flush();
    expect(dial.request.aborted).toBe(true);
    expect(body.cancelled).toMatchObject({ name: 'AbortError' });
  });
});

describe('isGatewayTransportRequest', () => {
  const URL_A = 'https://ccip.example/0xabc/0x1234.json';

  test('matches a dial only while it is in flight', async () => {
    expect(isGatewayTransportRequest(ownDial(URL_A))).toBe(false);
    const { promise, request } = startNetFetch(URL_A);
    expect(isGatewayTransportRequest(ownDial(URL_A))).toBe(true);
    // Chromium reports the canonical URL; WHATWG canonicalisation matches it.
    expect(isGatewayTransportRequest(ownDial('HTTPS://CCIP.example:443/0xabc/0x1234.json'))).toBe(
      true
    );
    const response = new FakeIncomingMessage({ statusCode: 200 });
    request.emit('response', response);
    // Headers are back: onBeforeRequest and onHeadersReceived — the only
    // listeners that ask — have run, so the dial is released.
    expect(isGatewayTransportRequest(ownDial(URL_A))).toBe(false);
    const res = await promise;
    response.emit('data', Buffer.from('{}'));
    response.emit('end');
    await readAll(res);
    expect(isGatewayTransportRequest(ownDial(URL_A))).toBe(false);
  });

  // R2-M1 on #462: `detectExternalGatewayVersion`'s `if (!res.ok) return null`
  // walks away from a body it never reads or cancels. That must not leave the
  // URL tracked — every later unattributed request for it would skip adblock
  // and x402-detect.
  test('an abandoned, never-ending body does not pin the URL', async () => {
    const url = 'https://gw.example/api/v0/version';
    const { promise, request } = startNetFetch(url, { method: 'POST' });
    const response = new FakeIncomingMessage({ statusCode: 500 });
    request.emit('response', response);
    const res = await promise;
    expect(res.ok).toBe(false);
    response.emit('data', Buffer.from('first chunk'));
    // …and nothing ever reads, cancels, or ends it.
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);
  });

  test('never matches a request a page made for the same URL', async () => {
    const { promise, request } = startNetFetch(URL_A);
    expect(isGatewayTransportRequest({ url: URL_A, webContentsId: 7 })).toBe(false);
    expect(isGatewayTransportRequest({ url: URL_A, webContentsId: 0 })).toBe(false);
    expect(isGatewayTransportRequest(ownDial('https://ccip.example/other'))).toBe(false);
    request.emit('error', new Error('net::ERR_FAILED'));
    await promise.catch(() => {});
  });

  test.each([
    ['a redirect', (request) => request.emit('redirect', 302, 'GET', 'https://x.example/', {})],
    ['a network error', (request) => request.emit('error', new Error('net::ERR_FAILED'))],
    [
      'a null-body status',
      (request) => request.emit('response', new FakeIncomingMessage({ statusCode: 204 })),
    ],
  ])('is released after %s', async (_label, answer) => {
    const url = 'https://gw.example/released';
    const { promise, request } = startNetFetch(url, { redirect: 'error' });
    expect(isGatewayTransportRequest(ownDial(url))).toBe(true);
    answer(request);
    await promise.catch(() => {});
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);
  });

  test('is released when the caller aborts or cancels the body', async () => {
    const url = 'https://gw.example/aborted';
    const controller = new AbortController();
    const first = startNetFetch(url, { signal: controller.signal });
    controller.abort();
    await expect(first.promise).rejects.toThrow();
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);

    const second = startNetFetch(url);
    second.request.emit('response', new FakeIncomingMessage({ statusCode: 200 }));
    const res = await second.promise;
    await res.body.cancel();
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);
  });

  test('two concurrent dials of one URL stay matched until both are over', async () => {
    const url = 'https://gw.example/twice';
    const a = startNetFetch(url);
    const b = startNetFetch(url);
    a.request.emit('error', new Error('net::ERR_FAILED'));
    await a.promise.catch(() => {});
    expect(isGatewayTransportRequest(ownDial(url))).toBe(true);
    b.request.emit('error', new Error('net::ERR_FAILED'));
    await b.promise.catch(() => {});
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);
  });

  test('a dial whose request cannot be created leaves nothing registered', async () => {
    const url = 'https://gw.example/no-net';
    await expect(netGatewayFetch(url)).rejects.toThrow('Electron net.request is unavailable');
    expect(isGatewayTransportRequest(ownDial(url))).toBe(false);
  });
});

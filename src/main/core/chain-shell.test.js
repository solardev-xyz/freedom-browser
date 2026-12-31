const { JsonText, ShellError } = require('./core-client');
const { makeHop } = require('./naming-shell');
const { netGatewayFetch } = require('../ipfs/gateway-transport');
const { MAX_LOOKUPS } = require('../networks/local-addresses');
const { FakeClientRequest } = require('../../../test/helpers/fake-electron-net');
const {
  registerChainShell,
  isChainRequest,
  NOT_SENT,
  ANSWER_BYTES,
} = require('./chain-shell');
const { BroadcastRecords } = require('./chain-broadcasts');

/** A reply's text, as the core reads it: a result written as JSON text
 * ({@link JsonText}) is its bytes. */
function textOf(text) {
  const bytes = Buffer.alloc(text.length);
  text.writeInto(bytes, 0);
  return bytes.toString('utf8');
}

/** A handler's result as the core reads it: parsed, if written as text. */
const asParsed = (result) => (result instanceof JsonText ? JSON.parse(textOf(result)) : result);

jest.mock('../ens-prefetch', () => ({ prefetchGatewayUrl: jest.fn() }));

const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
const MIB = 1024 * 1024;
const tick = () => new Promise(setImmediate);
const base64 = (text) => Buffer.from(text).toString('base64');

/** A body that streams `first`, then never ends; `state.cancelled` records
 * its cancel. */
function endless(first = '') {
  const state = { cancelled: false };
  const stream = new ReadableStream({
    start(controller) {
      if (first) controller.enqueue(new Uint8Array(Buffer.from(first)));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** A body of `total` bytes, streamed in 256 KiB chunks, each made as it is
 * pulled: `state.sent` counts the bytes made, `state.cancelled` its cancel. */
function streamed(total) {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream({
    pull(controller) {
      const size = Math.min(256 * 1024, total - state.sent);
      if (size <= 0) {
        controller.close();
        return;
      }
      state.sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** A hop's answer. */
const answer = (status, body = '', headers = {}) => ({
  status,
  headers,
  body: Buffer.from(body),
});

/**
 * The executors on a client that records their registrations: chain 1's
 * endpoints at generation 2, chain 100's at 5. `call` runs a handler as the
 * client does, `charge` standing in for main's pool.
 */
function setUp({ hop, lookup, charge = () => true, broadcasts } = {}) {
  const routes = [];
  const client = { handle: (method, fn, options) => routes.push({ method, fn, options }) };
  const endpoints = new Map([
    ['e1', { url: 'https://a.rpc.example', chainId: 1 }],
    ['e2', { url: 'http://public.example', chainId: 1 }],
    ['e3', { url: 'http://127.0.0.1:8545', chainId: 1 }],
    ['e4', { url: 'https://hidden.onion', chainId: 1 }],
    ['g1', { url: 'https://gnosis.rpc.example', chainId: 100 }],
  ]);
  const generations = new Map([
    [1, 2],
    [100, 5],
  ]);
  const config = {
    endpoint: (ref) => endpoints.get(ref) ?? null,
    generation: (chainId) => generations.get(chainId) ?? 0,
  };
  hop = hop || jest.fn(async () => answer(200, '{"result":"0x1"}'));
  lookup = lookup || jest.fn(async () => [{ address: '104.18.12.34', family: 4 }]);
  registerChainShell(client, config, { hop, lookup, broadcasts });
  const call = (method, params, signal = new AbortController().signal) => {
    const route = routes.find((r) => r.method === method);
    expect(route.options.when(params)).toBe(true);
    return Promise.resolve()
      .then(() => route.fn(params, { signal, charge }))
      .then(asParsed);
  };
  return { call, hop, lookup, routes, generations };
}

const rpc = (extra = {}) => ({
  endpoint: 'e1',
  body: BODY,
  policy: 'plain',
  max_bytes: ANSWER_BYTES,
  generation: 2,
  deadline_ms: 5000,
  ...extra,
});

/** The failure code a call ends with. */
const failure = (pending) =>
  pending.then(
    (result) => ({ result }),
    (err) => (err instanceof ShellError ? err.code : err)
  );

describe('the chain executors', () => {
  test("take the chain thread's requests, by their params, and leave naming's", () => {
    const { routes } = setUp();
    expect(routes.map((r) => r.method)).toEqual(['shell.rpc']);
    expect(isChainRequest({ generation: 1 })).toBe(true);
    expect(isChainRequest({})).toBe(true);
    expect(isChainRequest({ generations: { ens: 1 } })).toBe(false);
  });
});

describe('shell.rpc', () => {
  test('one POST of the body to the endpoint behind the reference, answered in base64', async () => {
    const { call, hop } = setUp();
    expect(await call('shell.rpc', rpc())).toEqual({
      status: 200,
      body: base64('{"result":"0x1"}'),
    });
    expect(hop).toHaveBeenCalledTimes(1);
    expect(hop).toHaveBeenCalledWith(
      'https://a.rpc.example',
      expect.objectContaining({
        method: 'POST',
        body: BODY,
        headers: { 'content-type': 'application/json' },
        max: ANSWER_BYTES,
      })
    );
  });

  test('a 429 is the answer: no back-off, no second attempt', async () => {
    const hop = jest.fn(async () => answer(429, '', { 'retry-after': '1' }));
    const { call } = setUp({ hop });
    expect(await call('shell.rpc', rpc())).toEqual({ status: 429, body: '' });
    expect(hop).toHaveBeenCalledTimes(1);
  });

  test('a non-2xx answer is its status, its body cancelled unread', async () => {
    for (const status of [500, 404, 401]) {
      const { stream, state } = endless('x'.repeat(100));
      const { call } = setUp({
        hop: makeHop({ fetch: jest.fn(async () => new Response(stream, { status })) }),
      });
      expect(await call('shell.rpc', rpc())).toEqual({ status, body: '' });
      await tick();
      expect(state.cancelled).toBe(true);
    }
  });

  test("redirects follow naming's rule: method and body kept, each hop checked", async () => {
    const hop = jest
      .fn()
      .mockResolvedValueOnce(answer(307, '', { location: 'https://b.rpc.example/x' }))
      .mockResolvedValueOnce(answer(200, 'ok'));
    const { call } = setUp({ hop });
    expect(await call('shell.rpc', rpc())).toEqual({ status: 200, body: base64('ok') });
    expect(hop.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ['https://a.rpc.example', 'POST', BODY],
      ['https://b.rpc.example/x', 'POST', BODY],
    ]);
    // A hop the endpoint policy refuses: `refused`, after a send.
    const refusing = setUp({
      hop: jest.fn(async () => answer(302, '', { location: 'https://10.0.0.1/' })),
    });
    expect(await failure(refusing.call('shell.rpc', rpc()))).toBe('refused');
    // A relative redirect, or a downgrade to http, is the answer itself.
    for (const location of ['/elsewhere', 'http://b.rpc.example/']) {
      const kept = setUp({ hop: jest.fn(async () => answer(302, '', { location })) });
      expect(await kept.call('shell.rpc', rpc())).toEqual({ status: 302, body: '' });
    }
  });

  // Review of #692 (security, M2): what the endpoint policy takes as an
  // endpoint isn't a redirect target main may dial.
  test.each([
    ['another loopback port', 'e3', 'http://127.0.0.1:9443/admin', null],
    ['loopback, from a public host', 'e1', 'https://127.0.0.1:9443/admin', null],
    ['a name resolving to loopback', 'e1', 'https://rebind.example/', '127.0.0.1'],
    ['a name resolving to a LAN', 'e1', 'https://intranet.example/', '192.168.1.10'],
  ])(
    "a redirect off the endpoint's origin to %s is refused before it is dialled",
    async (_name, endpoint, location, resolved) => {
      const hop = jest.fn(async () => answer(307, '', { location }));
      const lookup = jest.fn(async () => [{ address: resolved ?? '104.18.12.34', family: 4 }]);
      const { call } = setUp({ hop, lookup });
      expect(await failure(call('shell.rpc', rpc({ endpoint })))).toBe('refused');
      expect(hop).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(resolved ? 1 : 0);
    }
  );

  test('a node the user runs may redirect within its own origin', async () => {
    const hop = jest
      .fn()
      .mockResolvedValueOnce(answer(308, '', { location: 'http://127.0.0.1:8545/rpc' }))
      .mockResolvedValueOnce(answer(200, 'ok'));
    const { call, lookup } = setUp({ hop });
    expect(await call('shell.rpc', rpc({ endpoint: 'e3' }))).toEqual({
      status: 200,
      body: base64('ok'),
    });
    expect(hop.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:8545',
      'http://127.0.0.1:8545/rpc',
    ]);
    expect(lookup).not.toHaveBeenCalled();
  });

  test('main performs nothing for a stale generation or an unknown reference: not_sent', async () => {
    const { call, hop } = setUp();
    for (const params of [
      rpc({ generation: 1 }),
      rpc({ generation: '2' }),
      rpc({ generation: undefined }),
      rpc({ endpoint: 'nope' }),
      rpc({ endpoint: undefined }),
    ]) {
      expect(await call('shell.rpc', params)).toEqual(NOT_SENT);
    }
    expect(hop).not.toHaveBeenCalled();
    // A generation main hasn't seen yet is newer, never stale.
    expect(await call('shell.rpc', rpc({ generation: 3 }))).toMatchObject({ status: 200 });
  });

  // Design 0005, Main's record: what the core sends of a broadcast is known
  // to main even if the core dies before it answers.
  test("an exchange sending a broadcast's bytes marks its record as it starts; one never started doesn't", async () => {
    const RAW = '0xf86b80aa';
    const broadcasts = new BroadcastRecords();
    const record = broadcasts.begin(1, RAW);
    const elsewhere = broadcasts.begin(100, RAW);
    const { call, hop } = setUp({ broadcasts });
    const send = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'eth_sendRawTransaction',
      params: [RAW.toUpperCase().replace('0X', '0x')],
    });
    // Nothing performed: nothing marked.
    expect(await call('shell.rpc', rpc({ body: send, generation: 1 }))).toEqual(NOT_SENT);
    expect(await call('shell.rpc', rpc({ body: send, endpoint: 'e2' }))).toEqual(NOT_SENT);
    // A read names no transaction.
    await call('shell.rpc', rpc());
    expect(record.sent).toBe(false);
    hop.mockImplementationOnce(async () => {
      // Marked before the request leaves main.
      expect(record).toMatchObject({ sent: true, source: 'direct' });
      return answer(200, '{"result":"0x1"}');
    });
    await call('shell.rpc', rpc({ body: send }));
    expect(record.sent).toBe(true);
    // Its endpoint is chain 1's: chain 100's broadcast of the bytes isn't
    // marked.
    expect(elsewhere.sent).toBe(false);
  });

  test('nor for an endpoint refused before connecting, or a request cancelled first', async () => {
    const { call, hop } = setUp();
    // Plain http off this machine: the endpoint policy refuses it.
    expect(await call('shell.rpc', rpc({ endpoint: 'e2' }))).toEqual(NOT_SENT);
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await call('shell.rpc', rpc(), cancelled.signal)).toEqual(NOT_SENT);
    expect(hop).not.toHaveBeenCalled();
    // Loopback http is allowed.
    await call('shell.rpc', rpc({ endpoint: 'e3' }));
    expect(hop).toHaveBeenCalledWith('http://127.0.0.1:8545', expect.anything());
  });

  /** The session's own transport, its proxy lookup answering `proxy`, and
   * `requestImpl` for the requests it makes. */
  const session = ({ proxy = 'DIRECT', requestImpl = jest.fn() } = {}) =>
    makeHop({
      fetch: (url, init) =>
        netGatewayFetch(url, init, { resolveProxy: async () => proxy, requestImpl }),
    });

  test("the onion gate's refusal of the first hop is not_sent; of a later hop, refused", async () => {
    const requestImpl = jest.fn();
    const first = setUp({ hop: session({ requestImpl }) });
    expect(await first.call('shell.rpc', rpc({ endpoint: 'e4' }))).toEqual(NOT_SENT);
    expect(requestImpl).not.toHaveBeenCalled();
    // After a hop that was sent, the gate's refusal proves nothing more.
    const fetch = jest
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { location: 'https://next.onion/' } })
      )
      .mockImplementationOnce((url, init) =>
        netGatewayFetch(url, init, { resolveProxy: async () => 'DIRECT', requestImpl })
      );
    const later = setUp({ hop: makeHop({ fetch }) });
    expect(await failure(later.call('shell.rpc', rpc()))).toBe('refused');
    expect(fetch).toHaveBeenCalledTimes(2);
    // Any other failure may have followed a send.
    const reset = setUp({
      hop: makeHop({ fetch: jest.fn(async () => Promise.reject(new Error('ECONNRESET'))) }),
    });
    expect(await failure(reset.call('shell.rpc', rpc()))).toBe('network');
  });

  // Review of #692 (security, M1): only the gate's own refusal is evidence;
  // text naming it is not.
  test('a request that fails once written is the network, whatever its error says', async () => {
    const written = [];
    const requestImpl = jest.fn((options) => {
      const request = new FakeClientRequest(options);
      request.write = (chunk) => written.push(Buffer.from(chunk));
      request.end = () =>
        setImmediate(() =>
          request.emit('error', new Error('.onion gateway connection lost after the write'))
        );
      return request;
    });
    const { call } = setUp({ hop: session({ requestImpl }) });
    expect(await failure(call('shell.rpc', rpc()))).toBe('network');
    expect(Buffer.concat(written).toString()).toBe(BODY);
  });

  test('a body that fails after the answer began is the network, whatever its error says', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('{"res')));
      },
      pull(controller) {
        controller.error(new Error('.onion gateway read failed'));
      },
    });
    const { call } = setUp({ hop: makeHop({ fetch: jest.fn(async () => new Response(body)) }) });
    expect(await failure(call('shell.rpc', rpc()))).toBe('network');
  });

  test('the answer cap is the smaller of max_bytes and 18 MiB, enforced while reading', async () => {
    const { call, hop } = setUp();
    await call('shell.rpc', rpc({ max_bytes: 64 * MIB }));
    expect(hop.mock.calls[0][1]).toMatchObject({ max: 18 * MIB, declared: false });
    await call('shell.rpc', rpc({ max_bytes: 1000 }));
    expect(hop.mock.calls[1][1]).toMatchObject({ max: 1000, declared: false });
    const over = setUp({
      hop: makeHop({
        fetch: jest.fn(async () => new Response(new Blob(['x'.repeat(600), 'y'.repeat(600)]))),
      }),
    });
    expect(await failure(over.call('shell.rpc', rpc({ max_bytes: 1000 })))).toBe('too_large');
    // A declared length past the cap doesn't fail the answer at its
    // headers: only the bytes received count, as on `main` (#1650).
    const declared = setUp({
      hop: makeHop({
        fetch: jest.fn(
          async () => new Response('x', { headers: { 'content-length': String(19 * MIB) } })
        ),
      }),
    });
    expect(await declared.call('shell.rpc', rpc({ max_bytes: 32 * MIB }))).toEqual({
      status: 200,
      body: base64('x'),
    });
  });

  // `main`'s router (#1650's readBoundedJson) gives a log scan 4 MiB and
  // fails an answer only once the bytes received pass it, so an answer
  // fails no sooner here than there.
  // The mock streams close cleanly: a real HTTP stream cut short before the
  // cap can fail as `network` instead (gateway-transport.js).
  describe("a log scan's 4 MiB cap", () => {
    const LOG_SCAN = rpc({
      max_bytes: 4 * MIB,
      body: '{"jsonrpc":"2.0","id":1000000000001,"method":"eth_getLogs","params":[{"fromBlock":"0x0","toBlock":"0xf423f"}]}',
    });
    const declared = { 'content-length': String(5 * MIB) };

    test('a body declaring 5 MiB is read past its headers, and fails once 4 MiB is passed', async () => {
      const { stream, state } = streamed(5 * MIB);
      const charged = [];
      const { call } = setUp({
        hop: makeHop({ fetch: jest.fn(async () => new Response(stream, { headers: declared })) }),
        charge: (bytes) => charged.push(bytes) > 0,
      });
      expect(await failure(call('shell.rpc', LOG_SCAN))).toBe('too_large');
      // Every byte up to the cap was kept, and the chunk crossing it had
      // arrived; the rest was never read.
      expect(charged.reduce((sum, bytes) => sum + bytes, 0)).toBe(4 * MIB);
      expect(state.sent).toBeGreaterThan(4 * MIB);
      await tick();
      expect(state.cancelled).toBe(true);
      expect(state.sent).toBeLessThan(5 * MIB);
    });

    test('a body declaring 5 MiB that sends 3 MiB is answered whole', async () => {
      const { stream } = streamed(3 * MIB);
      const { call } = setUp({
        hop: makeHop({ fetch: jest.fn(async () => new Response(stream, { headers: declared })) }),
      });
      const reply = await call('shell.rpc', LOG_SCAN);
      expect(reply.status).toBe(200);
      expect(Buffer.from(reply.body, 'base64').equals(Buffer.alloc(3 * MIB, 0x61))).toBe(true);
    });

    test('a body with no declared length that streams past 4 MiB is too_large', async () => {
      const { stream, state } = streamed(5 * MIB);
      const { call } = setUp({
        hop: makeHop({ fetch: jest.fn(async () => new Response(stream)) }),
      });
      expect(await failure(call('shell.rpc', LOG_SCAN))).toBe('too_large');
      expect(state.sent).toBeGreaterThan(4 * MIB);
      await tick();
      expect(state.cancelled).toBe(true);
    });
  });

  test("a body past main's pool is busy, its stream cancelled", async () => {
    const { stream, state } = endless('x'.repeat(1000));
    const charged = [];
    const { call } = setUp({
      hop: makeHop({ fetch: jest.fn(async () => new Response(stream)) }),
      charge: (bytes) => {
        charged.push(bytes);
        return false;
      },
    });
    expect(await failure(call('shell.rpc', rpc()))).toBe('busy');
    expect(charged).toEqual([1000]);
    await tick();
    expect(state.cancelled).toBe(true);
  });

  test('a request main cannot read is refused, before anything is sent', async () => {
    const { call, hop } = setUp();
    for (const params of [
      rpc({ policy: 'ethers' }),
      rpc({ policy: undefined }),
      rpc({ body: { method: 'x' } }),
      rpc({ max_bytes: -1 }),
      rpc({ max_bytes: 1.5 }),
      rpc({ max_bytes: undefined }),
    ]) {
      expect(await failure(call('shell.rpc', params))).toBe('refused');
    }
    expect(hop).not.toHaveBeenCalled();
  });

  test('past its deadline it is timeout; cancelled by the core, cancelled', async () => {
    const hang = jest.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );
    const { call } = setUp({ hop: hang });
    expect(await failure(call('shell.rpc', rpc({ deadline_ms: 5 })))).toBe('timeout');
    const cancel = new AbortController();
    const pending = failure(call('shell.rpc', rpc(), cancel.signal));
    await tick();
    cancel.abort();
    expect(await pending).toBe('cancelled');
  });

  test("every other failure is one of the chain thread's codes, never internal", async () => {
    for (const thrown of [
      new TypeError('boom'),
      new ShellError('internal'),
      new ShellError('unknown_method'),
      'a string',
    ]) {
      const { call } = setUp({ hop: jest.fn(async () => Promise.reject(thrown)) });
      expect(await failure(call('shell.rpc', rpc()))).toBe('network');
    }
  });

  // Review of #692 (security, N1).
  test('lookups a cancel left running keep their slots: past the bound, busy', async () => {
    const settle = [];
    const lookup = jest.fn(
      () =>
        new Promise((resolve) => {
          settle.push(resolve);
        })
    );
    const hop = jest.fn(async (url) =>
      url.startsWith('https://a.rpc.example')
        ? answer(307, '', { location: 'https://b.rpc.example/' })
        : answer(200, '{}')
    );
    const { call } = setUp({ hop, lookup });
    // Waves of exchanges, each cancelled while its redirect's lookup runs on.
    const wave = async (size) => {
      const cancels = Array.from({ length: size }, () => new AbortController());
      const pending = cancels.map((cancel) => failure(call('shell.rpc', rpc(), cancel.signal)));
      await tick();
      for (const cancel of cancels) cancel.abort();
      return Promise.all(pending);
    };
    for (let i = 0; i < MAX_LOOKUPS / 16; i++) {
      expect(new Set(await wave(16))).toEqual(new Set(['cancelled']));
    }
    expect(lookup).toHaveBeenCalledTimes(MAX_LOOKUPS);
    // Every slot is still held: the next redirect that needs one is busy,
    // and no lookup starts.
    expect(await failure(call('shell.rpc', rpc()))).toBe('busy');
    expect(lookup).toHaveBeenCalledTimes(MAX_LOOKUPS);
    // Once they settle, the slots come back.
    for (const resolve of settle) resolve([{ address: '104.18.12.34', family: 4 }]);
    lookup.mockImplementation(async () => [{ address: '104.18.12.34', family: 4 }]);
    await tick();
    expect(await call('shell.rpc', rpc())).toMatchObject({ status: 200 });
    expect(lookup).toHaveBeenCalledTimes(MAX_LOOKUPS + 1);
  });

  test('a hung lookup ends at the deadline, as timeout', async () => {
    const hop = jest.fn(async () => answer(307, '', { location: 'https://slow.example/' }));
    const { call } = setUp({ hop, lookup: jest.fn(() => new Promise(() => {})) });
    expect(await failure(call('shell.rpc', rpc({ deadline_ms: 5 })))).toBe('timeout');
  });
});

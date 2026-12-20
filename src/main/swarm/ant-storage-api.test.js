const mockGetAntApiUrl = jest.fn();
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
  getAntApiUrl: () => mockGetAntApiUrl(),
  getService: () => ({ mode: 'bundled' }),
}));
jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const api = require('./ant-storage-api');

const respond = (body, status = 200) =>
  jest
    .fn()
    .mockResolvedValue(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
    );

beforeEach(() => {
  mockGetAntApiUrl.mockReset().mockReturnValue('http://127.0.0.1:11633/');
});

describe('antRequest', () => {
  test('resolves the body, status and the node’s message', async () => {
    const fetchImpl = respond(
      { code: 400, message: 'not enough xDAI: send 0.1200 more xDAI' },
      400
    );
    await expect(api.getStorageQuote({ depth: 20, days: 30 }, { fetchImpl })).resolves.toEqual({
      ok: false,
      status: 400,
      data: { code: 400, message: 'not enough xDAI: send 0.1200 more xDAI' },
      message: 'not enough xDAI: send 0.1200 more xDAI',
    });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'http://127.0.0.1:11633/v0/storage/quote?depth=20&days=30'
    );
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      signal: expect.any(AbortSignal),
    });
  });

  test('never sends without a node URL, and says so', async () => {
    mockGetAntApiUrl.mockReturnValue(null);
    const fetchImpl = jest.fn();
    await expect(
      api.buyStorage({ depth: 20, amountPerChunk: '1' }, { fetchImpl })
    ).resolves.toMatchObject({
      ok: false,
      status: 0,
      notSent: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('tells a timeout from a refused connection', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    await expect(
      api.getHealth({ fetchImpl: jest.fn().mockRejectedValue(timeout) })
    ).resolves.toMatchObject({ status: 0, timedOut: true, unreachable: false });
    await expect(
      api.getHealth({ fetchImpl: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) })
    ).resolves.toMatchObject({ status: 0, timedOut: false, unreachable: true });
  });

  test('a refused connection never delivered the request; a reset mid-request may have', async () => {
    // undici's shape: TypeError('fetch failed') with the socket error as cause.
    const failed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    const refused = await api.buyStorage(
      { depth: 20, amountPerChunk: '1' },
      { fetchImpl: jest.fn().mockRejectedValue(failed('ECONNREFUSED')) }
    );
    expect(refused).toMatchObject({ status: 0, unreachable: true, refused: true });
    expect(api.isUncertainWrite(refused)).toBe(false);
    expect(api.describeAntError(refused)).toBe('Cannot reach the Swarm node.');

    const reset = await api.buyStorage(
      { depth: 20, amountPerChunk: '1' },
      { fetchImpl: jest.fn().mockRejectedValue(failed('ECONNRESET')) }
    );
    expect(reset).toMatchObject({ status: 0, unreachable: true, refused: false });
    expect(api.isUncertainWrite(reset)).toBe(true);
  });

  test('a lost route is certain only when the connect failed with it, not a write on a connected socket', async () => {
    const failed = (cause) => Object.assign(new TypeError('fetch failed'), { cause });
    const buy = (cause) =>
      api.buyStorage(
        { depth: 20, amountPerChunk: '1' },
        { fetchImpl: jest.fn().mockRejectedValue(failed(cause)) }
      );
    for (const code of ['EHOSTUNREACH', 'ENETUNREACH']) {
      const atConnect = await buy({ code, syscall: 'connect' });
      expect(atConnect).toMatchObject({ status: 0, unreachable: true, refused: true });
      expect(api.isUncertainWrite(atConnect)).toBe(false);
      for (const cause of [{ code, syscall: 'write' }, { code, syscall: 'read' }, { code }]) {
        const afterConnect = await buy(cause);
        expect(afterConnect).toMatchObject({ status: 0, unreachable: true, refused: false });
        expect(api.isUncertainWrite(afterConnect)).toBe(true);
      }
    }
  });

  test('redacts the chain bridge capability antd quotes from a failed chain request (#992)', async () => {
    const token = 'c0ffee'.repeat(10) + 'beef';
    const quoted = (path) =>
      `authorise payment: rpc: http: error sending request for url (http://127.0.0.1:53211${path})`;
    const res = await api.buyStorage(
      { depth: 20, amountPerChunk: '1' },
      { fetchImpl: respond({ code: 502, message: quoted(`/ant-chain/${token}`) }, 502) }
    );
    const redacted = quoted('/ant-chain/[redacted]');
    expect(res).toMatchObject({ status: 502, message: redacted, data: { message: redacted } });
    expect(JSON.stringify(res)).not.toContain(token);
    expect(api.describeAntError(res, 'Buying storage')).not.toContain(token);
  });

  test('keeps a non-JSON body out of `data`', async () => {
    await expect(api.getNode({ fetchImpl: respond('<html>', 502) })).resolves.toEqual({
      ok: false,
      status: 502,
      data: null,
      message: null,
    });
  });
});

describe('storage routes', () => {
  test('buys immutable batches unless told otherwise', async () => {
    const fetchImpl = respond({ batchID: 'ab' }, 201);
    await api.buyStorage({ depth: 20, amountPerChunk: '65676' }, { fetchImpl });
    await api.buyStorage({ depth: 20, amountPerChunk: '65676', immutable: false }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      [
        'POST',
        'http://127.0.0.1:11633/v0/storage/buy?depth=20&amountPerChunk=65676&immutable=true',
      ],
      [
        'POST',
        'http://127.0.0.1:11633/v0/storage/buy?depth=20&amountPerChunk=65676&immutable=false',
      ],
    ]);
  });

  // freedom-hq/ant#332 (v0.5.80): each xDAI-funded write carries the quote's
  // `swapInputWei` as its cap, or antd refuses it with a 400.
  test('caps each funded write at the quote’s swap input', async () => {
    const fetchImpl = respond({ batchID: 'ab' }, 201);
    await api.buyStorage(
      { depth: 20, amountPerChunk: '65676', maxXdaiWei: '4870462562463782' },
      { fetchImpl }
    );
    await api.extendStorage(
      { batchId: 'ab', amountPerChunk: '9', depth: 22, maxXdaiWei: '0' },
      { fetchImpl }
    );
    await api.topUpSettlementDeposit({ maxXdaiWei: '700' }, { fetchImpl });
    await api.topUpSettlementDeposit({ amountPlur: '1000', maxXdaiWei: '5' }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:11633/v0/storage/buy?depth=20&amountPerChunk=65676&maxXdaiWei=4870462562463782&immutable=true',
      'http://127.0.0.1:11633/v0/storage/extend?batchId=ab&amountPerChunk=9&depth=22&maxXdaiWei=0',
      'http://127.0.0.1:11633/v0/settlement/deposit?maxXdaiWei=700',
      'http://127.0.0.1:11633/v0/settlement/deposit?amount=1000&maxXdaiWei=5',
    ]);
  });

  test('extends by time, or resizes when given a depth', async () => {
    const fetchImpl = respond({ batchID: 'ab' });
    await api.extendStorage({ batchId: 'ab', amountPerChunk: '9' }, { fetchImpl });
    await api.extendStorage({ batchId: 'ab', amountPerChunk: '9', depth: 22 }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:11633/v0/storage/extend?batchId=ab&amountPerChunk=9',
      'http://127.0.0.1:11633/v0/storage/extend?batchId=ab&amountPerChunk=9&depth=22',
    ]);
  });

  test('prices an extension against the batch', async () => {
    const fetchImpl = respond({});
    await api.getStorageQuote({ batchId: 'ab', days: 0, depth: 22 }, { fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'http://127.0.0.1:11633/v0/storage/quote?batchId=ab&depth=22&days=0'
    );
  });

  test('reads and tops up the settlement deposit', async () => {
    const fetchImpl = respond({ needsTopUp: false });
    await api.getSettlementDeposit({ fetchImpl });
    await api.getSettlementDeposit({ amountPlur: '1000000000000000', fetchImpl });
    await api.topUpSettlementDeposit({}, { fetchImpl });
    await api.topUpSettlementDeposit({ amountPlur: '1000000000000000' }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['GET', 'http://127.0.0.1:11633/v0/settlement/deposit'],
      // freedom-hq/ant#332: the price of depositing that much more.
      ['GET', 'http://127.0.0.1:11633/v0/settlement/deposit?amount=1000000000000000'],
      ['POST', 'http://127.0.0.1:11633/v0/settlement/deposit'],
      // freedom-hq/ant#126: deposit that much more, whatever the target.
      ['POST', 'http://127.0.0.1:11633/v0/settlement/deposit?amount=1000000000000000'],
    ]);
  });

  test('flips the swap switch with a JSON body, and only a bare boolean', async () => {
    const fetchImpl = respond({ swapSwitch: true, swapEnabled: false, persisted: false });
    const res = await api.setSwapEnabled(false, { fetchImpl });
    expect(res).toMatchObject({ ok: true, data: { swapEnabled: false } });
    await api.setSwapEnabled('yes', { fetchImpl });
    const [[url, init], [, second]] = fetchImpl.mock.calls;
    expect(url).toBe('http://127.0.0.1:11633/v0/settlement/swap');
    expect(init).toMatchObject({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
    });
    // The JSON's bytes: the node's transport takes bytes or a stream.
    expect(new TextDecoder().decode(init.body)).toBe('{"swapEnabled":false}');
    // No `Origin` from the main process: antd's web-page guard lets it through.
    expect(init.headers).not.toHaveProperty('Origin');
    expect(new TextDecoder().decode(second.body)).toBe('{"swapEnabled":false}');
  });

  test('a read sends no body and no content type', async () => {
    const fetchImpl = respond({});
    await api.getNode({ fetchImpl });
    expect(fetchImpl.mock.calls[0][1]).not.toHaveProperty('body');
    expect(fetchImpl.mock.calls[0][1].headers).toBeUndefined();
  });
});

describe('classifying failures', () => {
  const res = (status, message = null, extra = {}) => ({
    ok: false,
    status,
    data: null,
    message,
    ...extra,
  });

  test('a node without the routes: Bee’s 404 and an older Ant’s fallback 501', () => {
    expect(api.isStorageRouteMissing(res(404, 'Not Found'))).toBe(true);
    expect(api.isStorageRouteMissing(res(404))).toBe(true);
    // The quote route itself, for a batch that is gone: the routes exist.
    expect(api.isStorageRouteMissing(res(404, 'batch not found on chain'))).toBe(false);
    expect(api.isStorageRouteMissing(res(405))).toBe(true);
    expect(api.isStorageRouteMissing(res(501, 'not implemented in ant'))).toBe(true);
    expect(
      api.isStorageRouteMissing(
        res(501, 'on-chain writes require a configured wallet key + RPC endpoint')
      )
    ).toBe(false);
    expect(api.isStorageRouteMissing({ ok: true, status: 200 })).toBe(false);
  });

  test('an upload refused because peers have not synced the batch yet', () => {
    expect(
      api.isBatchNotYetKnownError(
        'Unprocessable Entity: {"code":422,"message":"push chunk failed: pushsync: postage batch 0xb8be73e4475fe3166d58a935d31bcfae417e6265143ba037cd271e89430b6ab1 rejected by 2 peer(s) as not found on-chain (peer said: invalid stamp: batchstore get: get batch b8be73e4475fe3166d58a935d31bcfae417e6265143ba037cd271e89430b6ab1: storage: not found, not found)"}'
      )
    ).toBe(true);
    expect(api.isBatchNotYetKnownError('pushsync: no peers')).toBe(false);
    expect(api.isBatchNotYetKnownError(undefined)).toBe(false);
  });

  test('a write whose outcome is unknown', () => {
    expect(api.isUncertainWrite(res(504, 'chain transaction timed out'))).toBe(true);
    expect(api.isUncertainWrite(res(0, null, { timedOut: true }))).toBe(true);
    expect(api.isUncertainWrite(res(0, null, { unreachable: true }))).toBe(true);
    expect(api.isUncertainWrite(res(0, null, { notSent: true }))).toBe(false);
    expect(api.isUncertainWrite(res(0, null, { unreachable: true, refused: true }))).toBe(false);
    expect(api.isUncertainWrite(res(502, 'reverted'))).toBe(false);
    expect(api.isUncertainWrite(res(409, 'busy'))).toBe(false);
  });

  test.each([
    [
      res(400, 'not enough xDAI: send 0.1200 more xDAI to your account, then try again'),
      'not enough xDAI: send 0.1200 more xDAI to your account, then try again',
    ],
    [
      res(409, 'another on-chain operation is in progress'),
      'another on-chain operation is in progress',
    ],
    [
      res(503, 'chain init in progress; retry shortly'),
      'The Swarm node is still connecting to Gnosis Chain. This can take a few minutes after it starts.',
    ],
    [
      res(501, 'on-chain writes require a configured wallet key + RPC endpoint'),
      'The Swarm node cannot send transactions: it has no Gnosis Chain connection or no wallet key.',
    ],
    [
      res(501, 'not implemented in ant'),
      'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant.',
    ],
    [
      res(502, 'swap xDAI for xBZZ: transaction reverted: 0x0'),
      'Buying storage failed on Gnosis Chain: swap xDAI for xBZZ: transaction reverted: 0x0',
    ],
    [
      res(504, 'chain transaction timed out'),
      'Gnosis Chain did not confirm the transaction in time. It may still go through.',
    ],
    [res(404, 'batch not found on chain'), 'Buying storage failed: batch not found on chain.'],
    [res(500), 'Buying storage failed (HTTP 500).'],
    [res(0, null, { notSent: true }), 'The Swarm node is not running.'],
    [res(0, null, { timedOut: true }), 'The Swarm node did not answer in time.'],
    [res(0, null, { unreachable: true }), 'Cannot reach the Swarm node.'],
  ])('describes %j for the user', (response, message) => {
    expect(api.describeAntError(response, 'Buying storage')).toBe(message);
  });
});

// antd answers a funded write only once its last transaction is mined, up to
// 17 minutes later since v0.5.80 (freedom-hq/ant#343). Node's fetch gives up on
// response headers after 300 s whatever the AbortSignal says, so the writes go
// over node:http with only the signal as their bound.
describe('the funded writes’ transport', () => {
  const http = require('http');
  let server;
  let seen;
  let answer;

  beforeEach(async () => {
    seen = [];
    answer = (req, res) => {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{"batchID":"ab"}');
    };
    server = http.createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      answer(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    mockGetAntApiUrl.mockReturnValue(`http://127.0.0.1:${server.address().port}`);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test('allows longer than antd’s 17-minute write cap', () => {
    expect(api.WRITE_TIMEOUT_MS).toBeGreaterThan(17 * 60_000);
  });

  test('buy, extend and deposit go over it by default, as plain main-process requests', async () => {
    const globalFetch = jest.spyOn(global, 'fetch');
    await expect(
      api.buyStorage({ depth: 20, amountPerChunk: '1', maxXdaiWei: '2' })
    ).resolves.toEqual({ ok: true, status: 201, data: { batchID: 'ab' }, message: null });
    await api.extendStorage({ batchId: 'ab', amountPerChunk: '1', maxXdaiWei: '2' });
    await api.topUpSettlementDeposit({ maxXdaiWei: '2' });
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'POST /v0/storage/buy?depth=20&amountPerChunk=1&maxXdaiWei=2&immutable=true',
      'POST /v0/storage/extend?batchId=ab&amountPerChunk=1&maxXdaiWei=2',
      'POST /v0/settlement/deposit?maxXdaiWei=2',
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();
    // Ant v0.5.80 refuses a write a web page makes (freedom-hq/ant#319): no
    // Origin, no Sec-Fetch-Site; and its Host allowlist accepts this Host.
    for (const { headers } of seen) {
      expect(headers).not.toHaveProperty('origin');
      expect(headers).not.toHaveProperty('sec-fetch-site');
      expect(headers.host).toBe(`127.0.0.1:${server.address().port}`);
    }
  });

  test('reads an error answer like fetch does', async () => {
    answer = (req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"code":400,"message":"missing required ?maxXdaiWei= query param"}');
    };
    await expect(api.buyStorage({ depth: 20, amountPerChunk: '1' })).resolves.toMatchObject({
      ok: false,
      status: 400,
      message: 'missing required ?maxXdaiWei= query param',
    });
  });

  test('a write still waiting at its deadline times out (outcome unknown)', async () => {
    answer = () => {};
    const res = await api.buyStorage(
      { depth: 20, amountPerChunk: '1', maxXdaiWei: '2' },
      { timeoutMs: 50 }
    );
    expect(res).toMatchObject({ ok: false, status: 0, timedOut: true });
    expect(api.isUncertainWrite(res)).toBe(true);
  });

  test('a refused connection is a write that never left', async () => {
    const { port } = server.address();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    server = http.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    mockGetAntApiUrl.mockReturnValue(`http://127.0.0.1:${port}`);
    const res = await api.topUpSettlementDeposit({ maxXdaiWei: '2' });
    expect(res).toMatchObject({ ok: false, status: 0, unreachable: true, refused: true });
    expect(api.isUncertainWrite(res)).toBe(false);
  });

  test('a connection dropped mid-answer is an uncertain write', async () => {
    answer = (req, res) => {
      res.writeHead(201, { 'Content-Length': '100' });
      res.write('{"batch');
      setTimeout(() => req.socket.destroy(), 10);
    };
    const res = await api.buyStorage({ depth: 20, amountPerChunk: '1', maxXdaiWei: '2' });
    expect(res).toMatchObject({ ok: false, status: 0, unreachable: true, refused: false });
    expect(api.isUncertainWrite(res)).toBe(true);
  });
});

describe('pinned uploads (#1406, freedom-hq/ant#348)', () => {
  const REF = 'a'.repeat(64);
  const BATCH = 'b'.repeat(64);

  test('reads the pins, an upload’s stamp counts and a tag', async () => {
    const fetchImpl = respond({});
    await api.getPins({ fetchImpl });
    await api.getStampCoverage(REF, { fetchImpl });
    await api.createTag({ fetchImpl });
    await api.getTag(7, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['GET', 'http://127.0.0.1:11633/pins'],
      ['GET', `http://127.0.0.1:11633/stewardship/${REF}/stamps`],
      ['POST', 'http://127.0.0.1:11633/tags'],
      ['GET', 'http://127.0.0.1:11633/tags/7'],
    ]);
    expect(fetchImpl.mock.calls[0][1].headers).toBeUndefined();
  });

  test('re-uploads with the batch, and the tag when there is one', async () => {
    const fetchImpl = respond({ code: 200, message: 'OK' });
    await expect(
      api.reuploadPinned({ reference: REF, batchId: BATCH, tagUid: 7 }, { fetchImpl })
    ).resolves.toMatchObject({ ok: true, status: 200 });
    await api.reuploadPinned({ reference: REF, batchId: BATCH, tagUid: null }, { fetchImpl });
    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method, url, init.headers])).toEqual([
      [
        'PUT',
        `http://127.0.0.1:11633/stewardship/${REF}`,
        { 'swarm-postage-batch-id': BATCH, 'swarm-tag': '7' },
      ],
      ['PUT', `http://127.0.0.1:11633/stewardship/${REF}`, { 'swarm-postage-batch-id': BATCH }],
    ]);
    expect(fetchImpl.mock.calls[0][1].body).toBeUndefined();
  });

  test('a JSON body still goes with the extra headers', async () => {
    const fetchImpl = respond({});
    await api.antRequest('POST', '/x', {
      body: { a: 1 },
      headers: { 'swarm-tag': '1' },
      fetchImpl,
    });
    expect(fetchImpl.mock.calls[0][1].headers).toEqual({
      'swarm-tag': '1',
      'Content-Type': 'application/json',
    });
  });
});

describe("a write's stop signal (round 3 on #1565)", () => {
  test('on the loopback node a request already made is never cut off: its answer is read', async () => {
    const controller = new AbortController();
    let seenSignal;
    const fetchImpl = jest.fn(async (_url, init) => {
      seenSignal = init.signal;
      controller.abort();
      return new Response(JSON.stringify({ batchID: 'ab'.repeat(32) }), { status: 201 });
    });
    const res = await api.buyStorage({ depth: 20, amountPerChunk: '1', immutable: true, maxXdaiWei: '1' }, { fetchImpl, signal: controller.signal });
    expect(res.ok).toBe(true);
    expect(seenSignal.aborted).toBe(false);
  });

  test('a stop before it goes sends nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = jest.fn();
    const res = await api.buyStorage({ depth: 20, amountPerChunk: '1', immutable: true, maxXdaiWei: '1' }, { fetchImpl, signal: controller.signal });
    expect(res).toMatchObject({ ok: false, notSent: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

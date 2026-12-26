/**
 * The read boundary (node-read-boundary.js, #1571 Codex round 38): which
 * requests are boundary reads, and that main's own reads through
 * ant-storage-api.js are recorded for the backend they went to, as they
 * answer, before the caller sees them.
 */
const mockGetAntApiUrl = jest.fn();
jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
  getAntApiUrl: () => mockGetAntApiUrl(),
  getService: () => ({ mode: 'bundled' }),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const nodeReads = require('./node-read-boundary');
const api = require('./ant-storage-api');

const ID = 'AB'.repeat(32);
const id = ID.toLowerCase();

describe('routeOf', () => {
  test.each([
    ['GET', '/stamps', { name: 'stamps' }],
    // A list with a query may be a subset on a node that reads one (round 39).
    ['GET', '/stamps?limit=1', { name: 'stamps', partial: true }],
    ['GET', '/stamps?all=true', { name: 'stamps', partial: true }],
    // One batch, the wallet, the chequebook and the chain's state answer the
    // same whatever query they carry.
    ['GET', `/stamps/${ID}?x=1`, { name: 'stamp', id }],
    ['GET', '/wallet?verbose=1', { name: 'wallet' }],
    ['GET', '/chequebook/balance?x=1', { name: 'chequebookBalance' }],
    ['GET', '/chainstate', { name: 'chainState' }],
    ['GET', `/stamps/0x${ID}`, { name: 'stamp', id }],
    ['GET', `/batches/${ID}`, { name: 'chainBatch', id }],
    ['GET', '/batches/zz', null],
    ['GET', '/wallet', { name: 'wallet' }],
    ['GET', '/chequebook/address', { name: 'chequebookAddress' }],
    ['GET', '/chequebook/balance', { name: 'chequebookBalance' }],
    ['GET', '/v0/storage/quote?depth=20&days=30', { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }],
    ['GET', '/v0/storage/quote?depth=020&days=30', { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }],
    ['GET', `/v0/storage/quote?batchId=${ID}&days=30`, { name: 'quote', query: { batchId: id, depth: null, days: '30' } }],
    // Names no one purchase: read, never recorded as one (its balances still count).
    ['GET', '/v0/storage/quote?depth=20&days=30&days=90', { name: 'quote', query: null }],
    // Ant reads only the named parameters: another is ignored.
    ['GET', '/v0/storage/quote?depth=20&days=30&x=1', { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }],
    ['GET', '/v0/storage/quote?days=30', { name: 'quote', query: null }],
    // Ant trims a number, however padded, but never a batch ID (round 41).
    ['GET', '/v0/storage/quote?depth=20&days=0000000000030', { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }],
    ['GET', `/v0/storage/quote?batchId=%20${ID}&days=30`, { name: 'quote', query: null }],
    ['GET', '/v0/settlement/deposit', { name: 'deposit', query: { amount: null } }],
    ['GET', '/v0/settlement/deposit?amount=0100', { name: 'deposit', query: { amount: '100' } }],
    ['GET', '/v0/settlement/deposit?amount=abc', { name: 'deposit', query: null }],
    ['POST', '/v0/settlement/deposit', null],
    // The node's status and settlement state (round 48); the settlement
    // switch's PUT answers that state, the one PUT read (round 49).
    ['GET', '/node', { name: 'node' }],
    ['GET', '/v0/settlement/swap', { name: 'settlementSwap' }],
    ['PUT', '/v0/settlement/swap', { name: 'settlementSwap' }],
    ['PUT', '/stamps', null],
    ['GET', '/stewardship/aa/stamps', null],
    ['GET', '/health', null],
  ])('%s %s', (method, path, route) => {
    expect(nodeReads.routeOf(method, path)).toEqual(route);
  });
});

describe("main's own reads (ant-storage-api.js)", () => {
  let seen;
  let observer;
  beforeEach(() => {
    mockGetAntApiUrl.mockReset().mockReturnValue('http://127.0.0.1:11633/');
    seen = [];
    let n = 0;
    observer = {
      begin: (backend) => ({ n: (n += 1), backend }),
      record: (token, route, answer) => seen.push({ token, route, answer }),
    };
    nodeReads.setObserver(observer);
  });
  afterEach(() => nodeReads.clearObserver(observer));

  const respond = (body, status = 200) => jest.fn(async () => new Response(JSON.stringify(body), { status }));

  test('each boundary read is recorded, in dispatch order, for the backend it went to, before the caller sees it; the caller gets its token', async () => {
    const list = { stamps: [{ batchID: id }] };
    const quote = { walletAddress: '0x' + '12'.repeat(20), walletXdaiWei: '1' };
    const listFetch = respond(list);
    const quoteFetch = respond(quote);
    const [listed, priced] = await Promise.all([
      api.getStamps({ fetchImpl: listFetch }),
      api.getStorageQuote({ depth: 20, days: 30 }, { fetchImpl: quoteFetch }),
    ]);
    expect(seen).toEqual([
      { token: { n: 1, backend: { url: 'http://127.0.0.1:11633' } }, route: { name: 'stamps' }, answer: { ok: true, status: 200, data: list, message: null } },
      { token: { n: 2, backend: { url: 'http://127.0.0.1:11633' } }, route: { name: 'quote', query: { batchId: null, depth: '20', days: '30' } }, answer: { ok: true, status: 200, data: quote, message: null } },
    ]);
    expect(listed.read).toEqual({ n: 1, backend: { url: 'http://127.0.0.1:11633' } });
    expect(priced.read).toEqual({ n: 2, backend: { url: 'http://127.0.0.1:11633' } });
  });

  // Codex round 64: one batch read on its own, when the list leaves its
  // balance out, is a boundary read like the list.
  test('one batch read on its own is recorded as that batch, and waits for the turn like the list', async () => {
    const body = { batchID: id, amount: '5', depth: 20, batchTTL: 100 };
    const fetchImpl = respond(body);
    const res = await api.getStamp(id, { fetchImpl });
    expect(res).toMatchObject({ ok: true, data: body });
    expect(seen).toEqual([expect.objectContaining({ route: { name: 'stamp', id }, answer: expect.objectContaining({ ok: true, data: body }) })]);
    expect(nodeReads.gate({ method: 'GET', path: nodeReads.PATHS.stamp(id) })).toBeNull();
  });

  test('the wallet, the chequebook and the deposit reads too; a failed one is recorded as failed, with the node\'s message', async () => {
    await api.getWallet({ fetchImpl: respond({ walletAddress: '0x' + '12'.repeat(20) }) });
    await api.getChequebookAddress({ fetchImpl: respond({ chequebookAddress: '0x' + '34'.repeat(20) }) });
    await api.getChequebookBalance({ fetchImpl: respond({ totalBalance: '5' }) });
    await api.getSettlementDeposit({ amountPlur: '100', fetchImpl: respond({ code: 502, message: 'rpc down' }, 502) });
    expect(seen.map(({ route, answer }) => [route.name, answer.ok, answer.message])).toEqual([
      ['wallet', true, null],
      ['chequebookAddress', true, null],
      ['chequebookBalance', true, null],
      ['deposit', false, 'rpc down'],
    ]);
    expect(seen[3].route.query).toEqual({ amount: '100' });
  });

  // Codex round 49: the settlement switch's answer, the node's settlement
  // state, is recorded for the node it went to; a failed one as failed.
  test("the settlement switch's PUT answer is recorded, for the backend it went to", async () => {
    const state = { supported: true, swapSwitch: true, swapEnabled: true, paying: false, chequebook: '0x' + '34'.repeat(20), depositedPlur: null, issuedPlur: null, availablePlur: null, persisted: false };
    const fetchImpl = respond(state);
    const res = await api.setSwapEnabled(true, { fetchImpl });
    expect(res).toMatchObject({ ok: true, data: state });
    expect(fetchImpl.mock.calls[0][1]?.method ?? fetchImpl.mock.calls[0][0]?.method).toBe('PUT');
    await api.setSwapEnabled(false, { fetchImpl: respond({ code: 503, message: 'busy' }, 503) });
    expect(seen.map(({ token, route, answer }) => [token.backend.url, route.name, answer.ok, answer.data?.chequebook ?? null])).toEqual([
      ['http://127.0.0.1:11633', 'settlementSwap', true, state.chequebook],
      ['http://127.0.0.1:11633', 'settlementSwap', false, null],
    ]);
  });

  test('a read that never answered is recorded as failed', async () => {
    const fetchImpl = jest.fn(async () => {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    });
    await api.getStamps({ fetchImpl });
    expect(seen).toEqual([expect.objectContaining({ route: { name: 'stamps' }, answer: { ok: false, status: 0, data: null, message: null } })]);
  });

  test('the agent\'s chain batch read over antGet is recorded, and the caller still reads the same body; another GET is not', async () => {
    const { antBackend } = require('./bzz-protocol');
    const body = { batchID: id, batchTTL: 5, depth: 20 };
    const request = jest.fn(async ({ path }) => new Response(JSON.stringify(path.startsWith('/batches/') ? body : { other: true }), { status: 200 }));
    const spy = jest.spyOn(require('./bzz-protocol'), 'antBackend').mockImplementation((opts) => ({ ...antBackend(opts), url: 'http://127.0.0.1:11633', request }));
    try {
      const response = await api.antGet(nodeReads.PATHS.chainBatch(id));
      expect(JSON.parse(await response.text())).toEqual(body);
      await api.antGet('/bytes/aa');
      // The chain's state too: its raw postage rate, before the agent's floor (round 39).
      await api.antGet(nodeReads.PATHS.chainState);
      expect(seen).toEqual([
        expect.objectContaining({ route: { name: 'chainBatch', id }, answer: { ok: true, status: 200, data: body, message: null } }),
        expect.objectContaining({ route: { name: 'chainState' }, answer: expect.objectContaining({ ok: true, data: { other: true } }) }),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  // Codex round 58: a read of the list or of one batch waits while the
  // observer samples its own (its `gate`); any other read goes at once.
  test("a list or batch read waits for the observer's turn; its order is taken when it goes; another read never waits", async () => {
    let release;
    const turn = new Promise((resolve) => (release = resolve));
    observer.gate = () => turn;
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).not.toBeNull();
    expect(nodeReads.gate({ method: 'GET', path: `/stamps/${id}` })).not.toBeNull();
    expect(nodeReads.gate({ method: 'GET', path: `/batches/${id}` })).not.toBeNull();
    for (const path of ['/wallet', '/chainstate', '/v0/settlement/deposit', '/v0/storage/quote?depth=20&days=30', '/health']) {
      expect(nodeReads.gate({ method: 'GET', path })).toBeNull();
    }
    const listFetch = respond({ stamps: [] });
    const walletFetch = respond({ walletAddress: '0x' + '12'.repeat(20) });
    const listed = api.getStamps({ fetchImpl: listFetch });
    await api.getWallet({ fetchImpl: walletFetch });
    await new Promise((resolve) => setImmediate(resolve));
    expect(listFetch).not.toHaveBeenCalled();
    expect(seen.map(({ route }) => route.name)).toEqual(['wallet']);
    release();
    await listed;
    expect(listFetch).toHaveBeenCalledTimes(1);
    expect(seen.map(({ token, route }) => [token.n, route.name])).toEqual([[1, 'wallet'], [2, 'stamps']]);
  });

  test("the agent's chain batch read over antGet waits for the turn too", async () => {
    const { antBackend } = require('./bzz-protocol');
    const request = jest.fn(async () => new Response(JSON.stringify({ batchID: id }), { status: 200 }));
    const spy = jest.spyOn(require('./bzz-protocol'), 'antBackend').mockImplementation((opts) => ({ ...antBackend(opts), url: 'http://127.0.0.1:11633', request }));
    let release;
    observer.gate = () => new Promise((resolve) => (release = resolve));
    try {
      const read = api.antGet(nodeReads.PATHS.chainBatch(id));
      await new Promise((resolve) => setImmediate(resolve));
      expect(request).not.toHaveBeenCalled();
      release();
      await read;
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test('no turn to wait for, or an observer whose turn throws: the read goes at once', async () => {
    observer.gate = () => null;
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    observer.gate = () => {
      throw new Error('broke');
    };
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    await expect(api.getStamps({ fetchImpl: respond({ stamps: [] }) })).resolves.toMatchObject({ ok: true });
  });

  test('without an observer nothing is recorded and the answer is as the node gave it; an observer that throws never breaks the reader', async () => {
    nodeReads.clearObserver(observer);
    const plain = await api.getStamps({ fetchImpl: respond({ stamps: [] }) });
    expect(plain).toEqual({ ok: true, status: 200, data: { stamps: [] }, message: null });
    nodeReads.setObserver({ begin: () => ({}), record: () => { throw new Error('observer broke'); } });
    await expect(api.getStamps({ fetchImpl: respond({ stamps: [] }) })).resolves.toMatchObject({ ok: true });
  });
});

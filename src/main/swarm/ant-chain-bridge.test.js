const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Wallet } = require('ethers');
const {
  startAntChainBridge,
  MAX_ACTIVE,
  MAX_QUEUED,
  MAX_CONNECTIONS,
  antShrinksLogScanOn,
  rankLogScanError,
  antErrorReply,
  LOG_SCAN_ERROR_RANK,
} = require('./ant-chain-bridge');

function post(url, body, headers = {}, method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method,
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) })
        );
      }
    );
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}
const rpc = (method = 'eth_getBalance', params = ['0xabc', 'latest']) => ({
  jsonrpc: '2.0',
  id: 7,
  method,
  params,
});
let bridge, router, log;
beforeEach(async () => {
  router = {
    request: jest.fn().mockResolvedValue({ result: '0x12', source: 'myotis' }),
    broadcastRawTransaction: jest.fn().mockResolvedValue({ result: '0xhash', source: 'direct' }),
  };
  log = { info: jest.fn(), verbose: jest.fn(), warn: jest.fn() };
  bridge = await startAntChainBridge({ router, log });
});
afterEach(async () => {
  await bridge.close();
});

test('routes exact Gnosis requests and unwraps result without promoting trust', async () => {
  const response = await post(bridge.url, rpc());
  expect(response).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 7, result: '0x12' } });
  expect(router.request).toHaveBeenCalledWith(100, 'eth_getBalance', ['0xabc', 'latest'], {
    signal: expect.any(AbortSignal),
    background: true,
  });
  router.request.mockResolvedValue({ result: [], source: 'direct', verified: false });
  expect(
    (await post(bridge.url, rpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2' }]))).body.result
  ).toEqual([]);
  expect(log.verbose).toHaveBeenLastCalledWith('[Ant chain] eth_getLogs via direct');
  expect(log.info).not.toHaveBeenCalled();
});

test.each(
  [
    ['wrong token', {}, 'POST', true],
    ['origin', { origin: 'https://evil.example' }],
    ['null origin', { origin: 'null' }],
    ['fetch metadata', { 'sec-fetch-site': 'same-origin' }],
    ['rebound host', { host: 'evil.example' }],
    ['preflight', {}, 'OPTIONS'],
    ['form', { 'content-type': 'text/plain' }],
  ].map(([name, headers, method = 'POST', wrongToken = false]) => [
    name,
    headers,
    method,
    wrongToken,
  ])
)('refuses %s before routing', async (_name, headers, method, wrongToken) => {
  const result = await post(wrongToken ? bridge.url + '0' : bridge.url, rpc(), headers, method);
  expect(result.status).toBeGreaterThanOrEqual(400);
  expect(router.request).not.toHaveBeenCalled();
});

// Ant v0.5.58+ asks for the chain id before every wallet scan and keys the
// saved scan by it; the bridge serves Gnosis only, so it answers 100 itself.
test('answers eth_chainId with Gnosis without routing', async () => {
  const response = await post(bridge.url, rpc('eth_chainId', []));
  expect(response).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 7, result: '0x64' } });
  expect(router.request).not.toHaveBeenCalled();
});

test.each([
  ['{', -32700],
  [[rpc()], -32600],
  [{ ...rpc(), id: undefined }, -32600],
  [rpc('personal_sign'), -32601],
  [rpc('eth_sendTransaction'), -32601],
  [rpc('eth_sendRawTransaction', ['0x12']), -32601],
  [' '.repeat(256 * 1024 + 1), -32600],
])('rejects unsupported or malformed requests', async (body, code) => {
  expect((await post(bridge.url, body)).body.error.code).toBe(code);
  expect(router.request).not.toHaveBeenCalled();
  expect(router.broadcastRawTransaction).not.toHaveBeenCalled();
});

test('coverage failure stays an error, never an empty log result', async () => {
  router.request.mockRejectedValue(
    Object.assign(new Error('failed at https://rpc.example/key-123 upstream'), { code: -32000 })
  );
  const response = await post(bridge.url, rpc('eth_getLogs', [{}]));
  expect(response.body.error.code).toBe(-32000);
  expect(response.body).not.toHaveProperty('result');
  expect(JSON.stringify(response)).not.toContain('key-123');
  expect(response.body.error.message).toBe('Chain request failed: failed at [url] upstream');
  expect(log.warn.mock.calls.join()).not.toContain('upstream');
  expect(router.request).toHaveBeenCalledTimes(1);
});

const antShrinks = antShrinksLogScanOn;

test('range-limit and timeout failures keep wording Ant shrinks its log scan on', async () => {
  router.request.mockRejectedValue(
    Object.assign(new Error('query exceeds max block range 50000'), { code: -32005 })
  );
  const ranged = await post(bridge.url, rpc('eth_getLogs', [{}]));
  expect(ranged.body.error.code).toBe(-32005);
  expect(antShrinks(ranged.body.error.message)).toBe(true);

  // Router exhaustion after a direct per-URL client timeout.
  router.request.mockRejectedValue(
    new Error('All chain sources failed for eth_getLogs (direct: RPC query timeout after 60000ms)')
  );
  const exhausted = await post(bridge.url, rpc('eth_getLogs', [{}]));
  expect(exhausted.body.error.code).toBe(-32002);
  expect(antShrinks(exhausted.body.error.message)).toBe(true);

  // The bridge's own deadline.
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, timeoutMs: 30 });
  router.request.mockImplementation(
    (_c, _m, _p, { signal }) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve({ result: [] })))
  );
  const timedOut = await post(bridge.url, rpc('eth_getLogs', [{}]));
  expect(antShrinks(timedOut.body.error.message)).toBe(true);
});

test('Ant reads are background work, and its log scans go as the Ant profile', async () => {
  await post(bridge.url, rpc('eth_getLogs', [{}]));
  // The core's `ant_scan`: neither Myotis nor Colibri answers, its errors
  // are ranked and its endpoints range-capped.
  expect(router.request).toHaveBeenLastCalledWith(100, 'eth_getLogs', [{}], {
    signal: expect.any(AbortSignal),
    background: true,
    profile: 'ant_scan',
  });
  // Other reads are not ranked: Ant does not adapt them to the error.
  await post(bridge.url, rpc('eth_blockNumber', []));
  expect(router.request).toHaveBeenLastCalledWith(100, 'eth_blockNumber', [], {
    signal: expect.any(AbortSignal),
    background: true,
  });
});

// The router keeps the most useful error by this rank: range-limit (depends
// on the query, final) > timeout > possible range cap > endpoint-dependent.
test.each([
  ['range limit', { code: -32005, message: 'query exceeds max block range 50000' }, 'REQUEST'],
  [
    'too many results',
    { code: -32005, message: 'query returned more than 10000 results' },
    'REQUEST',
  ],
  ['response size', { code: -32008, message: 'Log response size exceeded' }, 'REQUEST'],
  [
    'client timeout',
    { message: 'RPC query timeout after 5000ms', failureKind: 'timeout' },
    'TIMEOUT',
  ],
  ['upstream timeout reply', { code: -32000, message: 'query timeout exceeded' }, 'TIMEOUT'],
  [
    'source deadline',
    { message: 'Colibri exceeded its 5000ms interactive deadline', failureKind: 'timeout' },
    'TIMEOUT',
  ],
  ['abort', { name: 'AbortError', message: 'This operation was aborted' }, 'TIMEOUT'],
  [
    'method not found',
    { code: -32601, message: 'the method eth_getLogs does not exist/is not available' },
    'ENDPOINT',
  ],
  ['internal error', { code: -32603, message: 'internal error' }, 'ENDPOINT'],
  ['rate limit with a -32005 code', { code: -32005, message: 'rate limit exceeded' }, 'ENDPOINT'],
  [
    'daily quota',
    { code: -32005, message: 'daily request count exceeded, request rate limited' },
    'ENDPOINT',
  ],
  [
    'Infura project throttle',
    { code: -32005, message: 'project ID request rate exceeded' },
    'ENDPOINT',
  ],
  // Coded replies matching Ant's needles without naming a throttle or the
  // query's size: possibly a range cap, kept over endpoint failures (R3-F1).
  ['EIP-1474 limit exceeded', { code: -32005, message: 'limit exceeded' }, 'HINT'],
  ['a coded needle-only reply', { code: -32000, message: 'more than allowed' }, 'HINT'],
  ['log count cap', { code: -32005, message: 'query exceeds limit of 10000 logs' }, 'HINT'],
  [
    'ranges over N blocks',
    { code: -32000, message: 'ranges over 10000 blocks are not supported' },
    'HINT',
  ],
  [
    'result count cap',
    { code: -32005, message: 'logs matched by query exceeds limit of 10000' },
    'REQUEST',
  ],
  [
    'Alchemy response size',
    {
      code: -32602,
      message:
        'Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range',
    },
    'REQUEST',
  ],
  ['Ankr range cap', { code: -32602, message: 'block range is too wide' }, 'REQUEST'],
  ['range limit exceeded', { code: -32005, message: 'Block range limit exceeded' }, 'REQUEST'],
  [
    'QuickNode range cap',
    { code: -32602, message: 'eth_getLogs is limited to a 10,000 range' },
    'REQUEST',
  ],
  [
    'QuickNode blocks range cap',
    { code: -32602, message: 'eth_getLogs is limited to a 10,000 blocks range' },
    'REQUEST',
  ],
  [
    'reth behind head',
    {
      code: -32000,
      message: 'block range extends beyond current head block: requested 0x2000, head 0x1000',
    },
    'ENDPOINT',
  ],
  [
    'Erigon still syncing',
    {
      code: -32000,
      message:
        'requested block range [4096, 8192] is beyond latest executed block 4000 (node is still syncing)',
    },
    'ENDPOINT',
  ],
  ['invalid range params', { code: -32602, message: 'invalid block range params' }, 'HINT'],
  ['coded, no needle', { code: -32000, message: 'header not found' }, 'ENDPOINT'],
  ['HTTP 429', { message: 'HTTP 429' }, 'ENDPOINT'],
  ['HTTP 503', { message: 'HTTP 503' }, 'ENDPOINT'],
  ['transport', { name: 'TypeError', message: 'fetch failed' }, 'ENDPOINT'],
  // No JSON-RPC code: not an endpoint's answer about the query, even if a
  // needle ("limit") happens to appear.
  [
    'source text with a needle',
    { message: 'Myotis has too many reads queued; limit reached' },
    'ENDPOINT',
  ],
])('ranks %s as %s', (_name, fields, rank) => {
  expect(rankLogScanError(Object.assign(new Error(fields.message), fields))).toBe(
    LOG_SCAN_ERROR_RANK[rank]
  );
});

test("a node's own error code never reads as an uncertain broadcast", () => {
  // Broadcasts reach Ant's reconcile reply only through the driver's
  // `outcome: 'uncertain'` result. A node may answer a read with any code,
  // this string included, and that is a failed read.
  const reply = antErrorReply(
    'eth_getBalance',
    Object.assign(new Error('node text'), { code: 'MYOTIS_BROADCAST_UNCERTAIN' })
  );
  expect(reply).toEqual({ code: -32002, message: 'Chain request failed: node text' });
});

test('a timeout reaches Ant worded so it halves its window', () => {
  const deadline = Object.assign(new Error('Myotis gave up after 5000ms'), {
    failureKind: 'timeout',
  });
  const reply = antErrorReply('eth_getLogs', deadline);
  expect(reply).toMatchObject({ code: -32002 });
  expect(antShrinksLogScanOn(reply.message)).toBe(true);
  // Untouched for methods Ant does not adapt.
  expect(antErrorReply('eth_call', deadline).message).toBe(
    'Chain request failed: Myotis gave up after 5000ms'
  );
});

test('an endpoint-dependent failure reaches Ant without wording it would halve on', () => {
  for (const error of [
    Object.assign(new Error('rate limit exceeded'), { code: -32005 }),
    Object.assign(new Error('project ID request rate exceeded'), { code: -32005 }),
    new Error('All chain sources failed for eth_getLogs (direct: limit exceeded)'),
  ]) {
    const reply = antErrorReply('eth_getLogs', error);
    expect(antShrinksLogScanOn(reply.message)).toBe(false);
    expect(reply.code).toBe(Number.isSafeInteger(error.code) ? error.code : -32002);
  }
  // A coded reply not positively identified as a throttle may be a range cap
  // worded outside the REQUEST list: it keeps its text, so Ant still halves.
  for (const message of [
    'query exceeds limit of 10000 logs',
    'limit exceeded',
    'Request exceeds defined limit',
    'Exceeded max log count',
    'backend response too large',
  ]) {
    const reply = antErrorReply('eth_getLogs', Object.assign(new Error(message), { code: -32005 }));
    expect(reply.message).toBe(`Chain request failed: ${message}`);
    expect(antShrinksLogScanOn(reply.message)).toBe(true);
  }
  // A range limit and methods Ant does not adapt keep their text.
  const range = Object.assign(new Error('query exceeds max block range 50000'), { code: -32005 });
  expect(antErrorReply('eth_getLogs', range).message).toContain('max block range 50000');
  const throttle = Object.assign(new Error('rate limit exceeded'), { code: -32005 });
  expect(antErrorReply('eth_call', throttle).message).toBe(
    'Chain request failed: rate limit exceeded'
  );
});

test('a window too wide is logged quietly; other log scan failures still warn (#596)', async () => {
  const filter = [{ fromBlock: '0x1', toBlock: '0x2' }];
  const fails = (message, code) =>
    router.request.mockRejectedValueOnce(Object.assign(new Error(message), { code }));
  // The router's own refusal once it knows the caps, and an endpoint's
  // range limit that names the query's size: Ant narrows its window.
  fails('query exceeds max block range 10000', -32005);
  fails('exceed maximum block range: 50000', -32701);
  for (let i = 0; i < 2; i += 1) {
    const response = await post(bridge.url, rpc('eth_getLogs', filter));
    expect(antShrinksLogScanOn(response.body.error.message)).toBe(true);
  }
  expect(log.verbose.mock.calls).toEqual([
    ['[Ant chain] eth_getLogs window too wide (-32005), Ant narrows it'],
    ['[Ant chain] eth_getLogs window too wide (-32701), Ant narrows it'],
  ]);
  expect(log.warn).not.toHaveBeenCalled();

  // A reply that may be a range cap or a throttle, a timeout, an endpoint
  // failure, and a range limit on another method all still warn.
  fails(
    'Logs request reads 50001 blocks without the log index, over the maximum of 10000 per request.',
    -32602
  );
  fails('query timeout exceeded', -32000);
  fails('the method eth_getLogs does not exist/is not available', -32601);
  for (let i = 0; i < 3; i += 1) await post(bridge.url, rpc('eth_getLogs', filter));
  fails('query exceeds max block range 10000', -32005);
  await post(bridge.url, rpc('eth_call', [{}, 'latest']));
  expect(log.warn.mock.calls).toEqual([
    ['[Ant chain] eth_getLogs failed (-32602)'],
    ['[Ant chain] eth_getLogs failed (-32000)'],
    ['[Ant chain] eth_getLogs failed (-32601)'],
    ['[Ant chain] eth_call failed (-32005)'],
  ]);
  expect(log.verbose).toHaveBeenCalledTimes(2);
});

test('says once why log scans fail when no source is configured (R1-M3)', async () => {
  const filter = [{ fromBlock: '0x1', toBlock: '0x2' }];
  router.request.mockRejectedValue(new Error('No RPC quorum available for eth_getLogs'));
  await post(bridge.url, rpc('eth_getLogs', filter));
  // Endpoints down for now: no configuration warning.
  expect(log.warn.mock.calls.flat().join('\n')).not.toContain('has no source');
  // A quorum short of endpoints is no configuration problem while Direct
  // follows it: Direct failing is endpoints being down.
  router.request.mockRejectedValue(
    new Error(
      'All chain sources failed for eth_getLogs (quorum: RPC quorum needs 2 endpoints; ' +
        'direct: fetch failed; excluded for this request: myotis, colibri)'
    )
  );
  await post(bridge.url, rpc('eth_getLogs', filter));
  expect(log.warn.mock.calls.flat().join('\n')).not.toContain('has no source');
  router.request.mockRejectedValue(
    new Error(
      'All chain sources failed for eth_getLogs (quorum: RPC quorum needs 2 endpoints; ' +
        'excluded for this request: myotis, colibri)'
    )
  );
  const response = await post(bridge.url, rpc('eth_getLogs', filter));
  expect(antShrinksLogScanOn(response.body.error.message)).toBe(false);
  await post(bridge.url, rpc('eth_getLogs', filter));
  router.request.mockRejectedValue(
    new Error('No chain source left for eth_getLogs on chain 100: read order [myotis, colibri]')
  );
  await post(bridge.url, rpc('eth_getLogs', filter));
  const warned = log.warn.mock.calls.filter(([line]) => line.includes('has no source'));
  expect(warned).toHaveLength(1);
  expect(warned[0][0]).toContain('postage batches or chequebook');
  // Other methods failing the same way do not warn about log scans.
  await bridge.close();
  log.warn.mockClear();
  bridge = await startAntChainBridge({ router, log });
  router.request.mockRejectedValue(new Error('RPC quorum needs 2 endpoints'));
  await post(bridge.url, rpc());
  expect(log.warn.mock.calls.flat().join('\n')).not.toContain('has no source');
});

test("Ant's shrink needles match v0.5.80 is_range_limit_error", () => {
  expect(antShrinksLogScanOn('Query Timeout')).toBe(true);
  expect(antShrinksLogScanOn('Log response size exceeded')).toBe(true);
  expect(antShrinksLogScanOn('the method eth_getLogs does not exist/is not available')).toBe(false);
  expect(antShrinksLogScanOn(undefined)).toBe(false);
  // v0.5.80 does not halve on a rate limit, even one naming a range or limit.
  for (const throttle of [
    'rate limit exceeded',
    'Rate-Limit: 10 block range requests',
    'ratelimit hit',
    'you are rate limited',
    'Too Many Requests',
    'project ID request rate exceeded',
    'max 10 requests per second',
    'limit of 25 per second exceeded',
    'daily request limit exceeded',
  ]) {
    expect(antShrinksLogScanOn(throttle)).toBe(false);
  }
});

test('a log scan timeout that mentions a throttle still makes Ant halve', async () => {
  router.request.mockRejectedValue(
    Object.assign(new Error('upstream timed out: rate limited'), { failureKind: 'timeout' })
  );
  const response = await post(bridge.url, rpc('eth_getLogs', [{}]));
  expect(response.body.error.message).toBe('Chain request failed: query timeout');
  expect(antShrinksLogScanOn(response.body.error.message)).toBe(true);
});

test('preserves revert code and hex data', async () => {
  router.request.mockRejectedValue(Object.assign(new Error('revert'), { code: 3, data: '0xabcd' }));
  expect((await post(bridge.url, rpc('eth_call', [{}]))).body.error).toEqual({
    code: 3,
    message: 'Execution reverted',
    data: '0xabcd',
  });
});

// node-spend-policy.js's verdict, as when the user approved what is sent.
const approveAll = async () => ({ ok: true });

test('a transaction the spend policy refuses, or one with no policy to ask, is never sent', async () => {
  const wallet = Wallet.createRandom();
  const raw = await wallet.signTransaction({ to: wallet.address, value: 0, nonce: 0, gasLimit: 21000, gasPrice: 1, chainId: 100 });
  for (const screenBroadcast of [async () => ({ ok: false, message: 'No purchase was approved' }), null, async () => {
    throw new Error('policy failed');
  }]) {
    await bridge.close();
    bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast });
    const { error } = (await post(bridge.url, rpc('eth_sendRawTransaction', [raw]))).body;
    expect(error.code).toBe(-32003);
    expect(error.message).toMatch(/^Freedom refused the transaction: /);
  }
  expect(router.broadcastRawTransaction).not.toHaveBeenCalled();
  // The screen sees the decoded transaction, sender included.
  const seen = jest.fn(async () => ({ ok: true }));
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: seen });
  await post(bridge.url, rpc('eth_sendRawTransaction', [raw]));
  expect(seen.mock.calls[0][0].from).toBe(wallet.address);
  expect(router.broadcastRawTransaction).toHaveBeenCalledTimes(1);
});

test('light mode only broadcasts signed Gnosis transactions, once', async () => {
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: approveAll });
  const wallet = Wallet.createRandom();
  const base = { to: wallet.address, value: 0, nonce: 0, gasLimit: 21000, gasPrice: 1 };
  for (const chainId of [1, 0]) {
    const raw = await wallet.signTransaction({ ...base, chainId });
    expect((await post(bridge.url, rpc('eth_sendRawTransaction', [raw]))).body.error.code).toBe(
      -32602
    );
  }
  const raw = await wallet.signTransaction({ ...base, chainId: 100 });
  expect((await post(bridge.url, rpc('eth_sendRawTransaction', [raw]))).body.result).toBe('0xhash');
  expect(router.broadcastRawTransaction).toHaveBeenCalledTimes(1);
  expect(router.broadcastRawTransaction).toHaveBeenCalledWith(100, raw, {
    signal: expect.any(AbortSignal),
  });
  expect(JSON.stringify(log.info.mock.calls)).not.toContain(raw);
});

test("a broadcast cut short while the chain has it is marked uncertain; a definite one is told as sent (#1568)", async () => {
  const wallet = Wallet.createRandom();
  const raw = await wallet.signTransaction({ to: wallet.address, value: 0, nonce: 0, gasLimit: 21000, gasPrice: 1, chainId: 100 });
  // Definite: the chain took it.
  await bridge.close();
  const sent = { ok: true, release: jest.fn(), markUncertain: jest.fn(), markSent: jest.fn() };
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: async () => sent });
  await post(bridge.url, rpc('eth_sendRawTransaction', [raw]));
  expect(sent.markSent).toHaveBeenCalledTimes(1);
  expect(sent.markUncertain).not.toHaveBeenCalled();
  // Cut short by the bridge's close while the router has it: the router answers uncertain on abort.
  await bridge.close();
  const cut = { ok: true, release: jest.fn(), markUncertain: jest.fn(), markSent: jest.fn() };
  let entered;
  const began = new Promise((resolve) => (entered = resolve));
  router.broadcastRawTransaction.mockImplementationOnce(
    (_chain, _raw, { signal }) =>
      new Promise((resolve) => {
        entered();
        signal.addEventListener('abort', () => resolve({ result: '0xhash', source: 'direct', outcome: 'uncertain' }), { once: true });
      })
  );
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: async () => cut });
  const reply = post(bridge.url, rpc('eth_sendRawTransaction', [raw])).catch(() => null);
  await began;
  await bridge.close();
  await reply;
  expect(cut.markUncertain).toHaveBeenCalled();
  expect(cut.markSent).not.toHaveBeenCalled();
  expect(cut.release).not.toHaveBeenCalled();
});

test("a broadcast that outlasts the bridge's timeout is marked uncertain once, while the router still has it (#1568)", async () => {
  await bridge.close();
  const wallet = Wallet.createRandom();
  const raw = await wallet.signTransaction({ to: wallet.address, value: 0, nonce: 0, gasLimit: 21000, gasPrice: 1, chainId: 100 });
  const admitted = { ok: true, release: jest.fn(), markUncertain: jest.fn(), markSent: jest.fn() };
  let answer;
  // The router keeps the send past the timeout, ignoring the abort, then answers uncertain.
  router.broadcastRawTransaction.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: async () => admitted, timeoutMs: 50 });
  const reply = await post(bridge.url, rpc('eth_sendRawTransaction', [raw])).catch(() => null);
  expect(reply?.body?.error?.code).toBe(-32002);
  expect(admitted.markUncertain).toHaveBeenCalledTimes(1);
  answer({ result: '0xhash', source: 'direct', outcome: 'uncertain' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(admitted.markUncertain).toHaveBeenCalledTimes(1);
  expect(admitted.markSent).not.toHaveBeenCalled();
  expect(admitted.release).not.toHaveBeenCalled();
});

test("close waits for a broadcast the router still owes, so its give-back comes before the close resolves (#1571)", async () => {
  await bridge.close();
  const wallet = Wallet.createRandom();
  const raw = await wallet.signTransaction({ to: wallet.address, value: 0, nonce: 0, gasLimit: 21000, gasPrice: 1, chainId: 100 });
  const admitted = { ok: true, release: jest.fn(), markUncertain: jest.fn(), markSent: jest.fn() };
  let entered;
  const began = new Promise((resolve) => (entered = resolve));
  let refuse;
  // The router takes its time over the abort, then says the send never went out.
  router.broadcastRawTransaction.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        entered();
        refuse = () => reject(Object.assign(new Error('rejected'), { outcome: 'rejected' }));
      })
  );
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: async () => admitted });
  const reply = post(bridge.url, rpc('eth_sendRawTransaction', [raw])).catch(() => null);
  await began;
  let closed = false;
  const closing = bridge.close().then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(closed).toBe(false);
  expect(admitted.release).not.toHaveBeenCalled();
  refuse();
  await closing;
  expect(admitted.release).toHaveBeenCalledTimes(1);
  await reply;
});

test('close is bounded: a router that never answers holds it no longer than its drain limit', async () => {
  await bridge.close();
  let entered;
  const began = new Promise((resolve) => (entered = resolve));
  router.request.mockImplementationOnce(() => new Promise(() => entered()));
  bridge = await startAntChainBridge({ router, log, closeDrainMs: 30 });
  const reply = post(bridge.url, rpc()).catch(() => null);
  await began;
  await bridge.close();
  await reply;
});

test('stop revokes the capability and aborts pending routing', async () => {
  let entered;
  const began = new Promise((resolve) => {
    entered = resolve;
  });
  router.request.mockImplementation(
    (_chain, _method, _params, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
        entered();
      })
  );
  const response = post(bridge.url, rpc()).catch(() => null);
  await began;
  await bridge.close();
  expect(await response).toBeNull();
  await expect(post(bridge.url, rpc())).rejects.toThrow();
});

test('deadline aborts routing and frees no capacity until work settles', async () => {
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, timeoutMs: 30 });
  let signal;
  router.request.mockImplementation((_c, _m, _p, options) => {
    signal = options.signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ result: null }))
    );
  });
  const response = await post(bridge.url, rpc());
  expect(response.body.error.code).toBe(-32002);
  expect(signal.aborted).toBe(true);
});

test('buffers split child log tokens and truncates oversized lines', () => {
  const stream = new EventEmitter();
  const write = jest.fn();
  const token = bridge.url.split('/').pop();
  bridge.pipeLog(stream, write);
  stream.emit('data', `failed http://127.0.0.1/ant-chain/${token.slice(0, 20)}`);
  stream.emit('data', token.slice(20) + '\n');
  stream.emit('data', 'panic: ' + 'a'.repeat(65537));
  stream.emit('data', token + '\nclean\n');
  expect(write.mock.calls[0]).toEqual(['failed http://127.0.0.1/ant-chain/[redacted]']);
  const long = write.mock.calls[1][0];
  expect(long.startsWith('panic: aaa')).toBe(true);
  expect(long).toMatch(/… \[truncated \d+ chars\]$/);
  expect(long.length).toBeLessThan(65536 + 100);
  expect(long).not.toContain(token.slice(0, 8));
  expect(write.mock.calls[2]).toEqual(['clean']);
  expect(write).toHaveBeenCalledTimes(3);
});

test('a capability straddling the truncation point is redacted, never partially logged', () => {
  const token = bridge.url.split('/').pop();
  for (const offset of [1, 10, 32, 63]) {
    const stream = new EventEmitter();
    const write = jest.fn();
    bridge.pipeLog(stream, write);
    // Two capabilities: one early (shrinks on redaction), one across the cut.
    const prefix = token + 'b'.repeat(65536 - token.length - offset);
    stream.emit('data', prefix + token + 'c'.repeat(200));
    stream.emit('end');
    const [[out]] = write.mock.calls;
    for (let n = 8; n <= token.length; n += 8) expect(out).not.toContain(token.slice(0, n));
    expect(out).toContain('[redacted]');
  }
});

// Router calls held open until the test lets them answer, in call order.
function holdRouter() {
  const held = [];
  let waiters = [];
  router.request.mockImplementation(
    (_c, _m, params, { signal }) =>
      new Promise((resolve, reject) => {
        held.push({ params, resolve, signal });
        signal.addEventListener('abort', () => reject(new Error('stopped')));
        waiters = waiters.filter((w) => (held.length >= w.n ? (w.resolve(), false) : true));
      })
  );
  return {
    held,
    reached: (n) =>
      held.length >= n ? Promise.resolve() : new Promise((resolve) => waiters.push({ n, resolve })),
  };
}
const balanceOf = (n) => rpc('eth_getBalance', [`0x${n.toString(16)}`, 'latest']);
// Real time, so a loopback request has reached the server (and the queue).
const arrive = () => new Promise((resolve) => setTimeout(resolve, 30));

test('bounds simultaneous requests including work still settling', async () => {
  const { reached } = holdRouter();
  // Two more than run and wait together: exactly those two are refused,
  // whichever order they arrive in.
  const outcomes = Array.from({ length: MAX_ACTIVE + MAX_QUEUED + 2 }, () =>
    post(bridge.url, rpc()).then(
      (r) => r.status,
      () => 'closed'
    )
  );
  await reached(MAX_ACTIVE);
  const refused = [];
  for (const outcome of outcomes) outcome.then((status) => status === 503 && refused.push(status));
  while (refused.length < 2) await arrive();
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE);
  expect(log.warn).toHaveBeenCalledWith(
    `[Ant chain] Refused 1 request: queue full (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`
  );
  await bridge.close();
  expect((await Promise.all(outcomes)).filter((o) => o === 503)).toHaveLength(2);
  // Queued requests were dropped on close, never routed.
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE);
});

// Make Bigger and Keep Longer price 13 options at once; each Ant quote is a
// chain read at a time, so 13 reads arrive together. Past MAX_ACTIVE they
// used to get 503 "Chain bridge busy", which Ant reports as "unknown RPC
// error" and the option showed no price (#1587).
test('a burst past the active limit waits for a slot instead of being refused (#1587)', async () => {
  const { held, reached } = holdRouter();
  const responses = Array.from({ length: 13 }, (_, n) => post(bridge.url, balanceOf(n)));
  await reached(MAX_ACTIVE);
  await arrive();
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE);
  // Answer in turn; each freed slot goes to the oldest waiter.
  for (let answered = 0; answered < 13; answered += 1) {
    await reached(answered + 1);
    held[answered].resolve({ result: '0x1', source: 'direct' });
  }
  const results = await Promise.all(responses);
  expect(results.map((r) => r.status)).toEqual(Array(13).fill(200));
  expect(results.every((r) => r.body.result === '0x1')).toBe(true);
  expect(log.warn).not.toHaveBeenCalled();
});

test('queued requests are admitted first come, first served', async () => {
  const { held, reached } = holdRouter();
  const first = Array.from({ length: MAX_ACTIVE }, (_, n) => post(bridge.url, balanceOf(n)));
  await reached(MAX_ACTIVE);
  const queued = [];
  for (let n = 100; n < 104; n += 1) {
    queued.push(post(bridge.url, balanceOf(n)));
    // Each one in the queue before the next arrives.
    await arrive();
  }
  for (let i = 0; i < 4; i += 1) {
    held[i].resolve({ result: '0x1' });
    await reached(MAX_ACTIVE + i + 1);
  }
  expect(held.slice(MAX_ACTIVE).map((h) => h.params[0])).toEqual(['0x64', '0x65', '0x66', '0x67']);
  for (const h of held.slice(4)) h.resolve({ result: '0x1' });
  await Promise.all([...first, ...queued]);
});

test('a request that waits too long for a slot is refused and logged', async () => {
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, queueWaitMs: 30 });
  const { held, reached } = holdRouter();
  const first = Array.from({ length: MAX_ACTIVE }, () => post(bridge.url, rpc()));
  await reached(MAX_ACTIVE);
  expect(await post(bridge.url, rpc())).toEqual({
    status: 503,
    body: { error: 'Chain bridge busy' },
  });
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE);
  expect(log.warn).toHaveBeenCalledWith(
    `[Ant chain] Refused 1 request: waited 30 ms for a slot (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`
  );
  for (const h of held) h.resolve({ result: '0x1' });
  await Promise.all(first);
  // Its expired wait left no slot or queue entry behind.
  router.request.mockResolvedValue({ result: '0x12' });
  expect((await post(bridge.url, rpc())).status).toBe(200);
});

test('a window of mixed refusals is logged with a count per reason', async () => {
  await bridge.close();
  // A fixed clock keeps every refusal after the first inside one log window.
  bridge = await startAntChainBridge({ router, log, queueWaitMs: 1000, now: () => 0 });
  const { held, reached } = holdRouter();
  const first = Array.from({ length: MAX_ACTIVE }, () => post(bridge.url, rpc()));
  await reached(MAX_ACTIVE);
  // A full queue plus two: those two are refused at once, the queued ones
  // after their wait.
  const waiting = Array.from({ length: MAX_QUEUED + 2 }, () => post(bridge.url, rpc()));
  expect((await Promise.all(waiting)).map((r) => r.status)).toEqual(
    Array(MAX_QUEUED + 2).fill(503)
  );
  await bridge.close();
  expect(log.warn.mock.calls.map(([line]) => line)).toEqual([
    `[Ant chain] Refused 1 request: queue full (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`,
    `[Ant chain] Refused ${MAX_QUEUED + 1} requests: 1 queue full, ${MAX_QUEUED} waited 1000 ms for a slot (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`,
  ]);
  for (const h of held) h.resolve({ result: '0x1' });
  await Promise.allSettled(first);
});

test('a client that gives up while queued leaves the queue unrouted', async () => {
  const { held, reached } = holdRouter();
  const first = Array.from({ length: MAX_ACTIVE }, (_, n) => post(bridge.url, balanceOf(n)));
  await reached(MAX_ACTIVE);
  const gone = http.request(bridge.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  gone.on('error', () => {});
  gone.end(JSON.stringify(balanceOf(200)));
  await arrive();
  const after = post(bridge.url, balanceOf(201));
  await arrive();
  gone.destroy();
  await arrive();
  held[0].resolve({ result: '0x1' });
  await reached(MAX_ACTIVE + 1);
  // The freed slot went to the request behind it, not the abandoned one.
  expect(held[MAX_ACTIVE].params[0]).toBe('0xc9');
  for (const h of held.slice(1)) h.resolve({ result: '0x1' });
  expect((await after).status).toBe(200);
  await Promise.all(first);
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE + 1);
  expect(log.warn).not.toHaveBeenCalled();
});

test('connections past the cap are logged when Node drops them', async () => {
  const net = require('node:net');
  const { port } = new URL(bridge.url);
  const sockets = [];
  try {
    for (let i = 0; i < MAX_CONNECTIONS + 1; i += 1) {
      const socket = net.connect(Number(port), '127.0.0.1');
      socket.on('error', () => {});
      sockets.push(socket);
    }
    while (!log.warn.mock.calls.length) await arrive();
    expect(log.warn).toHaveBeenCalledWith(
      `[Ant chain] Refused 1 request: too many connections (${MAX_ACTIVE} running, ${MAX_QUEUED} waiting at most)`
    );
  } finally {
    for (const socket of sockets) socket.destroy();
  }
});

test('closing the bridge ends queued requests without routing them', async () => {
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, queueWaitMs: 50 });
  const { reached } = holdRouter();
  const pending = Array.from({ length: MAX_ACTIVE + 3 }, () =>
    post(bridge.url, rpc()).then(
      (r) => r.status,
      () => 'reset'
    )
  );
  await reached(MAX_ACTIVE);
  await arrive();
  await bridge.close();
  const outcomes = await Promise.all(pending);
  expect(outcomes).not.toContain(200);
  // Past the queue wait: a wait timer left running would log a refusal now.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(router.request).toHaveBeenCalledTimes(MAX_ACTIVE);
  expect(log.warn).not.toHaveBeenCalled();
});

// A connection Ant reused just as the bridge dropped it was reset, failing
// the funding step Ant was waiting on (#992). A client that keeps
// connections alive, as Ant's does, must never get one back to reuse.
test('every answer closes its connection, so Ant never reuses one (#992)', async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ask = (url) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        url,
        { method: 'POST', agent, headers: { 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          res.on('end', () =>
            resolve({ connection: res.headers.connection, reused: req.reusedSocket })
          );
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify(rpc()));
    });
  try {
    expect(await ask(bridge.url)).toEqual({ connection: 'close', reused: false });
    expect(await ask(bridge.url)).toEqual({ connection: 'close', reused: false });
    // A refusal too.
    expect(await ask(`${bridge.url}0`)).toEqual({ connection: 'close', reused: false });
  } finally {
    agent.destroy();
  }
});

test('restart uses a fresh capability and rejects the previous one', async () => {
  const oldPath = new URL(bridge.url).pathname;
  await bridge.close();
  bridge = await startAntChainBridge({ router, log });
  expect(new URL(bridge.url).pathname).not.toBe(oldPath);
  const oldCapabilityAtNewPort = new URL(oldPath, bridge.url).href;
  expect((await post(oldCapabilityAtNewPort, rpc())).status).toBe(403);
  expect(router.request).not.toHaveBeenCalled();
});

test('oversized and missing answers fail instead of producing partial data', async () => {
  router.request.mockResolvedValue({ result: 'x'.repeat(16 * 1024 * 1024) });
  expect((await post(bridge.url, rpc())).body.error.code).toBe(-32002);
  router.request.mockResolvedValue({ source: 'direct' });
  expect((await post(bridge.url, rpc())).body.error.code).toBe(-32002);
});

test('a failed receipt lookup reaches Ant as "not mined yet" so it keeps polling (#614)', async () => {
  const hash = `0x${'49'.repeat(32)}`;
  router.request.mockRejectedValueOnce(
    Object.assign(
      new Error(
        'Error in rpc call eth_getTransactionReceipt : HTTP error! Status: 500, Details: ' +
          '{"error":"The Block after 48656190, which should contain the parentBeaconBlockRoot ' +
          'for the data block can not be found in the execution layer!"}'
      ),
      { code: 4900 }
    )
  );
  const response = await post(bridge.url, rpc('eth_getTransactionReceipt', [hash]));
  expect(response).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 7, result: null } });
  expect(log.warn).toHaveBeenCalledWith(
    '[Ant chain] eth_getTransactionReceipt failed (4900), answered as not yet mined'
  );

  // The next poll, once the block after it exists, gets the receipt.
  const receipt = { transactionHash: hash, status: '0x1', blockNumber: '0x2e66f7e', logs: [] };
  router.request.mockResolvedValueOnce({ result: receipt, source: 'colibri' });
  expect((await post(bridge.url, rpc('eth_getTransactionReceipt', [hash]))).body.result).toEqual(
    receipt
  );

  // Other reads still report their failure.
  router.request.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 4900 }));
  expect((await post(bridge.url, rpc())).body.error.code).toBe(4900);
});

test('a receipt lookup that keeps failing passes the real error once the grace window ends (#614)', async () => {
  await bridge.close();
  let clock = 1000;
  bridge = await startAntChainBridge({ router, log, now: () => clock });
  const hash = `0x${'ab'.repeat(32)}`;
  const outage = () => Object.assign(new Error('all sources down'), { code: -32000 });

  router.request.mockRejectedValueOnce(outage());
  expect((await post(bridge.url, rpc('eth_getTransactionReceipt', [hash]))).body.result).toBeNull();
  // Ant polls at most 8 s apart.
  for (const step of [8000, 8000, 8000, 8000, 7999]) {
    clock += step;
    router.request.mockRejectedValueOnce(outage());
    expect(
      (await post(bridge.url, rpc('eth_getTransactionReceipt', [hash]))).body.result
    ).toBeNull();
  }
  // The window is measured from Ant's first lookup of this hash (case-folded),
  // not from the latest failure, so it ends before Ant's own 60 s deadline.
  clock += 1;
  router.request.mockRejectedValueOnce(outage());
  const late = await post(
    bridge.url,
    rpc('eth_getTransactionReceipt', [hash.toUpperCase().replace('0X', '0x')])
  );
  expect(late.body.error).toEqual({
    code: -32000,
    message: 'Chain request failed: all sources down',
  });
  expect(log.warn).toHaveBeenCalledWith('[Ant chain] eth_getTransactionReceipt failed (-32000)');

  // Ant's wait ends on that error, so a new wait for the same hash right
  // after (a retry resuming the pending transaction) gets a new window.
  clock += 1000;
  router.request.mockRejectedValueOnce(outage());
  expect((await post(bridge.url, rpc('eth_getTransactionReceipt', [hash]))).body.result).toBeNull();

  // A different transaction gets its own window.
  router.request.mockRejectedValueOnce(outage());
  expect(
    (await post(bridge.url, rpc('eth_getTransactionReceipt', [`0x${'cd'.repeat(32)}`]))).body.result
  ).toBeNull();

  // A found receipt clears the hash, so a later wait for it starts afresh.
  const other = `0x${'ef'.repeat(32)}`;
  router.request.mockResolvedValueOnce({ result: { transactionHash: other }, source: 'quorum' });
  await post(bridge.url, rpc('eth_getTransactionReceipt', [other]));
  clock += 60000;
  router.request.mockRejectedValueOnce(outage());
  expect(
    (await post(bridge.url, rpc('eth_getTransactionReceipt', [other]))).body.result
  ).toBeNull();
});

test('a receipt wait resumed after a pause gets a new grace window, a slow lookup does not end one (#614)', async () => {
  await bridge.close();
  let clock = 1000;
  bridge = await startAntChainBridge({ router, log, now: () => clock });
  const hash = `0x${'12'.repeat(32)}`;
  const outage = () => Object.assign(new Error('all sources down'), { code: -32000 });
  const ask = () => post(bridge.url, rpc('eth_getTransactionReceipt', [hash]));

  // A first wait that ended by Ant's own deadline (every poll null).
  router.request.mockRejectedValueOnce(outage());
  expect((await ask()).body.result).toBeNull();
  // A later wait for the same hash, past Ant's backoff cap: a new window.
  clock += 39000 + 20001;
  router.request.mockRejectedValueOnce(outage());
  expect((await ask()).body.result).toBeNull();

  // A lookup that takes 33 s to fail: the gap to the next poll counts from
  // its answer, so the next poll is still the same wait and the window,
  // measured from that wait's first lookup, ends on time.
  router.request.mockImplementationOnce(async () => {
    clock += 33000;
    throw outage();
  });
  expect((await ask()).body.result).toBeNull();
  clock += 8000;
  router.request.mockRejectedValueOnce(outage());
  expect((await ask()).body.error.code).toBe(-32000);
});

test('a slow receipt lookup keeps its wait while another hash is looked up (#614)', async () => {
  await bridge.close();
  let clock = 1000;
  bridge = await startAntChainBridge({ router, log, now: () => clock });
  const a = `0x${'56'.repeat(32)}`;
  const b = `0x${'78'.repeat(32)}`;
  const outage = () => Object.assign(new Error('all sources down'), { code: -32000 });
  const ask = (hash) => post(bridge.url, rpc('eth_getTransactionReceipt', [hash]));

  // Hash A: null at t=0, then a poll at t=8 s whose lookup hangs for 25 s.
  router.request.mockRejectedValueOnce(outage());
  expect((await ask(a)).body.result).toBeNull();
  clock += 8000;
  let failSlow;
  router.request.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        failSlow = reject;
      })
  );
  const slow = ask(a);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(failSlow).toBeInstanceOf(Function);

  // A lookup of hash B 21 s into A's hanging lookup must not drop A's wait.
  clock += 21000;
  router.request.mockRejectedValueOnce(outage());
  expect((await ask(b)).body.result).toBeNull();
  clock += 4000;
  failSlow(outage());
  expect((await slow).body.result).toBeNull();

  // A's next poll (t=41 s) is past its window, measured from t=0: Ant gets
  // the real error before its own 60 s deadline, not another null.
  clock += 8000;
  router.request.mockRejectedValueOnce(outage());
  expect((await ask(a)).body.error.code).toBe(-32000);
});

test('a receipt lookup that can never succeed passes its error at once (#614)', async () => {
  const hash = `0x${'34'.repeat(32)}`;
  const ask = () => post(bridge.url, rpc('eth_getTransactionReceipt', [hash]));
  router.request.mockRejectedValueOnce(
    new Error(
      'No chain source left for eth_getTransactionReceipt on chain 100: read order [colibri], ' +
        'excluded for this request: colibri'
    )
  );
  expect((await ask()).body.error.code).toBe(-32002);
  router.request.mockRejectedValueOnce(
    Object.assign(new Error('invalid argument 0: hex string has length 2'), { code: -32602 })
  );
  expect((await ask()).body.error.code).toBe(-32602);
  router.request.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: -32601 }));
  expect((await ask()).body.error.code).toBe(-32601);
  router.request.mockRejectedValueOnce(new Error('Unsupported chain ID: 100'));
  expect((await ask()).body.error.code).toBe(-32002);
  // A passing failure in the same wait is still answered as "not yet mined".
  router.request.mockRejectedValueOnce(Object.assign(new Error('flaky'), { code: 4900 }));
  expect((await ask()).body.result).toBeNull();
});

// Design 0005, Broadcast: the bridge keeps its replies. `uncertain` (the
// transaction may be out there) is its reconcile reply, never the hash, and
// `rejected` today's error, the node's code and all. Neither is retried.
test('a broadcast the core calls uncertain gets the reconcile reply; a rejection its error', async () => {
  await bridge.close();
  bridge = await startAntChainBridge({ router, log, allowBroadcast: true, screenBroadcast: approveAll });
  const wallet = Wallet.createRandom();
  const raw = await wallet.signTransaction({
    to: wallet.address,
    nonce: 0,
    value: 0,
    chainId: 100,
    gasLimit: 21000,
    gasPrice: 1,
  });
  router.broadcastRawTransaction.mockResolvedValueOnce({
    result: '0xhash',
    source: 'direct',
    outcome: 'uncertain',
  });
  const uncertain = await post(bridge.url, rpc('eth_sendRawTransaction', [raw]));
  expect(uncertain.body).toEqual({
    jsonrpc: '2.0',
    id: 7,
    error: {
      code: -32002,
      message: 'Broadcast outcome uncertain; reconcile the signed transaction',
    },
  });
  router.broadcastRawTransaction.mockRejectedValueOnce(
    Object.assign(new Error('nonce too low'), {
      code: -32000,
      data: undefined,
      outcome: 'rejected',
    })
  );
  const rejected = await post(bridge.url, rpc('eth_sendRawTransaction', [raw]));
  expect(rejected.body.error).toEqual({
    code: -32000,
    message: 'Chain request failed: nonce too low',
  });
  expect(router.broadcastRawTransaction).toHaveBeenCalledTimes(2);
});

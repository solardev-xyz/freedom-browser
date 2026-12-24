// The postage contract's floor as Freedom reads it on Gnosis (Codex rounds
// 52 to 57): minimumInitialBalancePerChunk() and lastPrice() of the postage
// contract Ant pins, through the core's chain data, both at one block (the
// newest block number read first), each a full 32-byte word, each answered
// on its own. A call that fails or is malformed, or a zero minimum, reads
// nothing for that call alone; no block number, nothing at all.
const mockRequest = jest.fn();
jest.mock('../networks/chain-data', () => ({ request: (...args) => mockRequest(...args) }));
jest.mock('electron', () => ({ ipcMain: { handle: () => {} }, webContents: { getAllWebContents: () => [] }, BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { readPostageFloorOnChain } = require('./publish-setup-service');
const { CONTRACTS } = require('./node-spend-policy');

const MINIMUM = '0x90697842';
const PRICE = '0x053f14da';
const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const BLOCK = '0x2a';
const answering = (answer) => mockRequest.mockImplementation(async (_chain, method, [call]) => (method === 'eth_blockNumber' ? { result: BLOCK } : answer(call.data)));
const both = async () => {
  const { minimum, price } = readPostageFloorOnChain();
  return { minimum: await minimum, price: await price };
};

beforeEach(() => mockRequest.mockReset());

test("reads minimumInitialBalancePerChunk() and lastPrice() of Ant's postage contract on Gnosis", async () => {
  answering((data) => ({ result: word(data === MINIMUM ? 414_720_000n : 24_000n) }));
  await expect(both()).resolves.toEqual({ minimum: 414_720_000n, price: 24_000n });
  expect(CONTRACTS.POSTAGE.toLowerCase()).toBe('0x45a1502382541cd610cc9068e88727426b696293');
  const calls = mockRequest.mock.calls.filter(([, method]) => method === 'eth_call');
  expect(calls.map(([chain, method, [call, block]]) => [chain, method, call.to, call.data, block]).sort()).toEqual([
    [100, 'eth_call', CONTRACTS.POSTAGE, PRICE, BLOCK],
    [100, 'eth_call', CONTRACTS.POSTAGE, MINIMUM, BLOCK],
  ]);
  expect(mockRequest.mock.calls.filter(([, method]) => method === 'eth_blockNumber')).toHaveLength(1);
});

test('a zero price reads as zero (Ant prices with one)', async () => {
  answering((data) => ({ result: word(data === MINIMUM ? 17_280n : 0n) }));
  await expect(both()).resolves.toEqual({ minimum: 17_280n, price: 0n });
});

test.each([
  ['the price call failing', (data) => {
    if (data === PRICE) throw new Error('rpc');
    return { result: word(414_720_000n) };
  }, { minimum: 414_720_000n, price: null }],
  ['the minimum call failing', (data) => {
    if (data === MINIMUM) throw new Error('rpc');
    return { result: word(24_000n) };
  }, { minimum: null, price: 24_000n }],
  ['a short minimum', (data) => ({ result: data === MINIMUM ? '0x01' : word(24_000n) }), { minimum: null, price: 24_000n }],
  ['a price longer than a word', (data) => ({ result: data === PRICE ? `${word(24_000n)}00` : word(414_720_000n) }), { minimum: 414_720_000n, price: null }],
  ['a zero minimum', (data) => ({ result: word(data === MINIMUM ? 0n : 24_000n) }), { minimum: null, price: 24_000n }],
  ['no result', () => ({}), { minimum: null, price: null }],
  ['no chain connection', () => {
    throw new Error('chain unavailable');
  }, { minimum: null, price: null }],
])('each call on its own: %s', async (_label, answer, expected) => {
  answering(answer);
  await expect(both()).resolves.toEqual(expected);
});

test('the price answers while the minimum is still out', async () => {
  let answerMinimum;
  mockRequest.mockImplementation(async (_chain, method, [call]) => {
    if (method === 'eth_blockNumber') return { result: BLOCK };
    return call.data === PRICE ? { result: word(24_000n) } : new Promise((resolve) => (answerMinimum = resolve));
  });
  const { minimum, price } = readPostageFloorOnChain();
  await expect(price).resolves.toBe(24_000n);
  answerMinimum({ result: word(414_720_000n) });
  await expect(minimum).resolves.toBe(414_720_000n);
});

test.each([
  ['no block number', async () => {
    throw new Error('rpc');
  }],
  ['a malformed block number', async () => ({ result: 'latest' })],
])('reads nothing at all on %s', async (_label, blockAnswer) => {
  mockRequest.mockImplementation(async (_chain, method) => (method === 'eth_blockNumber' ? blockAnswer() : { result: word(24_000n) }));
  await expect(both()).resolves.toEqual({ minimum: null, price: null });
  expect(mockRequest.mock.calls.filter(([, method]) => method === 'eth_call')).toHaveLength(0);
});

// Codex round 59: for a resize adding days, the batch's remainingBalance
// per chunk at the same block, and that block; and the newest block number
// alone, read before its price.
test("with a batch: its remainingBalance(bytes32) at the same block, and the block", async () => {
  const { readChainBlockOnChain } = require('./publish-setup-service');
  const id = 'ab'.repeat(32);
  answering((data) => ({ result: word(data === `0xd71ba7c4${id}` ? 829_440_000n : data === MINIMUM ? 414_961_920n : 24_014n) }));
  const read = readPostageFloorOnChain({ batchId: `0x${id.toUpperCase()}` });
  await expect(Promise.all([read.minimum, read.price, read.remaining, read.block])).resolves.toEqual([414_961_920n, 24_014n, 829_440_000n, 42n]);
  const calls = mockRequest.mock.calls.filter(([, method]) => method === 'eth_call');
  expect(calls.map(([, , [call, block]]) => [call.data, block]).sort()).toEqual([[PRICE, BLOCK], [`0xd71ba7c4${id}`, BLOCK], [MINIMUM, BLOCK]].sort());
  expect(mockRequest.mock.calls.filter(([, method]) => method === 'eth_blockNumber')).toHaveLength(1);
  // No batch, or not a batch ID: neither.
  expect(readPostageFloorOnChain()).not.toHaveProperty('remaining');
  expect(readPostageFloorOnChain({ batchId: 'nope' })).not.toHaveProperty('remaining');
  // The balance call failing reads nothing for it alone.
  mockRequest.mockReset();
  answering((data) => {
    if (data.startsWith('0xd71ba7c4')) throw new Error('rpc');
    return { result: word(data === MINIMUM ? 414_961_920n : 24_014n) };
  });
  const failing = readPostageFloorOnChain({ batchId: id });
  await expect(Promise.all([failing.minimum, failing.price, failing.remaining, failing.block])).resolves.toEqual([414_961_920n, 24_014n, null, 42n]);
  // The block alone.
  await expect(readChainBlockOnChain()).resolves.toBe(42n);
  mockRequest.mockReset();
  mockRequest.mockImplementation(async () => ({ result: 'junk' }));
  await expect(readChainBlockOnChain()).resolves.toBeNull();
});

// The postage contract's floor as Freedom reads it on Gnosis (Codex rounds
// 52, 53): minimumInitialBalancePerChunk() and lastPrice() of the postage
// contract Ant pins, through the core's chain data, each a full 32-byte
// word. Anything short of both, or a zero minimum, reads nothing.
const mockRequest = jest.fn();
jest.mock('../networks/chain-data', () => ({ request: (...args) => mockRequest(...args) }));
jest.mock('electron', () => ({ ipcMain: { handle: () => {} }, webContents: { getAllWebContents: () => [] }, BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { readPostageFloorOnChain } = require('./publish-setup-service');
const { CONTRACTS } = require('./node-spend-policy');

const MINIMUM = '0x90697842';
const PRICE = '0x053f14da';
const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const answering = (answer) => mockRequest.mockImplementation(async (_chain, _method, [call]) => answer(call.data));

beforeEach(() => mockRequest.mockReset());

test("reads minimumInitialBalancePerChunk() and lastPrice() of Ant's postage contract on Gnosis", async () => {
  answering((data) => ({ result: word(data === MINIMUM ? 414_720_000n : 24_000n) }));
  await expect(readPostageFloorOnChain()).resolves.toEqual({ minimum: 414_720_000n, price: 24_000n });
  expect(CONTRACTS.POSTAGE.toLowerCase()).toBe('0x45a1502382541cd610cc9068e88727426b696293');
  expect(mockRequest.mock.calls.map(([chain, method, [call, block]]) => [chain, method, call.to, call.data, block]).sort()).toEqual([
    [100, 'eth_call', CONTRACTS.POSTAGE, PRICE, 'latest'],
    [100, 'eth_call', CONTRACTS.POSTAGE, MINIMUM, 'latest'],
  ]);
});

test('a zero price reads as zero (Ant prices with one)', async () => {
  answering((data) => ({ result: word(data === MINIMUM ? 17_280n : 0n) }));
  await expect(readPostageFloorOnChain()).resolves.toEqual({ minimum: 17_280n, price: 0n });
});

test.each([
  ['the price call failing', (data) => {
    if (data === PRICE) throw new Error('rpc');
    return { result: word(414_720_000n) };
  }],
  ['the minimum call failing', (data) => {
    if (data === MINIMUM) throw new Error('rpc');
    return { result: word(24_000n) };
  }],
  ['a short minimum', (data) => ({ result: data === MINIMUM ? '0x01' : word(24_000n) })],
  ['a price longer than a word', (data) => ({ result: data === PRICE ? `${word(24_000n)}00` : word(414_720_000n) })],
  ['no result', () => ({})],
  ['a zero minimum', (data) => ({ result: word(data === MINIMUM ? 0n : 24_000n) })],
  ['no chain connection', () => {
    throw new Error('chain unavailable');
  }],
])('reads nothing on %s', async (_label, answer) => {
  answering(answer);
  await expect(readPostageFloorOnChain()).resolves.toBeNull();
});

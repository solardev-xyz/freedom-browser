jest.mock('../networks/chain-data', () => ({ request: jest.fn() }));
jest.mock('../token-registry', () => ({ getTokens: () => ({ '1:native': { chainId: 1, address: null, symbol: 'ETH', decimals: 18 } }) }));
jest.mock('../networks/network-registry', () => ({ isChainAvailable: () => true }));
jest.mock('./balance-cache', () => ({ getBalancesFromCache: jest.fn(), setCachedBalances: jest.fn(), clearCache: jest.fn() }));
const chainData = require('../networks/chain-data');
const balances = require('./balance-service');
const cache = require('./balance-cache');

beforeEach(() => { jest.clearAllMocks(); balances.clearBalanceCache(); });

test('coalesces overlapping foreground and background refreshes for the same address', async () => {
  let finish;
  chainData.request.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  cache.getBalancesFromCache.mockReturnValue({ lastUpdated: 'previous' });
  const first = balances.getAllBalances('0xabc');
  const second = balances.getAllBalances('0xABC');
  await balances.getBalancesWithCache('0xabc');
  expect(first).toBe(second);
  expect(chainData.request).toHaveBeenCalledTimes(1);
  finish({ result: '0x1' });
  await expect(first).resolves.toMatchObject({ '1:native': { raw: '1' } });
  expect(cache.setCachedBalances).toHaveBeenCalledTimes(1);
});

// Codex on #1648: a forced refresh (a cleared cache, as after a mined
// payment) while an older read is out starts its own read; the older one,
// answering last, writes neither cache.
test.each([['for the address', '0xABC'], ['for all', undefined]])(
  'a cache cleared %s mid-read: the next read is a new one, and the older answer is never cached',
  async (_label, cleared) => {
    const replies = [];
    chainData.request.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
    const before = balances.getAllBalances('0xabc');
    balances.clearBalanceCache(cleared);
    const after = balances.getAllBalances('0xabc');
    expect(after).not.toBe(before);
    expect(chainData.request).toHaveBeenCalledTimes(2);
    // The newer read answers first (5), the older one after it (10).
    replies[1]({ result: '0x5' });
    await expect(after).resolves.toMatchObject({ '1:native': { raw: '5' } });
    replies[0]({ result: '0xa' });
    await expect(before).resolves.toMatchObject({ '1:native': { raw: '10' } });
    expect(cache.setCachedBalances).toHaveBeenCalledTimes(1);
    expect(cache.setCachedBalances).toHaveBeenLastCalledWith('0xabc', expect.objectContaining({ '1:native': expect.objectContaining({ raw: '5' }) }));
    // The memory cache holds the newer answer: the next read is served from it.
    await expect(balances.getAllBalances('0xabc')).resolves.toMatchObject({ '1:native': { raw: '5' } });
    expect(chainData.request).toHaveBeenCalledTimes(2);
  }
);

test('different addresses remain independent and subsequent refresh can run', async () => {
  chainData.request.mockResolvedValue({ result: '0x2' });
  await Promise.all([balances.getAllBalances('0xabc'), balances.getAllBalances('0xdef')]);
  expect(chainData.request).toHaveBeenCalledTimes(2);
  balances.clearBalanceCache('0xabc');
  await balances.getAllBalances('0xabc');
  expect(chainData.request).toHaveBeenCalledTimes(3);
});

// freedom-core #784: a read before the core's built-in list came (x402's,
// say) is never served once it has, nor cached if it answers after.
test("the core's built-in list coming drops the cache, and a read on its way isn't cached", async () => {
  const { CORE_BUILTINS } = require('../../../test/helpers/core-builtins');
  const replies = [];
  chainData.request.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
  const before = balances.getAllBalances('0xabc');
  require('../networks/core-builtins').adopt(CORE_BUILTINS);
  replies[0]({ result: '0x1' });
  await before;
  expect(cache.setCachedBalances).not.toHaveBeenCalled();
  const after = balances.getAllBalances('0xabc');
  expect(chainData.request).toHaveBeenCalledTimes(2);
  replies[1]({ result: '0x2' });
  await expect(after).resolves.toMatchObject({ '1:native': { raw: '2' } });
});

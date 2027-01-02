jest.mock('../networks/chain-data', () => ({ request: jest.fn() }));
const mockTokens = { '1:native': { chainId: 1, address: null, symbol: 'ETH', decimals: 18 } };
const mockTokenListeners = [];
jest.mock('../token-registry', () => ({
  getTokens: () => mockTokens,
  getToken: (key) => mockTokens[key] ?? null,
  onTokensChanged: (fn) => mockTokenListeners.push(fn),
}));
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

// freedom-core #784: a read before the wallet's tokens changed (x402's,
// say) is never served once they have, nor cached if it answers after.
test("the wallet's tokens changing drops the cache, and a read on its way isn't cached", async () => {
  const replies = [];
  chainData.request.mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
  const before = balances.getAllBalances('0xabc');
  mockTokenListeners.forEach((fn) => fn(2));
  replies[0]({ result: '0x1' });
  await before;
  expect(cache.setCachedBalances).not.toHaveBeenCalled();
  const after = balances.getAllBalances('0xabc');
  expect(chainData.request).toHaveBeenCalledTimes(2);
  replies[1]({ result: '0x2' });
  await expect(after).resolves.toMatchObject({ '1:native': { raw: '2' } });
});

// Codex on freedom-browser #1663 (A5): a persisted balance read with other
// decimals than the token has now never shows, nor feeds MAX, as it was.
test("persisted and cached balances follow the tokens' decimals now; a token gone leaves its balance out", async () => {
  mockTokens['1:0xusdc'] = { chainId: 1, address: '0xusdc', symbol: 'USDC', decimals: 6 };
  try {
    cache.getBalancesFromCache.mockReturnValue({
      lastUpdated: 'then',
      '1:0xusdc': { raw: '1000000', formatted: '0.000000000001', symbol: 'USDC', decimals: 18 },
      '1:native': { raw: '1', formatted: '0.000000000000000001', symbol: 'ETH', decimals: 18 },
      '1:0xgone': { raw: '5', formatted: '5', symbol: 'GONE', decimals: 0 },
    });
    const { balances: shown, fromCache } = await balances.getBalancesWithCache('0xabc', false);
    expect(fromCache).toBe(true);
    expect(shown['1:0xusdc']).toEqual({ raw: '1000000', formatted: '1.0', symbol: 'USDC', decimals: 6 });
    expect(shown['1:native'].formatted).toBe('0.000000000000000001');
    expect(shown).not.toHaveProperty('1:0xgone');
    expect(shown.lastUpdated).toBe('then');
  } finally {
    delete mockTokens['1:0xusdc'];
  }
});

// Codex on freedom-browser #1663, B8: a native balance is formatted with the
// decimals of the chain's native currency as the wallet has it (a custom
// chain's may be 6), never an assumed 18: raw 1,000,000 of a six-decimal
// native currency is 1 of it, fresh or persisted (and a persisted entry
// formatted with 18 by an earlier build reads right too).
test('a native balance on a six-decimal chain reads in its own decimals, fresh and persisted', async () => {
  mockTokens['777:native'] = { chainId: 777, address: null, symbol: 'SIX', decimals: 6 };
  try {
    chainData.request.mockImplementation(async (chainId) => ({ result: chainId === 777 ? '0xf4240' : '0x0' }));
    const fresh = await balances.getAllBalances('0xabc');
    expect(fresh['777:native']).toEqual({ raw: '1000000', formatted: '1.0', symbol: 'SIX', decimals: 6 });

    balances.clearBalanceCache();
    cache.getBalancesFromCache.mockReturnValue({
      lastUpdated: 'then',
      // As an earlier build stored it: formatted with 18, its decimals 6.
      '777:native': { raw: '1000000', formatted: '0.000000000001', symbol: 'SIX', decimals: 6 },
    });
    const { balances: shown } = await balances.getBalancesWithCache('0xabc', false);
    expect(shown['777:native']).toEqual({ raw: '1000000', formatted: '1.0', symbol: 'SIX', decimals: 6 });
  } finally {
    delete mockTokens['777:native'];
    chainData.request.mockReset();
  }
});

// A chain's native currency as main describes it (wallet/chains.js): a
// built-in chain's is the identity core's; a custom chain's decimals are
// those of its native token as the wallet has it now, which may be 6, never
// an assumed 18 (Codex on freedom-browser #1663, B8). The Agent formats a
// transfer's fee with them, and a phone is told them.

const mockNetworks = {
  100: {
    chainId: 100,
    name: 'Gnosis Chain',
    nativeSymbol: 'xDAI',
    builtin: true,
    nativeCurrency: { name: 'xDAI', symbol: 'xDAI', decimals: 18 },
  },
  777: { chainId: 777, name: 'Six', nativeSymbol: 'SIX' },
  778: { chainId: 778, name: 'No token', nativeSymbol: 'NOT' },
};
const mockTokens = {
  '100:native': { chainId: 100, address: null, symbol: 'xDAI', decimals: 18 },
  '777:native': { chainId: 777, address: null, symbol: 'SIX', decimals: 6 },
};
jest.mock('../networks/network-registry', () => ({
  getAllNetworks: () => mockNetworks,
  getNetwork: (chainId) => mockNetworks[chainId] ?? null,
}));
jest.mock('../token-registry', () => ({
  nativeDecimals: (chainId) => mockTokens[`${chainId}:native`]?.decimals ?? null,
}));

const { getChain } = require('./chains');

test("a custom chain's native decimals are its native token's, as the wallet has it now", () => {
  expect(getChain(777).nativeCurrency).toEqual({ name: 'SIX', symbol: 'SIX', decimals: 6 });
  // None in the wallet: 18, as before.
  expect(getChain(778).nativeCurrency.decimals).toBe(18);
  // A built-in chain's: the core's.
  expect(getChain(100).nativeCurrency).toEqual({ name: 'xDAI', symbol: 'xDAI', decimals: 18 });
});

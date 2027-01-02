/**
 * The identity core's answer to `builtins.list` (freedom-core design 0005,
 * "Built-in chains and tokens"; freedom-core #784), for tests: the chains
 * and tokens every app has built in, as the pinned core answers them.
 * src/main/networks/core-builtins.integration.test.js checks it against
 * the real core when FREEDOM_CORED_PATH names one.
 *
 * `useCoreBuiltins()` makes it main's copy (networks/core-builtins.js), as
 * the first read at a start of the core does: the registries then have
 * their built-ins.
 */

const chain = (chainId, name, symbol, nativeName, explorer) => ({
  chain_id: chainId,
  name,
  native: { symbol, name: nativeName, decimals: 18 },
  explorer,
});

const token = (chainId, address, symbol, name, decimals) => ({
  chain_id: chainId,
  address,
  symbol,
  name,
  decimals,
});

const CORE_BUILTINS = Object.freeze({
  chains: [
    chain(1, 'Ethereum', 'ETH', 'Ether', 'https://etherscan.io'),
    chain(100, 'Gnosis Chain', 'xDAI', 'xDAI', 'https://gnosisscan.io'),
    chain(8453, 'Base', 'ETH', 'Ether', 'https://basescan.org'),
  ],
  tokens: [
    token(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC', 'USD Coin', 6),
    token(1, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT', 'Tether USD', 6),
    token(1, '0x6B175474E89094C44Da98b954EedeAC495271d0F', 'DAI', 'Dai Stablecoin', 18),
    token(1, '0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c', 'EURC', 'Euro Coin', 6),
    token(1, '0x19062190B1925b5b6689D7073fDfC8c2976EF8Cb', 'BZZ', 'Swarm Token', 16),
    token(100, '0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb', 'GNO', 'Gnosis Token on xDai', 18),
    token(100, '0xdBF3Ea6F5beE45c02255B2c26a16F300502F68da', 'xBZZ', 'Swarm Token', 16),
    token(100, '0x420CA0f9B9b604cE0fd9C18EF134C705e5Fa3430', 'EURe', 'Monerium EUR emoney', 18),
    token(100, '0x2a22f9c3b484c3629090FeED35F17Ff8F88f76F0', 'USDC.e', 'Bridged USDC (Gnosis)', 6),
    token(100, '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83', 'USDC', 'USD//C on xDai', 6),
    token(8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', 'USD Coin', 6),
  ],
});

/** A deep copy of the answer, for a test to change. */
function coreBuiltinsAnswer() {
  return JSON.parse(JSON.stringify(CORE_BUILTINS));
}

/**
 * `answer` (the pinned core's by default) as main's copy, in the module
 * instance `require` gives now (after `jest.resetModules()`, the new one).
 */
function useCoreBuiltins(answer = CORE_BUILTINS) {
  return require('../../src/main/networks/core-builtins').adopt(answer);
}

module.exports = { CORE_BUILTINS, coreBuiltinsAnswer, useCoreBuiltins };

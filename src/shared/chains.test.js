const fs = require('fs');
const path = require('path');
const chains = require('./chains.json');
const tokens = require('./tokens.json');
const { CORE_BUILTINS } = require('../../test/helpers/core-builtins');

// Shape-of-the-shipped-data tests for chains.json + tokens.json.
//
// The built-in chains and tokens are the identity core's (freedom-core
// design 0005, "Built-in chains and tokens"; networks/core-builtins.js):
// their IDs, names, addresses, symbols and decimals come from the core.
// These two files hold only what is desktop's own for them, and these
// tests keep it that way. The registries' unit tests use in-memory
// fixtures; these cover the files that ship.

const coreChainIds = CORE_BUILTINS.chains.map((chain) => String(chain.chain_id));
const coreTokenKeys = [
  ...CORE_BUILTINS.chains.map((chain) => `${chain.chain_id}:native`),
  ...CORE_BUILTINS.tokens.map((token) => `${token.chain_id}:${token.address.toLowerCase()}`),
];
const lowerKey = (key) => {
  const colon = key.indexOf(':');
  return `${key.slice(0, colon)}:${key.slice(colon + 1).toLowerCase()}`;
};

describe("chains.json (desktop's settings for the core's chains)", () => {
  test('one entry for each of the core’s chains, and no other', () => {
    expect(Object.keys(chains).sort()).toEqual([...coreChainIds].sort());
  });

  test.each(coreChainIds)('chain %s has a logo and a routing policy', (cid) => {
    const c = chains[cid];
    expect(typeof c.logo).toBe('string');
    expect(typeof c.shortName).toBe('string');
    expect(c.verification?.primary).toEqual(expect.any(String));
    expect(fs.existsSync(path.join(__dirname, '..', 'renderer', 'assets', 'chains', c.logo))).toBe(true);
  });

  test('no entry holds what the core owns', () => {
    for (const c of Object.values(chains)) {
      for (const field of ['chainId', 'chainIdHex', 'name', 'nativeSymbol', 'nativeCurrency', 'blockExplorer', 'builtin']) {
        expect(c).not.toHaveProperty(field);
      }
    }
  });
});

describe("tokens.json (desktop's extras for the core's tokens)", () => {
  test('every key is one of the core’s tokens', () => {
    for (const key of Object.keys(tokens)) {
      expect(coreTokenKeys).toContain(lowerKey(key));
    }
  });

  test('no key twice, in any case', () => {
    const keys = Object.keys(tokens).map(lowerKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('each holds only a logo that ships, and a swap link', () => {
    for (const extras of Object.values(tokens)) {
      expect(Object.keys(extras).every((field) => ['logo', 'swapUrl'].includes(field))).toBe(true);
      if (extras.logo) {
        expect(fs.existsSync(path.join(__dirname, '..', 'renderer', 'assets', 'tokens', extras.logo))).toBe(true);
      }
    }
  });

  test('xBZZ keeps its swap link', () => {
    expect(tokens['100:0xdBF3Ea6F5beE45c02255B2c26a16F300502F68da'].swapUrl).toBe(
      'ens://cowswap.eth/#/100/swap/xDAI/BZZ'
    );
  });
});

// Codex on freedom-core #788: desktop's own Swarm contracts name the same
// BZZ as the core's list.
test("wallet/chains.js's BZZ contract is the core's xBZZ", () => {
  const { CHAIN_METADATA } = require('../main/wallet/chains');
  const xbzz = CORE_BUILTINS.tokens.find((token) => token.chain_id === 100 && token.symbol === 'xBZZ');
  expect(CHAIN_METADATA[100].contracts.bzzToken).toBe(xbzz.address);
});

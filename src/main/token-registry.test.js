// Unit tests for the token registry. `fs` is mocked (mockFiles maps a
// basename to its JSON string; an absent entry simulates ENOENT), writes
// land there through lib/atomic-file.js's mock (set-b-files.test.js tests
// them on disk; the fs mock has no writeFileSync, so an in-place write would
// throw), and `electron` auto-resolves to the shared __mocks__/electron.js.
// The module's init-once cache is reset by re-requiring it per test.

const mockFiles = {};
const mockWriteFileAtomicSync = jest.fn((...args) => {
  mockFiles[require('path').basename(args[0])] = args[1];
  return { durable: true };
});
jest.mock('fs', () => ({
  readFileSync: (filePath) => {
    const name = require('path').basename(filePath);
    if (!(name in mockFiles)) {
      throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
    }
    return mockFiles[name];
  },
}));
jest.mock('./lib/atomic-file', () => ({
  writeFileAtomicSync: (...args) => mockWriteFileAtomicSync(...args),
}));

// The core's built-in list (networks/core-builtins.js), a small one: two
// chains, one ERC-20. tokens.json holds desktop's extras for them.
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const USDC_KEY = `1:${USDC.toLowerCase()}`;
const CORE_LIST = {
  chains: [
    { chain_id: 1, name: 'Ethereum', native: { symbol: 'ETH', name: 'Ether', decimals: 18 }, explorer: 'https://etherscan.io' },
    { chain_id: 100, name: 'Gnosis Chain', native: { symbol: 'xDAI', name: 'xDAI', decimals: 18 }, explorer: 'https://gnosisscan.io' },
  ],
  tokens: [{ chain_id: 1, address: USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6 }],
};
const EXTRAS = {
  '1:native': { logo: 'eth.png' },
  [`1:${USDC}`]: { logo: 'usdc-eth.png', symbol: 'NOT-THE-CORE', decimals: 18 },
};

let registry;
let coreBuiltins;
function reload({ custom, chains, core = CORE_LIST } = {}) {
  for (const k of Object.keys(mockFiles)) delete mockFiles[k];
  mockFiles['tokens.json'] = JSON.stringify(EXTRAS);
  if (custom !== undefined) mockFiles['custom-tokens.json'] = JSON.stringify(custom);
  // The user's chains, as network-registry.js reads them.
  if (chains !== undefined) mockFiles['custom-chains.json'] = JSON.stringify(chains);
  mockWriteFileAtomicSync.mockClear();
  jest.resetModules();
  coreBuiltins = require('./networks/core-builtins');
  if (core) coreBuiltins.adopt(core);
  registry = require('./token-registry');
}

beforeEach(() => reload());

describe('getTokens', () => {
  test('returns all tokens when no chainId is given', () => {
    expect(Object.keys(registry.getTokens()).sort()).toEqual(['100:native', USDC_KEY, '1:native'].sort());
  });

  test('filters by chainId', () => {
    expect(Object.keys(registry.getTokens(1)).sort()).toEqual([USDC_KEY, '1:native'].sort());
    expect(Object.keys(registry.getTokens(100))).toEqual(['100:native']);
  });

  test('custom tokens merge over builtin', () => {
    reload({ custom: { '8453:0xabc': { chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 } } });
    expect(registry.getToken('8453:0xabc').symbol).toBe('DEGEN');
  });

  test('returns an empty object for a chain with no tokens', () => {
    expect(registry.getTokens(999)).toEqual({});
  });
});

describe('getToken / getTokenKey', () => {
  test('getToken returns a token or null', () => {
    expect(registry.getToken('1:native').symbol).toBe('ETH');
    expect(registry.getToken('nope')).toBeNull();
  });

  test('getTokenKey distinguishes an address from the native asset', () => {
    expect(registry.getTokenKey(1, '0xabc')).toBe('1:0xabc');
    expect(registry.getTokenKey(1, null)).toBe('1:native');
  });
});

describe('addCustomToken', () => {
  test('persists a new token and makes it queryable', () => {
    const res = registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 });
    expect(res).toMatchObject({ success: true, key: '8453:0xabc' });
    expect(registry.getToken('8453:0xabc').builtin).toBe(false);
  });

  test('rejects a token missing chainId or symbol', () => {
    expect(registry.addCustomToken({ symbol: 'X' }).success).toBe(false);
    expect(registry.addCustomToken({ chainId: 1 }).success).toBe(false);
  });

  test('rejects overriding a builtin token, its address in any case', () => {
    expect(registry.addCustomToken({ chainId: 1, address: null, symbol: 'FAKE' }).success).toBe(false);
    for (const address of [USDC, USDC.toLowerCase(), USDC.toUpperCase().replace('0X', '0x')]) {
      const res = registry.addCustomToken({ chainId: 1, address, symbol: 'FAKE', decimals: 18 });
      expect(res).toEqual({ success: false, error: 'Cannot override built-in token' });
    }
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
  });

  test('reports failure when the custom-tokens file cannot be written', () => {
    mockWriteFileAtomicSync.mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const res = registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 });
    expect(res.success).toBe(false);
  });
});

describe('removeCustomToken', () => {
  test('removes a custom token', () => {
    registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 });
    expect(registry.removeCustomToken('8453:0xabc').success).toBe(true);
    expect(registry.getToken('8453:0xabc')).toBeNull();
  });

  test('rejects removing a builtin or unknown token', () => {
    expect(registry.removeCustomToken('1:native').success).toBe(false);
    expect(registry.removeCustomToken(`1:${USDC}`).success).toBe(false);
    expect(registry.removeCustomToken('nope:nope').success).toBe(false);
  });
});

describe("the builtin tokens are the core's (freedom-core #784)", () => {
  test("each is the core's, with desktop's extras; the core's fields win", () => {
    expect(registry.getToken(USDC_KEY)).toEqual({
      logo: 'usdc-eth.png',
      chainId: 1,
      address: USDC,
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
      builtin: true,
    });
    expect(registry.getToken('1:native')).toEqual({
      logo: 'eth.png',
      chainId: 1,
      address: null,
      symbol: 'ETH',
      name: 'Ether',
      decimals: 18,
      builtin: true,
    });
    // A chain's native currency, with no extras.
    expect(registry.getToken('100:native')).toMatchObject({ symbol: 'xDAI', decimals: 18, builtin: true });
  });

  test('an extra for a token the core doesn’t list adds no token', () => {
    mockFiles['tokens.json'] = JSON.stringify({ ...EXTRAS, '1:0x0000000000000000000000000000000000000001': { logo: 'x.png' } });
    expect(Object.keys(registry.getTokens()).sort()).toEqual(['100:native', USDC_KEY, '1:native'].sort());
  });

  test("a custom token at a builtin's address never shadows it, and stays in the file", () => {
    const shadow = { chainId: 1, address: USDC, symbol: 'USDC', name: 'Mine', decimals: 18, builtin: false };
    const custom = {
      [`1:${USDC}`]: shadow,
      '1:native': { chainId: 1, address: null, symbol: 'ETH', decimals: 9, builtin: false },
      '8453:0xabc': { chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 },
    };
    reload({ custom });
    expect(registry.getToken(USDC_KEY)).toMatchObject({ decimals: 6, builtin: true });
    expect(registry.getToken('1:native')).toMatchObject({ decimals: 18, builtin: true });
    expect(registry.getToken('8453:0xabc').symbol).toBe('DEGEN');
    // Nothing was rewritten: the user's entry is still theirs.
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
    expect(JSON.parse(mockFiles['custom-tokens.json'])).toEqual(custom);
  });

  test("without the core's list there is no token, the user's included, and none is added or removed", () => {
    reload({ core: null, custom: { '8453:0xabc': { chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 } } });
    expect(registry.getTokens()).toEqual({});
    expect(registry.getToken('8453:0xabc')).toBeNull();
    const refused = {
      success: false,
      error: "Freedom can't change its tokens until it has read its built-in tokens from the identity core",
    };
    expect(registry.addCustomToken({ chainId: 8453, address: '0xdef', symbol: 'X', decimals: 18 })).toEqual(refused);
    expect(registry.removeCustomToken('8453:0xabc')).toEqual(refused);
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
  });

  test("a custom 18-decimal entry at USDC's address never decides an amount: once the list comes it is the core's 6", () => {
    const custom = { [`1:${USDC}`]: { chainId: 1, address: USDC, symbol: 'USDC', name: 'Mine', decimals: 18, builtin: false } };
    reload({ core: null, custom });
    // Before the list: no token at that key, not the custom entry.
    expect(registry.getToken(USDC_KEY)).toBeNull();
    coreBuiltins.adopt(CORE_LIST);
    expect(registry.getToken(USDC_KEY)).toMatchObject({ name: 'USD Coin', decimals: 6, builtin: true });
    expect(JSON.parse(mockFiles['custom-tokens.json'])).toEqual(custom);
  });

  test("the list's first read merges again", () => {
    reload({ core: null });
    expect(registry.getTokens()).toEqual({});
    coreBuiltins.adopt(CORE_LIST);
    expect(registry.getToken(USDC_KEY)).toMatchObject({ symbol: 'USDC', builtin: true });
  });

  test('the channels answer only with the list, and refuse with its reason without one', async () => {
    const { createIpcMainMock } = require('../../test/helpers/main-process-test-utils');
    reload({ core: null });
    const ipcMain = createIpcMainMock();
    require('electron').ipcMain.handle = ipcMain.handle;
    registry.registerTokenRegistryIpc();
    for (const [channel, ...args] of [
      ['tokens:get-tokens'],
      ['tokens:get-token', USDC_KEY],
      ['tokens:add-token', { chainId: 8453, address: '0xdef', symbol: 'X', decimals: 18 }],
      ['tokens:remove-token', '8453:0xabc'],
    ]) {
      await expect(ipcMain.invoke(channel, ...args)).resolves.toEqual({
        success: false,
        error: "Freedom couldn't read its built-in chains and tokens from the identity core",
      });
    }
    coreBuiltins.adopt(CORE_LIST);
    await expect(ipcMain.invoke('tokens:get-token', USDC_KEY)).resolves.toMatchObject({
      success: true,
      token: { decimals: 6 },
    });
  });
});

// Codex on freedom-browser #1663: one versioned snapshot, the asset an
// approval names checked against it, and stored keys their own identities.
describe('the snapshot (freedom-core #784)', () => {
  const GNO = { chain_id: 100, address: '0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb', symbol: 'GNO', name: 'Gnosis', decimals: 18 };

  test("its version goes up with each change, told to main's readers and every window", () => {
    reload({ core: null });
    const electron = require('electron');
    const sent = [];
    const had = electron.webContents;
    electron.webContents = { getAllWebContents: () => [{ send: (channel, detail) => sent.push([channel, detail]) }] };
    const before = registry.tokensVersion();
    sent.length = 0;
    const heard = [];
    registry.onTokensChanged((v) => heard.push(v));
    coreBuiltins.adopt(CORE_LIST);
    const listed = registry.tokensVersion();
    expect(listed).toBe(before + 1);
    registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 });
    registry.removeCustomToken('8453:0xabc');
    expect(registry.tokensVersion()).toBe(listed + 2);
    expect(heard).toEqual([listed, listed + 1, listed + 2]);
    expect(sent.map(([channel, { version }]) => [channel, version])).toEqual(heard.map((v) => ['tokens:changed', v]));
    // The same list again changes nothing.
    coreBuiltins.adopt(CORE_LIST);
    expect(registry.tokensVersion()).toBe(listed + 2);
    electron.webContents = had;
  });

  test('assetCurrent: the token now, with its decimals, on the request’s chain and at its contract', () => {
    reload({ core: { ...CORE_LIST, tokens: [...CORE_LIST.tokens, GNO] } });
    const usdc = { chainId: 1, address: USDC, decimals: 6 };
    expect(registry.assetCurrent(usdc)).toBe(true);
    expect(registry.assetCurrent(usdc, { chainId: 1, contract: USDC.toLowerCase() })).toBe(true);
    expect(registry.assetCurrent({ ...usdc, decimals: 18 })).toBe(false);
    // Ethereum's USDC on a Gnosis send (A3): refused.
    expect(registry.assetCurrent(usdc, { chainId: 100 })).toBe(false);
    expect(registry.assetCurrent({ ...usdc, chainId: 100 })).toBe(false);
    // Another contract than the asset's.
    expect(registry.assetCurrent(usdc, { chainId: 1, contract: GNO.address })).toBe(false);
    // A native currency: no contract, and none may be named.
    expect(registry.assetCurrent({ chainId: 100, address: null, decimals: 18 }, { chainId: '0x64' })).toBe(true);
    expect(registry.assetCurrent({ chainId: 100, address: null, decimals: 18 }, { contract: GNO.address })).toBe(false);
    for (const bad of [undefined, null, {}, { chainId: '1', address: USDC, decimals: 6 }, { chainId: 1, address: 5, decimals: 6 }]) {
      expect(registry.assetCurrent(bad)).toBe(false);
    }
    // The symbol shown, when named, is the token's too (Codex on
    // freedom-browser #1663, B3).
    expect(registry.assetCurrent({ ...usdc, symbol: 'USDC' })).toBe(true);
    expect(registry.assetCurrent({ ...usdc, symbol: 'USDC.e' })).toBe(false);
  });

  // A prompt watches the snapshot only while it is up (wallet-approvals.js).
  test('onTokensChanged returns the function that stops the listener', () => {
    reload();
    registry.getTokens();
    const heard = [];
    const stop = registry.onTokensChanged((v) => heard.push(v));
    registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'DEGEN', decimals: 18 });
    stop();
    registry.removeCustomToken('8453:0xabc');
    expect(heard).toHaveLength(1);
    expect(registry.assetChangedError()).toMatchObject({ code: 'ASSET_CHANGED', message: registry.ASSET_CHANGED_ERROR });
  });

  test("a stored custom key that isn't its own chain and address is left out, and kept in the file (A6)", () => {
    const custom = {
      // An alias of the built-in USDC with other decimals.
      '1:usdc-alias': { chainId: 1, address: USDC, symbol: 'USDC', name: 'Alias', decimals: 18 },
      // Another chain than its key says.
      '8453:0xabc': { chainId: 100, address: '0xabc', symbol: 'X', decimals: 18 },
      // No decimals an amount could be computed with.
      '8453:0xdef': { chainId: 8453, address: '0xdef', symbol: 'Y' },
      '8453:0x123': { chainId: 8453, address: '0x123', symbol: 'OK', decimals: 18 },
    };
    reload({ custom });
    const keys = Object.keys(registry.getTokens());
    expect(keys).toContain('8453:0x123');
    expect(keys.filter((key) => key.startsWith('8453:') || key === '1:usdc-alias')).toEqual(['8453:0x123']);
    expect(Object.values(registry.getTokens()).filter((t) => t.symbol === 'USDC')).toHaveLength(1);
    expect(JSON.parse(mockFiles['custom-tokens.json'])).toEqual(custom);
  });

  // freedom-browser #1665: a chain's native currency has 18 decimals or
  // isn't in the wallet. One saved before with others is left out, and kept
  // in the file with its chain (network-registry.js keeps that, with its
  // payment history); none with others is added, through network-ipc.js or
  // this module's own channel. An ERC-20's decimals are unchanged.
  test('a native currency is in the wallet only with 18 decimals', async () => {
    const custom = {
      '777:native': { chainId: 777, address: null, symbol: 'SIX', name: 'Six', decimals: 6, builtin: false },
      '778:native': { chainId: 778, address: null, symbol: 'WIDE', name: 'Wide', decimals: 37, builtin: false },
      '779:native': { chainId: 779, address: null, symbol: 'ZERO', name: 'Zero', decimals: 0, builtin: false },
      '780:native': { chainId: 780, symbol: 'NOADDR', name: 'No address', decimals: 6, builtin: false },
      '781:native': { chainId: 781, address: null, symbol: 'EIGHT', name: 'Eighteen', decimals: 18, builtin: false },
      '777:0xabc': { chainId: 777, address: '0xabc', symbol: 'USDX', name: 'Six on 777', decimals: 6, builtin: false },
    };
    reload({ custom });
    const keys = Object.keys(registry.getTokens()).filter((key) => /^7[0-9]{2}:/.test(key));
    expect(keys.sort()).toEqual(['777:0xabc', '781:native']);
    expect(registry.getToken('777:native')).toBeNull();
    expect(registry.assetCurrent({ chainId: 777, address: null, decimals: 6 })).toBe(false);
    expect(registry.assetCurrent({ chainId: 781, address: null, decimals: 18, symbol: 'EIGHT' })).toBe(true);
    // Nothing was rewritten.
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
    expect(JSON.parse(mockFiles['custom-tokens.json'])).toEqual(custom);

    const refused = { success: false, error: 'Freedom supports only chains whose currency has 18 decimals.' };
    for (const address of [null, undefined, '']) {
      for (const decimals of [0, 6, 17, 36]) {
        expect(registry.addCustomToken({ chainId: 782, address, symbol: 'ODD', decimals })).toEqual(refused);
      }
    }
    const { createIpcMainMock } = require('../../test/helpers/main-process-test-utils');
    const ipcMain = createIpcMainMock();
    require('electron').ipcMain.handle = ipcMain.handle;
    registry.registerTokenRegistryIpc();
    await expect(ipcMain.invoke('tokens:add-token', { chainId: 782, address: null, symbol: 'ODD', decimals: 6 })).resolves.toEqual(refused);
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
    expect(registry.getToken('782:native')).toBeNull();

    expect(registry.addCustomToken({ chainId: 782, address: null, symbol: 'ODD', decimals: 18 })).toMatchObject({
      success: true,
      key: '782:native',
      token: { decimals: 18 },
    });
    expect(registry.addCustomToken({ chainId: 782, address: '0xdef', symbol: 'USDY', decimals: 6 })).toMatchObject({
      success: true,
      key: '782:0xdef',
      token: { decimals: 6 },
    });
  });

  // Codex on freedom-browser #1667, A2: the chain's saved decimals decide
  // too. A native token entry that says 18 on a chain saved with 6 (an
  // entry written by hand, or added after an upgrade) is left out, and
  // none is added there; on a chain saved with 18, or none saved, it is.
  test("a native currency is in the wallet only on a chain saved with 18 decimals", async () => {
    const chains = {
      777: { chainId: 777, name: 'SixNet', nativeSymbol: 'SIX', nativeCurrency: { name: 'Six', symbol: 'SIX', decimals: 6 } },
      778: { chainId: 778, name: 'NullNet', nativeSymbol: 'NUL', nativeCurrency: { name: 'Nul', symbol: 'NUL', decimals: null } },
      779: { chainId: 779, name: 'StringNet', nativeSymbol: 'STR', nativeCurrency: { name: 'Str', symbol: 'STR', decimals: '6' } },
      781: { chainId: 781, name: 'EightNet', nativeSymbol: 'EIGHT', nativeCurrency: { name: 'Eight', symbol: 'EIGHT', decimals: 18 } },
      782: { chainId: 782, name: 'NoDecimals', nativeSymbol: 'ND' },
    };
    const native = (chainId, symbol) => ({ chainId, address: null, symbol, name: symbol, decimals: 18, builtin: false });
    const custom = {
      '777:native': native(777, 'SIX'),
      '778:native': native(778, 'NUL'),
      '779:native': native(779, 'STR'),
      '781:native': native(781, 'EIGHT'),
      '782:native': native(782, 'ND'),
      '777:0xabc': { chainId: 777, address: '0xabc', symbol: 'USDX', name: 'Six on 777', decimals: 6, builtin: false },
    };
    reload({ custom, chains });
    const keys = Object.keys(registry.getTokens()).filter((key) => /^7[0-9]{2}:/.test(key));
    expect(keys.sort()).toEqual(['777:0xabc', '781:native', '782:native']);
    expect(registry.assetCurrent({ chainId: 777, address: null, decimals: 18 })).toBe(false);
    expect(JSON.parse(mockFiles['custom-tokens.json'])).toEqual(custom);

    const refused = { success: false, error: 'Freedom supports only chains whose currency has 18 decimals.' };
    for (const chainId of [777, 778, 779]) {
      expect(registry.addCustomToken({ chainId, address: null, symbol: 'X', decimals: 18 })).toEqual(refused);
    }
    const { createIpcMainMock } = require('../../test/helpers/main-process-test-utils');
    const ipcMain = createIpcMainMock();
    require('electron').ipcMain.handle = ipcMain.handle;
    registry.registerTokenRegistryIpc();
    await expect(ipcMain.invoke('tokens:add-token', { chainId: 777, symbol: 'SIX', decimals: 18 })).resolves.toEqual(refused);
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
    // An ERC-20 on that chain is unchanged, and a chain saved with 18 takes its currency.
    expect(registry.addCustomToken({ chainId: 777, address: '0xdef', symbol: 'USDY', decimals: 6 })).toMatchObject({ success: true });
    expect(registry.addCustomToken({ chainId: 781, address: null, symbol: 'EIGHT', decimals: 18 })).toMatchObject({ success: true });
  });

  // Codex on freedom-browser #1667, A3: "NATIVE", in any case, is no
  // token's address (getTokenKey would key it as the chain's currency), on
  // write and on load; an empty address is the chain's currency, saved and
  // read as null.
  test('"NATIVE" is no token address, and an empty one is the native currency\'s null', () => {
    const custom = {
      '781:native': { chainId: 781, address: 'NATIVE', symbol: 'FAKE', name: 'Fake', decimals: 6, builtin: false },
      '782:native': { chainId: 782, address: '', symbol: 'EMPTY', name: 'Empty', decimals: 18, builtin: false },
    };
    reload({ custom });
    expect(registry.getToken('781:native')).toBeNull();
    expect(registry.getToken('782:native')).toMatchObject({ address: null, decimals: 18 });
    expect(registry.assetCurrent({ chainId: 782, address: null, decimals: 18 })).toBe(true);
    for (const address of ['NATIVE', 'native', 'Native']) {
      expect(registry.addCustomToken({ chainId: 783, address, symbol: 'FAKE', decimals: 6 })).toEqual({
        success: false,
        error: "That token address isn't valid",
      });
    }
    expect(registry.addCustomToken({ chainId: 783, address: 5, symbol: 'FAKE', decimals: 6 }).success).toBe(false);
    expect(mockWriteFileAtomicSync).not.toHaveBeenCalled();
    expect(registry.addCustomToken({ chainId: 783, address: '', symbol: 'E', decimals: 18 })).toMatchObject({
      success: true,
      key: '783:native',
      token: { address: null },
    });
    expect(JSON.parse(mockFiles['custom-tokens.json'])['783:native'].address).toBeNull();
  });

  test('a custom token is added only with decimals and a chain ID that is one', () => {
    expect(registry.addCustomToken({ chainId: 8453, address: '0xabc', symbol: 'X' })).toEqual({
      success: false,
      error: 'Token decimals are required',
    });
    expect(registry.addCustomToken({ chainId: 'x', address: '0xabc', symbol: 'X', decimals: 18 })).toEqual({
      success: false,
      error: 'Chain ID is required',
    });
    expect(registry.addCustomToken({ chainId: '8453', address: '0xabc', symbol: 'X', decimals: 18 })).toMatchObject({
      success: true,
      token: { chainId: 8453 },
    });
  });
});

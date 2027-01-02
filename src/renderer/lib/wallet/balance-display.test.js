import { startBalanceRefresh, loadCachedBalances, refreshBalances, forgetBalances, balancesKnown, onBalancesShown, onBalancesFailed, onRegistryLoaded, loadChainRegistry } from './balance-display.js';
import { walletState } from './wallet-state.js';

beforeEach(() => jest.useFakeTimers());
afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); delete global.document; delete global.window; });

test('hidden ancestors and hidden documents suppress automatic balance IPC', async () => {
  const walletTab = { checkVisibility: jest.fn(() => false) };
  global.document = { hidden: false, getElementById: () => walletTab };
  global.window = { wallet: { getBalances: jest.fn(async () => null) } };
  walletState.fullAddresses = { wallet: '0xabc', swarm: null };
  startBalanceRefresh();
  jest.advanceTimersByTime(walletState.BALANCE_REFRESH_MS);
  expect(window.wallet.getBalances).not.toHaveBeenCalled();
  walletTab.checkVisibility.mockReturnValue(true);
  document.hidden = true;
  jest.advanceTimersByTime(walletState.BALANCE_REFRESH_MS);
  expect(window.wallet.getBalances).not.toHaveBeenCalled();
  document.hidden = false;
  jest.advanceTimersByTime(walletState.BALANCE_REFRESH_MS);
  await Promise.resolve();
  expect(window.wallet.getBalances).toHaveBeenCalledWith('0xabc');
});


// Codex's seventh review of #1599, §7: no balances are read for an account
// removed while main's is read back.
test('an account removed and not read back yet: no balance read for it', async () => {
  global.document = { hidden: false, getElementById: () => null };
  global.window = { wallet: { getBalances: jest.fn(async () => null) } };
  walletState.fullAddresses = { wallet: '0xabc', swarm: null };
  walletState.accountPending = true;
  try {
    await refreshBalances();
    expect(window.wallet.getBalances).not.toHaveBeenCalled();
  } finally {
    walletState.accountPending = false;
  }
  await refreshBalances();
  expect(window.wallet.getBalances).toHaveBeenCalledWith('0xabc');
});

// Codex's eighth review of #1599, §7: a cache read started, or answering,
// once the account shown was removed publishes nothing of it.
test.each([
  ['started after the removal', true, false],
  ['answering after it', false, true],
])('an account removed, a cache read %s: none of its balances shown', async (_label, pendingFirst, pendingLater) => {
  global.document = { hidden: false, getElementById: () => null };
  let answer;
  global.window = { wallet: { getBalancesCached: jest.fn(() => new Promise((resolve) => (answer = resolve))), getBalances: jest.fn(async () => null) } };
  walletState.fullAddresses = { wallet: '0xabc', swarm: null };
  walletState.currentBalances = {};
  walletState.accountPending = pendingFirst;
  try {
    const reading = loadCachedBalances();
    if (pendingFirst) {
      expect(window.wallet.getBalancesCached).not.toHaveBeenCalled();
      await reading;
      return;
    }
    walletState.accountPending = pendingLater;
    answer({ success: true, balances: { native: { formatted: '5' } } });
    await reading;
    expect(walletState.currentBalances).toEqual({});
  } finally {
    walletState.accountPending = false;
  }
});

test.each([
  [true, false, null, 1],
  [true, false, {}, 0],
  [false, false, null, 0],
  [true, true, null, 0],
])('startup visibility=%s hidden=%s cached=%s refreshes only a visible miss', async (visible, hidden, balances, calls) => {
  global.document = { hidden, getElementById: () => ({ checkVisibility: () => visible }) };
  global.window = { wallet: {
    getBalancesCached: jest.fn(async () => ({ success: true, balances })),
    getBalances: jest.fn(async () => null),
  } };
  walletState.fullAddresses = { wallet: '0xabc', swarm: null };
  await loadCachedBalances();
  expect(window.wallet.getBalances).toHaveBeenCalledTimes(calls);
});

// Codex round 18 on #1571: a balance reply for account A, or an older one
// for the same account, replaced the newer balances shown, and with them
// Send's MAX and its balance check.
describe('balance replies, per account and in order', () => {
  const A = '0x' + 'a'.repeat(40);
  const B = '0x' + 'b'.repeat(40);
  const ONE = { native: { formatted: '1' } };
  const NINETY_NINE = { native: { formatted: '99' } };
  let replies;
  beforeEach(() => {
    replies = [];
    global.document = { hidden: false, getElementById: () => null };
    global.window = {
      wallet: {
        getBalances: jest.fn((address) => new Promise((resolve) => replies.push({ address, resolve }))),
      },
    };
    walletState.fullAddresses = { wallet: A, swarm: null };
    walletState.currentBalances = {};
  });
  const answer = (i, balances) => replies[i].resolve({ success: true, balances });

  test("a reply for A that comes once B is the account shows nothing, before B's own or after it", async () => {
    const forA = refreshBalances();
    walletState.fullAddresses.wallet = B;
    answer(0, NINETY_NINE);
    await forA;
    expect(walletState.currentBalances).toEqual({});
    const forB = refreshBalances();
    answer(1, ONE);
    await forB;
    expect(walletState.currentBalances).toEqual(ONE);
  });

  test("a late reply for A doesn't replace B's balances shown", async () => {
    const forA = refreshBalances();
    walletState.fullAddresses.wallet = B;
    const forB = refreshBalances();
    answer(1, ONE);
    await forB;
    answer(0, NINETY_NINE);
    await forA;
    expect(walletState.currentBalances).toEqual(ONE);
  });

  test('two reads for one account: the older reply, arriving last, replaces nothing', async () => {
    const older = refreshBalances();
    const newer = refreshBalances();
    answer(1, ONE);
    await newer;
    answer(0, NINETY_NINE);
    await older;
    expect(walletState.currentBalances).toEqual(ONE);
  });
});

// Codex round 19 on #1599, findings 5 and 6: a cached answer is provisional,
// and the balances shown say whose they are (loading is not zero).
describe('cached answers, and whose balances are shown', () => {
  const A = '0x' + 'a'.repeat(40);
  const CACHED = { native: { formatted: '5' } };
  const FRESH = { native: { formatted: '7' } };
  let fresh;
  let cached;
  beforeEach(() => {
    fresh = [];
    cached = [];
    global.document = { hidden: false, getElementById: () => null };
    global.window = {
      wallet: {
        getBalances: jest.fn(() => new Promise((resolve) => fresh.push(resolve))),
        getBalancesCached: jest.fn(() => new Promise((resolve) => cached.push(resolve))),
      },
    };
    walletState.fullAddresses = { wallet: A, swarm: null };
    forgetBalances();
  });

  test('a cached answer arriving after a fresh one shows nothing', async () => {
    const live = refreshBalances();
    const disk = loadCachedBalances();
    fresh[0]({ success: true, balances: FRESH });
    await live;
    cached[0]({ success: true, balances: CACHED });
    await disk;
    expect(walletState.currentBalances).toEqual(FRESH);
  });

  test('a cached answer started after a fresh read, and arriving first, holds that read back from nothing', async () => {
    const live = refreshBalances();
    const disk = loadCachedBalances();
    cached[0]({ success: true, balances: CACHED });
    await disk;
    expect(walletState.currentBalances).toEqual(CACHED);
    fresh[0]({ success: true, balances: FRESH });
    await live;
    expect(walletState.currentBalances).toEqual(FRESH);
  });

  test("not known while the active account's are still to be read; known once shown, and listeners hear it", async () => {
    const heard = jest.fn();
    onBalancesShown(heard);
    expect(balancesKnown()).toBe(false);
    const live = refreshBalances();
    fresh[0]({ success: true, balances: FRESH });
    await live;
    expect(balancesKnown()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    // Another account's address in an answer's casing is still that account.
    walletState.fullAddresses.wallet = A.toUpperCase().replace('0X', '0x');
    expect(balancesKnown()).toBe(true);
    forgetBalances();
    expect(balancesKnown()).toBe(false);
  });
});

// Codex's third review of #1599: a failed read is told, so a form waiting
// on it can read again; and the registry landing after the balances lets a
// form pick its asset again.
describe('reads that fail, and the registry arriving last', () => {
  const A = '0x' + 'a'.repeat(40);
  beforeEach(() => {
    global.document = { hidden: false, getElementById: () => null };
    walletState.fullAddresses = { wallet: A, swarm: null };
  });

  test.each([
    ['answered as a failure', async () => ({ success: false, error: 'rpc down' })],
    ['thrown', async () => { throw new Error('ipc gone'); }],
  ])('a read %s tells its listeners', async (_label, getBalances) => {
    global.window = { wallet: { getBalances: jest.fn(getBalances) } };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const failed = jest.fn();
    onBalancesFailed(failed);
    await refreshBalances();
    expect(failed).toHaveBeenCalledTimes(1);
  });

  test('the registry arriving after the balances were shown: the listeners hear it, to pick their asset again', async () => {
    global.window = {
      wallet: { getBalances: jest.fn(async () => ({ success: true, balances: {} })) },
      networks: { getChains: jest.fn(async () => ({ success: true, chains: { 100: { name: 'Gnosis' } } })) },
      tokens: { getTokens: jest.fn(async () => ({ success: true, tokens: {} })) },
    };
    await refreshBalances();
    expect(balancesKnown()).toBe(true);
    const shown = jest.fn();
    onBalancesShown(shown);
    await loadChainRegistry();
    expect(shown).toHaveBeenCalledTimes(1);
  });

  // freedom-core #784: a token's entry may change when the registry is read
  // again (the core's built-in list taking a custom entry's place).
  test('the tokens read again: the registry listeners hear it, with the new entries in place', async () => {
    const tokens = { '1:native': { chainId: 1, address: null, symbol: 'ETH', decimals: 18 } };
    global.window = {
      networks: { getChains: jest.fn(async () => ({ success: true, chains: {} })) },
      tokens: { getTokens: jest.fn(async () => ({ success: true, tokens })) },
    };
    const heard = [];
    onRegistryLoaded(() => heard.push(walletState.registeredTokens));
    await loadChainRegistry();
    expect(heard).toEqual([tokens]);
    // A refusal (no built-in list) changes nothing, and tells no one.
    window.tokens.getTokens = jest.fn(async () => ({ success: false, error: 'no list' }));
    await expect(loadChainRegistry()).resolves.toEqual({ ok: false, error: 'no list' });
    expect(heard).toEqual([tokens]);
  });

  // Codex on freedom-browser #1663 (A2): two reads that cross never put an
  // older snapshot back over a newer one.
  test('an answer older than the snapshot installed changes nothing', async () => {
    const six = { '1:0xusdc': { chainId: 1, address: '0xusdc', symbol: 'USDC', decimals: 6 } };
    const eighteen = { '1:0xusdc': { chainId: 1, address: '0xusdc', symbol: 'USDC', decimals: 18 } };
    global.window = {
      networks: { getChains: jest.fn(async () => ({ success: true, chains: {} })) },
      tokens: { getTokens: jest.fn(async () => ({ success: true, tokens: six, version: 1000 })) },
    };
    await loadChainRegistry();
    expect(walletState.registeredTokens).toBe(six);
    window.tokens.getTokens = jest.fn(async () => ({ success: true, tokens: eighteen, version: 999 }));
    await loadChainRegistry();
    expect(walletState.registeredTokens).toBe(six);
  });

  // Codex on freedom-browser #1663 (A7): a refusal is said, not shown as an
  // empty or loading list; a later read hides it.
  test("a refused registry says it's unavailable, and a later read takes that back", async () => {
    const text = { textContent: '' };
    const box = { classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; }, contains(c) { return c === 'hidden' && this.hidden; } } };
    global.document = { getElementById: (id) => (id === 'balance-error' ? box : id === 'balance-error-text' ? text : null), hidden: false };
    const { initBalanceDisplay } = await import('./balance-display.js');
    initBalanceDisplay();
    global.window = {
      networks: { getChains: jest.fn(async () => ({ success: false, error: 'The identity core is too old' })) },
      tokens: { getTokens: jest.fn(async () => ({ success: false, error: 'The identity core is too old' })) },
    };
    await loadChainRegistry();
    expect(box.classList.contains('hidden')).toBe(false);
    expect(text.textContent).toContain('unavailable: The identity core is too old');
    window.networks.getChains = jest.fn(async () => ({ success: true, chains: {} }));
    window.tokens.getTokens = jest.fn(async () => ({ success: true, tokens: {}, version: 2000 }));
    await loadChainRegistry();
    expect(box.classList.contains('hidden')).toBe(true);
    initBalanceDisplay();
  });

  // Codex on freedom-browser #1663, B7: two registry reads answering in
  // reverse. The older answer is dropped whole: the newer read's chains
  // stay with its tokens, never the old chains beside the new tokens.
  test('two registry reads answered in reverse: the older answer changes nothing, its chains included', async () => {
    const pending = [];
    const held = () => new Promise((resolve) => pending.push(resolve));
    global.window = {
      networks: { getChains: jest.fn(held) },
      tokens: { getTokens: jest.fn(held) },
    };
    const oldChains = { 1: { name: 'Ethereum' }, 77: { name: 'Old custom' } };
    const newChains = { 1: { name: 'Ethereum' } };
    const oldTokens = { '1:0xusdc': { chainId: 1, address: '0xusdc', symbol: 'USDC', decimals: 18 } };
    const newTokens = { '1:0xusdc': { chainId: 1, address: '0xusdc', symbol: 'USDC', decimals: 6 } };
    const older = loadChainRegistry();
    const newer = loadChainRegistry();
    // [older chains, older tokens, newer chains, newer tokens]
    expect(pending).toHaveLength(4);
    pending[2]({ success: true, chains: newChains });
    pending[3]({ success: true, tokens: newTokens, version: 3001 });
    await expect(newer).resolves.toEqual({ ok: true, error: null });
    pending[0]({ success: true, chains: oldChains });
    pending[1]({ success: true, tokens: oldTokens, version: 3000 });
    await expect(older).resolves.toMatchObject({ ok: false, stale: true });
    expect(walletState.registeredChains).toBe(newChains);
    expect(walletState.registeredTokens).toBe(newTokens);
  });

  // Codex on freedom-browser #1663, B7: a balance refresh says nothing of
  // the registry: the registry's error stays until a registry read succeeds.
  test('a balance refresh leaves the registry error up; only the registry read again clears it', async () => {
    const text = { textContent: '' };
    const box = { classList: { hidden: true, add() { this.hidden = true; }, remove() { this.hidden = false; }, contains(c) { return c === 'hidden' && this.hidden; } } };
    global.document = { getElementById: (id) => (id === 'balance-error' ? box : id === 'balance-error-text' ? text : null), hidden: false };
    const { initBalanceDisplay } = await import('./balance-display.js');
    initBalanceDisplay();
    global.window = {
      networks: { getChains: jest.fn(async () => ({ success: false, error: 'The identity core is too old' })) },
      tokens: { getTokens: jest.fn(async () => ({ success: false, error: 'The identity core is too old' })) },
      wallet: { getBalances: jest.fn(async () => ({ success: false, error: 'offline' })), clearBalanceCache: jest.fn(async () => {}) },
    };
    walletState.fullAddresses = { wallet: '0xabc', swarm: null };
    walletState.accountPending = false;
    await loadChainRegistry();
    expect(box.classList.contains('hidden')).toBe(false);
    // A balance refresh, failed or not, hides nothing of it.
    await refreshBalances(true);
    expect(box.classList.contains('hidden')).toBe(false);
    window.wallet.getBalances = jest.fn(async () => ({ success: true, balances: {} }));
    await refreshBalances();
    expect(box.classList.contains('hidden')).toBe(false);
    expect(text.textContent).toContain('unavailable: The identity core is too old');
    // The registry read again, successfully: gone.
    window.networks.getChains = jest.fn(async () => ({ success: true, chains: {} }));
    window.tokens.getTokens = jest.fn(async () => ({ success: true, tokens: {}, version: 4000 }));
    await loadChainRegistry();
    expect(box.classList.contains('hidden')).toBe(true);
    initBalanceDisplay();
  });
});

// Codex's fourth review of #1599: two cached reads answering reversed, and a
// failure from before an A → B → A switch.
describe('cached reads in order, and failures per generation', () => {
  const A = '0x' + 'a'.repeat(40);
  const B = '0x' + 'b'.repeat(40);
  beforeEach(() => {
    global.document = { hidden: false, getElementById: () => null };
    walletState.fullAddresses = { wallet: A, swarm: null };
    walletState.currentBalances = {};
  });

  test('of two cached reads, the older answering last shows nothing', async () => {
    const replies = [];
    global.window = { wallet: { getBalancesCached: jest.fn(() => new Promise((resolve) => replies.push(resolve))), getBalances: jest.fn() } };
    forgetBalances();
    const older = loadCachedBalances();
    const newer = loadCachedBalances();
    replies[1]({ success: true, balances: { native: { formatted: '5' } } });
    await newer;
    replies[0]({ success: true, balances: { native: { formatted: '1' } } });
    await older;
    expect(walletState.currentBalances).toEqual({ native: { formatted: '5' } });
  });

  test("a read for A failing after A → B → A tells the form nothing", async () => {
    let fail;
    global.window = { wallet: { getBalances: jest.fn(() => new Promise((resolve) => (fail = resolve))) } };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const failed = jest.fn();
    onBalancesFailed(failed);
    const reading = refreshBalances();
    walletState.fullAddresses = { wallet: B, swarm: null };
    forgetBalances();
    walletState.fullAddresses = { wallet: A, swarm: null };
    forgetBalances();
    fail({ success: false, error: 'rpc down' });
    await reading;
    expect(failed).not.toHaveBeenCalled();
  });
});

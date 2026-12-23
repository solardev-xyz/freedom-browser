import { startBalanceRefresh, loadCachedBalances, refreshBalances } from './balance-display.js';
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

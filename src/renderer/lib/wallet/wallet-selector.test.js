/**
 * Tests for the wallet selector's reload on main's "records changed"
 * broadcast (#1065): a Ledger sign that turns an old unchecked Safe owner
 * `matched` must drop the Safe owner warning without a manual reload.
 */

const { createDocument } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
});

test('a wallet:records-changed broadcast reloads the stored wallet list (#1065)', async () => {
  jest.resetModules();
  const listeners = {};
  const SAFE = { index: 2000001, type: 'safe', name: 'Safe 1', address: '0x111' };
  const walletState = { derivedWallets: [], activeWalletIndex: SAFE.index, fullAddresses: {} };
  const refreshSafeStatusCard = jest.fn();
  global.document = createDocument();
  global.window = {
    addEventListener: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
    wallet: {
      getDerivedWallets: jest.fn(async () => ({
        success: true,
        wallets: [SAFE, { index: 1000001, type: 'ledger', addressCheck: 'matched' }],
      })),
      getActiveIndex: jest.fn(async () => ({ success: true, index: SAFE.index })),
    },
  };
  jest.doMock('./wallet-state.js', () => ({ walletState, endSendSession: jest.fn(), activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}` }));
  jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
  jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard }));

  const mod = await import('./wallet-selector.js');
  mod.initWalletSelector(jest.fn(), jest.fn(), jest.fn(), jest.fn());
  expect(window.wallet.getDerivedWallets).not.toHaveBeenCalled();

  listeners['wallet:records-changed']();
  await flushMicrotasks();

  expect(window.wallet.getDerivedWallets).toHaveBeenCalledTimes(1);
  expect(walletState.derivedWallets[1].addressCheck).toBe('matched');
  // The Safe card re-reads its owners from the reloaded list.
  expect(refreshSafeStatusCard).toHaveBeenCalled();
});

test('a wallet switch ends the Send session, so an opening for the account before opens nothing (#1571)', async () => {
  jest.resetModules();
  const endSendSession = jest.fn();
  const walletState = { derivedWallets: [{ index: 1, address: '0x1' }], activeWalletIndex: 0, fullAddresses: {} };
  global.document = createDocument();
  global.window = { addEventListener: jest.fn(), wallet: { setActiveWallet: jest.fn(async () => ({ success: true })) } };
  jest.doMock('./wallet-state.js', () => ({ walletState, endSendSession, activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}` }));
  jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text), truncateAddress: (a) => a }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
  jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
  const mod = await import('./wallet-selector.js');
  await mod.selectWallet(1);
  expect(endSendSession).toHaveBeenCalled();
});

// Codex round 18 on #1571: only a real change of account ends the Send
// session and drops the balances shown; the same account again (a
// reselection, a reload) leaves a lookup on its way be.
describe('the active account, set in one place', () => {
  const A = { index: 0, name: 'Main', address: '0x' + 'a'.repeat(40) };
  const B = { index: 1, name: 'Second', address: '0x' + 'b'.repeat(40) };
  async function load(walletState) {
    jest.resetModules();
    const endSendSession = jest.fn();
    const forgetBalances = jest.fn();
    const refreshBalances = jest.fn();
    global.document = createDocument();
    global.window = {
      addEventListener: jest.fn(),
      wallet: {
        setActiveWallet: jest.fn(async () => ({ success: true })),
        getDerivedWallets: jest.fn(async () => ({ success: true, wallets: [A, B] })),
        getActiveIndex: jest.fn(async () => ({ success: true, index: 0 })),
      },
    };
    jest.doMock('./wallet-state.js', () => ({
      walletState,
      endSendSession,
      activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}`,
    }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances, forgetBalances }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    const mod = await import('./wallet-selector.js');
    return { mod, endSendSession, forgetBalances, refreshBalances };
  }

  test('reselecting the active account ends no Send session and keeps its balances; another account does both', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod, endSendSession, forgetBalances } = await load(walletState);
    await mod.selectWallet(A.index);
    expect(endSendSession).not.toHaveBeenCalled();
    expect(forgetBalances).not.toHaveBeenCalled();
    await mod.selectWallet(B.index);
    expect(endSendSession).toHaveBeenCalledWith({ account: true });
    expect(forgetBalances).toHaveBeenCalledTimes(1);
    expect(walletState.fullAddresses.wallet).toBe(B.address);
  });

  test('a switch main refuses changes nothing', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod, endSendSession, forgetBalances } = await load(walletState);
    window.wallet.setActiveWallet.mockResolvedValueOnce({ success: false, error: 'No such account' });
    await mod.selectWallet(B.index);
    expect(endSendSession).not.toHaveBeenCalled();
    expect(forgetBalances).not.toHaveBeenCalled();
    expect(walletState.activeWalletIndex).toBe(0);
  });

  test("a reload that finds main's account switched (another window) drops the balances and reads them again; one that finds it unchanged does neither", async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod, endSendSession, forgetBalances, refreshBalances } = await load(walletState);
    await mod.loadDerivedWallets();
    expect(endSendSession).not.toHaveBeenCalled();
    expect(refreshBalances).not.toHaveBeenCalled();
    window.wallet.getActiveIndex.mockResolvedValueOnce({ success: true, index: 1 });
    await mod.loadDerivedWallets();
    expect(endSendSession).toHaveBeenCalledWith({ account: true });
    expect(forgetBalances).toHaveBeenCalledTimes(1);
    expect(refreshBalances).toHaveBeenCalledTimes(1);
  });

  test("the first account shown at start-up drops nothing and reads nothing: the cached balances come next", async () => {
    const walletState = { derivedWallets: [], activeWalletIndex: 0, fullAddresses: { wallet: '' } };
    const { mod, forgetBalances, refreshBalances } = await load(walletState);
    await mod.loadDerivedWallets();
    expect(walletState.fullAddresses.wallet).toBe(A.address);
    expect(forgetBalances).not.toHaveBeenCalled();
    expect(refreshBalances).not.toHaveBeenCalled();
  });
});

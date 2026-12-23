/**
 * Deleting an account from Wallet Settings (Codex rounds 3 and 4 on #1563):
 * nothing is confirmed in the chrome. Main asks in the approvals panel,
 * which says what adds the account back and what of it is still held.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;
const originalConfirm = global.confirm;
const originalAlert = global.alert;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  global.confirm = originalConfirm;
  global.alert = originalAlert;
  jest.restoreAllMocks();
});

async function loadSettings(wallet, { deleteWallet = jest.fn(async () => ({ success: true })), safeState = jest.fn(async () => ({ state: null })) } = {}) {
  jest.resetModules();
  const elements = {
    'sidebar-wallet-settings': createElement('div', { classes: ['hidden'] }),
    'wallet-settings-back': createElement('button'),
    'wallet-settings-name': createElement('div'),
    'wallet-settings-address': createElement('code'),
    'wallet-settings-delete': createElement('button'),
    'wallet-settings-btn': createElement('button'),
    'wallet-settings-phone-check': createElement('div', { classes: ['hidden'] }),
    'wallet-settings-phone-check-text': createElement('p'),
    'wallet-settings-phone-check-btn': createElement('button'),
    'wallet-settings-phone-check-error': createElement('div', { classes: ['hidden'] }),
  };
  global.window = { wallet: { deleteWallet, safeState }, remoteSigner: { checkAccount: jest.fn() } };
  global.document = createDocument({ elementsById: elements });
  global.confirm = jest.fn(() => true);
  global.alert = jest.fn();
  const walletState = {
    identityView: createElement('div'),
    derivedWallets: [{ index: 0, name: 'Main Wallet', address: '0x01' }, wallet],
    activeWalletIndex: wallet.index,
  };
  const selectWallet = jest.fn(async () => {});
  const takeSidebar = jest.fn(() => { walletState.identityView.classList.add('hidden'); return true; });
  walletState.fullAddresses = { wallet: wallet.address };
  jest.doMock('./wallet-state.js', () => ({
    walletState,
    registerScreenHider: jest.fn(),
    onAccountChange: jest.fn(),
    takeSidebar,
    currentSidebarTurn: () => 0,
    activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}`,
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: jest.fn(() => false) }));
  jest.doMock('./wallet-selector.js', () => ({
    selectWallet,
    loadDerivedWallets: jest.fn(async () => {}),
    selectionMark: () => 0,
    removeRecord: (index) => {
      walletState.derivedWallets = walletState.derivedWallets.filter((w) => w.index !== index);
    },
  }));
  const mod = await import('./wallet-settings.js');
  mod.initWalletSettings(jest.fn());
  elements['wallet-settings-btn'].dispatch('click');
  // Wallet Settings takes the sidebar through the one handoff, which ends
  // Send's session (#1571).
  expect(takeSidebar).toHaveBeenCalled();
  const press = async () => {
    elements['wallet-settings-delete'].dispatch('click');
    await flushMicrotasks();
  };
  return { mod, press, deleteWallet, walletState, selectWallet, elements };
}

test('an ordinary account is asked in the panel, not here, then deleted', async () => {
  const { press, deleteWallet, walletState, mod } = await loadSettings({ index: 1, name: 'Spare', address: '0x02', type: 'mnemonic' });
  await press();
  expect(global.confirm).not.toHaveBeenCalled();
  expect(mod.deleteConfirmText).toBeUndefined();
  expect(deleteWallet).toHaveBeenCalledWith(1);
  expect(walletState.derivedWallets.map((w) => w.index)).toEqual([0]);
});

test("a Safe is asked in the panel, not here; rejected there, it stays and nothing is said", async () => {
  const deleteWallet = jest.fn(async () => ({ success: false, error: 'User rejected the request', code: 'USER_REJECTED' }));
  const { press, walletState } = await loadSettings({ index: 1000, name: 'Team Safe', address: '0x03', type: 'safe' }, { deleteWallet });
  await press();
  expect(global.confirm).not.toHaveBeenCalled();
  expect(deleteWallet).toHaveBeenCalledWith(1000);
  expect(global.alert).not.toHaveBeenCalled();
  expect(walletState.derivedWallets.map((w) => w.index)).toEqual([0, 1000]);
});

test("main's refusal of a Safe's removal is said as main gave it", async () => {
  const error = "This account's activation hasn't gone through yet. Speed it up or wait for it first.";
  const deleteWallet = jest.fn(async () => ({ success: false, error, code: 'SAFE_PENDING_WORK' }));
  const { press, walletState } = await loadSettings({ index: 1000, name: 'Team Safe', address: '0x03', type: 'safe' }, { deleteWallet });
  await press();
  expect(global.alert).toHaveBeenCalledWith(error);
  expect(walletState.derivedWallets.map((w) => w.index)).toEqual([0, 1000]);
});

// Codex's second review of #1599: a deletion answered after another account
// was selected leaves that account, and the tab, as the user left them.
// #1599: the window chooses no account after a deletion; main moves a
// deleted active account to the default itself, and the window reads it.
test.each([
  ['still the account deleted', false, 0],
  ['another account selected meanwhile', true, 0],
])('a deletion answered with %s: no account chosen here, main read again', async (_label, movedOn, selections) => {
  let answer;
  const deleteWallet = jest.fn(() => new Promise((resolve) => (answer = resolve)));
  const { press, walletState, selectWallet } = await loadSettings({ index: 1, name: 'Spare', address: '0x02', type: 'mnemonic' }, { deleteWallet });
  walletState.derivedWallets.push({ index: 2, name: 'Other', address: '0x04', type: 'mnemonic' });
  await press();
  if (movedOn) {
    walletState.activeWalletIndex = 2;
    walletState.fullAddresses.wallet = '0x04';
  }
  answer({ success: true });
  await flushMicrotasks();
  expect(selectWallet).toHaveBeenCalledTimes(selections);
  const { loadDerivedWallets } = await import('./wallet-selector.js');
  expect(loadDerivedWallets).toHaveBeenCalled();
  // Deleted from the list either way.
  expect(walletState.derivedWallets.map((w) => w.index)).toEqual([0, 2]);
  expect(walletState.activeWalletIndex).toBe(movedOn ? 2 : 1);
});

// Codex's third review of #1599, 5: a deletion's answer, with the real
// selector: never over a selection asked for since (answered or not), nor
// another window's choice in main; its list write orders with reloads; and
// its screen and tab completion stay with its own visit.
describe('a deletion answered late, with the real selector', () => {
  const A = { index: 1, name: 'Spare', address: '0x' + 'a1'.repeat(20), type: 'mnemonic' };
  const B = { index: 2, name: 'Other', address: '0x' + 'b2'.repeat(20), type: 'mnemonic' };
  const MAIN = { index: 0, name: 'Main Wallet', address: '0x' + '01'.repeat(20), type: 'mnemonic' };

  async function withSelector() {
    jest.resetModules();
    jest.dontMock('./wallet-selector.js');
    const elements = {
      'sidebar-wallet-settings': createElement('div', { classes: ['hidden'] }),
      'wallet-settings-back': createElement('button'),
      'wallet-settings-name': createElement('div'),
      'wallet-settings-address': createElement('code'),
      'wallet-settings-delete': createElement('button'),
      'wallet-settings-btn': createElement('button'),
      'wallet-settings-phone-check': createElement('div', { classes: ['hidden'] }),
      'wallet-settings-phone-check-text': createElement('p'),
      'wallet-settings-phone-check-btn': createElement('button'),
      'wallet-settings-phone-check-error': createElement('div', { classes: ['hidden'] }),
    };
    let deleted;
    const main = { active: A.index, list: [MAIN, A, B] };
    global.window = {
      addEventListener: jest.fn(),
      wallet: {
        deleteWallet: jest.fn(() => new Promise((resolve) => (deleted = resolve))),
        safeState: jest.fn(async () => ({ state: null })),
        setActiveWallet: jest.fn(async (index) => {
          main.active = index;
          return { success: true };
        }),
        getActiveIndex: jest.fn(async () => ({ success: true, index: main.active })),
        getDerivedWallets: jest.fn(async () => ({ success: true, wallets: main.list })),
      },
      remoteSigner: { checkAccount: jest.fn() },
    };
    global.document = createDocument({ elementsById: elements });
    global.alert = jest.fn();
    const walletState = {
      identityView: createElement('div'),
      derivedWallets: [MAIN, A, B],
      activeWalletIndex: A.index,
      fullAddresses: { wallet: A.address },
    };
    const sidebar = { turn: 0 };
    jest.doMock('./wallet-state.js', () => ({
      walletState,
      registerScreenHider: jest.fn(),
      onAccountChange: jest.fn(),
      noteAccountChange: jest.fn(),
      takeSidebar: jest.fn(() => { sidebar.turn += 1; walletState.identityView.classList.add('hidden'); return true; }),
      currentSidebarTurn: () => sidebar.turn,
      accountKeyOf: (index, address) => `${index}:${address || ''}`,
      activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}`,
    }));
    jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: jest.fn(() => false) }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text), truncateAddress: (a) => a }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    const selector = await import('./wallet-selector.js');
    const mod = await import('./wallet-settings.js');
    const switchTab = jest.fn();
    mod.initWalletSettings(switchTab);
    elements['wallet-settings-btn'].dispatch('click');
    const press = async () => {
      elements['wallet-settings-delete'].dispatch('click');
      await flushMicrotasks();
    };
    const answer = async () => {
      main.list = main.list.filter((w) => w.index !== A.index);
      // Main moves a deleted active account to the default itself
      // (identity-manager.test.js, 'resets active wallet').
      if (main.active === A.index) main.active = 0;
      deleted({ success: true });
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    return { mod, selector, elements, walletState, main, sidebar, switchTab, press, answer };
  }
  afterEach(() => {
    for (const spec of ['./wallet-state.js', './signature-flight.js', './wallet-utils.js', './balance-display.js', './safe-status.js']) jest.dontMock(spec);
  });

  test('B asked for while the deletion waits, its reply still pending: the deletion forces nothing, and B stands', async () => {
    const ctx = await withSelector();
    await ctx.press();
    let toB;
    window.wallet.setActiveWallet.mockImplementationOnce(() => new Promise((resolve) => (toB = resolve)));
    const selecting = ctx.selector.selectWallet(B.index);
    await ctx.answer();
    toB({ success: true });
    ctx.main.active = B.index;
    await selecting;
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(window.wallet.setActiveWallet.mock.calls).toEqual([[B.index]]);
    expect(ctx.walletState.activeWalletIndex).toBe(B.index);
    expect(ctx.walletState.derivedWallets.map((w) => w.index)).toEqual([0, 2]);
  });

  test("another window's choice in main (B) survives: read back, not forced to the default", async () => {
    const ctx = await withSelector();
    await ctx.press();
    ctx.main.active = B.index;
    await ctx.answer();
    expect(window.wallet.setActiveWallet).not.toHaveBeenCalled();
    expect(ctx.walletState.activeWalletIndex).toBe(B.index);
    expect(ctx.walletState.fullAddresses.wallet).toBe(B.address);
  });

  test('a reload read before the deletion answered never brings the account back', async () => {
    const ctx = await withSelector();
    await ctx.press();
    let olderList;
    window.wallet.getDerivedWallets.mockImplementationOnce(() => new Promise((resolve) => (olderList = resolve)));
    const reload = ctx.selector.loadDerivedWallets();
    await ctx.answer();
    olderList({ success: true, wallets: [MAIN, A, B] });
    await reload;
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.walletState.derivedWallets.map((w) => w.index)).not.toContain(A.index);
  });

  test("the deleted account still active, a tab picked meanwhile: main's default read back, and the tab and screen left as they are", async () => {
    const ctx = await withSelector();
    await ctx.press();
    ctx.sidebar.turn += 1; // a tab picked, the account unchanged
    await ctx.answer();
    expect(window.wallet.setActiveWallet).not.toHaveBeenCalled();
    expect(ctx.walletState.activeWalletIndex).toBe(0);
    expect(ctx.switchTab).not.toHaveBeenCalled();
  });

  test("the deleted account still active and nothing else done: Settings closed, the Wallet tab shown, and main's default read back", async () => {
    const ctx = await withSelector();
    await ctx.press();
    await ctx.answer();
    expect(window.wallet.setActiveWallet).not.toHaveBeenCalled();
    expect(ctx.switchTab).toHaveBeenCalledWith('wallet');
    expect(ctx.elements['sidebar-wallet-settings'].classList.contains('hidden')).toBe(true);
    expect(ctx.walletState.activeWalletIndex).toBe(0);
    expect(ctx.walletState.fullAddresses.wallet).toBe(MAIN.address);
  });

  // Codex's fourth review of #1599, §5: main's active account unknown (its
  // read failing) is no reason to choose the default over another window's.
  test.each([
    ['rejects', () => Promise.reject(new Error('ipc gone'))],
    ['answers a failure', async () => ({ success: false, error: 'busy' })],
    ['answers no index', async () => ({ success: true })],
  ])("main's active-account read that %s: nothing chosen here, and another window's B is read once main answers", async (_label, failing) => {
    const ctx = await withSelector();
    await ctx.press();
    ctx.main.active = B.index; // another window's choice
    window.wallet.getActiveIndex.mockImplementationOnce(failing);
    await ctx.answer();
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(window.wallet.setActiveWallet).not.toHaveBeenCalled();
    expect(ctx.walletState.activeWalletIndex).toBe(B.index);
  });

  test("a reload whose list was read before the removal, answering between the removal and main's next answer, never brings the account back", async () => {
    const ctx = await withSelector();
    await ctx.press();
    let olderList;
    let heldIndex;
    window.wallet.getDerivedWallets.mockImplementationOnce(() => new Promise((resolve) => (olderList = resolve)));
    window.wallet.getActiveIndex.mockImplementationOnce(() => new Promise((resolve) => (heldIndex = resolve)));
    const reload = ctx.selector.loadDerivedWallets();
    await ctx.answer();
    olderList({ success: true, wallets: [MAIN, A, B] });
    heldIndex({ success: true, index: A.index });
    await reload;
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ctx.walletState.derivedWallets.map((w) => w.index)).not.toContain(A.index);
    expect(ctx.walletState.activeWalletIndex).toBe(0);
  });

  test('the Safe check answered after the screen was left: nothing asked or said', async () => {
    const ctx = await withSelector();
    ctx.walletState.derivedWallets = [MAIN, { ...A, type: 'safe' }, B];
    let state;
    window.wallet.safeState.mockImplementationOnce(() => new Promise((resolve) => (state = resolve)));
    await ctx.press();
    ctx.mod.closeWalletSettings();
    state({ state: { safeTxHash: '0x1' } });
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(window.wallet.deleteWallet).not.toHaveBeenCalled();
    expect(global.alert).not.toHaveBeenCalled();
  });
});

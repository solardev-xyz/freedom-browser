/**
 * Tests for the wallet selector's reload on main's "records changed"
 * broadcast (#1065): a Ledger sign that turns an old unchecked Safe owner
 * `matched` must drop the Safe owner warning without a manual reload.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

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
  const endSendSession = jest.fn();
  jest.doMock('./wallet-state.js', () => ({ walletState, endSendSession, noteAccountChange: () => endSendSession({ account: true }), accountKeyOf: (index, address) => `${index}:${address || ''}`, activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}` }));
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
  // Account 0 shown, then a switch to 1 (the first account installed ends
  // nothing: no screen was opened for one before it, #1599).
  const walletState = { derivedWallets: [{ index: 0, address: '0x0' }, { index: 1, address: '0x1' }], activeWalletIndex: 0, fullAddresses: { wallet: '0x0' } };
  global.document = createDocument();
  global.window = { addEventListener: jest.fn(), wallet: { setActiveWallet: jest.fn(async () => ({ success: true })) } };
  jest.doMock('./wallet-state.js', () => ({ walletState, endSendSession, noteAccountChange: () => endSendSession({ account: true }), accountKeyOf: (index, address) => `${index}:${address || ''}`, activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}` }));
  jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text), truncateAddress: (a) => a }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
  jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
  const mod = await import('./wallet-selector.js');
  await mod.selectWallet(1);
  expect(endSendSession).toHaveBeenCalled();
});

test('the first account installed ends no Send session and moves no sidebar turn (#1599)', async () => {
  jest.resetModules();
  const noteAccountChange = jest.fn();
  const walletState = { derivedWallets: [{ index: 1, address: '0x1' }], activeWalletIndex: 0, fullAddresses: {} };
  global.document = createDocument();
  global.window = { addEventListener: jest.fn(), wallet: { setActiveWallet: jest.fn(async () => ({ success: true })) } };
  jest.doMock('./wallet-state.js', () => ({ walletState, noteAccountChange, accountKeyOf: (index, address) => `${index}:${address || ''}`, activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}` }));
  jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text), truncateAddress: (a) => a }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
  jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
  const mod = await import('./wallet-selector.js');
  await mod.selectWallet(1);
  expect(walletState.fullAddresses.wallet).toBe('0x1');
  expect(noteAccountChange).not.toHaveBeenCalled();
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
      noteAccountChange: () => endSendSession({ account: true }),
      accountKeyOf: (index, address) => `${index}:${address || ''}`,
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

  // Codex round 19 on #1599, finding 2: writes in order, complete accounts.
  const C = { index: 2, name: 'Third', address: '0x' + 'c'.repeat(40) };
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => (resolve = res));
    return { promise, resolve };
  };

  test('two selections go to main one at a time, in the order asked: the later one lands last', async () => {
    const walletState = { derivedWallets: [A, B, C], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const toB = deferred();
    const toC = deferred();
    window.wallet.setActiveWallet = jest.fn().mockImplementationOnce(() => toB.promise).mockImplementationOnce(() => toC.promise);
    const first = mod.selectWallet(B.index);
    const second = mod.selectWallet(C.index);
    await Promise.resolve();
    expect(window.wallet.setActiveWallet.mock.calls).toEqual([[B.index]]);
    toB.resolve({ success: true });
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(window.wallet.setActiveWallet.mock.calls).toEqual([[B.index], [C.index]]);
    toC.resolve({ success: true });
    await second;
    expect(walletState.activeWalletIndex).toBe(C.index);
    expect(walletState.fullAddresses.wallet).toBe(C.address);
  });

  test('a later selection main refuses leaves the earlier successful one standing', async () => {
    const walletState = { derivedWallets: [A, B, C], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    window.wallet.setActiveWallet = jest.fn().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'No such account' });
    await Promise.all([mod.selectWallet(B.index), mod.selectWallet(C.index)]);
    expect(walletState.activeWalletIndex).toBe(B.index);
    expect(walletState.fullAddresses.wallet).toBe(B.address);
  });

  test("main's active index missing from the list (or the list unread): no half account, no Send session ended, no balances read", async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod, endSendSession, forgetBalances, refreshBalances } = await load(walletState);
    window.wallet.getDerivedWallets = jest.fn(async () => ({ success: false, error: 'core busy' }));
    window.wallet.getActiveIndex = jest.fn(async () => ({ success: true, index: 9 }));
    await mod.loadDerivedWallets();
    // Read again rather than show half of it, then left as it was.
    expect(window.wallet.getActiveIndex.mock.calls.length).toBeGreaterThan(1);
    expect(walletState.activeWalletIndex).toBe(0);
    expect(walletState.fullAddresses.wallet).toBe(A.address);
    expect(endSendSession).not.toHaveBeenCalled();
    expect(forgetBalances).not.toHaveBeenCalled();
    expect(refreshBalances).not.toHaveBeenCalled();
  });

  test('of two overlapping reloads, only the later one applies', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const older = deferred();
    window.wallet.getActiveIndex = jest.fn().mockImplementationOnce(() => older.promise).mockResolvedValue({ success: true, index: B.index });
    const first = mod.loadDerivedWallets();
    await mod.loadDerivedWallets();
    expect(walletState.activeWalletIndex).toBe(B.index);
    older.resolve({ success: true, index: A.index });
    await first;
    expect(walletState.activeWalletIndex).toBe(B.index);
  });

  // Codex's sixth review of #1599, §5: the account shown removed is said at
  // once, for a screen showing its address; another account's removal isn't.
  test('removing the active record says so to the window; removing another says nothing', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 1, fullAddresses: { wallet: B.address } };
    const { mod } = await load(walletState);
    global.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
    window.dispatchEvent = jest.fn();
    try {
      mod.removeRecord(A.index);
      expect(window.dispatchEvent).not.toHaveBeenCalled();
      mod.removeRecord(B.index);
      expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'wallet:active-record-removed', detail: { index: 1 } }));
    } finally {
      delete global.CustomEvent;
    }
  });

  // Codex's sixth review of #1599, §5: an older reload whose read rejects
  // after a newer one answered stops there: no retry, nothing applied.
  test('an older reload rejecting after a newer one applied: it reads nothing again, and the newer answer stays', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const older = deferred();
    window.wallet.getActiveIndex = jest
      .fn()
      .mockImplementationOnce(() => older.promise.then(() => { throw new Error('core busy'); }))
      .mockResolvedValueOnce({ success: true, index: B.index })
      .mockResolvedValue({ success: true, index: A.index });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const first = mod.loadDerivedWallets();
    await mod.loadDerivedWallets();
    expect(walletState.activeWalletIndex).toBe(B.index);
    const reads = window.wallet.getActiveIndex.mock.calls.length;
    older.resolve();
    await first;
    expect(window.wallet.getActiveIndex.mock.calls.length).toBe(reads);
    expect(walletState.activeWalletIndex).toBe(B.index);
  });

  // Finding 4: an added account selects itself only while still wanted.
  test('an added account is kept but selects nothing once its add screen is left, or another selection was asked for since the add began', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const left = { index: 5, name: 'Left', address: '0x' + '5'.repeat(40) };
    await expect(mod.activateAddedWallet(left, { since: mod.selectionMark(), stillWanted: () => false })).resolves.toBe(false);
    expect(walletState.derivedWallets).toContainEqual(left);
    const overtaken = { index: 6, name: 'Overtaken', address: '0x' + '6'.repeat(40) };
    const since = mod.selectionMark();
    await mod.selectWallet(B.index);
    await expect(mod.activateAddedWallet(overtaken, { since, stillWanted: () => true })).resolves.toBe(false);
    expect(walletState.derivedWallets).toContainEqual(overtaken);
    expect(window.wallet.setActiveWallet.mock.calls).toEqual([[B.index]]);
    expect(walletState.activeWalletIndex).toBe(B.index);
  });

  // Codex's second review of #1599, F: a reload whose list was read before
  // an account was added never takes that account out of the list it is
  // published from.
  const ADDED = { index: 7, name: 'Added', address: '0x' + '7'.repeat(40) };
  const flushAll = () => new Promise((resolve) => setImmediate(resolve));

  test('an older list landing between the insertion and the activation: the record stays, and the account is published with it', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const older = deferred();
    // Read before the add; main's list read after it has the account.
    window.wallet.getDerivedWallets = jest
      .fn()
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValue({ success: true, wallets: [A, B, ADDED] });
    const reload = mod.loadDerivedWallets();
    const activation = deferred();
    window.wallet.setActiveWallet = jest.fn(() => activation.promise);
    const adding = mod.activateAddedWallet(ADDED, { since: mod.selectionMark(), stillWanted: () => true });
    await flushAll();
    older.resolve({ success: true, wallets: [A, B] });
    await reload;
    expect(walletState.derivedWallets).toContainEqual(ADDED);
    activation.resolve({ success: true });
    await expect(adding).resolves.toBe(true);
    expect(walletState.activeWalletIndex).toBe(ADDED.index);
    expect(walletState.fullAddresses.wallet).toBe(ADDED.address);
    expect(walletState.derivedWallets).toContainEqual(ADDED);
  });

  test('an older list landing after an activation was skipped: the added record stays', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const older = deferred();
    window.wallet.getDerivedWallets = jest
      .fn()
      .mockImplementationOnce(() => older.promise)
      .mockResolvedValue({ success: true, wallets: [A, B, ADDED] });
    const reload = mod.loadDerivedWallets();
    await expect(mod.activateAddedWallet(ADDED, { since: mod.selectionMark(), stillWanted: () => false })).resolves.toBe(false);
    older.resolve({ success: true, wallets: [A, B] });
    await reload;
    expect(walletState.derivedWallets).toContainEqual(ADDED);
    expect(walletState.activeWalletIndex).toBe(A.index);
  });

  test("a reload whose active record has no address installs neither the list nor the account", async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    const blank = { index: 9, name: 'No address' };
    window.wallet.getDerivedWallets = jest.fn(async () => ({ success: true, wallets: [A, B, blank] }));
    window.wallet.getActiveIndex = jest.fn(async () => ({ success: true, index: 9 }));
    await mod.loadDerivedWallets();
    expect(walletState.derivedWallets).toEqual([A, B]);
    expect(walletState.activeWalletIndex).toBe(0);
  });

  test('an added record with no address is neither listed nor activated: main is not asked', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod } = await load(walletState);
    await expect(mod.activateAddedWallet({ index: 8, name: 'No address' }, { since: mod.selectionMark() })).resolves.toBe(false);
    expect(window.wallet.setActiveWallet).not.toHaveBeenCalled();
    expect(walletState.activeWalletIndex).toBe(A.index);
    expect(walletState.fullAddresses.wallet).toBe(A.address);
  });

  test('an added account still wanted is selected, and its balances are read at once', async () => {
    const walletState = { derivedWallets: [A, B], activeWalletIndex: 0, fullAddresses: { wallet: A.address } };
    const { mod, refreshBalances, forgetBalances } = await load(walletState);
    const added = { index: 7, name: 'Added', address: '0x' + '7'.repeat(40) };
    await expect(mod.activateAddedWallet(added, { since: mod.selectionMark(), stillWanted: () => true })).resolves.toBe(true);
    expect(walletState.activeWalletIndex).toBe(7);
    expect(forgetBalances).toHaveBeenCalledTimes(1);
    expect(refreshBalances).toHaveBeenCalledTimes(1);
  });
});

// A row's Copy button (#1599): a new press clears the confirmation before
// it, and only the latest press's answer confirms.
describe("a row's Copy button", () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  async function loadCopy() {
    jest.resetModules();
    global.document = createDocument();
    const answers = [];
    global.window = { addEventListener: jest.fn(), electronAPI: { copyText: jest.fn(() => new Promise((resolve) => answers.push(resolve))) }, wallet: {} };
    jest.doMock('./wallet-state.js', () => ({
      walletState: { derivedWallets: [], activeWalletIndex: 0, fullAddresses: {} },
      noteAccountChange: jest.fn(),
      accountKeyOf: (index, address) => `${index}:${address || ''}`,
      activeAccountKey: () => '0:',
    }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text), truncateAddress: (a) => a }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    const mod = await import('./wallet-selector.js');
    const button = createElement('button');
    return { copy: (address) => mod.__test__.handleCopyWalletAddress(address, button), button, answers };
  }
  const flushAll = () => new Promise((resolve) => setImmediate(resolve));

  test('an older press succeeding after a newer one failed confirms nothing', async () => {
    const { copy, button, answers } = await loadCopy();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const first = copy('0xabc');
    const second = copy('0xabc');
    answers[1]({ success: false, error: 'Clipboard busy' });
    await second;
    answers[0]({ success: true });
    await first;
    await flushAll();
    expect(button.classList.contains('copied')).toBe(false);
  });

  test('a new press clears the confirmation of the one before at once, and its own shows for 1.5 s', async () => {
    const { copy, button, answers } = await loadCopy();
    const first = copy('0xabc');
    answers[0]({ success: true });
    await first;
    expect(button.classList.contains('copied')).toBe(true);
    const second = copy('0xabc');
    expect(button.classList.contains('copied')).toBe(false);
    answers[1]({ success: true });
    await second;
    expect(button.classList.contains('copied')).toBe(true);
    jest.advanceTimersByTime(1500);
    expect(button.classList.contains('copied')).toBe(false);
  });
});

// Codex's sixth and seventh reviews of #1599, §7: the active account removed,
// the home never shows it as the account while main's is read back: it says
// the accounts are being read, then, every read failing, offers a retry,
// and shows main's account once a read agrees.
describe('the home after the account shown was removed', () => {
  const A = { index: 0, name: 'Main', address: '0x' + 'a'.repeat(40) };
  const B = { index: 4, name: 'Removed', address: '0x' + 'b'.repeat(40) };
  async function load() {
    jest.resetModules();
    const ids = ['wallet-selector-btn', 'wallet-selector-name', 'wallet-selector-address', 'wallet-headline-name', 'wallet-accounts-retry'];
    const elements = Object.fromEntries(ids.map((id) => [id, createElement(id === 'wallet-selector-btn' || id === 'wallet-accounts-retry' ? 'button' : 'span')]));
    elements['wallet-accounts-retry'].classList.add('hidden');
    global.document = createDocument({ elementsById: elements });
    global.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
    const walletState = { derivedWallets: [A, B], activeWalletIndex: B.index, fullAddresses: { wallet: B.address }, accountPending: false };
    const refreshBalances = jest.fn();
    const forgetBalances = jest.fn();
    global.window = {
      addEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
      wallet: {
        getDerivedWallets: jest.fn(async () => { throw new Error('core busy'); }),
        getActiveIndex: jest.fn(async () => ({ success: true, index: A.index })),
      },
    };
    jest.doMock('./wallet-state.js', () => ({
      walletState,
      noteAccountChange: jest.fn(),
      accountKeyOf: (index, address) => `${index}:${address || ''}`,
      activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}`,
    }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances, forgetBalances }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    const mod = await import('./wallet-selector.js');
    mod.initWalletSelector(jest.fn(), jest.fn(), jest.fn(), jest.fn());
    mod.updateWalletSelectorDisplay(B);
    return { mod, elements, walletState, refreshBalances, forgetBalances };
  }
  afterEach(() => {
    delete global.CustomEvent;
    jest.dontMock('./wallet-state.js');
    jest.restoreAllMocks();
  });

  test('every read failing: the home says so with a retry, and the retry that agrees shows main\'s account', async () => {
    const ctx = await load();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.mod.removeRecord(B.index);
    expect(ctx.elements['wallet-selector-name'].textContent).toBe('Reading your accounts…');
    expect(ctx.elements['wallet-selector-address'].textContent).toBe('');
    expect(ctx.forgetBalances).toHaveBeenCalled();
    expect(ctx.walletState.accountPending).toBe(true);
    await ctx.mod.loadDerivedWallets();
    expect(window.wallet.getDerivedWallets).toHaveBeenCalledTimes(3);
    expect(ctx.elements['wallet-selector-name'].textContent).toBe("Couldn't read your accounts");
    expect(ctx.elements['wallet-selector-address'].textContent).toMatch(/removed/);
    expect(ctx.elements['wallet-accounts-retry'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['wallet-selector-name'].textContent).not.toBe(B.name);
    // Main answers now.
    window.wallet.getDerivedWallets = jest.fn(async () => ({ success: true, wallets: [A] }));
    ctx.elements['wallet-accounts-retry'].dispatch('click');
    expect(ctx.elements['wallet-selector-name'].textContent).toBe('Reading your accounts…');
    await flushMicrotasks();
    expect(ctx.elements['wallet-selector-name'].textContent).toBe(A.name);
    expect(ctx.elements['wallet-selector-address'].textContent).toBe(A.address);
    expect(ctx.elements['wallet-accounts-retry'].classList.contains('hidden')).toBe(true);
    expect(ctx.walletState.accountPending).toBe(false);
    expect(ctx.walletState.activeWalletIndex).toBe(A.index);
  });

  test('the removal takes a Safe card for it down: the status card is refreshed at once', async () => {
    const ctx = await load();
    const { refreshSafeStatusCard } = await import('./safe-status.js');
    refreshSafeStatusCard.mockClear();
    ctx.mod.removeRecord(B.index);
    expect(refreshSafeStatusCard).toHaveBeenCalledTimes(1);
    expect(ctx.elements['wallet-headline-name'].textContent).toBe('');
  });

  test("another account's removal changes nothing on the home", async () => {
    const ctx = await load();
    ctx.mod.removeRecord(A.index);
    expect(ctx.elements['wallet-selector-name'].textContent).toBe(B.name);
    expect(ctx.walletState.accountPending).toBe(false);
  });
});

describe('the account menu closes like the chrome menus (#1624)', () => {
  async function openMenu({ modalOpen = false } = {}) {
    jest.resetModules();
    const { createElement } = require('../../../../test/helpers/fake-dom.js');
    const windowListeners = {};
    const selector = createElement('div', { id: 'wallet-selector' });
    const button = createElement('button', { id: 'wallet-selector-btn' });
    button.focus = jest.fn();
    const dropdown = createElement('div', { id: 'wallet-selector-dropdown' });
    // Laid out (on screen) unless a test takes its box away.
    dropdown.getClientRects = () => [{}];
    dropdown.classList.add('hidden');
    selector.appendChild(button);
    selector.appendChild(dropdown);
    // The panel the menu lives in: <aside id="sidebar"> > #sidebar-identity.
    const sidebar = createElement('aside', { classes: ['sidebar'] });
    sidebar.id = 'sidebar';
    const identity = createElement('div');
    identity.id = 'sidebar-identity';
    sidebar.appendChild(identity);
    identity.appendChild(selector);
    const list = createElement('div', { id: 'wallet-selector-list' });
    global.document = createDocument({
      elementsById: {
        'wallet-selector': selector,
        'wallet-selector-btn': button,
        'wallet-selector-dropdown': dropdown,
        'wallet-selector-list': list,
      },
    });
    global.document.querySelector = jest.fn((query) =>
      query === 'dialog[open]' && modalOpen ? {} : null
    );
    global.window = {
      addEventListener: jest.fn((event, handler) => {
        windowListeners[event] = handler;
      }),
    };
    // What this branch's module also imports from them.
    jest.doMock('./wallet-state.js', () => ({
      walletState: { derivedWallets: [], activeWalletIndex: 0, fullAddresses: {} },
      noteAccountChange: jest.fn(),
      accountKeyOf: (index, address) => `${index}:${address || ''}`,
      activeAccountKey: () => '0:',
    }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn(), forgetBalances: jest.fn() }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));

    const mod = await import('./wallet-selector.js');
    mod.initWalletSelector(jest.fn(), jest.fn(), jest.fn(), jest.fn());
    button.dispatch('click');
    expect(dropdown.classList.contains('hidden')).toBe(false);
    const escape = () => {
      const event = { key: 'Escape', defaultPrevented: false };
      event.preventDefault = () => (event.defaultPrevented = true);
      document.handlers.keydown(event);
      return event;
    };
    return { dropdown, selector, button, escape, windowListeners, sidebar, identity };
  }

  test('Escape closes it, is consumed and hands the keyboard back to its button', async () => {
    const { dropdown, selector, button, escape } = await openMenu();
    expect(escape().defaultPrevented).toBe(true);
    expect(dropdown.classList.contains('hidden')).toBe(true);
    expect(selector.classList.contains('open')).toBe(false);
    expect(button.focus).toHaveBeenCalled();

    // Closed, the next Escape is not this menu's to consume.
    expect(escape().defaultPrevented).toBe(false);
  });

  test("Escape under a modal dialog is the dialog's, not the menu's", async () => {
    const { dropdown, escape } = await openMenu({ modalOpen: true });
    expect(escape().defaultPrevented).toBe(false);
    expect(dropdown.classList.contains('hidden')).toBe(false);
  });

  test.each([
    [
      'the sidebar is collapsed (view.toggleSidebar)',
      ({ sidebar }) => sidebar.classList.add('collapsed'),
    ],
    [
      'full screen conceals the sidebar',
      ({ sidebar }) => sidebar.classList.add('fullscreen-concealed'),
    ],
    ['a screen has taken the panel', ({ identity }) => identity.classList.add('hidden')],
    [
      // body.agent-first-mode sets the sidebar display:none (agent.css); no
      // class on the menu's ancestors changes, only its layout box goes away.
      'Agent-first mode hides the sidebar (no layout box)',
      ({ dropdown }) => (dropdown.getClientRects = () => []),
    ],
  ])('Escape is not consumed by a menu out of view: %s', async (_label, hide) => {
    const menu = await openMenu();
    hide(menu);
    const event = menu.escape();
    // navigation.js still gets the press (stops a loading page)...
    expect(event.defaultPrevented).toBe(false);
    // ...no focus goes to a hidden button, and the stale menu is closed.
    expect(menu.button.focus).not.toHaveBeenCalled();
    expect(menu.dropdown.classList.contains('hidden')).toBe(true);
    expect(menu.selector.classList.contains('open')).toBe(false);
  });

  test('closing the sidebar closes the menu with it', async () => {
    const { dropdown, selector } = await openMenu();
    document.handlers['sidebar-closed']();
    expect(dropdown.classList.contains('hidden')).toBe(true);
    expect(selector.classList.contains('open')).toBe(false);
  });

  test('a click into the page (the window blurs) closes it', async () => {
    const { dropdown, windowListeners } = await openMenu();
    windowListeners.blur();
    expect(dropdown.classList.contains('hidden')).toBe(true);
  });
});

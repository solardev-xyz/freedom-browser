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
    activeAccountKey: () => `${walletState.activeWalletIndex}:${walletState.fullAddresses.wallet || ''}`,
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: jest.fn(() => false) }));
  jest.doMock('./wallet-selector.js', () => ({ selectWallet, loadDerivedWallets: jest.fn(async () => {}) }));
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
test.each([
  ['still the account deleted', false, 1],
  ['another account selected meanwhile', true, 0],
])('a deletion answered with %s', async (_label, movedOn, selections) => {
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
  // Deleted from the list either way.
  expect(walletState.derivedWallets.map((w) => w.index)).toEqual([0, 2]);
  expect(walletState.activeWalletIndex).toBe(movedOn ? 2 : 1);
});

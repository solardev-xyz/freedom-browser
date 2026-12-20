/**
 * Deleting an account from Wallet Settings (Codex round 3 on #1563): the
 * chrome's own confirmation says what each kind of account can be added
 * again from, and a Safe isn't asked here at all: main asks in the
 * approvals panel, which says its recovery needs an exported account list.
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
  jest.doMock('./wallet-state.js', () => ({ walletState, registerScreenHider: jest.fn() }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: jest.fn(() => false) }));
  jest.doMock('./wallet-selector.js', () => ({ selectWallet, loadDerivedWallets: jest.fn(async () => {}) }));
  const mod = await import('./wallet-settings.js');
  mod.initWalletSettings(jest.fn());
  elements['wallet-settings-btn'].dispatch('click');
  const press = async () => {
    elements['wallet-settings-delete'].dispatch('click');
    await flushMicrotasks();
  };
  return { mod, press, deleteWallet, walletState, selectWallet };
}

test('each kind of account says what it can be added again from', async () => {
  const { mod } = await loadSettings({ index: 1, name: 'Spare', address: '0x02', type: 'mnemonic' });
  const text = (wallet) => mod.deleteConfirmText({ name: 'A', ...wallet });
  expect(text({ type: 'mnemonic' })).toBe('Delete "A"?\n\nYou can add it again from your recovery phrase, but its name will be lost.');
  expect(text({ type: 'mnemonic', path: "m/44'/60'/0'/0/7" })).toContain("at the same derivation path (m/44'/60'/0'/0/7)");
  expect(text({ type: 'ledger' })).toContain('from your Ledger');
  expect(text({ type: 'remote' })).toContain('by connecting your phone');
  for (const type of ['mnemonic', 'ledger', 'remote']) expect(text({ type })).not.toMatch(/mnemonic/);
});

test('an ordinary account is confirmed here, then deleted', async () => {
  const { press, deleteWallet, walletState } = await loadSettings({ index: 1, name: 'Spare', address: '0x02', type: 'mnemonic' });
  await press();
  expect(global.confirm).toHaveBeenCalledWith(expect.stringContaining('from your recovery phrase'));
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

/**
 * The chrome's side of the phone account check (#1078): a phone account is
 * unchecked until its phone shows it holds it (freedom-core design 0012,
 * "One scan"), and only a matched one can own a Safe. Wallet Settings runs
 * the check, and so does the Safe screen once the core refuses an
 * unchecked phone owner; the wallet list and the Safe screen say which
 * accounts aren't checked, for Ledger accounts (#1065) as well as phone
 * ones.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const PHONE = {
  index: 1000001,
  name: 'My Phone',
  address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  type: 'remote',
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  jest.restoreAllMocks();
});

describe('Wallet Settings phone check', () => {
  const loadSettings = async (wallet) => {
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
    const checkAccount = jest.fn();
    global.window = { remoteSigner: { checkAccount } };
    global.document = createDocument({ elementsById: elements });

    const walletState = {
      identityView: createElement('div'),
      derivedWallets: [{ index: 0, name: 'Main Wallet', address: '0x01' }, wallet],
      activeWalletIndex: wallet.index,
    };
    const loadDerivedWallets = jest.fn(async () => {});
    jest.doMock('./wallet-state.js', () => ({ walletState, registerScreenHider: jest.fn(), onAccountChange: jest.fn(), takeSidebar: jest.fn(() => { walletState.identityView?.classList.add('hidden'); return true; }) }));
    jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: jest.fn(() => false) }));
    jest.doMock('./wallet-selector.js', () => ({ selectWallet: jest.fn(), loadDerivedWallets }));

    const mod = await import('./wallet-settings.js');
    mod.initWalletSettings(jest.fn());
    elements['wallet-settings-btn'].dispatch('click');

    return {
      mod,
      elements,
      checkAccount,
      loadDerivedWallets,
      section: elements['wallet-settings-phone-check'],
      text: elements['wallet-settings-phone-check-text'],
      button: elements['wallet-settings-phone-check-btn'],
      error: elements['wallet-settings-phone-check-error'],
    };
  };

  test('an unchecked phone account is offered the check, and a match is kept', async () => {
    const wallet = { ...PHONE, addressCheck: 'unchecked' };
    const { checkAccount, loadDerivedWallets, section, text, button } = await loadSettings(wallet);

    expect(section.classList.contains('hidden')).toBe(false);
    expect(text.textContent).toMatch(/hasn't yet shown that it holds this account, so it can't own a Safe/);

    checkAccount.mockResolvedValue({ success: true, wallet: { ...wallet, addressCheck: 'matched' } });
    button.dispatch('click');
    await flushMicrotasks();

    expect(checkAccount).toHaveBeenCalledWith(PHONE.index);
    expect(loadDerivedWallets).toHaveBeenCalled();
    expect(wallet.addressCheck).toBe('matched');
    expect(text.textContent).toBe('Checked: your phone holds this account.');
    expect(button.classList.contains('hidden')).toBe(true);
  });

  test('a phone that answers from another account leaves the account marked, not deleted', async () => {
    const wallet = { ...PHONE, addressCheck: 'unchecked' };
    const { checkAccount, loadDerivedWallets, section, text, button } = await loadSettings(wallet);

    checkAccount.mockResolvedValue({ success: true, wallet: { ...wallet, addressCheck: 'mismatched' } });
    button.dispatch('click');
    await flushMicrotasks();

    expect(loadDerivedWallets).toHaveBeenCalled();
    expect(wallet.addressCheck).toBe('mismatched');
    expect(section.classList.contains('hidden')).toBe(false);
    expect(text.textContent).toMatch(/last answered from a different account/);
  });

  test('no answer from the phone is shown and changes nothing', async () => {
    const wallet = { ...PHONE, addressCheck: 'unchecked' };
    const { checkAccount, loadDerivedWallets, button, error } = await loadSettings(wallet);

    checkAccount.mockResolvedValue({
      success: false,
      error: 'Your phone did not respond in time. Try again with a new QR code.',
      code: 'REMOTE_TIMEOUT',
    });
    button.dispatch('click');
    await flushMicrotasks();

    expect(error.classList.contains('hidden')).toBe(false);
    expect(error.textContent).toBe('Your phone did not respond in time. Try again with a new QR code.');
    expect(wallet.addressCheck).toBe('unchecked');
    expect(loadDerivedWallets).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
  });

  // Codex's second review of #1599: the check's answer belongs to the visit
  // it was pressed in.
  test.each([
    ['a match', { success: true, wallet: { ...PHONE, addressCheck: 'matched' } }],
    ['a failure', { success: false, error: 'Your phone did not respond in time.' }],
  ])('%s answered after Settings was closed and reopened writes nothing on the new visit', async (_label, reply) => {
    const wallet = { ...PHONE, addressCheck: 'unchecked' };
    const { mod, elements, checkAccount, text, button, error } = await loadSettings(wallet);
    let answer;
    checkAccount.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    button.dispatch('click');
    await flushMicrotasks();
    mod.closeWalletSettings();
    elements['wallet-settings-btn'].dispatch('click');
    const shown = text.textContent;
    answer(reply);
    await flushMicrotasks();
    expect(text.textContent).toBe(shown);
    expect(error.classList.contains('hidden')).toBe(true);
    expect(button.classList.contains('hidden')).toBe(false);
  });

  test('a matched phone account and other accounts show no check', async () => {
    const { section, button, checkAccount } = await loadSettings({ ...PHONE, addressCheck: 'matched' });
    expect(section.classList.contains('hidden')).toBe(true);
    button.dispatch('click');
    await flushMicrotasks();
    expect(checkAccount).not.toHaveBeenCalled();

    const { mod } = await loadSettings({ ...PHONE, addressCheck: 'mismatched' });
    expect(mod.phoneCheckStatus({ ...PHONE, addressCheck: 'mismatched' })).toMatch(/different account/);
    expect(mod.phoneCheckStatus({ index: 2, type: 'ledger', addressCheck: 'unchecked' })).toBeNull();
    expect(mod.phoneCheckStatus({ index: 0, name: 'Main Wallet' })).toBeNull();
  });
});

describe('the wallet list and the Safe screen', () => {
  const WALLETS = [
    { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001' },
    { ...PHONE, addressCheck: 'unchecked' },
    { index: 1000002, name: 'Other Phone', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', type: 'remote', addressCheck: 'mismatched' },
    { index: 1000003, name: 'Checked Phone', address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', type: 'remote', addressCheck: 'matched' },
    // Ledger accounts carry the same states, with their own texts (#1065).
    { index: 1000004, name: 'Old Ledger', address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', type: 'ledger', path: "44'/60'/0'/0/0", addressCheck: 'unchecked' },
    { index: 1000005, name: 'Other Ledger', address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', type: 'ledger', path: "44'/60'/1'/0/0", addressCheck: 'mismatched' },
    { index: 1000006, name: 'Checked Ledger', address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65', type: 'ledger', path: "44'/60'/2'/0/0", addressCheck: 'matched' },
  ];

  const stubWalletModules = (elementsById = {}) => {
    jest.resetModules();
    global.window = { addEventListener: () => {} };
    global.document = createDocument({ elementsById });
    const renderDeviceAccountList = jest.fn();
    jest.doMock('./wallet-state.js', () => {
      const walletState = {
        identityView: createElement('div'),
        derivedWallets: WALLETS,
        activeWalletIndex: 0,
        fullAddresses: {},
      };
      return {
        walletState,
        registerScreenHider: jest.fn(),
        takeSidebar: jest.fn(() => { walletState.identityView.classList.add('hidden'); return true; }),
      };
    });
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));
    jest.doMock('./device-account-list.js', () => ({ renderDeviceAccountList }));
    return { renderDeviceAccountList };
  };

  test("the wallet list badges a phone or Ledger account that doesn't match", async () => {
    const list = createElement('div');
    stubWalletModules({
      'wallet-selector': createElement('div'),
      'wallet-selector-btn': createElement('button'),
      'wallet-selector-dropdown': createElement('div', { classes: ['hidden'] }),
      'wallet-selector-list': list,
    });
    jest.dontMock('./wallet-selector.js'); // the settings tests stand it in
    const { initWalletSelector, addressCheckBadge } = await import('./wallet-selector.js');

    initWalletSelector();
    global.document.getElementById('wallet-selector-btn').dispatch('click');

    // One row per wallet, in order (the fake DOM's escapeHtml drops the names).
    const rows = list.children.map((item) => item.innerHTML);
    expect(rows).toHaveLength(WALLETS.length);
    expect(rows[2]).toMatch(/Doesn't match/); // Other Phone: mismatched
    expect(rows[1]).not.toMatch(/Doesn't match/); // My Phone: unchecked
    expect(rows[3]).not.toMatch(/Doesn't match/); // Checked Phone
    expect(rows[5]).toMatch(/Doesn't match/); // Other Ledger: mismatched
    expect(rows[4]).not.toMatch(/Doesn't match/); // Old Ledger: unchecked
    expect(rows[6]).not.toMatch(/Doesn't match/); // Checked Ledger
    // Each kind's badge says what to do for that kind.
    expect(addressCheckBadge(WALLETS[2])).toMatch(/Your phone last answered from a different account/);
    expect(addressCheckBadge(WALLETS[5])).toMatch(/The Ledger last connected doesn't hold this address/);
    expect(addressCheckBadge({ index: 0, name: 'Main Wallet' })).toBe('');
    expect(addressCheckBadge({ index: 0, name: 'Main Wallet', addressCheck: 'mismatched' })).toBe('');
  });

  test("the Safe screen says which phone and Ledger owners aren't checked", async () => {
    const preset = createElement('button', { classes: ['safe-preset'], dataset: { threshold: '1', owners: '2' } });
    const { renderDeviceAccountList } = stubWalletModules({
      'sidebar-create-safe': createElement('div', { classes: ['hidden'] }),
      'create-safe-owner-list': createElement('div'),
      'create-safe-preset-standard': preset,
    });
    jest.doMock('./wallet-selector.js', () => ({
      loadDerivedWallets: jest.fn(),
      activateAddedWallet: jest.fn(),
      selectionMark: jest.fn(() => 0),
    }));
    jest.doMock('./wallet-utils.js', () => ({
      truncateAddress: (address) => `${address.slice(0, 6)}…${address.slice(-4)}`,
      isSafeAccount: () => false,
      showInlineError: jest.fn(),
      hideInlineError: jest.fn(),
    }));
    const { initCreateSafe, openCreateSafe, ownerSubLabel } = await import('./create-safe.js');

    initCreateSafe();
    openCreateSafe();

    const accounts = renderDeviceAccountList.mock.calls.at(-1)[1];
    expect(accounts.map((account) => account.subLabel)).toEqual([
      '0x0000…0001',
      '0x7099…79C8 · not checked on your phone yet',
      '0x8335…2913 · your phone answered from another account',
      '0x2096…287C',
      '0x3C44…93BC · not checked on its Ledger yet',
      '0x90F7…b906 · not on the Ledger last connected',
      '0x15d3…6A65',
    ]);
    // Only phone and Ledger accounts carry the state.
    expect(ownerSubLabel({ index: 2, address: PHONE.address, type: 'mnemonic', addressCheck: 'unchecked' }))
      .toBe('0x7099…79C8');
    expect(ownerSubLabel({ index: 2, address: PHONE.address, addressCheck: 'mismatched' })).toBe('0x7099…79C8');
  });
});

describe("the Safe screen's Check on Phone (an unchecked phone owner, refused by the core)", () => {
  const MAIN = { index: 0, name: 'Main Wallet', address: '0x0000000000000000000000000000000000000001', type: 'mnemonic' };
  const SECOND_PHONE = {
    index: 1000002,
    name: 'Old Phone',
    address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    type: 'remote',
  };
  const UNCHECKED = (name) =>
    `"${name}" can't own a Safe until it has been checked on your phone. ` +
    'Select it, open Wallet Settings and choose Check on Phone, then try again.';

  /**
   * The Safe screen over `wallets`, as the core's file has them (`core`):
   * `loadDerivedWallets` reads them again, as the chrome's does.
   */
  const loadSafeScreen = async (wallets) => {
    jest.resetModules();
    const core = new Map(wallets.map((wallet) => [wallet.index, { ...wallet }]));
    const backup = createElement('button', { classes: ['safe-preset'], dataset: { threshold: '1', owners: '2' } });
    const resilient = createElement('button', { classes: ['safe-preset'], dataset: { threshold: '2', owners: '3' } });
    const elements = {
      'sidebar-create-safe': createElement('div', { classes: ['hidden'] }),
      'create-safe-back': createElement('button'),
      'create-safe-configure-step': createElement('div', { classes: ['hidden'] }),
      'safe-preset-backup': backup,
      'safe-preset-resilient': resilient,
      'create-safe-owner-hint': createElement('p'),
      'create-safe-owner-list': createElement('div'),
      'create-safe-name-input': createElement('input'),
      'create-safe-submit': createElement('button', { disabled: true }),
      'create-safe-error': createElement('div', { classes: ['hidden'] }),
      'create-safe-success': createElement('div', { classes: ['hidden'] }),
      'create-safe-result-name': createElement('span'),
      'create-safe-result-address': createElement('code'),
      'create-safe-done': createElement('button'),
      'create-safe-phone-check': createElement('div', { classes: ['hidden'] }),
      'create-safe-phone-check-text': createElement('p'),
      'create-safe-phone-check-btn': createElement('button'),
      'create-safe-phone-check-error': createElement('div', { classes: ['hidden'] }),
    };
    const createSafe = jest.fn();
    const checkAccount = jest.fn();
    global.window = { wallet: { createSafe }, remoteSigner: { checkAccount } };
    global.document = createDocument({ elementsById: elements });

    const walletState = {
      identityView: createElement('div'),
      derivedWallets: [...core.values()].map((wallet) => ({ ...wallet })),
      activeWalletIndex: 0,
      fullAddresses: {},
    };
    const loadDerivedWallets = jest.fn(async () => {
      walletState.derivedWallets = [...core.values()].map((wallet) => ({ ...wallet }));
    });
    const activateAddedWallet = jest.fn(async () => {});
    const renderDeviceAccountList = jest.fn();
    jest.doMock('./wallet-state.js', () => ({ walletState, registerScreenHider: jest.fn(), onAccountChange: jest.fn(), takeSidebar: jest.fn(() => { walletState.identityView?.classList.add('hidden'); return true; }) }));
    jest.doMock('./wallet-selector.js', () => ({ loadDerivedWallets, activateAddedWallet, selectionMark: jest.fn(() => 0) }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
    jest.doMock('./device-account-list.js', () => ({ renderDeviceAccountList }));
    jest.doMock('./wallet-utils.js', () => ({
      truncateAddress: (address) => `${address.slice(0, 6)}…${address.slice(-4)}`,
      isSafeAccount: () => false,
      showInlineError: (el, message) => {
        el.textContent = message;
        el.classList.remove('hidden');
      },
      hideInlineError: (el) => el.classList.add('hidden'),
    }));
    const { initCreateSafe, openCreateSafe } = await import('./create-safe.js');
    initCreateSafe();
    openCreateSafe();

    const rows = () => renderDeviceAccountList.mock.calls.at(-1)[1];
    const pick = (index) => renderDeviceAccountList.mock.calls.at(-1)[2].onSelect({ index });
    const shown = (id) => !elements[id].classList.contains('hidden');
    return { core, elements, createSafe, checkAccount, loadDerivedWallets, rows, pick, shown, openCreateSafe };
  };

  // Codex's fourth review of #1599: while a creation runs, changing an
  // owner offers no second one.
  test('an owner changed while a creation runs: Create stays off until it answers', async () => {
    const screen = await loadSafeScreen([MAIN, { ...PHONE, addressCheck: 'matched' }, { index: 3, name: 'Third', address: '0x' + '33'.repeat(20), type: 'mnemonic' }]);
    const { elements, createSafe, pick } = screen;
    pick(MAIN.index);
    pick(PHONE.index);
    let answer;
    createSafe.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(elements['create-safe-submit'].disabled).toBe(true);
    pick(PHONE.index);
    pick(3);
    expect(elements['create-safe-submit'].disabled).toBe(true);
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(createSafe).toHaveBeenCalledTimes(1);
    answer({ success: false, error: 'RPC down' });
    await flushMicrotasks();
    expect(elements['create-safe-submit'].disabled).toBe(false);
  });

  test('refused for an unchecked phone owner: Check on Phone there, then the same Safe is created', async () => {
    const screen = await loadSafeScreen([MAIN, { ...PHONE, addressCheck: 'unchecked' }]);
    const { core, elements, createSafe, checkAccount, loadDerivedWallets, pick, rows, shown } = screen;
    pick(MAIN.index);
    pick(PHONE.index);
    elements['create-safe-name-input'].value = 'Joint';
    expect(shown('create-safe-phone-check')).toBe(false);

    createSafe.mockResolvedValueOnce({ success: false, error: UNCHECKED('My Phone'), code: 'REMOTE_ACCOUNT_UNCHECKED' });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();

    // The check is offered here, for that owner, instead of the core's
    // pointer to Wallet Settings.
    expect(shown('create-safe-phone-check')).toBe(true);
    expect(elements['create-safe-phone-check-text'].textContent).toBe(
      'Your phone hasn\'t yet shown that it holds "My Phone", so it can\'t own a Safe. ' +
        'Check it once on your phone, then create the account.'
    );
    expect(shown('create-safe-phone-check-btn')).toBe(true);
    expect(shown('create-safe-error')).toBe(false);
    expect(elements['create-safe-submit'].disabled).toBe(false);

    // Check on Phone: main's check, for that account; the submit waits for it.
    let answer;
    checkAccount.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    elements['create-safe-phone-check-btn'].dispatch('click');
    await flushMicrotasks();
    expect(checkAccount).toHaveBeenCalledWith(PHONE.index);
    expect(elements['create-safe-phone-check-btn'].disabled).toBe(true);
    expect(elements['create-safe-phone-check-btn'].textContent).toBe('Checking…');
    expect(elements['create-safe-submit'].disabled).toBe(true);
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(createSafe).toHaveBeenCalledTimes(1);

    core.get(PHONE.index).addressCheck = 'matched';
    answer({ success: true, wallet: { ...PHONE, addressCheck: 'matched' } });
    await flushMicrotasks();
    expect(elements['create-safe-phone-check-text'].textContent).toBe(
      'Checked: your phone holds "My Phone". You can create the account now.'
    );
    // The wallet list's badge and Wallet Settings read the state again too:
    // once for the offer, once after the check.
    expect(loadDerivedWallets).toHaveBeenCalledTimes(2);
    expect(shown('create-safe-phone-check-btn')).toBe(false);
    expect(rows()[1].subLabel).toBe('0x7099…79C8');
    expect(elements['create-safe-submit'].disabled).toBe(false);

    // The same Safe again, with nothing picked anew.
    createSafe.mockResolvedValueOnce({
      success: true,
      wallet: { index: 2000000, name: 'Joint', address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', type: 'safe' },
    });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(createSafe.mock.calls).toEqual([
      ['Joint', [MAIN.index, PHONE.index], 1],
      ['Joint', [MAIN.index, PHONE.index], 1],
    ]);
    expect(shown('create-safe-success')).toBe(true);
  });

  test('a check that fails or answers from another account leaves the owner to check; the next owner follows', async () => {
    const screen = await loadSafeScreen([
      MAIN,
      { ...PHONE, addressCheck: 'unchecked' },
      { ...SECOND_PHONE, addressCheck: 'mismatched' },
    ]);
    const { core, elements, createSafe, checkAccount, loadDerivedWallets, pick, shown } = screen;
    elements['safe-preset-resilient'].dispatch('click');
    pick(MAIN.index);
    pick(PHONE.index);
    pick(SECOND_PHONE.index);
    createSafe.mockResolvedValue({ success: false, error: UNCHECKED('My Phone'), code: 'REMOTE_ACCOUNT_UNCHECKED' });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(elements['create-safe-phone-check-text'].textContent).toMatch(/holds "My Phone"/);

    // No answer: its error shows, and nothing changed.
    checkAccount.mockResolvedValueOnce({
      success: false,
      error: 'Your phone did not respond in time. Try again with a new QR code.',
      code: 'REMOTE_TIMEOUT',
    });
    loadDerivedWallets.mockClear();
    elements['create-safe-phone-check-btn'].dispatch('click');
    await flushMicrotasks();
    expect(elements['create-safe-phone-check-error'].textContent).toBe(
      'Your phone did not respond in time. Try again with a new QR code.'
    );
    expect(shown('create-safe-phone-check-error')).toBe(true);
    expect(loadDerivedWallets).not.toHaveBeenCalled();
    expect(elements['create-safe-phone-check-btn'].disabled).toBe(false);
    expect(elements['create-safe-phone-check-text'].textContent).toMatch(/holds "My Phone"/);

    // The phone answers from another account: still to check, now mismatched.
    core.get(PHONE.index).addressCheck = 'mismatched';
    checkAccount.mockResolvedValueOnce({ success: true, wallet: { ...PHONE, addressCheck: 'mismatched' } });
    elements['create-safe-phone-check-btn'].dispatch('click');
    await flushMicrotasks();
    expect(shown('create-safe-phone-check-error')).toBe(false);
    expect(elements['create-safe-phone-check-text'].textContent).toBe(
      'Your phone last answered from a different account than "My Phone". ' +
        'Select that account on your phone and check it again, then create the account.'
    );

    // It matches: the other phone owner is next.
    core.get(PHONE.index).addressCheck = 'matched';
    checkAccount.mockResolvedValueOnce({ success: true, wallet: { ...PHONE, addressCheck: 'matched' } });
    elements['create-safe-phone-check-btn'].dispatch('click');
    await flushMicrotasks();
    expect(elements['create-safe-phone-check-text'].textContent).toMatch(/different account than "Old Phone"/);
    expect(shown('create-safe-phone-check-btn')).toBe(true);
    expect(checkAccount.mock.calls).toEqual([[PHONE.index], [PHONE.index], [PHONE.index]]);

    // Leaving that owner out leaves only the match to report; the screen
    // opened again starts clean.
    pick(SECOND_PHONE.index);
    expect(elements['create-safe-phone-check-text'].textContent).toMatch(/^Checked: your phone holds "My Phone"/);
    expect(shown('create-safe-phone-check-btn')).toBe(false);
    screen.openCreateSafe();
    expect(shown('create-safe-phone-check')).toBe(false);
  });

  test("another refusal shows the core's text; so does this one when no picked owner reads unchecked", async () => {
    const screen = await loadSafeScreen([MAIN, { ...PHONE, addressCheck: 'matched' }]);
    const { core, elements, createSafe, checkAccount, pick, shown } = screen;
    pick(MAIN.index);
    pick(PHONE.index);

    createSafe.mockResolvedValueOnce({ success: false, error: 'Duplicate owner accounts' });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(shown('create-safe-phone-check')).toBe(false);
    expect(elements['create-safe-error'].textContent).toBe('Duplicate owner accounts');

    // The chrome's copy and the core's file both read matched: nothing to check here.
    createSafe.mockResolvedValueOnce({ success: false, error: UNCHECKED('My Phone'), code: 'REMOTE_ACCOUNT_UNCHECKED' });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(shown('create-safe-phone-check')).toBe(false);
    expect(elements['create-safe-error'].textContent).toBe(UNCHECKED('My Phone'));

    // The chrome's copy is stale: the core's file, read again, says unchecked.
    core.get(PHONE.index).addressCheck = 'unchecked';
    createSafe.mockResolvedValueOnce({ success: false, error: UNCHECKED('My Phone'), code: 'REMOTE_ACCOUNT_UNCHECKED' });
    elements['create-safe-submit'].dispatch('click');
    await flushMicrotasks();
    expect(shown('create-safe-phone-check')).toBe(true);
    expect(shown('create-safe-error')).toBe(false);
    expect(checkAccount).not.toHaveBeenCalled();
  });
});

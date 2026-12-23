/**
 * Tests for the derivation path form on the create wallet screen.
 *
 * Whether the button is enabled has two separate inputs: main has accepted the
 * form's path, and no request is in flight. If either one clears the other,
 * a wallet can be created from a path nothing has checked, or the default
 * account created while a path is still selected.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const PATH = "m/44'/60'/0'/0/2";
const ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const loadScreen = async () => {
  jest.resetModules();

  const hidden = () => createElement('div', { classes: ['hidden'] });
  const elements = {
    'sidebar-create-wallet': hidden(),
    'create-wallet-back': createElement('button'),
    'create-wallet-unlock': hidden(),
    'create-wallet-touchid-btn': createElement('button'),
    'create-wallet-password-section': hidden(),
    'create-wallet-password': createElement('input'),
    'create-wallet-password-submit': createElement('button'),
    'create-wallet-unlock-error': hidden(),
    'create-wallet-name-step': hidden(),
    'create-wallet-name-input': createElement('input'),
    'create-wallet-submit': createElement('button'),
    'create-wallet-name-error': hidden(),
    'create-wallet-path': createElement('details'),
    'create-wallet-path-scheme': createElement('select', { value: 'next' }),
    'create-wallet-path-index-row': hidden(),
    'create-wallet-path-index': createElement('input', { value: '0' }),
    'create-wallet-path-input': createElement('input', { classes: ['hidden'] }),
    'create-wallet-path-preview': hidden(),
    'create-wallet-path-preview-path': createElement('code'),
    'create-wallet-path-preview-address': createElement('code'),
    'create-wallet-path-error': hidden(),
    'create-wallet-path-note': hidden(),
    'create-wallet-success': hidden(),
    'create-wallet-result-name': createElement('span'),
    'create-wallet-result-address': createElement('code'),
    'create-wallet-result-path': createElement('code', { classes: ['hidden'] }),
    'create-wallet-done': createElement('button'),
  };

  const wallet = {
    previewWalletAtPath: jest.fn(async (path) => ({
      success: true,
      path,
      address: ADDRESS,
      existingName: null,
    })),
    addWalletAtPath: jest.fn(async (name, path) => ({
      success: true,
      wallet: { index: 1000000, name, address: ADDRESS, type: 'mnemonic', path },
    })),
    createDerivedWallet: jest.fn(async (name) => ({
      success: true,
      wallet: { index: 1, name, address: ADDRESS, type: 'mnemonic' },
    })),
  };
  global.window = {
    wallet,
    identity: { getStatus: jest.fn(async () => ({ isUnlocked: true })) },
  };
  global.document = createDocument({ elementsById: elements });

  jest.doMock('./wallet-state.js', () => {
    const walletState = { identityView: createElement('div'), derivedWallets: [], fullAddresses: {} };
    return {
      walletState,
      registerScreenHider: jest.fn(),
      takeSidebar: jest.fn(() => { walletState.identityView.classList.add('hidden'); return true; }),
    };
  });
  jest.doMock('./signature-flight.js', () => ({
    refuseSubscreenWhileInFlight: jest.fn(() => false),
  }));
  const activateAddedWallet = jest.fn(async () => true);
  jest.doMock('./wallet-selector.js', () => ({
    loadDerivedWallets: jest.fn(async () => {}),
    activateAddedWallet,
    selectionMark: jest.fn(() => 0),
  }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));

  const mod = await import('./create-wallet.js');
  mod.initCreateWallet();
  await mod.openCreateWallet();
  await flushMicrotasks();

  const submit = elements['create-wallet-submit'];
  const nameInput = elements['create-wallet-name-input'];
  const scheme = elements['create-wallet-path-scheme'];
  const pathInput = elements['create-wallet-path-input'];

  const choose = async (value) => {
    scheme.value = value;
    scheme.dispatch('change');
    await flushMicrotasks();
  };
  const typePath = async (value) => {
    pathInput.value = value;
    pathInput.dispatch('input');
    await flushMicrotasks();
  };

  nameInput.value = 'Imported';

  return { mod, elements, wallet, submit, nameInput, choose, typePath, activateAddedWallet };
};

describe('create wallet — derivation path form', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('the default flow creates the next account and asks main about no path', async () => {
    const { wallet, submit, elements, activateAddedWallet } = await loadScreen();

    expect(submit.disabled).toBe(false);
    submit.dispatch('click');
    await flushMicrotasks();

    expect(wallet.createDerivedWallet).toHaveBeenCalledWith('Imported');
    expect(wallet.addWalletAtPath).not.toHaveBeenCalled();
    expect(wallet.previewWalletAtPath).not.toHaveBeenCalled();
    // Codex round 18 on #1599: the success path itself, not just its fields.
    // The new record goes to the shared add tail, while this visit wants it.
    expect(activateAddedWallet).toHaveBeenCalledWith(
      { index: 1, name: 'Imported', address: ADDRESS, type: 'mnemonic' },
      expect.objectContaining({ since: 0, stillWanted: expect.any(Function) })
    );
    expect(activateAddedWallet.mock.calls[0][1].stillWanted()).toBe(true);
    expect(elements['create-wallet-success'].classList.contains('hidden')).toBe(false);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('a checked path is what gets added', async () => {
    const { wallet, submit, elements, choose, typePath } = await loadScreen();

    await choose('custom');
    expect(submit.disabled).toBe(true);

    await typePath(PATH);
    expect(submit.disabled).toBe(false);
    expect(elements['create-wallet-path-preview-address'].textContent).toBe(ADDRESS);

    submit.dispatch('click');
    await flushMicrotasks();

    expect(wallet.addWalletAtPath).toHaveBeenCalledWith('Imported', PATH);
    expect(wallet.createDerivedWallet).not.toHaveBeenCalled();
    expect(elements['create-wallet-result-path'].textContent).toBe(PATH);
    expect(elements['create-wallet-result-path'].classList.contains('hidden')).toBe(false);
  });

  test('a failed add does not re-enable the button for a path cleared meanwhile', async () => {
    const { wallet, submit, nameInput, choose, typePath } = await loadScreen();
    await choose('custom');
    await typePath(PATH);

    const pending = deferred();
    wallet.addWalletAtPath.mockReturnValueOnce(pending.promise);
    submit.dispatch('click');
    await flushMicrotasks();

    await typePath('');
    pending.resolve({ success: false, error: 'Vault must be unlocked' });
    await flushMicrotasks();

    expect(submit.disabled).toBe(true);

    submit.dispatch('click');
    nameInput.dispatch('keydown', { key: 'Enter' });
    await flushMicrotasks();

    expect(wallet.addWalletAtPath).toHaveBeenCalledTimes(1);
    expect(wallet.createDerivedWallet).not.toHaveBeenCalled();
  });

  test('a preview answering during a request does not allow a second one', async () => {
    const { wallet, submit, choose, typePath } = await loadScreen();
    await choose('custom');
    await typePath(PATH);

    const pending = deferred();
    wallet.addWalletAtPath.mockReturnValueOnce(pending.promise);
    submit.dispatch('click');
    await flushMicrotasks();

    await typePath("m/44'/60'/0'/0/3");
    expect(submit.disabled).toBe(true);
    submit.dispatch('click');
    await flushMicrotasks();
    expect(wallet.addWalletAtPath).toHaveBeenCalledTimes(1);

    pending.resolve({ success: false, error: 'Nope' });
    await flushMicrotasks();

    expect(submit.disabled).toBe(false);
  });

  test('a failed add leaves a still-checked path ready to retry', async () => {
    const { wallet, submit, choose, typePath } = await loadScreen();
    await choose('custom');
    await typePath(PATH);

    wallet.addWalletAtPath.mockResolvedValueOnce({ success: false, error: 'Nope' });
    submit.dispatch('click');
    await flushMicrotasks();

    expect(submit.disabled).toBe(false);
    expect(submit.textContent).toBe('Create Wallet');
  });

  test('a slower preview does not overwrite the answer for the latest path', async () => {
    const { wallet, submit, elements, choose, typePath } = await loadScreen();
    await choose('custom');

    const slow = deferred();
    wallet.previewWalletAtPath.mockReturnValueOnce(slow.promise);
    await typePath("m/44'/60'/0'/0/1");

    wallet.previewWalletAtPath.mockResolvedValueOnce({
      success: false,
      error: 'Enter a path like',
    });
    await typePath('nonsense');

    slow.resolve({ success: true, path: "m/44'/60'/0'/0/1", address: ADDRESS, existingName: null });
    await flushMicrotasks();

    expect(submit.disabled).toBe(true);
    expect(elements['create-wallet-path-error'].textContent).toBe('Enter a path like');
    expect(elements['create-wallet-path-preview'].classList.contains('hidden')).toBe(true);
  });

  test('names the account a path already belongs to and refuses it', async () => {
    const { wallet, submit, elements, choose } = await loadScreen();
    wallet.previewWalletAtPath.mockResolvedValueOnce({
      success: true,
      path: "m/44'/60'/0'/0/0",
      address: ADDRESS,
      existingName: 'Main Wallet',
    });

    await choose('metamask');

    expect(submit.disabled).toBe(true);
    expect(elements['create-wallet-path-error'].textContent).toContain('"Main Wallet"');
  });

  test('going back to the next account re-enables the button, with no path check', async () => {
    const { wallet, submit, choose } = await loadScreen();
    wallet.previewWalletAtPath.mockResolvedValueOnce({ success: false, error: 'Swarm node' });
    await choose('metamask');
    expect(submit.disabled).toBe(true);

    await choose('next');

    expect(submit.disabled).toBe(false);
    submit.dispatch('click');
    await flushMicrotasks();
    expect(wallet.createDerivedWallet).toHaveBeenCalledWith('Imported');
  });
});

// Codex's third review of #1599: a visit's first vault read answers only
// for that visit.
describe('create wallet — a reopened screen', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test("reopened while its first vault read is on its way: the old answer (locked) leaves the new visit's name step", async () => {
    const ctx = await loadScreen();
    let first;
    window.identity.getStatus = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
      .mockResolvedValue({ isUnlocked: true });
    await ctx.mod.closeCreateWallet();
    const older = ctx.mod.openCreateWallet();
    await ctx.mod.closeCreateWallet();
    await ctx.mod.openCreateWallet();
    expect(ctx.elements['create-wallet-name-step'].classList.contains('hidden')).toBe(false);
    first({ isUnlocked: false });
    await older;
    await flushMicrotasks();
    expect(ctx.elements['create-wallet-name-step'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['create-wallet-unlock'].classList.contains('hidden')).toBe(true);
  });
});

describe('create wallet — the delayed Touch ID prompt', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('the screen closed before the automatic Touch ID prompt: no prompt over what is up now', async () => {
    const ctx = await loadScreen();
    await ctx.mod.closeCreateWallet();
    window.identity.getStatus = jest.fn(async () => ({ isUnlocked: false }));
    window.identity.getVaultMeta = jest.fn(async () => ({ userKnowsPassword: true }));
    window.quickUnlock = { canUseTouchId: jest.fn(async () => true), isEnabled: jest.fn(async () => true), unlock: jest.fn(async () => ({ success: true })) };
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    await ctx.mod.closeCreateWallet();
    jest.advanceTimersByTime(200);
    await flushMicrotasks();
    expect(window.quickUnlock.unlock).not.toHaveBeenCalled();
  });
});

// Codex's fifth and sixth reviews of #1599: another screen hiding Create
// Wallet ends its visit, so nothing of its unlock (the automatic Touch ID
// prompt, a submitted password, a Touch ID answer, the unlock step itself)
// opens or writes over what is up now.
describe('create wallet — hidden by another screen while it unlocks', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const visible = (ctx, id) => !ctx.elements[id].classList.contains('hidden');

  async function lockedScreen({ touchId = true } = {}) {
    const ctx = await loadScreen();
    await ctx.mod.closeCreateWallet();
    window.identity.getStatus = jest.fn(async () => ({ isUnlocked: false }));
    window.identity.getVaultMeta = jest.fn(async () => ({ userKnowsPassword: true }));
    window.identity.unlock = jest.fn(async () => ({ success: true }));
    window.quickUnlock = {
      canUseTouchId: jest.fn(async () => touchId),
      isEnabled: jest.fn(async () => touchId),
      unlock: jest.fn(async () => ({ success: true })),
    };
    const { registerScreenHider } = await import('./wallet-state.js');
    const hide = () => registerScreenHider.mock.calls.forEach(([fn]) => fn());
    return { ...ctx, hide };
  }

  test('hidden before the automatic Touch ID prompt: no prompt', async () => {
    const ctx = await lockedScreen();
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    ctx.hide();
    jest.advanceTimersByTime(200);
    await flushMicrotasks();
    expect(window.quickUnlock.unlock).not.toHaveBeenCalled();
  });

  test('hidden while its unlock options are read: no unlock step, and no prompt', async () => {
    const ctx = await lockedScreen();
    let meta;
    window.identity.getVaultMeta = jest.fn(() => new Promise((resolve) => (meta = resolve)));
    const opening = ctx.mod.openCreateWallet();
    await flushMicrotasks();
    ctx.hide();
    meta({ userKnowsPassword: true });
    await opening;
    jest.advanceTimersByTime(200);
    await flushMicrotasks();
    expect(visible(ctx, 'create-wallet-unlock')).toBe(false);
    expect(window.quickUnlock.unlock).not.toHaveBeenCalled();
  });

  test.each([
    ['a password unlocking', async (ctx) => {
      ctx.elements['create-wallet-password'].value = 'pw';
      ctx.elements['create-wallet-password-submit'].dispatch('click');
    }, (answer) => (window.identity.unlock = jest.fn(() => answer))],
    ['a Touch ID unlocking', async (ctx) => {
      ctx.elements['create-wallet-touchid-btn'].dispatch('click');
    }, (answer) => (window.quickUnlock.unlock = jest.fn(() => answer))],
  ])('%s answered after the screen was hidden and opened again: the new visit stays on its own step', async (_label, press, wire) => {
    const ctx = await lockedScreen({ touchId: false });
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    expect(visible(ctx, 'create-wallet-unlock')).toBe(true);
    let answer;
    wire(new Promise((resolve) => (answer = resolve)));
    await press(ctx);
    await flushMicrotasks();
    ctx.hide();
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    expect(visible(ctx, 'create-wallet-unlock')).toBe(true);
    answer({ success: true });
    await flushMicrotasks();
    expect(visible(ctx, 'create-wallet-name-step')).toBe(false);
    expect(visible(ctx, 'create-wallet-unlock')).toBe(true);
  });

  test('a password refused after the screen was hidden and opened again: no error on the new visit', async () => {
    const ctx = await lockedScreen({ touchId: false });
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    let answer;
    window.identity.unlock = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    ctx.elements['create-wallet-password'].value = 'wrong';
    ctx.elements['create-wallet-password-submit'].dispatch('click');
    await flushMicrotasks();
    ctx.hide();
    await ctx.mod.openCreateWallet();
    await flushMicrotasks();
    answer({ success: false, error: 'Incorrect password' });
    await flushMicrotasks();
    expect(visible(ctx, 'create-wallet-unlock-error')).toBe(false);
  });
});

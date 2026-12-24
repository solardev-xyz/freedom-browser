const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const DAPP_SIGN_ELEMENT_IDS = [
  'sidebar-dapp-sign',
  'dapp-sign-back',
  'dapp-sign-site',
  'dapp-sign-message',
  'dapp-sign-typed-data-section',
  'dapp-sign-typed-data',
  'dapp-sign-unlock',
  'dapp-sign-touchid-btn',
  'dapp-sign-password-link',
  'dapp-sign-password-section',
  'dapp-sign-password-input',
  'dapp-sign-password-submit',
  'dapp-sign-error',
  'dapp-sign-reject',
  'dapp-sign-approve',
  'dapp-sign-auto-approve',
];

const LEDGER_INDEX = 1000000;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function loadDappSign({ safe = false } = {}) {
  jest.resetModules();

  const elementsById = Object.fromEntries(
    DAPP_SIGN_ELEMENT_IDS.map((id) => [id, createElement('button')])
  );
  elementsById['dapp-sign-auto-approve'].checked = false;
  const messageParent = createElement('div');
  messageParent.appendChild(elementsById['dapp-sign-message']);
  // As in index.html: the prompt starts hidden.
  elementsById['sidebar-dapp-sign'].classList.add('hidden');
  global.document = createDocument({ elementsById });

  const sign = deferred();
  const setSigningAutoApprove = jest.fn().mockResolvedValue({ success: true });
  global.window = {
    dappPermissions: {
      getPermission: jest.fn().mockResolvedValue({ walletIndex: LEDGER_INDEX, chainId: 8453 }),
      setSigningAutoApprove,
    },
  };

  const executeSign = jest.fn(() => sign.promise);
  jest.doMock('../dapp-provider.js', () => ({ executeSign }));
  // The Ledger account bypasses the vault-unlock gate, the same as in the app.
  jest.doMock('./wallet-utils.js', () => ({
    bypassUnlockGateForDevice: jest.fn((_index, _unlockEl, confirmBtn) => {
      if (confirmBtn) confirmBtn.disabled = false;
      return true;
    }),
    bypassUnlockGateForSafe: jest.fn(() => false),
    isSafeAccount: jest.fn(() => safe),
    signingButtonLabel: jest.fn(() => 'Confirm on your Ledger…'),
  }));
  jest.doMock('./safe-signing.js', () => ({
    isSafeSigningBoardOpen: jest.fn(() => false),
  }));
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView: createElement('div') },
    registerScreenHider: jest.fn(),
    hideAllSubscreens: jest.fn(),
  }));
  jest.doMock('../sidebar.js', () => ({ open: jest.fn() }));

  const mod = await import('./dapp-sign.js');
  mod.initDappSign();

  async function openApproval(webview = {}) {
    const settled = { state: 'pending' };
    const promise = mod
      .showDappSignApproval(webview, 'https://app.example', 'personal_sign', ['0xdeadbeef', '0xledger'])
      .then(
        (signature) => {
          settled.state = 'resolved';
          settled.value = signature;
        },
        (err) => {
          settled.state = 'rejected';
          settled.value = err;
        }
      );
    await flush();
    return { settled, promise };
  }

  // The screen hider this module registered (another screen opening).
  const hideForOtherScreen = () => require('./wallet-state.js').registerScreenHider.mock.calls[0][0]();

  return { mod, elements: elementsById, sign, setSigningAutoApprove, openApproval, executeSign, hideForOtherScreen };
}

describe('dapp-sign approval lifecycle', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('a newcomer never replaces the message on screen', async () => {
    const { mod, elements, sign, openApproval, executeSign } = await loadDappSign();
    const first = await openApproval();

    const second = mod.showDappSignApproval({}, 'https://other.example', 'personal_sign', ['0xbad0', '0xledger']);
    await expect(second).rejects.toMatchObject({ code: -32002 });
    expect(elements['dapp-sign-site'].textContent).toBe('https://app.example');

    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(JSON.stringify(executeSign.mock.calls[0])).toContain('0xdeadbeef');
    expect(JSON.stringify(executeSign.mock.calls[0])).not.toContain('0xbad0');
    sign.resolve('0xsignature');
    await first.promise;

    const third = await openApproval();
    expect(third.settled.state).toBe('pending');
  });

  describe('a Safe request parked on its board while a newer one shows', () => {
    async function parkSafeThenShowNewcomer() {
      const env = await loadDappSign({ safe: true });
      const { mod, elements, openApproval, hideForOtherScreen, executeSign } = env;
      const a = await openApproval();
      elements['dapp-sign-approve'].dispatch('click');
      await flush();
      expect(executeSign).toHaveBeenCalledTimes(1);
      // The board takes the sidebar (hides the sign screen); the user parks it.
      hideForOtherScreen();
      const bState = { state: 'pending' };
      mod
        .showDappSignApproval({}, 'https://b.example', 'personal_sign', ['0xb0b0', '0xledger'])
        .then(() => (bState.state = 'resolved'), () => (bState.state = 'rejected'));
      await flush();
      expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(false);
      expect(elements['dapp-sign-site'].textContent).toBe('https://b.example');
      return { ...env, a, bState };
    }

    test('closing its board answers it, not the newcomer, and leaves the newcomer on screen', async () => {
      const { a, bState, sign, elements } = await parkSafeThenShowNewcomer();
      sign.reject({ code: 4001, message: 'User rejected the request' });
      await a.promise;
      await flush();
      expect(a.settled).toMatchObject({ state: 'rejected', value: { code: 4001 } });
      expect(bState.state).toBe('pending');
      expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(false);
      expect(elements['dapp-sign-site'].textContent).toBe('https://b.example');
    });

    test('its failure answers it and paints no error on the newcomer', async () => {
      const { a, bState, sign, elements } = await parkSafeThenShowNewcomer();
      sign.reject(new Error('threshold not reached'));
      await a.promise;
      await flush();
      expect(a.settled).toMatchObject({ state: 'rejected', value: { message: 'threshold not reached' } });
      expect(bState.state).toBe('pending');
      expect(elements['dapp-sign-error'].classList.contains('hidden')).toBe(true);
    });

    test('its signature answers it and leaves the newcomer answerable', async () => {
      const { a, bState, sign, elements } = await parkSafeThenShowNewcomer();
      sign.resolve('0xsafesig');
      await a.promise;
      await flush();
      expect(a.settled).toMatchObject({ state: 'resolved', value: '0xsafesig' });
      expect(bState.state).toBe('pending');
      elements['dapp-sign-reject'].dispatch('click');
      await flush();
      expect(bState.state).toBe('rejected');
    });
  });

  test('a prompt another screen hid holds off nothing', async () => {
    const { openApproval, hideForOtherScreen } = await loadDappSign();
    await openApproval();

    hideForOtherScreen();
    const second = await openApproval();
    expect(second.settled.state).toBe('pending');
  });

  // #1622: nothing brings a hidden prompt back, and the page waits on it
  // with no deadline, so another screen taking the sidebar answers it.
  test('another screen taking the sidebar answers the message on screen with 4001', async () => {
    const { elements, openApproval, hideForOtherScreen, executeSign } = await loadDappSign();
    const { walletState } = require('./wallet-state.js');
    const { settled, promise } = await openApproval();
    // The user had started on the form: typed the vault password, ticked
    // the rule, hit an error.
    elements['dapp-sign-password-input'].value = 'hunter2';
    elements['dapp-sign-auto-approve'].checked = true;
    elements['dapp-sign-error'].classList.remove('hidden');
    walletState.identityView.classList.add('hidden');

    hideForOtherScreen();
    await promise;

    // The user rejected nothing: the answer says what happened.
    expect(settled).toMatchObject({
      state: 'rejected',
      value: { code: 4001, message: 'Request cancelled: another prompt took its place' },
    });
    // The form is cleared like any close, so the password is not left in
    // the hidden input ...
    expect(elements['dapp-sign-password-input'].value).toBe('');
    expect(elements['dapp-sign-auto-approve'].checked).toBe(false);
    expect(elements['dapp-sign-error'].classList.contains('hidden')).toBe(true);
    // ... but the identity view is not painted under the screen taking over.
    expect(walletState.identityView.classList.contains('hidden')).toBe(true);
    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(executeSign).not.toHaveBeenCalled();
  });

  test('a page leaving while its prompt is still being prepared answers it and repaints nothing', async () => {
    const { mod, elements } = await loadDappSign();
    const { walletState } = require('./wallet-state.js');
    // A vault account: preparing waits on the vault status.
    require('./wallet-utils.js').bypassUnlockGateForDevice.mockReturnValueOnce(false);
    let status;
    window.identity = { getStatus: jest.fn(() => new Promise((resolve) => (status = resolve))) };
    const webview = {};
    const pending = mod.showDappSignApproval(webview, 'https://app.example', 'personal_sign', ['0xdeadbeef', '0xvault']);
    await flush();
    // Another screen is up meanwhile.
    walletState.identityView.classList.add('hidden');

    mod.dismissDappSign(webview);
    await expect(pending).rejects.toMatchObject({ code: 4001 });
    expect(walletState.identityView.classList.contains('hidden')).toBe(true);

    status({ isUnlocked: true });
    await flush();
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(true);
  });

  test('a prompt shown while this one prepared keeps the screen', async () => {
    const { mod, elements } = await loadDappSign();
    // A vault account: preparing waits on the vault status.
    require('./wallet-utils.js').bypassUnlockGateForDevice.mockReturnValueOnce(false);
    let status;
    window.identity = { getStatus: jest.fn(() => new Promise((resolve) => (status = resolve))) };
    const pending = mod.showDappSignApproval({}, 'https://app.example', 'personal_sign', ['0xdeadbeef', '0xvault']);
    await flush();
    (await import('./dapp-prompt-guard.js')).registerDappPrompt(() => true);
    status({ isUnlocked: true });
    await expect(pending).rejects.toMatchObject({ code: -32002 });
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(true);
  });

  test("a replaced request's late preparation never shows its message", async () => {
    const { mod, elements, executeSign, sign } = await loadDappSign();
    require('./wallet-utils.js').bypassUnlockGateForDevice.mockReturnValueOnce(false);
    let statusA;
    window.identity = { getStatus: jest.fn(() => new Promise((resolve) => (statusA = resolve))) };
    const a = mod.showDappSignApproval({}, 'https://a.example', 'personal_sign', ['0xaaaa', '0xvault']);
    await flush();
    // B (a device account, no wait) replaces A, which was never shown.
    const b = mod.showDappSignApproval({}, 'https://b.example', 'personal_sign', ['0xbbbb', '0xledger']);
    await flush();
    await expect(a).rejects.toMatchObject({ code: 4001 });
    statusA({ isUnlocked: true });
    await flush();
    expect(elements['dapp-sign-site'].textContent).toBe('https://b.example');
    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(JSON.stringify(executeSign.mock.calls[0])).toContain('0xbbbb');
    sign.resolve('0xsig');
    await expect(b).resolves.toBe('0xsig');
  });

  test("a replaced request's failed vault check paints nothing on its successor", async () => {
    const { mod, elements } = await loadDappSign();
    require('./wallet-utils.js').bypassUnlockGateForDevice.mockReturnValueOnce(false);
    let failA;
    window.identity = { getStatus: jest.fn(() => new Promise((_resolve, reject) => (failA = reject))) };
    const a = mod.showDappSignApproval({}, 'https://a.example', 'personal_sign', ['0xaaaa', '0xvault']);
    a.catch(() => {});
    await flush();
    // B (a device account) replaces A and shows, with no unlock section.
    mod.showDappSignApproval({}, 'https://b.example', 'personal_sign', ['0xbbbb', '0xledger']).catch(() => {});
    await flush();
    elements['dapp-sign-unlock'].classList.add('hidden');
    failA(new Error('status unavailable'));
    await flush();
    expect(elements['dapp-sign-unlock'].classList.contains('hidden')).toBe(true);
  });

  test('a message that cannot be displayed is refused and holds off nothing', async () => {
    const { mod, openApproval } = await loadDappSign();
    await expect(mod.showDappSignApproval({}, 'https://app.example', 'personal_sign', [12345, '0xledger'])).rejects.toThrow();

    const next = await openApproval();
    expect(next.settled.state).toBe('pending');
  });

  test('reject and back are inert while a Ledger signature is in flight', async () => {
    const { elements, sign, setSigningAutoApprove, openApproval } = await loadDappSign();
    const { settled, promise } = await openApproval();

    elements['dapp-sign-auto-approve'].checked = true;
    elements['dapp-sign-approve'].dispatch('click');
    await flush();

    expect(elements['dapp-sign-approve'].textContent).toBe('Confirm on your Ledger…');
    expect(elements['dapp-sign-reject'].disabled).toBe(true);
    expect(elements['dapp-sign-back'].disabled).toBe(true);

    elements['dapp-sign-reject'].dispatch('click');
    elements['dapp-sign-back'].dispatch('click');
    await flush();
    expect(settled.state).toBe('pending');

    sign.resolve('0xsignature');
    await promise;

    expect(settled).toMatchObject({ state: 'resolved', value: '0xsignature' });
    expect(setSigningAutoApprove).toHaveBeenCalledTimes(1);
    expect(elements['dapp-sign-auto-approve'].checked).toBe(false);
  });

  // #1622: the page waits on the prompt with no deadline; when its
  // document goes, the prompt goes with it instead of staying up to sign.
  test('its page going away withdraws the prompt with a 4001, signing nothing', async () => {
    const { mod, elements, openApproval, executeSign } = await loadDappSign();
    const webview = {};
    const { settled, promise } = await openApproval(webview);
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(false);

    mod.dismissDappSign(webview);
    await promise;

    expect(settled).toMatchObject({ state: 'rejected', value: { code: 4001 } });
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(true);
    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(executeSign).not.toHaveBeenCalled();
    // The screen is free for the next request.
    expect((await openApproval()).settled.state).toBe('pending');
  });

  test("another tab's page going away leaves the prompt alone", async () => {
    const { mod, elements, openApproval } = await loadDappSign();
    const { settled } = await openApproval({});

    mod.dismissDappSign({});
    await flush();

    expect(settled.state).toBe('pending');
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(false);
  });

  test('a signature already in flight is not recalled when its page goes away', async () => {
    const { mod, elements, sign, openApproval } = await loadDappSign();
    const webview = {};
    const { settled, promise } = await openApproval(webview);
    elements['dapp-sign-approve'].dispatch('click');
    await flush();

    mod.dismissDappSign(webview);
    await flush();
    expect(settled.state).toBe('pending');

    sign.resolve('0xsignature');
    await promise;
    expect(settled).toMatchObject({ state: 'resolved', value: '0xsignature' });
  });

  test('a second request cannot take the screen from an in-flight signature', async () => {
    const { elements, sign, openApproval } = await loadDappSign();
    const first = await openApproval();

    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(elements['dapp-sign-reject'].disabled).toBe(true);

    // The device prompt for the first message is still up: the newcomer is
    // refused rather than repainting the screen and re-enabling the way
    // out from under it.
    const second = await openApproval();
    expect(second.settled.state).toBe('rejected');
    expect(second.settled.value).toMatchObject({ code: -32002 });
    expect(elements['dapp-sign-reject'].disabled).toBe(true);
    expect(elements['dapp-sign-back'].disabled).toBe(true);
    expect(elements['dapp-sign-approve'].disabled).toBe(true);
    expect(elements['dapp-sign-approve'].textContent).toBe('Confirm on your Ledger…');

    elements['dapp-sign-reject'].dispatch('click');
    await flush();
    expect(first.settled.state).toBe('pending');

    sign.resolve('0xsignature');
    await first.promise;
    expect(first.settled).toMatchObject({ state: 'resolved', value: '0xsignature' });
  });

  // The per-module guard above only stops a second *signing* request. Every
  // other approval surface (dapp-tx, dapp-connect, x402, vault-unlock)
  // shares the same sidebar and takes it over via hideAllSubscreens(), so
  // the flight also has to hold the shared lock — that is what refuses
  // them while the device prompt is up.
  test('an in-flight signature holds the shared sidebar lock until it settles', async () => {
    const { elements, sign, openApproval } = await loadDappSign();
    // After loadDappSign's resetModules, so this is the same lock instance
    // the module under test holds.
    const flight = await import('./signature-flight.js');
    const { promise } = await openApproval();

    expect(flight.isSignatureInFlight()).toBe(false);

    elements['dapp-sign-approve'].dispatch('click');
    await flush();
    expect(flight.isSignatureInFlight()).toBe(true);

    sign.resolve('0xsignature');
    await promise;
    expect(flight.isSignatureInFlight()).toBe(false);
  });

  test('rejecting before confirming settles 4001 and enables no signing auto-approve', async () => {
    const { elements, setSigningAutoApprove, openApproval } = await loadDappSign();
    const { settled, promise } = await openApproval();

    elements['dapp-sign-auto-approve'].checked = true;
    elements['dapp-sign-reject'].dispatch('click');
    await promise;

    expect(settled.state).toBe('rejected');
    expect(settled.value).toMatchObject({ code: 4001 });
    expect(setSigningAutoApprove).not.toHaveBeenCalled();
    expect(elements['dapp-sign-auto-approve'].checked).toBe(false);
  });

  test.each([
    ['empty text', ''],
    ['empty hex', '0x'],
    ['odd-length hex', '0xabc'],
    ['non-hex characters', '0xdeadZZbeef'],
    // Not text at all (#1585): this used to throw `message.startsWith is
    // not a function`, which the page saw as an internal error.
    ['a number', 42],
    ['an object', { text: 'hi' }],
    ['bytes', new Uint8Array([1, 2, 3])],
  ])('refuses %s without showing an approval', async (_label, message) => {
    const { mod, elements, executeSign } = await loadDappSign();
    await expect(
      mod.showDappSignApproval({}, 'https://app.example', 'personal_sign', [message, '0xledger'])
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringMatching(
        /Empty messages cannot be signed|Invalid hex message|Message must be text/
      ),
    });
    expect(elements['sidebar-dapp-sign'].classList.contains('hidden')).toBe(true);
    expect(elements['dapp-sign-message'].textContent).toBeFalsy();
    expect(executeSign).not.toHaveBeenCalled();
  });

  test('valid hex is still decoded for display', async () => {
    const { mod, elements } = await loadDappSign();
    const pending = mod.showDappSignApproval({}, 'https://app.example', 'personal_sign', [
      '0x48656c6c6f',
      '0xledger',
    ]);
    await flush();
    expect(elements['dapp-sign-message'].textContent).toBe('Hello');
    elements['dapp-sign-reject'].dispatch('click');
    await expect(pending).rejects.toMatchObject({ code: 4001 });
  });
});

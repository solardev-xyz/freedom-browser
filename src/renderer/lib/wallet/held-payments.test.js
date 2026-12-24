const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

// The list's markup is rendered as a string; the fake DOM doesn't parse it,
// so these tests read the markup and drive the actions through
// handleAction (the e2e spec clicks the real buttons).

const ALICE = '0x1111111111111111111111111111111111111111';
const BOB = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const MINUTES_AGO = (n) => new Date(Date.now() - n * 60 * 1000).toISOString();

const IDS = [
  'held-payments-row',
  'held-payments-row-label',
  'held-payments-count',
  'sidebar-held-payments',
  'held-payments-message',
  'held-payments-list',
  'held-payments-back',
];

const flush = () => new Promise((resolve) => setImmediate(resolve));

function held(overrides = {}) {
  return {
    intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1a01',
    chainId: 100,
    sender: ALICE,
    nonce: 7,
    hash: `0x${'ab'.repeat(32)}`,
    state: 'held',
    kind: 'wallet-send',
    origin: null,
    walletIndex: 0,
    fields: {
      type: 0,
      to: BOB,
      value: '1500000000000000000',
      data: '0x',
      gasLimit: '21000',
      gasPrice: '1000000000',
    },
    createdAt: MINUTES_AGO(5),
    attention: 'refused',
    lastOutcome: { outcome: 'rejected', reasonClass: 'insufficient funds' },
    replacement: null,
    receipt: null,
    ...overrides,
  };
}

async function load(intents) {
  jest.resetModules();
  const elements = Object.fromEntries(
    IDS.map((id) => [
      id,
      createElement(
        'div',
        ['held-payments-row', 'sidebar-held-payments'].includes(id) ? { classes: ['hidden'] } : {}
      ),
    ])
  );
  global.document = createDocument({ elementsById: elements });
  const listeners = {};
  global.window = {
    addEventListener: jest.fn((type, listener) => {
      listeners[type] = listener;
    }),
    wallet: {
      intentsList: jest.fn().mockResolvedValue({ success: true, intents }),
      intentResend: jest.fn(),
      intentReplacementFees: jest.fn(),
      intentReplace: jest.fn(),
      intentClose: jest.fn(),
      onIntentsChanged: jest.fn((listener) => {
        listeners.intentsChanged = listener;
      }),
      confirmSigning: jest.fn().mockResolvedValue({ success: true, token: 'confirm-token' }),
    },
  };
  const vaultUnlock = { showVaultUnlock: jest.fn(async () => {}) };
  jest.doMock('./vault-unlock.js', () => vaultUnlock);
  global.__heldVaultUnlock = vaultUnlock;
  jest.doMock('./wallet-utils.js', () => ({
    ...jest.requireActual('./wallet-utils.js'),
    escapeHtml: (text) =>
      String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;'),
  }));
  const state = await import('./wallet-state.js');
  state.walletState.identityView = createElement('div');
  state.walletState.fullAddresses.wallet = ALICE;
  state.walletState.derivedWallets = [
    { index: 0, name: 'Main account', address: ALICE, type: 'mnemonic' },
    { index: 1000000, name: 'Ledger 1', address: BOB, type: 'ledger' },
  ];
  state.walletState.registeredChains = { 100: { name: 'Gnosis', nativeSymbol: 'xDAI' } };
  state.walletState.registeredTokens = {
    'gnosis-usdc': { chainId: 100, symbol: 'USDC', decimals: 6, address: TOKEN },
  };
  const flight = await import('./signature-flight.js');
  const mod = await import('./held-payments.js');
  mod.initHeldPayments();
  await flush();
  return { mod, elements, listeners, flight };
}

const markup = (elements) => elements['held-payments-list'].innerHTML;

afterEach(() => {
  jest.dontMock('./wallet-utils.js');
  delete global.document;
  delete global.window;
});

describe('payments waiting: the row and the list', () => {
  test('the row is hidden with nothing waiting', async () => {
    const { elements } = await load([held({ receipt: 'confirmed' })]);
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(true);
    expect(elements['held-payments-row-label'].textContent).toBe('Payments waiting');
  });

  // freedom-core #697: the list can be too large for one frame while the
  // core runs on. Unread is not empty: the row and the count stay as last
  // read, and the screen says the list may be out of date.
  test("a list that can't be read keeps the last one, and says so", async () => {
    const { mod, elements, listeners } = await load([held(), held({ intentId: 'b', nonce: 8 })]);
    expect(elements['held-payments-count'].textContent).toBe('2');
    window.wallet.intentsList.mockResolvedValue({ success: false, error: 'Too large' });
    listeners.intentsChanged();
    await flush();
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(false);
    expect(elements['held-payments-count'].textContent).toBe('2');
    expect(elements['held-payments-message'].textContent).toMatch(/couldn't read the payments waiting/);
    // Read again: the list and its usual text are back.
    window.wallet.intentsList.mockResolvedValue({ success: true, intents: [held()] });
    await mod.refreshHeldPayments();
    expect(elements['held-payments-count'].textContent).toBe('1');
    expect(elements['held-payments-message'].textContent).toMatch(/^These payments are signed/);
  });

  test('the row counts the waiting payments; a mined one no longer waits', async () => {
    const { elements, listeners } = await load([
      held(),
      held({ intentId: 'b', nonce: 8, attention: 'uncertain', receipt: 'confirmed' }),
    ]);
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(false);
    expect(elements['held-payments-count'].textContent).toBe('1');

    // The records change: the list is asked again.
    window.wallet.intentsList.mockResolvedValue({ success: true, intents: [] });
    listeners.intentsChanged();
    await flush();
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(true);
  });

  test('each payment says what it pays, from which account, where, at which nonce, and why it waits', async () => {
    const transfer =
      '0xa9059cbb' + BOB.slice(2).padStart(64, '0') + 2500000n.toString(16).padStart(64, '0');
    const { mod, elements } = await load([
      held({
        intentId: 'b',
        nonce: 9,
        attention: 'uncertain',
        lastOutcome: { outcome: 'uncertain' },
      }),
      held(),
      held({
        intentId: 'c',
        nonce: 8,
        kind: 'dapp-send',
        origin: 'https://app.example',
        fields: { ...held().fields, to: TOKEN, value: '0', data: transfer },
        attention: 'not-sent',
        lastOutcome: { outcome: 'not_sent' },
      }),
    ]);
    await mod.openHeldPayments();
    expect(elements['sidebar-held-payments'].classList.contains('hidden')).toBe(false);
    expect(elements['held-payments-message'].textContent).toContain('it can only be paid once');

    const html = markup(elements);
    // Oldest nonce first: the order the network takes them in.
    const order = ['nonce 7', 'nonce 8', 'nonce 9'].map((text) => html.indexOf(text));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('1.5 xDAI to 0x2222…2222');
    expect(html).toContain('2.5 USDC to 0x2222…2222');
    expect(html).toContain('Main account · Gnosis · nonce 7 · 5 minutes ago');
    expect(html).toContain('Requested by https://app.example');
    expect(html).toContain('The network refused it: insufficient funds');
    expect(html).toContain('Not sent; nothing left this computer');
    expect(html).toContain('Sent, waiting for confirmation');
    expect(html).not.toMatch(/please try again/i);
  });

  test('a payment offers a higher fee only where that is the fix', async () => {
    const { mod, elements } = await load([
      held({ intentId: 'a', nonce: 7 }),
      held({
        intentId: 'b',
        nonce: 8,
        replacement: 'replace',
        lastOutcome: { outcome: 'rejected', reasonClass: 'transaction underpriced' },
      }),
      held({ intentId: 'c', nonce: 9, replacement: 'speed-up', attention: 'uncertain' }),
    ]);
    await mod.openHeldPayments();
    const rows = markup(elements).split('data-intent=').slice(1);
    expect(rows.map((row) => (row.match(/data-action="(\w+)"/g) || []).join(' '))).toEqual([
      'data-action="resend"',
      'data-action="resend" data-action="replace"',
      'data-action="resend" data-action="replace"',
    ]);
    expect(rows[1]).toContain('Raise the fee');
    expect(rows[2]).toContain('Speed up');
  });
});

// Codex's twelfth review of #1599: the list holds the sidebar while it is
// read, before anything shows, so a site payment held back waits for it.
test('the list holds the sidebar while it is read, and lets go after', async () => {
  const { mod } = await load([held()]);
  const state = await import('./wallet-state.js');
  let answer;
  window.wallet.intentsList = jest.fn(() => new Promise((resolve) => (answer = resolve)));
  const opening = mod.openHeldPayments();
  await Promise.resolve();
  expect(state.sidebarClaimPending()).toBe(true);
  answer({ success: true, intents: [held()] });
  await opening;
  expect(state.sidebarClaimPending()).toBe(false);
});

describe('payments waiting: Send again', () => {
  test("the user's own payment is sent again at the press, as the held payment", async () => {
    const payment = held();
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    window.wallet.intentResend.mockResolvedValue({
      success: true,
      outcome: 'sent',
      hash: payment.hash,
    });

    await mod.handleAction('resend', payment);

    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('intent-resend', null, {
      intentId: payment.intentId,
      chainId: 100,
      sender: ALICE,
      nonce: 7,
      hash: payment.hash,
    });
    expect(window.wallet.intentResend).toHaveBeenCalledWith(payment.intentId, {
      confirmation: 'confirm-token',
    });
    expect(markup(elements)).toContain('Sent, waiting for confirmation');
  });

  // Codex's second review of #1599: an action's answer belongs to the visit
  // it was pressed in; a reopened list starts clear.
  test('a resend answering after the list was closed and reopened says nothing on the new visit, and leaves its rows free', async () => {
    const payment = held();
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    let answer;
    window.wallet.intentResend.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const resending = mod.handleAction('resend', payment);
    await flush();
    mod.closeHeldPayments();
    await mod.openHeldPayments();
    expect(markup(elements)).not.toContain('Sending again');
    answer({ success: false, error: 'An answer for the visit before' });
    await resending;
    await flush();
    expect(markup(elements)).not.toContain('An answer for the visit before');
    // The new visit's press is taken.
    window.wallet.intentResend.mockResolvedValue({ success: true, outcome: 'sent', hash: payment.hash });
    await mod.handleAction('resend', payment);
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(2);
  });

  test("a dApp's payment asks once more, naming the site and when, before it is sent again", async () => {
    const payment = held({
      kind: 'dapp-send',
      origin: 'https://app.example',
      createdAt: MINUTES_AGO(42),
    });
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();

    await mod.handleAction('resend', payment);
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(window.wallet.intentResend).not.toHaveBeenCalled();
    expect(markup(elements)).toContain(
      'Send the payment https://app.example requested 42 minutes ago again? It is the same signed payment.'
    );
    expect(markup(elements)).toContain('data-action="confirm-resend"');

    // Cancel sends nothing.
    await mod.handleAction('cancel', payment);
    expect(markup(elements)).not.toContain('confirm-resend');
    expect(window.wallet.intentResend).not.toHaveBeenCalled();

    await mod.handleAction('resend', payment);
    window.wallet.intentResend.mockResolvedValue({
      success: false,
      error: 'insufficient funds',
      outcome: 'rejected',
      reasonClass: 'insufficient funds',
    });
    await mod.handleAction('confirm-resend', payment);
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith(
      'intent-resend',
      null,
      expect.objectContaining({ intentId: payment.intentId })
    );
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(1);
    expect(markup(elements)).toContain('The network refused it: insufficient funds');
  });

  test("a stale confirmation (a replacement changed the hash) is minted again against main's hash", async () => {
    const payment = held();
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    const replaced = { ...payment, hash: `0x${'cd'.repeat(32)}` };
    window.wallet.intentResend
      .mockResolvedValueOnce({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
        error: 'Signing was not confirmed',
        intentId: payment.intentId,
        intent: replaced,
      })
      .mockResolvedValueOnce({ success: true, outcome: 'sent', hash: replaced.hash });
    await mod.handleAction('resend', payment);
    const hashes = window.wallet.confirmSigning.mock.calls
      .filter(([kind]) => kind === 'intent-resend')
      .map(([, , binding]) => binding.hash);
    expect(hashes).toEqual([payment.hash, replaced.hash]);
    expect(markup(elements)).toContain('Sent, waiting for confirmation');
  });

  test('a stale confirmation is asked again only when the payment was replaced (APS-4)', async () => {
    const payment = held();
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    const stale = (intent) => ({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
      error: 'Signing was not confirmed',
      intentId: payment.intentId,
      intent,
    });
    const resendHashes = () =>
      window.wallet.confirmSigning.mock.calls.filter(([kind]) => kind === 'intent-resend').map(([, , binding]) => binding.hash);
    // Lapsed with nothing changed: no second prompt the user didn't cause.
    window.wallet.intentResend.mockResolvedValueOnce(stale({ ...payment }));
    await mod.handleAction('resend', payment);
    expect(resendHashes()).toEqual([payment.hash]);
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(1);
    expect(markup(elements)).toContain('Signing was not confirmed');
    // Replaced meanwhile: asked again once, for main's latest transaction
    // (whose prompt says why).
    const replaced = { ...payment, hash: `0x${'cd'.repeat(32)}` };
    window.wallet.intentResend
      .mockResolvedValueOnce(stale(replaced))
      .mockResolvedValueOnce(stale({ ...replaced, hash: `0x${'ef'.repeat(32)}` }));
    await mod.handleAction('resend', payment);
    expect(resendHashes()).toEqual([payment.hash, payment.hash, replaced.hash]);
    expect(window.wallet.intentResend).toHaveBeenCalledTimes(3);
  });

  test('a confirmation main refuses to mint sends nothing', async () => {
    const payment = held();
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    window.wallet.confirmSigning.mockResolvedValue({ success: false, error: 'Invalid hash' });
    await mod.handleAction('resend', payment);
    expect(window.wallet.intentResend).not.toHaveBeenCalled();
    expect(markup(elements)).toContain('Invalid hash');
  });
});

describe('payments waiting: replacing with a higher fee', () => {
  test('the new fee is shown, and Confirm signs the same payment with it, confirmed as such', async () => {
    const payment = held({
      walletIndex: 1000000,
      sender: BOB,
      replacement: 'replace',
      lastOutcome: { outcome: 'rejected', reasonClass: 'transaction underpriced' },
    });
    const { mod, elements, flight } = await load([payment]);
    await mod.openHeldPayments();
    window.wallet.intentReplacementFees.mockResolvedValue({
      success: true,
      fees: { gasPrice: '2000000000' },
    });

    await mod.handleAction('replace', payment);
    expect(window.wallet.intentReplacementFees).toHaveBeenCalledWith(payment.intentId);
    // 21000 gas at 2 gwei.
    expect(markup(elements)).toContain('New network fee: up to 0.000042 xDAI');
    expect(markup(elements)).toContain('Only one of the two can go through.');
    expect(window.wallet.intentReplace).not.toHaveBeenCalled();

    let flightDuringReplace;
    window.wallet.intentReplace.mockImplementation(async () => {
      flightDuringReplace = flight.isSignatureInFlight();
      // A device signature owns the sidebar: Back does nothing meanwhile.
      mod.closeHeldPayments();
      return { success: true, replaced: true, outcome: 'sent' };
    });
    await mod.handleAction('confirm-replace', payment);

    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('intent-replace', null, {
      intentId: payment.intentId,
      chainId: 100,
      sender: BOB,
      nonce: 7,
      to: BOB,
      value: '1500000000000000000',
      data: '0x',
      gasLimit: '21000',
      gasPrice: '2000000000',
    });
    expect(window.wallet.intentReplace).toHaveBeenCalledWith(
      payment.intentId,
      { gasPrice: '2000000000' },
      { confirmation: 'confirm-token' }
    );
    expect(flightDuringReplace).toBe(true);
    expect(flight.isSignatureInFlight()).toBe(false);
    expect(elements['sidebar-held-payments'].classList.contains('hidden')).toBe(false);
    expect(markup(elements)).toContain('Replaced with a higher fee');
  });

  test('a refused replacement says why and releases the sidebar', async () => {
    const payment = held({ replacement: 'speed-up', attention: 'uncertain' });
    const { mod, elements, flight } = await load([payment]);
    await mod.openHeldPayments();
    window.wallet.intentReplacementFees.mockResolvedValue({
      success: true,
      fees: { maxFeePerGas: '3000000000', maxPriorityFeePerGas: '1100000000' },
    });
    await mod.handleAction('replace', payment);
    window.wallet.intentReplace.mockResolvedValue({
      success: false,
      error: 'A replacement must raise the fee by at least 10%.',
      code: 'INTENT_FEE_TOO_LOW',
    });
    await mod.handleAction('confirm-replace', payment);
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith(
      'intent-replace',
      null,
      expect.objectContaining({ maxFeePerGas: '3000000000', maxPriorityFeePerGas: '1100000000' })
    );
    expect(markup(elements)).toContain('A replacement must raise the fee by at least 10%.');
    expect(flight.isSignatureInFlight()).toBe(false);
  });
});

describe('payments waiting: the fee check on a replacement (design 0005, A)', () => {
  const ABOVE = {
    maxCost: '420000000000000',
    comparable: true,
    ratio: '20',
    above: true,
    autoApprove: false,
  };

  async function offered(feeCheck) {
    const payment = held({ replacement: 'speed-up', attention: 'uncertain' });
    const loaded = await load([payment]);
    await loaded.mod.openHeldPayments();
    window.wallet.intentReplacementFees.mockResolvedValue({
      success: true,
      fees: { gasPrice: '2000000000' },
    });
    window.wallet.feeCheck = jest.fn().mockResolvedValue({ success: true, feeCheck });
    window.wallet.intentReplace.mockResolvedValue({
      success: true,
      replaced: true,
      outcome: 'sent',
    });
    await loaded.mod.handleAction('replace', payment);
    return { ...loaded, payment };
  }

  test('the raised fees are judged as any other: how they compare is shown', async () => {
    const { elements, payment, mod } = await offered({
      maxCost: '42000000000000',
      comparable: true,
      ratio: '1.1',
      above: false,
      autoApprove: true,
    });
    expect(window.wallet.feeCheck).toHaveBeenCalledWith({
      chainId: 100,
      gasLimit: '21000',
      gasPrice: '2000000000',
    });
    expect(markup(elements)).toContain(
      'New network fee: up to 0.000042 xDAI. The same payment, signed again with a higher fee. ' +
        "Only one of the two can go through. About 1.1× today's network fee."
    );
    await mod.handleAction('confirm-replace', payment);
    expect(window.wallet.confirmSigning.mock.calls[0]).toHaveLength(3);
    expect(window.wallet.intentReplace).toHaveBeenCalled();
  });

  test('raised fees far above today’s go to the approvals panel at the first press (APS-4)', async () => {
    const { elements, payment, mod } = await offered(ABOVE);
    expect(markup(elements)).toContain('safe-signing-row-note warning');
    // The verdict still shows, and nothing here asks again.
    expect(markup(elements)).toContain("This network fee is 20× today's network fee.");
    expect(markup(elements)).not.toContain('Send anyway');
    await mod.handleAction('confirm-replace', payment);
    // One press, and no acknowledgement of the chrome's: the panel asks,
    // twice for such a fee, itself.
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(1);
    expect(window.wallet.confirmSigning.mock.calls[0]).toHaveLength(3);
    expect(window.wallet.confirmSigning.mock.calls[0][0]).toBe('intent-replace');
    expect(window.wallet.intentReplace).toHaveBeenCalledTimes(1);
  });

  test('raised fees newly above at the press: nothing signed, and the step shows main\'s verdict', async () => {
    const { elements, payment, mod } = await offered({ ...ABOVE, ratio: '1', above: false });
    window.wallet.confirmSigning.mockResolvedValueOnce({
      success: false,
      code: 'FEE_CHECK_ASK_AGAIN',
      error: "The network fee is 20× today's network fee. Confirm it again to send.",
      feeCheck: { ...ABOVE, askAgain: true },
    });
    await mod.handleAction('confirm-replace', payment);
    expect(window.wallet.intentReplace).not.toHaveBeenCalled();
    expect(markup(elements)).toContain("This network fee is 20× today's network fee.");
    expect(markup(elements)).not.toContain('Send anyway');
    // The next press goes on to main, which asks in the panel.
    await mod.handleAction('confirm-replace', payment);
    expect(window.wallet.confirmSigning).toHaveBeenCalledTimes(2);
    expect(window.wallet.confirmSigning.mock.calls[1]).toHaveLength(3);
    expect(window.wallet.intentReplace).toHaveBeenCalledTimes(1);
  });
});

describe('payments waiting: what a new send waits behind (D11)', () => {
  test('the earliest of the account’s payments on the chain that leaves a gap', async () => {
    const { mod } = await load([
      held({ intentId: 'other-chain', chainId: 1, nonce: 1 }),
      held({ intentId: 'other-account', sender: BOB, nonce: 2 }),
      held({ intentId: 'uncertain', nonce: 3, attention: 'uncertain' }),
      held({ intentId: 'mined', nonce: 4, receipt: 'confirmed' }),
      held({ intentId: 'recovered', nonce: 6, attention: 'pending' }),
      held({ intentId: 'refused', nonce: 5 }),
    ]);
    await expect(
      mod.waitingPaymentBehind(100, ALICE.toUpperCase().replace('0X', '0x'))
    ).resolves.toMatchObject({
      intentId: 'refused',
    });
    await expect(mod.waitingPaymentBehind(1, BOB)).resolves.toBeNull();
    // A list that can't be read is the last one read, not none (an answer
    // too large for one frame, freedom-core #697): its gap still stands.
    window.wallet.intentsList.mockRejectedValue(new Error('no main'));
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({ intentId: 'refused' });
    window.wallet.intentsList.mockResolvedValue({ success: false, error: 'Too large' });
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({ intentId: 'refused' });
    // The last read is the send review's own too, not only the sidebar's:
    // a gap it saw stands when the next read fails, and one it saw closed
    // stays closed.
    window.wallet.intentsList.mockResolvedValue({
      success: true,
      intents: [held({ intentId: 'later', nonce: 9 })],
    });
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({ intentId: 'later' });
    window.wallet.intentsList.mockResolvedValue({ success: false, error: 'Too large' });
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({ intentId: 'later' });
    window.wallet.intentsList.mockResolvedValue({ success: true, intents: [] });
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toBeNull();
    window.wallet.intentsList.mockRejectedValue(new Error('no main'));
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toBeNull();
  });
});

describe('payments waiting: amounts', () => {
  test('what a payment pays is exact, and its maximum fee is never understated', async () => {
    const payment = held({ fields: { ...held().fields, value: '1' }, replacement: 'speed-up' });
    const { mod, elements } = await load([payment]);
    expect(mod.describePayment(payment)).toBe('0.000000000000000001 xDAI to 0x2222…2222');

    await mod.openHeldPayments();
    // 21000 gas at 1.1 gwei and 1 wei: 23100.000021 gwei, shown as 23101.
    window.wallet.intentReplacementFees.mockResolvedValue({
      success: true,
      fees: { gasPrice: '1100000001' },
    });
    await mod.handleAction('replace', payment);
    expect(markup(elements)).toContain('New network fee: up to 0.000023101 xDAI');
  });
});

// #710 review: the list is fetched before it opens; meanwhile another
// screen, or a device prompt, may have taken the sidebar.
describe('payments waiting: opening the list', () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };
  const shown = (elements) => !elements['sidebar-held-payments'].classList.contains('hidden');

  async function delayedOpening(intents) {
    const loaded = await load(intents);
    const reply = deferred();
    window.wallet.intentsList.mockReturnValueOnce(reply.promise);
    const opening = loaded.mod.openHeldPayments();
    await flush();
    return { ...loaded, opening, release: () => reply.resolve({ success: true, intents }) };
  }

  test('not while a device signature owns the sidebar', async () => {
    const { mod, elements, flight } = await load([held()]);
    const token = {};
    flight.beginSignatureFlight(token);
    await mod.openHeldPayments();
    expect(shown(elements)).toBe(false);
    flight.endSignatureFlight(token);
    await mod.openHeldPayments();
    expect(shown(elements)).toBe(true);
  });

  test('a late list after a device signature began opens nothing', async () => {
    const { elements, flight, opening, release } = await delayedOpening([held()]);
    flight.beginSignatureFlight({});
    release();
    await opening;
    expect(shown(elements)).toBe(false);
  });

  test('a late list after another screen took the sidebar opens nothing', async () => {
    const { elements, opening, release } = await delayedOpening([held()]);
    const state = await import('./wallet-state.js');
    // The Send screen opens: it hides the identity view.
    state.walletState.identityView.classList.add('hidden');
    release();
    await opening;
    expect(shown(elements)).toBe(false);
  });

  // Codex round 18 on #1571: the home showing again at the answer doesn't
  // mean nothing happened meanwhile; Receive took the sidebar (through the
  // one handoff) and the user came back.
  test('a late list after another screen took the sidebar and closed again opens nothing', async () => {
    const { elements, opening, release } = await delayedOpening([held()]);
    document.documentElement = { getAttribute: () => 'dark' };
    global.getComputedStyle = () => ({ getPropertyValue: () => '' });
    window.wallet.generateQR = jest.fn().mockResolvedValue({ success: true, dataUrl: 'data:qr' });
    const receive = await import('./receive.js');
    await receive.openReceive();
    receive.closeReceive();
    const state = await import('./wallet-state.js');
    expect(state.walletState.identityView.classList.contains('hidden')).toBe(false);
    release();
    await opening;
    expect(shown(elements)).toBe(false);
    delete global.getComputedStyle;
  });

  // Codex round 19 on #1599, finding 9: an older list read finishing last
  // doesn't replace what a newer one painted.
  test("an older list read that answers last doesn't replace the newer list or its badge", async () => {
    const { mod, elements } = await load([held()]);
    const older = deferred();
    window.wallet.intentsList.mockReturnValueOnce(older.promise).mockResolvedValueOnce({ success: true, intents: [] });
    const first = mod.refreshHeldPayments();
    await mod.refreshHeldPayments();
    expect(elements['held-payments-count'].textContent).toBe('0');
    older.resolve({ success: true, intents: [held(), held({ intentId: 'another', nonce: 8 })] });
    await first;
    expect(elements['held-payments-count'].textContent).toBe('0');
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(true);
  });

  test('a late list for an opening called off (Back, or a screen hider) opens nothing', async () => {
    const first = await delayedOpening([held()]);
    first.mod.closeHeldPayments();
    first.release();
    await first.opening;
    expect(shown(first.elements)).toBe(false);

    const second = await delayedOpening([held()]);
    const state = await import('./wallet-state.js');
    state.hideAllSubscreens();
    second.release();
    await second.opening;
    expect(shown(second.elements)).toBe(false);
  });
});

// PR 7: what the finality tracker's reads saw of a payment recovered after
// a restart.
describe('payments waiting: after a restart', () => {
  test('one the reads show is not on chain says so, offers a speed-up, and leaves a gap', async () => {
    const recovered = held({
      attention: 'absent',
      observed: 'absent',
      lastOutcome: null,
      replacement: 'speed-up',
    });
    const { mod, elements } = await load([recovered]);
    await mod.openHeldPayments();
    expect(markup(elements)).toContain('Not on chain yet');
    expect(markup(elements)).toContain('Speed up');
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({
      intentId: recovered.intentId,
    });
  });

  test('one still unread says Pending', async () => {
    const { mod, elements } = await load([
      held({ attention: 'pending', observed: null, lastOutcome: null }),
    ]);
    await mod.openHeldPayments();
    expect(markup(elements)).toContain('Pending');
  });
});

// #712 review: a payment whose settling evidence lies deeper than the
// verifiable depth stays waiting, and says why.
test('a payment too old to verify on chain says so', async () => {
  const { mod, elements } = await load([
    held({ attention: 'pending', observed: 'unverifiable', lastOutcome: null }),
  ]);
  await mod.openHeldPayments();
  expect(markup(elements)).toContain('Too old to check on chain');
});

// freedom-core design 0005, "State history" (#94).
describe("payments waiting: Couldn't confirm", () => {
  const HASH_A = `0x${'a1'.repeat(32)}`;
  const HASH_B = `0x${'b2'.repeat(32)}`;
  const unconfirmed = (closable, overrides = {}) =>
    held({
      attention: 'uncertain',
      lastOutcome: { outcome: 'uncertain' },
      replacement: closable ? null : 'speed-up',
      hash: HASH_B,
      couldntConfirm: {
        since: Date.now() - 25 * 60 * 60 * 1000,
        closable,
        hashes: [
          { hash: HASH_A, explorerUrl: `https://gnosisscan.io/tx/${HASH_A}` },
          { hash: HASH_B, explorerUrl: null },
        ],
      },
      ...overrides,
    });
  // The text closing asks the user to confirm, pinned (design 0005).
  const CLOSE_TEXT =
    "We couldn't confirm whether this payment went through. It can no longer be sent. " +
    'Check the explorer to see what happened.';

  test('shown with its nonce and its hashes, each with an explorer link; once its place is used, it can only be closed', async () => {
    const { mod, elements } = await load([unconfirmed(true)]);
    await mod.openHeldPayments();
    const html = markup(elements);
    expect(html).toContain("Couldn't confirm");
    expect(html).toContain('nonce 7');
    expect(html).toContain(`title="${HASH_A}"`);
    expect(html).toContain(`title="${HASH_B}"`);
    // One link: the other hash has none. Its address is set as a property
    // once rendered (the e2e spec follows it).
    expect(html.match(/data-explorer="0"/g)).toHaveLength(1);
    expect(html).not.toContain('data-explorer="1"');
    expect(html).not.toContain('gnosisscan.io');
    expect(html).toContain('data-action="close"');
    expect(html).not.toContain('data-action="resend"');
    expect(html).not.toContain('data-action="replace"');
  });

  test('one whose place is used leaves no gap a new send would wait behind; one unread still does', async () => {
    // Recovered after a restart, its fate otherwise unknown: a gap (D11).
    const used = unconfirmed(true, { attention: 'pending', lastOutcome: null });
    const unread = unconfirmed(false, {
      intentId: '7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1a02',
      nonce: 8,
      attention: 'pending',
      lastOutcome: null,
    });
    const { mod } = await load([used, unread]);
    await expect(mod.waitingPaymentBehind(100, ALICE)).resolves.toMatchObject({
      intentId: unread.intentId,
    });
  });

  test("with its place in the queue unread, it is shown but can't be closed, and is still offered sending again", async () => {
    const { mod, elements } = await load([unconfirmed(false)]);
    await mod.openHeldPayments();
    const html = markup(elements);
    expect(html).toContain("Couldn't confirm");
    expect(html).toContain(`title="${HASH_A}"`);
    expect(html).not.toContain('data-action="close"');
    expect(html).toContain('data-action="resend"');
    expect(html).toContain('data-action="replace"');
    // Not closable from here either.
    await mod.handleAction('close', unconfirmed(false));
    expect(markup(elements)).not.toContain(CLOSE_TEXT);
  });

  test('an unmined payment is not shown as one, and is offered sending again and a replacement', async () => {
    const { mod, elements } = await load([
      held({ attention: 'absent', observed: 'absent', replacement: 'speed-up' }),
    ]);
    await mod.openHeldPayments();
    const html = markup(elements);
    expect(html).not.toContain("Couldn't confirm");
    expect(html).toContain('data-action="resend"');
    expect(html).toContain('Speed up');
  });

  test('closing asks once more, saying it proves nothing about the payment; confirmed, it is closed as the payment and hashes shown', async () => {
    const payment = unconfirmed(true);
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    await mod.handleAction('close', payment);
    expect(markup(elements)).toContain(CLOSE_TEXT);
    expect(markup(elements)).toContain('data-action="confirm-close"');
    expect(window.wallet.intentClose).not.toHaveBeenCalled();

    window.wallet.intentClose.mockResolvedValue({ success: true, intentId: payment.intentId });
    window.wallet.intentsList.mockResolvedValue({ success: true, intents: [] });
    await mod.handleAction('confirm-close', payment);
    expect(window.wallet.confirmSigning).toHaveBeenCalledWith('intent-close', null, {
      intentId: payment.intentId,
      chainId: 100,
      sender: ALICE,
      nonce: 7,
      hashes: [HASH_A, HASH_B],
    });
    expect(window.wallet.intentClose).toHaveBeenCalledWith(payment.intentId, {
      confirmation: 'confirm-token',
    });
    expect(elements['held-payments-row'].classList.contains('hidden')).toBe(true);
  });

  test('a close main refuses says why, and the payment stays', async () => {
    const payment = unconfirmed(true);
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    await mod.handleAction('close', payment);
    window.wallet.intentClose.mockResolvedValue({
      success: false,
      error: 'The payment changed since it was shown; it was not closed. Check it again.',
      code: 'INTENT_CHANGED',
    });
    await mod.handleAction('confirm-close', payment);
    expect(markup(elements)).toContain('The payment changed since it was shown');
    expect(markup(elements)).toContain('data-action="close"');
  });

  test('cancel closes nothing', async () => {
    const payment = unconfirmed(true);
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    await mod.handleAction('close', payment);
    await mod.handleAction('cancel', payment);
    expect(markup(elements)).not.toContain(CLOSE_TEXT);
    expect(window.wallet.intentClose).not.toHaveBeenCalled();
  });

  test('an explorer address that is not a web address gets no link', async () => {
    const payment = unconfirmed(true);
    payment.couldntConfirm.hashes[0].explorerUrl = 'javascript:alert(1)';
    const { mod, elements } = await load([payment]);
    await mod.openHeldPayments();
    expect(markup(elements)).not.toContain('data-explorer');
    expect(markup(elements)).not.toContain('javascript:');
  });

  test('the texts', async () => {
    const texts = await import('./intent-texts.js');
    expect(texts.COULDNT_CONFIRM.confirmClose).toBe(CLOSE_TEXT);
    expect(texts.LABELS.couldntConfirm).toBe("Couldn't confirm");
    expect(
      texts.attentionText({ couldntConfirm: { closable: false }, observed: 'unverifiable' })
    ).toBe("Couldn't confirm");
  });
});

// A Safe's held activation on the identity core's Safe backend (freedom-core
// design 0016, C1; SAFE-3's PR 7): its speed-up is the activation's own, the
// core's deployment at its quote signed at the held nonce.
describe("payments waiting: a Safe's held activation on the core", () => {
  const activation = (overrides = {}) =>
    held({
      intentId: 'deploy',
      kind: 'safe-deploy',
      walletIndex: null,
      attention: 'uncertain',
      lastOutcome: { outcome: 'uncertain', reasonClass: null },
      replacement: 'speed-up',
      safeActivation: 9,
      fields: { type: 2, to: TOKEN, value: '0', data: '0x1688f0b9', gasLimit: '300000', maxFeePerGas: '2', maxPriorityFeePerGas: '1' },
      ...overrides,
    });

  test('Speed up asks once, then activates again with speedUp: no intent-replace token, no fees of main\'s', async () => {
    const payment = activation();
    const { mod, elements } = await load([payment]);
    window.wallet.activateSafe = jest.fn().mockResolvedValue({ success: true, safeAddress: TOKEN, hash: '0x' + 'cd'.repeat(32) });
    await mod.openHeldPayments();
    expect(markup(elements)).toContain('Speed up');
    await mod.handleAction('replace', payment);
    expect(window.wallet.intentReplacementFees).not.toHaveBeenCalled();
    expect(markup(elements)).toContain("signed again at today's network fee");
    expect(markup(elements)).toContain('data-action="confirm-activation"');
    await mod.handleAction('confirm-activation', payment);
    expect(window.wallet.activateSafe).toHaveBeenCalledWith(9, { speedUp: true });
    expect(window.wallet.confirmSigning).not.toHaveBeenCalled();
    expect(window.wallet.intentReplace).not.toHaveBeenCalled();
    expect(markup(elements)).toContain('Replaced with a higher fee');
  });

  // Codex round 3 on #1563: a locked vault offers the standard unlock, then
  // the speed-up again, as the other wallet flows do; a cancelled unlock
  // says nothing.
  test('a locked vault: the unlock, then the speed-up again; cancelled, nothing is said', async () => {
    const payment = activation();
    const { mod, elements } = await load([payment]);
    const locked = { success: false, code: 'VAULT_LOCKED', error: 'Vault is locked' };
    window.wallet.activateSafe = jest
      .fn()
      .mockResolvedValueOnce(locked)
      .mockResolvedValueOnce({ success: true, safeAddress: TOKEN, hash: '0x' + 'cd'.repeat(32) });
    await mod.openHeldPayments();
    await mod.handleAction('replace', payment);
    await mod.handleAction('confirm-activation', payment);
    expect(global.__heldVaultUnlock.showVaultUnlock).toHaveBeenCalledTimes(1);
    expect(window.wallet.activateSafe.mock.calls).toEqual([
      [9, { speedUp: true }],
      [9, { speedUp: true }],
    ]);
    expect(markup(elements)).toContain('Replaced with a higher fee');

    window.wallet.activateSafe = jest.fn().mockResolvedValue(locked);
    global.__heldVaultUnlock.showVaultUnlock.mockRejectedValueOnce({ code: 4001 });
    await mod.handleAction('replace', payment);
    await mod.handleAction('confirm-activation', payment);
    expect(window.wallet.activateSafe).toHaveBeenCalledTimes(1);
    expect(markup(elements)).not.toContain('Vault is locked');
  });

  // Codex round 4 on #1563: the unlock takes the sidebar as vault-unlock.js
  // does (the real screen hiders, then the identity view on its close): the
  // list comes back after it, showing how the speed-up went. An account
  // already activated says so, not "replaced".
  test('after the unlock the list comes back with the outcome; an account already activated says so', async () => {
    const payment = activation();
    const { mod, elements } = await load([payment]);
    const state = await import('./wallet-state.js');
    global.__heldVaultUnlock.showVaultUnlock.mockImplementationOnce(async () => {
      state.hideAllSubscreens();
      state.walletState.identityView.classList.add('hidden');
      // Unlocked: the unlock screen closes onto the identity view.
      state.walletState.identityView.classList.remove('hidden');
    });
    window.wallet.activateSafe = jest
      .fn()
      .mockResolvedValueOnce({ success: false, code: 'VAULT_LOCKED', error: 'Vault is locked' })
      .mockResolvedValueOnce({ success: false, code: 'INTENT_FEE_TOO_LOW', error: 'too low' });
    await mod.openHeldPayments();
    await mod.handleAction('replace', payment);
    await mod.handleAction('confirm-activation', payment);
    expect(window.wallet.activateSafe).toHaveBeenCalledTimes(2);
    expect(elements['sidebar-held-payments'].classList.contains('hidden')).toBe(false);
    expect(state.walletState.identityView.classList.contains('hidden')).toBe(true);
    expect(markup(elements)).toContain("isn't high enough yet to speed this activation up");

    window.wallet.activateSafe = jest.fn().mockResolvedValue({ success: true, safeAddress: TOKEN, alreadyDeployed: true });
    await mod.handleAction('replace', payment);
    await mod.handleAction('confirm-activation', payment);
    expect(markup(elements)).toContain('This account is already activated: nothing was sent.');
    expect(markup(elements)).not.toContain('Replaced with a higher fee');
  });

  test("a fee not high enough yet says so; nothing else is offered in its place", async () => {
    const payment = activation();
    const { mod, elements } = await load([payment]);
    window.wallet.activateSafe = jest
      .fn()
      .mockResolvedValue({ success: false, code: 'INTENT_FEE_TOO_LOW', error: 'A replacement must raise the fee by at least 10%.' });
    await mod.openHeldPayments();
    await mod.handleAction('replace', payment);
    await mod.handleAction('confirm-activation', payment);
    expect(markup(elements)).toContain("isn't high enough yet to speed this activation up");
    expect(window.wallet.intentReplace).not.toHaveBeenCalled();
  });
});

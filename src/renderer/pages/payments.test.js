const {
  runPageScript,
  flush: flushPromises,
} = require('../../../test/helpers/page-script-harness');

function createPayment(overrides = {}) {
  return {
    kind: 'x402',
    origin: 'https://pay.example',
    amount: '2500000',
    asset: '0xUSDC',
    chainId: 8453,
    status: 'settled',
    toAddress: '0x1111111111111111111111111111111111111111',
    fromAddress: '0x2222222222222222222222222222222222222222',
    txHash: '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    url: 'https://pay.example/article',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

async function runPaymentsPage(options = {}) {
  let paymentRecordedHandler = null;

  const freedomAPI = {
    getNetworkConfig: jest.fn().mockResolvedValue({
      success: true,
      networks: options.networks || {
        8453: {
          name: 'Base',
          shortName: 'Base',
          blockExplorer: 'https://basescan.org',
        },
      },
    }),
    getTokens: jest.fn().mockResolvedValue({
      success: true,
      tokens: {
        '8453:0xUSDC': { symbol: 'USDC', decimals: 6 },
      },
    }),
    getPayments: jest.fn().mockResolvedValue({
      success: true,
      payments: options.payments || [createPayment()],
    }),
    clearPayments: jest.fn().mockResolvedValue({ success: true }),
    onPaymentRecorded: jest.fn((handler) => {
      paymentRecordedHandler = handler;
    }),
  };
  const confirm = jest.fn(() => true);
  const page = await runPageScript('payments', {
    ids: {
      results: 'div',
      stats: 'p',
      'search-input': 'input',
      'kind-select': 'select',
      'chain-select': 'select',
      'clear-btn': 'button',
    },
    freedomAPI,
    confirm,
  });

  return {
    ...page,
    confirm,
    freedomAPI,
    getPaymentRecordedHandler: () => paymentRecordedHandler,
  };
}

describe('payments internal page', () => {
  test('renders payment history rows and applies client and server-side filters', async () => {
    const ctx = await runPaymentsPage();

    expect(ctx.elements.stats.textContent).toBe('1 payment');
    expect(ctx.elements.results.textContent).toContain('https://pay.example');
    expect(ctx.elements.results.textContent).toContain('2.5');
    expect(ctx.elements.results.textContent).toContain('USDC');
    expect(ctx.elements.results.querySelector('.tx-link').href).toBe(
      `https://basescan.org/tx/${createPayment().txHash}`
    );

    ctx.elements['search-input'].value = 'nomatch';
    await ctx.elements['search-input'].fire('input');

    expect(ctx.elements.stats.textContent).toBe('0 of 1 payment');
    expect(ctx.elements.results.textContent).toContain('No payments match your filters');

    ctx.elements['search-input'].value = 'pay.example';
    await ctx.elements['search-input'].fire('input');
    expect(ctx.elements.stats.textContent).toBe('1 payment');

    ctx.elements['kind-select'].value = 'x402';
    await ctx.elements['kind-select'].fire('change');
    await flushPromises();
    expect(ctx.freedomAPI.getPayments).toHaveBeenLastCalledWith({
      kind: 'x402',
      chainId: undefined,
      limit: 500,
    });

    ctx.elements['chain-select'].value = '8453';
    await ctx.elements['chain-select'].fire('change');
    await flushPromises();
    expect(ctx.freedomAPI.getPayments).toHaveBeenLastCalledWith({
      kind: 'x402',
      chainId: 8453,
      limit: 500,
    });
  });

  test('clears history and refreshes after payment mutation broadcasts', async () => {
    const ctx = await runPaymentsPage();

    await ctx.elements['clear-btn'].fire('click');
    await flushPromises();

    expect(ctx.confirm).toHaveBeenCalledWith('Clear all payment history? This cannot be undone.');
    expect(ctx.freedomAPI.clearPayments).toHaveBeenCalled();
    expect(ctx.elements.stats.textContent).toBe('0 payments');
    expect(ctx.elements.results.textContent).toContain('No payments yet');

    ctx.freedomAPI.getPayments.mockClear();
    ctx.getPaymentRecordedHandler()();
    expect(ctx.timers).toHaveLength(1);

    await ctx.timers[0]();
    await flushPromises();

    expect(ctx.freedomAPI.getPayments).toHaveBeenCalledWith({
      kind: undefined,
      chainId: undefined,
      limit: 500,
    });
  });
});

// A payment with no asset moved the chain's own coin: it shows in that
// coin, not as "-- native".
describe('native-coin payments', () => {
  const NETWORKS = {
    1: { name: 'Ethereum', shortName: 'ETH', nativeSymbol: 'ETH' },
    100: { name: 'Gnosis Chain', shortName: 'GNO', nativeSymbol: 'xDAI' },
    4242: {
      name: 'Custom',
      nativeSymbol: 'CST',
      nativeCurrency: { name: 'Custom', symbol: 'CST', decimals: 6 },
    },
    5151: { name: 'No symbol' },
  };

  async function amountOf(payment) {
    const ctx = await runPaymentsPage({ networks: NETWORKS, payments: [payment] });
    return ctx.elements.results.querySelector('td.amount');
  }

  test.each([
    [1, '100000000000000000', '0.1', 'ETH'],
    [100, '1000000000000000', '0.001', 'xDAI'],
    [4242, '2500000', '2.5', 'CST'],
  ])('on chain %s, %s shows as %s %s', async (chainId, amount, pretty, symbol) => {
    const td = await amountOf(createPayment({ kind: 'dapp-send', asset: null, chainId, amount }));
    expect(td.querySelector('.amount-asset').textContent).toBe(symbol);
    expect(td.textContent).toBe(`${pretty}${symbol}`);
  });

  test('a chain that names no coin keeps the placeholder', async () => {
    const td = await amountOf(
      createPayment({ kind: 'dapp-send', asset: null, chainId: 5151, amount: '1' })
    );
    expect(td.textContent).toBe('--native');
  });
});

// D10: a wallet payment settled at the finalized block shows the wallet's
// label, and "Taken" says what it means. The page script can't import
// lib/wallet/intent-texts.js, so these tests hold its copy equal.
describe('payments settled at the finalized block', () => {
  const {
    LABELS,
    TAKEN_EXPLANATION,
    CLOSED_EXPLANATION,
  } = require('../lib/wallet/intent-texts.js');

  const settled = (label, overrides = {}) =>
    createPayment({
      kind: 'wallet-send',
      origin: null,
      status:
        { paid: 'confirmed', failed: 'failed', taken: 'taken', closed: 'unconfirmed' }[label] ??
        'pending',
      metadata: { intentId: 'intent-1', finality: { label, block: 100 } },
      ...overrides,
    });

  async function statusOf(payment) {
    const ctx = await runPaymentsPage({ payments: [payment] });
    const row = ctx.elements.results.querySelector('tbody').querySelector('tr');
    const cell = row.querySelectorAll('td')[6];
    return {
      pill: cell.querySelector('.status-pill'),
      note: cell.querySelector('.status-note'),
    };
  }

  test.each([
    ['paid', LABELS.confirmed, 'status-confirmed'],
    ['failed', LABELS.failed, 'status-failed'],
  ])('%s shows "%s", with nothing under it', async (label, text, className) => {
    const { pill, note } = await statusOf(settled(label));
    expect(pill.textContent).toBe(text);
    expect(pill.classList.contains(className)).toBe(true);
    expect(note).toBeNull();
  });

  test('taken shows "Taken" and the line that explains it', async () => {
    const { pill, note } = await statusOf(settled('taken'));
    expect(pill.textContent).toBe(LABELS.taken);
    expect(pill.classList.contains('status-taken')).toBe(true);
    expect(note.textContent).toBe(TAKEN_EXPLANATION);
  });

  test("the label is main's finality label, even if a later receipt poll rewrote the status", async () => {
    const { pill, note } = await statusOf(settled('taken', { status: 'no-receipt' }));
    expect(pill.textContent).toBe(LABELS.taken);
    expect(pill.classList.contains('status-taken')).toBe(true);
    expect(pill.classList.contains('status-no-receipt')).toBe(false);
    expect(note.textContent).toBe(TAKEN_EXPLANATION);
  });

  // Every other row: its stored status reads as a known word, its style
  // class unchanged, so the column doesn't mix "Confirmed (final)" with
  // lowercase raw values.
  test.each([
    ['pending', 'Pending'],
    ['confirmed', 'Confirmed'],
    ['failed', 'Failed'],
    ['settled', 'Settled'],
    ['no-receipt', 'No receipt'],
    ['dropped', 'Dropped'],
  ])('a stored %s reads "%s", its class unchanged', async (status, text) => {
    const { pill, note } = await statusOf(
      createPayment({ kind: 'wallet-send', status, metadata: { intentId: 'i' } })
    );
    expect(pill.textContent).toBe(text);
    expect(pill.className).toBe(`status-pill status-${status}`);
    expect(note).toBeNull();
  });

  test('"Confirmed (final)" only for a payment main settled as paid', async () => {
    for (const payment of [
      createPayment({ kind: 'wallet-send', status: 'confirmed', metadata: null }),
      createPayment({ kind: 'wallet-send', status: 'confirmed', metadata: { intentId: 'i' } }),
      settled('constructor', { status: 'confirmed' }),
      settled(undefined, { status: 'confirmed' }),
      settled('failed', { status: 'confirmed' }),
    ]) {
      const { pill } = await statusOf(payment);
      expect(pill.textContent).not.toBe(LABELS.confirmed);
    }
    const { pill } = await statusOf(settled('paid'));
    expect(pill.textContent).toBe(LABELS.confirmed);
  });

  // freedom-core design 0005, "State history" (#94).
  test('closed by hand shows "Couldn\'t confirm" and the line that says it proves nothing', async () => {
    for (const payment of [
      settled('closed'),
      // Main's label, whatever a later write made of the status.
      settled('closed', { status: 'confirmed' }),
      createPayment({ kind: 'wallet-send', status: 'unconfirmed', metadata: null }),
    ]) {
      const { pill, note } = await statusOf(payment);
      expect(pill.textContent).toBe(LABELS.couldntConfirm);
      expect(pill.classList.contains('status-unconfirmed')).toBe(true);
      expect(note.textContent).toBe(CLOSED_EXPLANATION);
    }
  });

  test('a stored taken reads "Taken" with its explanation, even without a label', async () => {
    const { pill, note } = await statusOf(
      createPayment({ kind: 'wallet-send', status: 'taken', metadata: null })
    );
    expect(pill.textContent).toBe(LABELS.taken);
    expect(note.textContent).toBe(TAKEN_EXPLANATION);
  });

  test('an unknown status shows as it is stored, as text', async () => {
    for (const status of ['refunded', 'Pending!', '<b>x</b>', 'constructor', 'toString']) {
      const ctx = await runPaymentsPage({ payments: [createPayment({ status })] });
      const pill = ctx.elements.results.querySelector('.status-pill');
      expect(pill.textContent).toBe(status);
      expect(ctx.document.htmlWrites ?? []).not.toContainEqual(expect.stringContaining(status));
    }
  });
});

// freedom-core design 0012, "Unverified payments": a phone account's payment
// not verified shows its check, and never "Confirmed". The page script
// keeps a copy of PHONE_CHECK in lib/wallet/intent-texts.js, held equal here.
describe("a phone payment's check", () => {
  const { PHONE_CHECK } = require('../lib/wallet/intent-texts.js');

  const phonePayment = (state, status) =>
    createPayment({
      kind: 'wallet-send',
      origin: null,
      status,
      metadata: state ? { phoneCheck: { state, answeredAt: 1 } } : null,
    });

  async function statusOf(payment) {
    const ctx = await runPaymentsPage({ payments: [payment] });
    const cell = ctx.elements.results.querySelector('tbody').querySelector('tr').querySelectorAll('td')[6];
    return { pill: cell.querySelector('.status-pill'), note: cell.querySelector('.status-note') };
  }

  test.each([
    ['unverified', 'unverified', 'status-unverified'],
    ['mismatch', 'wrong-transaction', 'status-wrong-transaction'],
    ['unknown', 'unknown', 'status-unknown'],
  ])('%s shows its label and the line that explains it', async (state, status, className) => {
    const { pill, note } = await statusOf(phonePayment(state, status));
    expect(pill.textContent).toBe(PHONE_CHECK[state].label);
    expect(pill.classList.contains(className)).toBe(true);
    expect(note.textContent).toBe(PHONE_CHECK[state].note);
  });

  test('its record decides: a wrong or unchecked one is never "Confirmed", whatever its stored status', async () => {
    for (const status of ['confirmed', 'pending']) {
      for (const state of ['mismatch', 'unverified', 'unknown']) {
        const { pill } = await statusOf(phonePayment(state, status));
        expect(pill.textContent).toBe(PHONE_CHECK[state].label);
      }
    }
  });

  test('its stored status names it too, without a record', async () => {
    const { pill, note } = await statusOf(phonePayment(null, 'wrong-transaction'));
    expect(pill.textContent).toBe(PHONE_CHECK.mismatch.label);
    expect(note.textContent).toBe(PHONE_CHECK.mismatch.note);
  });

  // Design 0012, PHN-2: the identity core decides, and a mismatch is
  // another transaction the phone sent, never the payment confirmed.
  test('a mismatch reads as another transaction the phone sent', async () => {
    expect(PHONE_CHECK.mismatch.label).toBe('Another transaction');
    expect(PHONE_CHECK.mismatch.note).toBe(
      'Your phone sent another transaction, not the payment you confirmed: its recipient, ' +
        "amount, data or network differs. Check your phone's wallet."
    );
    const { pill, note } = await statusOf(phonePayment('mismatch', 'wrong-transaction'));
    expect(pill.textContent).toBe('Another transaction');
    expect(note.textContent).toBe(PHONE_CHECK.mismatch.note);
  });

  test("a record with the core's job, saved or not, reads by its state", async () => {
    const unsaved = createPayment({
      kind: 'wallet-send',
      origin: null,
      status: 'unknown',
      metadata: { phoneCheck: { state: 'unknown', job: 'core-job-1', answeredAt: 1, durable: false } },
    });
    const { pill } = await statusOf(unsaved);
    expect(pill.textContent).toBe(PHONE_CHECK.unknown.label);
    const waiting = createPayment({
      kind: 'wallet-send',
      origin: null,
      status: 'unverified',
      metadata: { phoneCheck: { state: 'unverified', job: 'core-job-2', answeredAt: 1 } },
    });
    expect((await statusOf(waiting)).pill.textContent).toBe(PHONE_CHECK.unverified.label);
  });

  test('a verified one reads as its stored status does', async () => {
    const { pill, note } = await statusOf(phonePayment('verified', 'confirmed'));
    expect(pill.textContent).toBe('Confirmed');
    expect(note).toBeNull();
  });
});

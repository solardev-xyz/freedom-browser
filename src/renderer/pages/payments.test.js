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

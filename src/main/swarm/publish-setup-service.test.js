const mockIpcHandlers = new Map();
const mockWebContents = [];
jest.mock('electron', () => ({
  ipcMain: { handle: (channel, handler) => mockIpcHandlers.set(channel, handler) },
  webContents: { getAllWebContents: () => mockWebContents },
  // The service registry's broadcast, for the case that sets the node's URL.
  BrowserWindow: { getAllWindows: () => [] },
}));
jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('./swarm-service', () => {
  const { isUsableStamp, isPendingStamp, isPropagatingStamp, isFullImmutableStamp } =
    jest.requireActual('./swarm-service');
  return { isUsableStamp, isPendingStamp, isPropagatingStamp, isFullImmutableStamp };
});

const {
  createPublishSetupService,
  classifyReadiness,
  normalizeQuote,
  roundUpToCent,
  formatUnits,
  parseDepositAmount,
  classifyChainFailure,
  PLANS,
  SIZES,
  MAX_STORAGE_DAYS,
  REQUOTE_MS,
  TRANSIENT_RETRY_MS,
  MAX_TRANSIENT_RETRIES,
  WATCH_REFRESH_MS,
  STARTUP_REFRESH_MS,
  FUNDING_TX_POLL_MS,
  CONFIRM_POLL_MS,
  CONFIRM_TIMEOUT_MS,
  CHAIN_INIT_SLOW_MS,
  REDISCOVERY_MAX_WAIT_MS,
  REDISCOVERY_SLOW_MS,
  SCAN_STALL_MAX_MS,
  createMemoryPendingStore,
  createPendingTopUpSettingsStore,
} = require('./publish-setup-service');

const WALLET = '0x1234567890abcdef1234567890abcdef12345678';
const CHEQUEBOOK = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const BATCH_A = 'a'.repeat(64);
const BATCH_B = 'b'.repeat(64);
const TX_HASH = `0x${'1'.repeat(64)}`;

const ok = (data, status = 200) => ({ ok: true, status, data, message: null });
const fail = (status, message = null) => ({
  ok: false,
  status,
  data: message ? { code: status, message } : null,
  message,
});

function quoteBody(overrides = {}) {
  return {
    depth: 20,
    days: 30,
    amountPerChunk: '65318400',
    planCostPlur: '68491306598400',
    settlementDepositPlur: '10000000000000',
    walletAddress: WALLET,
    walletBzzPlur: '0',
    walletXdaiWei: '0',
    // Ant v0.5.81: the plan's price plus the settlement deposit, less the wallet's xBZZ (none).
    bzzToAcquirePlur: '78491306598400',
    swapInputWei: '432000000000000000',
    gasReserveWei: '15000000000000000',
    xdaiRequiredWei: '447000000000000000',
    xdaiToSendWei: '447000000000000000',
    sufficientFunds: false,
    ...overrides,
  };
}

const funded = (overrides = {}) =>
  quoteBody({
    walletXdaiWei: '447000000000000000',
    xdaiToSendWei: '0',
    sufficientFunds: true,
    ...overrides,
  });

// A resize quote, as Ant v0.5.81 answers one: the new depth, no added days,
// no settlement deposit, and the top-up priced at the batch's own depth (20,
// ownBatch): funding.rs keeps the time left by topping up before resizing.
const RESIZE_PLUR = (65318400n * 2n ** 20n).toString();
const resizeQuote = () =>
  funded({
    depth: 21,
    days: 0,
    planCostPlur: RESIZE_PLUR,
    settlementDepositPlur: '0',
    bzzToAcquirePlur: RESIZE_PLUR,
  });

function depositBody(overrides = {}) {
  return {
    chequebook: CHEQUEBOOK,
    managed: true,
    depositPlur: '0',
    targetPlur: '10000000000000',
    shortfallPlur: '10000000000000',
    needsTopUp: true,
    walletAddress: WALLET,
    walletBzzPlur: '0',
    walletXdaiWei: '0',
    bzzToAcquirePlur: '10000000000000',
    swapInputWei: '700000000000000',
    gasReserveWei: '15000000000000000',
    xdaiRequiredWei: '15700000000000000',
    xdaiToSendWei: '15700000000000000',
    sufficientFunds: false,
    ...overrides,
  };
}

function createApi() {
  return {
    // An Ant that holds a write to its swap cap (v0.5.80+).
    getHealth: jest.fn().mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' })),
    getNode: jest.fn().mockResolvedValue(ok({ beeMode: 'light' })),
    getReadiness: jest.fn().mockResolvedValue(ok({})),
    getStamps: jest.fn().mockResolvedValue(ok({ stamps: [] })),
    getAddresses: jest.fn().mockResolvedValue(ok({ ethereum: WALLET })),
    getWallet: jest
      .fn()
      .mockResolvedValue(
        ok({ nativeTokenBalance: '250000000000000000', bzzBalance: '5000000000000000' })
      ),
    getChequebookAddress: jest.fn().mockResolvedValue(ok({ chequebookAddress: CHEQUEBOOK })),
    getChequebookBalance: jest.fn().mockResolvedValue(ok({ availableBalance: '10000000000000' })),
    getStorageQuote: jest.fn().mockResolvedValue(ok(quoteBody())),
    buyStorage: jest.fn().mockResolvedValue(ok({ batchID: BATCH_A }, 201)),
    extendStorage: jest.fn().mockResolvedValue(ok({ batchID: BATCH_A })),
    getSettlementDeposit: jest
      .fn()
      // A full book (Ant's default answer for one at its target): no shortfall.
      .mockResolvedValue(ok(depositBody({ needsTopUp: false, depositPlur: '10000000000000', shortfallPlur: '0', bzzToAcquirePlur: '0' }))),
    topUpSettlementDeposit: jest.fn().mockResolvedValue(ok(depositBody({ needsTopUp: false }))),
  };
}

function setup({
  status = 'running',
  error = null,
  registryMode = 'bundled',
  api = createApi(),
  getWalletTxCount,
  startedAt = null,
  // The approvals panel: approves every purchase unless a test says otherwise.
  askSpend = jest.fn(async () => ({ approved: true })),
  // The chain bridge's budgets (node-spend-policy.js), when a test watches them.
  spendPolicy = undefined,
  // Where pending top-ups and swaps are kept: a test that restarts Freedom passes them.
  pendingStore = createMemoryPendingStore(),
  pendingSwapStore = createMemoryPendingStore(),
  // A swap's raw receipt read, when a test looks one up.
  getSwapReceipt = undefined,
  // The service's test hooks, for what no public path reaches.
  exposeTestHooks = false,
} = {}) {
  const node = { status, error, registryMode, startedAt };
  const published = [];
  const restartNode = jest.fn().mockResolvedValue();
  const getTransactionStatus = jest.fn().mockResolvedValue({ status: 'pending' });
  const service = createPublishSetupService({
    api,
    getNodeStatus: () => ({ status: node.status, error: node.error }),
    getRegistryMode: () => node.registryMode,
    restartNode,
    getTransactionStatus,
    getWalletTxCount,
    getNodeStartedAt: () => node.startedAt,
    publish: (state) => published.push(state),
    now: () => Date.now(),
    askSpend,
    ...(spendPolicy ? { spendPolicy } : {}),
    pendingStore,
    pendingSwapStore,
    ...(getSwapReceipt ? { getSwapReceipt } : {}),
    exposeTestHooks,
  });
  // The kept records' chequebooks, whichever node is read now.
  const pendingBooks = () => (pendingStore.load() || []).map((entry) => entry.chequebook);
  return { service, api, node, published, restartNode, getTransactionStatus, askSpend, pendingStore, pendingSwapStore, pendingBooks };
}

// Let every pending promise chain settle without moving the clock.
const settle = () => jest.advanceTimersByTimeAsync(0);

// The node lists the batch the buy returns (BATCH_A) as usable at once, as
// antd v0.5.50 does: the purchase goes straight from confirming to done.
const listBoughtBatchAsUsable = (api) =>
  api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));

// An extension pays only for one of the node's own batches (BATCH_A, depth 20).
const ownBatch = (api, depth = 20) =>
  api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth }] }));

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('pure helpers', () => {
  test('rounds a wei amount up to the next cent and never below it', () => {
    expect(roundUpToCent('447000000000000000')).toEqual({
      wei: '450000000000000000',
      display: '0.45',
    });
    expect(roundUpToCent('450000000000000000')).toEqual({
      wei: '450000000000000000',
      display: '0.45',
    });
    expect(roundUpToCent('1')).toEqual({ wei: '10000000000000000', display: '0.01' });
    expect(roundUpToCent('0')).toEqual({ wei: '0', display: '0.00' });
    expect(roundUpToCent('12345000000000000000')).toEqual({
      wei: '12350000000000000000',
      display: '12.35',
    });
    expect(roundUpToCent('not a number')).toBeNull();
    expect(roundUpToCent('-5')).toBeNull();
  });

  test('formats token amounts with at most four decimals', () => {
    expect(formatUnits('10000000000000', 16)).toBe('0.001');
    expect(formatUnits('250000000000000000', 18)).toBe('0.25');
    expect(formatUnits('1000000000000000000', 18)).toBe('1');
    expect(formatUnits('123456789000000000', 18)).toBe('0.1234');
    expect(formatUnits(null, 18)).toBeNull();
  });

  test('normalizes a quote into what the pay step shows and the write route needs', () => {
    expect(normalizeQuote(quoteBody(), 'buy')).toEqual({
      depth: 20,
      days: 30,
      amountPerChunk: '65318400',
      walletAddress: WALLET,
      walletXdai: '0',
      xdaiToSendWei: '447000000000000000',
      swapInputWei: '432000000000000000',
      send: { wei: '450000000000000000', display: '0.45' },
      price: { wei: '450000000000000000', display: '0.45' },
      depositXbzz: '0.001',
      planCostPlur: '68491306598400',
      depositPlur: '10000000000000',
      gasReserveWei: '15000000000000000',
      xdaiRequiredWei: '447000000000000000',
      sufficientFunds: false,
    });
    expect(normalizeQuote(quoteBody({ settlementDepositPlur: '0' }), 'buy').depositXbzz).toBeNull();
    expect(normalizeQuote(depositBody(), 'deposit')).toMatchObject({
      amountPerChunk: null,
      swapInputWei: '700000000000000',
      depositXbzz: '0.001',
    });
    // An Ant release from before freedom-hq/ant#332 has no cap to pass on.
    // An Ant without the cap (before v0.5.80, freedom-hq/ant#332): no price Freedom acts on.
    expect(normalizeQuote(quoteBody({ swapInputWei: undefined }), 'buy')).toBeNull();
    // Missing is not zero; the swap plus the reserve must make the total.
    expect(normalizeQuote(quoteBody({ planCostPlur: undefined }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ planCostPlur: '0' }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ settlementDepositPlur: undefined }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ gasReserveWei: undefined }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ swapInputWei: '500000000000000000' }), 'buy')).toBeNull();
    expect(normalizeQuote(depositBody({ shortfallPlur: undefined }), 'deposit')).toBeNull();
  });

  test('refuses a quote it cannot pay from', () => {
    expect(normalizeQuote(quoteBody({ amountPerChunk: undefined }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ walletAddress: 'nope' }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ sufficientFunds: 'yes' }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ xdaiToSendWei: '1.5' }), 'buy')).toBeNull();
    // The write's cap must be one Ant reads as a wei integer.
    expect(normalizeQuote(quoteBody({ swapInputWei: '1.5' }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ swapInputWei: 432 }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ swapInputWei: '' }), 'buy')).toBeNull();
    expect(normalizeQuote(null, 'buy')).toBeNull();
  });
});

describe('classifyReadiness', () => {
  const running = { status: 'running', error: null, registryMode: 'bundled' };
  const probe = (overrides = {}) => ({
    at: 0,
    unreachable: false,
    chainReady: true,
    nodeMode: 'light',
    peersReady: true,
    stamps: { known: true, usable: 1, total: 1 },
    ...overrides,
  });

  test.each([
    [{ status: 'stopped' }, 'stopped', 'node-stopped'],
    [{ status: 'starting' }, 'starting', 'node-stopped'],
    [{ status: 'stopping' }, 'stopping', 'node-stopped'],
    [{ status: 'error', error: 'Startup timed out' }, 'error', 'node-stopped'],
    [{ status: 'running', registryMode: 'disabled' }, 'disabled', 'node-stopped'],
  ])('a node that is not running (%j) is %s', (node, key, reason) => {
    const result = classifyReadiness({
      node: { registryMode: 'bundled', ...node },
      probe: probe(),
    });
    expect(result).toMatchObject({ ok: false, key, reason });
  });

  test('says what the node failed with, instead of a generic error', () => {
    expect(
      classifyReadiness({ node: { status: 'error', error: 'Startup timed out' }, probe: null })
        .message
    ).toBe('The Swarm node failed: Startup timed out');
  });

  test('waits for chain init, and suggests the RPC or a restart once it is slow', () => {
    const syncing = probe({ chainReady: false, stamps: { known: false } });
    expect(
      classifyReadiness({ node: running, probe: syncing, runningSince: 0, now: 1000 })
    ).toMatchObject({
      key: 'chain-syncing',
      reason: 'node-not-ready',
      slow: false,
    });
    const slow = classifyReadiness({
      node: running,
      probe: syncing,
      runningSince: 0,
      now: CHAIN_INIT_SLOW_MS + 1,
    });
    expect(slow).toMatchObject({ key: 'chain-syncing', slow: true });
    expect(slow.message).toMatch(/Gnosis RPC/);
  });

  test('only a node that says ultra-light is one', () => {
    expect(
      classifyReadiness({ node: running, probe: probe({ nodeMode: 'ultraLight' }) })
    ).toMatchObject({
      key: 'ultra-light',
      reason: 'ultra-light-mode',
    });
    expect(
      classifyReadiness({
        node: { ...running, registryMode: 'external' },
        probe: probe({ nodeMode: 'ultraLight' }),
      }).message
    ).toMatch(/where the node is managed/);
  });

  test('checks peers, then stamps', () => {
    expect(classifyReadiness({ node: running, probe: probe({ peersReady: false }) }).key).toBe(
      'connecting'
    );
    expect(
      classifyReadiness({ node: running, probe: probe({ stamps: { known: false } }) }).key
    ).toBe('checking');
    expect(
      classifyReadiness({
        node: running,
        probe: probe({ stamps: { known: true, usable: 0, total: 0 } }),
      })
    ).toMatchObject({ key: 'needs-storage', reason: 'no-usable-stamps' });
    expect(
      classifyReadiness({
        node: running,
        probe: probe({ stamps: { known: true, usable: 0, total: 2 } }),
      }).message
    ).toMatch(/can be used anymore/);
    expect(
      classifyReadiness({
        node: running,
        probe: probe({ stamps: { known: true, usable: 0, pending: 1, propagating: 1, total: 1 } }),
      })
    ).toMatchObject({ ok: true, key: 'storage-pending', reason: null });
    expect(
      classifyReadiness({
        node: running,
        probe: probe({ stamps: { known: true, usable: 0, pending: 1, propagating: 0, total: 1 } }),
      })
    ).toMatchObject({ ok: false, key: 'storage-pending', reason: 'node-not-ready' });
    expect(
      classifyReadiness({
        node: running,
        probe: probe({ stamps: { known: true, usable: 2, total: 3 } }),
      })
    ).toEqual({
      ok: true,
      key: 'ready',
      reason: null,
      message: 'Ready to publish. 2 storage batches available.',
      slow: false,
    });
  });
});

describe('classifyReadiness while Ant rediscovers batches (#510, #484)', () => {
  const running = { status: 'running', error: null, registryMode: 'bundled' };
  const withStamps = (stamps) => ({
    at: 0,
    unreachable: false,
    chainReady: true,
    nodeMode: 'light',
    peersReady: true,
    stamps: { known: true, pending: 0, propagating: 0, ...stamps },
  });
  const empty = withStamps({ usable: 0, total: 0 });
  const scanning = { state: 'scanning', percent: 42, slow: false };

  test('an empty list is "looking", with the progress Ant reports, not "pick a plan"', () => {
    const held = classifyReadiness({ node: running, probe: empty, rediscovery: scanning });
    expect(held).toMatchObject({
      ok: false,
      key: 'checking',
      reason: 'node-not-ready',
      slow: false,
      rediscovery: 'running',
      progress: 42,
    });
    expect(held.message).toBe(
      'Looking for your existing storage… 42% checked. Storage plans appear if this wallet has none.'
    );
    // The Storage screen shows no plans, so its wording promises none.
    expect(held.scanMessage).toBe(
      'Looking for your existing storage… 42% checked. Storage this wallet already owns is listed here once found.'
    );
    // Full or expired batches are no proof either: the scan may add more.
    expect(
      classifyReadiness({
        node: running,
        probe: withStamps({ usable: 0, full: 1, total: 1 }),
        rediscovery: scanning,
      }).key
    ).toBe('checking');
  });

  test('before the first window there is no percentage to show', () => {
    const pending = classifyReadiness({
      node: running,
      probe: empty,
      rediscovery: { state: 'pending', percent: null, slow: false },
    });
    expect(pending).toMatchObject({ key: 'checking', progress: null, rediscovery: 'running' });
    expect(pending.message).toBe(
      'Looking for your existing storage… Storage plans appear if this wallet has none.'
    );
  });

  test('a retrying scan says the node tries again, and offers no restart', () => {
    const retrying = classifyReadiness({
      node: running,
      probe: empty,
      rediscovery: { state: 'retrying', percent: 10, slow: false },
    });
    // A restart would start the scan over; antd retries on its own.
    expect(retrying).toMatchObject({
      key: 'checking',
      slow: false,
      rediscovery: 'retrying',
      progress: 10,
    });
    expect(retrying.message).toMatch(/^Looking for your existing storage… 10% checked\./);
    expect(retrying.message).toMatch(/trying again/);
  });

  test('the fallback hold says a long first check is expected, without offering a restart', () => {
    const quick = classifyReadiness({
      node: running,
      probe: empty,
      rediscovery: { state: 'unreported', percent: null, slow: false },
    });
    expect(quick).toMatchObject({ key: 'checking', slow: false, rediscovery: 'running' });
    expect(quick.message).toBe('Looking for your existing storage…');
    const slow = classifyReadiness({
      node: running,
      probe: empty,
      rediscovery: { state: 'unreported', percent: null, slow: true },
    });
    expect(slow).toMatchObject({ key: 'checking', slow: false });
    expect(slow.message).toMatch(/can take several minutes/);
  });

  test('a stalled scan shows the plans with a warning, only when there is no storage', () => {
    const stalled = classifyReadiness({ node: running, probe: empty, scanStalled: true });
    expect(stalled).toMatchObject({
      key: 'needs-storage',
      reason: 'no-usable-stamps',
      scanStalled: true,
    });
    expect(classifyReadiness({ node: running, probe: empty })).not.toHaveProperty('scanStalled');
    expect(stalled.message).toMatch(/could not finish looking for storage/);
    expect(
      classifyReadiness({
        node: running,
        probe: withStamps({ usable: 1, total: 1 }),
        scanStalled: true,
      }).key
    ).toBe('ready');
  });

  test('storage the node already lists wins over the hold', () => {
    expect(
      classifyReadiness({
        node: running,
        probe: withStamps({ usable: 1, total: 1 }),
        rediscovery: scanning,
      }).key
    ).toBe('ready');
    expect(
      classifyReadiness({
        node: running,
        probe: withStamps({ usable: 0, pending: 1, propagating: 1, total: 1 }),
        rediscovery: scanning,
      }).key
    ).toBe('storage-pending');
  });
});

describe('publish setup while Ant reports its wallet scan (/health.walletScan, #484)', () => {
  const health = (walletScan, version = 'antd/0.5.59') =>
    ok({ status: 'ok', version, chainReady: true, ...(walletScan ? { walletScan } : {}) });
  const scan = (state, extra = {}) => ({
    state,
    from: 16_514_506,
    scannedThrough: null,
    head: 48_560_000,
    ...extra,
  });

  function scanSetup(walletScan, { registryMode = 'bundled' } = {}) {
    const api = createApi();
    api.getHealth.mockResolvedValue(health(walletScan));
    const getWalletTxCount = jest.fn(async () => 5);
    const ctx = setup({ api, registryMode, getWalletTxCount });
    return { ...ctx, getWalletTxCount };
  }

  test('holds while scanning, with progress, then shows the storage it found', async () => {
    const { service, api, getWalletTxCount } = scanSetup(scan('pending'));
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });
    expect(service.getState().readiness).toMatchObject({ key: 'checking', progress: null });

    // Half of the blocks from `from` to `head` read.
    api.getHealth.mockResolvedValue(health(scan('scanning', { scannedThrough: 32_537_252 })));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({
      key: 'checking',
      rediscovery: 'running',
      progress: 49,
    });
    expect(service.getState().readiness.message).toMatch(/49% checked/);

    // Done: the batch it found is registered, so /stamps lists it.
    api.getHealth.mockResolvedValue(health(scan('done', { scannedThrough: 48_559_000 })));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('ready');
    // Read once for this run of the node, to skip the wait for a new wallet.
    expect(getWalletTxCount).toHaveBeenCalledTimes(1);
    expect(getWalletTxCount).toHaveBeenCalledWith(WALLET.toLowerCase());
  });

  test('a wallet that never sent a transaction does not wait for the scan', async () => {
    const { service, getWalletTxCount } = scanSetup(scan('scanning', { scannedThrough: 17e6 }));
    getWalletTxCount.mockResolvedValue(0);
    await service.refresh();
    await settle();
    expect(service.getState().readiness.key).toBe('needs-storage');
  });

  test('while the wallet history is unknown, a reported scan holds', async () => {
    const { service, getWalletTxCount } = scanSetup(scan('scanning', { scannedThrough: 17e6 }));
    getWalletTxCount.mockRejectedValue(new Error('no quorum'));
    await service.refresh();
    await settle();
    expect(service.getState().readiness.key).toBe('checking');
  });

  test('a finished scan that found nothing offers a plan', async () => {
    const { service, api } = scanSetup(scan('scanning', { scannedThrough: 20_000_000 }));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');

    api.getHealth.mockResolvedValue(health(scan('done')));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({
      key: 'needs-storage',
      reason: 'no-usable-stamps',
    });
  });

  test('`confirming` (an unverified first read, ant#143) counts as finished', async () => {
    const { service } = scanSetup(scan('confirming', { scannedThrough: 48_560_000 }));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('needs-storage');
  });

  test('a retrying scan stays held, with no restart offered', async () => {
    const { service } = scanSetup(
      scan('retrying', { error: 'http: error sending request for url (<url>)' })
    );
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({
      key: 'checking',
      rediscovery: 'retrying',
      slow: false,
    });
  });

  test('a scan that keeps failing without reading a block is released after the bound, with a warning', async () => {
    const failing = (scannedThrough, state = 'retrying') =>
      health(scan(state, { scannedThrough, error: 'RPC quorum needs 2 endpoints' }));
    const { service, api } = scanSetup(scan('retrying', { scannedThrough: 20_000_000 }));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');

    // antd flips to `scanning` on each attempt; no block read, so the clock runs on.
    jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS / 2);
    api.getHealth.mockResolvedValue(failing(20_000_000, 'scanning'));
    await service.refresh();
    api.getHealth.mockResolvedValue(failing(20_000_000));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');

    jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS / 2 + 1);
    await service.refresh();
    const released = service.getState().readiness;
    expect(released).toMatchObject({
      key: 'needs-storage',
      reason: 'no-usable-stamps',
      scanStalled: true,
    });
    expect(released.message).toMatch(/could not finish looking for storage/);
    expect(released.message).toMatch(/Gnosis RPC in Settings/);

    // Once it reads a block again it is held again, with a fresh clock.
    api.getHealth.mockResolvedValue(failing(20_500_000, 'scanning'));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');
    api.getHealth.mockResolvedValue(failing(20_500_000));
    await service.refresh();
    jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS - 60_000);
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');
  });

  test('a retrying scan that still reads blocks is not released', async () => {
    const { service, api } = scanSetup(scan('retrying', { scannedThrough: 20_000_000 }));
    await service.refresh();
    for (let i = 1; i <= 4; i += 1) {
      jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS / 2);
      api.getHealth.mockResolvedValue(
        health(scan('retrying', { scannedThrough: 20_000_000 + i * 1_000_000 }))
      );
      await service.refresh();
      expect(service.getState().readiness.key).toBe('checking');
    }
  });

  test('a stalled scan restarts its clock on the next run of the node', async () => {
    const { service, node } = scanSetup(scan('retrying', { scannedThrough: 20_000_000 }));
    await service.refresh();
    jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS + 1);
    await service.refresh();
    expect(service.getState().readiness.key).toBe('needs-storage');
    node.status = 'stopped';
    service.handleNodeStatus();
    node.status = 'running';
    service.handleNodeStatus();
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');
    service.dispose();
  });

  test('progress counts from where the scan started, across a retry and a node restart', async () => {
    const at = (state, from, scannedThrough) =>
      health(scan(state, { from, scannedThrough, head: 48_600_000 }));
    const { service, api, node } = scanSetup(scan('scanning', { scannedThrough: 43_000_000 }));
    api.getHealth.mockResolvedValue(at('scanning', 16_514_506, 43_000_000));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(82);

    // One failed attempt: antd resumes from its saved progress + 1.
    api.getHealth.mockResolvedValue(at('retrying', 43_000_001, 43_000_000));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(82);
    api.getHealth.mockResolvedValue(at('scanning', 43_000_001, 43_200_000));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(83);

    // A node restart, same wallet: still counted from the original start.
    node.status = 'stopped';
    service.handleNodeStatus();
    node.status = 'running';
    service.handleNodeStatus();
    api.getHealth.mockResolvedValue(at('scanning', 43_200_001, 43_300_000));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(83);

    // Once a scan finishes, the next one counts from its own start.
    api.getHealth.mockResolvedValue(at('done', 43_300_001, 48_600_000));
    await service.refresh({ withAccount: true });
    api.getHealth.mockResolvedValue(at('scanning', 48_000_000, 48_300_000));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(50);
    service.dispose();
  });

  test('a node restarted with a different wallet does not inherit the old scan start', async () => {
    const at = (from, scannedThrough) =>
      health(scan('scanning', { from, scannedThrough, head: 48_600_000 }));
    const { service, api, node } = scanSetup(scan('scanning', { scannedThrough: 43_000_000 }));
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(82);

    node.status = 'stopped';
    service.handleNodeStatus();
    node.status = 'running';
    service.handleNodeStatus();
    const other = '0x' + '2'.repeat(40);
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ needsTopUp: false, shortfallPlur: '0', walletAddress: other }))
    );
    api.getHealth.mockResolvedValue(at(48_000_000, 48_300_000));
    await service.refresh({ withAccount: true });
    await service.refresh({ withAccount: true });
    expect(service.getState().readiness.progress).toBe(50);
    service.dispose();
  });

  test('a reported scan is not cut short by the fallback bound', async () => {
    const { service } = scanSetup(scan('scanning', { scannedThrough: 17_000_000 }));
    await service.refresh();
    jest.setSystemTime(Date.now() + REDISCOVERY_MAX_WAIT_MS + 60_000);
    expect(service.getState().readiness).toMatchObject({ key: 'checking', progress: 1 });
  });

  test('polls at the startup cadence while the scan runs, so its progress moves', async () => {
    const { service, api } = scanSetup(scan('scanning', { scannedThrough: 20_000_000 }));
    service.watch('test', true);
    await settle();
    const calls = api.getHealth.mock.calls.length;
    await jest.advanceTimersByTimeAsync(STARTUP_REFRESH_MS);
    expect(api.getHealth.mock.calls.length).toBe(calls + 1);

    api.getHealth.mockResolvedValue(health(scan('done')));
    await jest.advanceTimersByTimeAsync(STARTUP_REFRESH_MS);
    const settled = api.getHealth.mock.calls.length;
    // Finished: back to the steady cadence.
    await jest.advanceTimersByTimeAsync(STARTUP_REFRESH_MS);
    expect(api.getHealth.mock.calls.length).toBe(settled);
    await jest.advanceTimersByTimeAsync(WATCH_REFRESH_MS);
    expect(api.getHealth.mock.calls.length).toBe(settled + 1);
    service.dispose();
  });

  test('an external node that reports its scan is held the same way', async () => {
    const { service } = scanSetup(scan('scanning'), { registryMode: 'external' });
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');
  });

  test('an antd v0.5.59+ without the field has no background scan: not held', async () => {
    const { service, getWalletTxCount } = scanSetup(null);
    await service.refresh();
    expect(service.getState().readiness.key).toBe('needs-storage');
    expect(getWalletTxCount).not.toHaveBeenCalled();
  });
});

describe('publish setup fallback for a node that does not report its scan (#510)', () => {
  // Ant v0.5.58 rediscovers in the background and reports nothing about it.
  function fallbackSetup({ txCount = 3, api = createApi(), version = 'antd/0.5.58' } = {}) {
    api.getHealth.mockResolvedValue(ok({ status: 'ok', version, chainReady: true }));
    const getWalletTxCount = jest.fn(async () => {
      if (txCount instanceof Error) throw txCount;
      return txCount;
    });
    const ctx = setup({ api, getWalletTxCount });
    return { ...ctx, getWalletTxCount };
  }

  test('a wallet with history is held, says when the check is slow, and is released after the bound', async () => {
    const { service, getWalletTxCount } = fallbackSetup({ txCount: 5 });
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });
    expect(getWalletTxCount).toHaveBeenCalledWith(WALLET.toLowerCase());
    expect(service.getState().readiness).toMatchObject({
      key: 'checking',
      rediscovery: 'running',
      progress: null,
    });
    expect(service.getState().readiness.message).toBe('Looking for your existing storage…');

    jest.setSystemTime(Date.now() + REDISCOVERY_SLOW_MS + 1);
    expect(service.getState().readiness).toMatchObject({ key: 'checking', slow: false });
    expect(service.getState().readiness.message).toMatch(/several minutes/);

    jest.setSystemTime(Date.now() + REDISCOVERY_MAX_WAIT_MS);
    expect(service.getState().readiness.key).toBe('needs-storage');
  });

  test('storage the scan adds shows at once', async () => {
    const { service, api } = fallbackSetup({ txCount: 5 });
    await service.refresh();
    expect(service.getState().readiness.key).toBe('checking');
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    await service.refresh();
    expect(service.getState().readiness.key).toBe('ready');
  });

  test('a wallet that never sent a transaction has nothing to rediscover', async () => {
    const { service, getWalletTxCount } = fallbackSetup({ txCount: 0 });
    await service.refresh();
    await settle();
    expect(service.getState().readiness.key).toBe('needs-storage');

    // Known for this run: later probes do not read it again.
    await service.refresh();
    expect(getWalletTxCount).toHaveBeenCalledTimes(1);
  });

  test('a history that cannot be read holds, and is read again next probe', async () => {
    const { service, getWalletTxCount } = fallbackSetup({ txCount: new Error('no quorum') });
    await service.refresh();
    await settle();
    expect(service.getState().readiness.key).toBe('checking');

    getWalletTxCount.mockResolvedValue(0);
    await service.refresh();
    await settle();
    expect(getWalletTxCount).toHaveBeenCalledTimes(2);
    expect(service.getState().readiness.key).toBe('needs-storage');
  });

  test('without the wallet address it holds rather than guess', async () => {
    const api = createApi();
    api.getAddresses.mockResolvedValue(fail(503));
    const { service, getWalletTxCount } = fallbackSetup({ api, txCount: 0 });
    await service.refresh();
    await settle();
    expect(getWalletTxCount).not.toHaveBeenCalled();
    expect(service.getState().readiness.key).toBe('checking');
  });

  test('an antd whose version cannot be read, or a scan state not known here, is held', async () => {
    const odd = fallbackSetup({ txCount: 5, version: 'antd/dev' });
    await odd.service.refresh();
    expect(odd.service.getState().readiness.key).toBe('checking');

    const api = createApi();
    api.getHealth.mockResolvedValue(
      ok({ status: 'ok', version: 'antd/0.6.0', chainReady: true, walletScan: { state: 'new' } })
    );
    const unknown = setup({ api, getWalletTxCount: jest.fn(async () => 5) });
    await unknown.service.refresh();
    expect(unknown.service.getState().readiness.key).toBe('checking');
    jest.setSystemTime(Date.now() + REDISCOVERY_MAX_WAIT_MS + 1);
    expect(unknown.service.getState().readiness.key).toBe('needs-storage');
  });

  test('an external or reused antd v0.5.58 is not held: its start time is unknown here', async () => {
    for (const registryMode of ['external', 'reused']) {
      const api = createApi();
      api.getHealth.mockResolvedValue(
        ok({ status: 'ok', version: 'antd/0.5.58', chainReady: true })
      );
      const getWalletTxCount = jest.fn(async () => 5);
      const { service } = setup({ api, registryMode, getWalletTxCount });
      await service.refresh();
      expect(service.getState().readiness.key).toBe('needs-storage');
      expect(getWalletTxCount).not.toHaveBeenCalled();
    }
  });

  test('the bound runs from when the node was spawned, not from when the service first looked', async () => {
    const api = createApi();
    api.getHealth.mockResolvedValue(ok({ status: 'ok', version: 'antd/0.5.58', chainReady: true }));
    // Spawned 25 minutes before publish setup first looked at it.
    const { service } = setup({
      api,
      getWalletTxCount: jest.fn(async () => 5),
      startedAt: Date.now() - 25 * 60_000,
    });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'checking', rediscovery: 'running' });
    expect(service.getState().readiness.message).toMatch(/several minutes/);
    jest.setSystemTime(Date.now() + REDISCOVERY_MAX_WAIT_MS - 25 * 60_000 + 1);
    expect(service.getState().readiness.key).toBe('needs-storage');
  });

  test('Bee and older Ant releases (which rediscover before chainReady) are not held', async () => {
    for (const version of ['2.4.0-5b1b7e5c', 'antd/0.5.45', null]) {
      const { service, getWalletTxCount } = fallbackSetup({ txCount: 5, version });
      await service.refresh();
      expect(service.getState().readiness.key).toBe('needs-storage');
      expect(getWalletTxCount).not.toHaveBeenCalled();
    }
  });

  test('a history read for one run of the node does not answer for the next', async () => {
    const { service, node, getWalletTxCount } = fallbackSetup({ txCount: 0 });
    await service.refresh();
    await settle();
    expect(service.getState().readiness.key).toBe('needs-storage');

    // Restarted, maybe with another key: the old "no history" no longer
    // holds, even while the new run's own read fails.
    node.status = 'stopped';
    service.handleNodeStatus();
    node.status = 'running';
    getWalletTxCount.mockRejectedValue(new Error('no quorum'));
    service.handleNodeStatus();
    await service.refresh();
    await settle();
    expect(getWalletTxCount).toHaveBeenCalledTimes(2);
    expect(service.getState().readiness.key).toBe('checking');
    service.dispose();
  });

  test('a read still in flight across a restart is dropped', async () => {
    let answer;
    const api = createApi();
    api.getHealth.mockResolvedValue(ok({ status: 'ok', version: 'antd/0.5.58', chainReady: true }));
    const getWalletTxCount = jest.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const { service, node } = setup({ api, getWalletTxCount });
    await service.refresh();
    await settle();
    node.status = 'stopped';
    service.handleNodeStatus();
    node.status = 'running';
    service.handleNodeStatus();
    answer(0);
    await service.refresh();
    await settle();
    // Run 1's "no history" must not release run 2's hold.
    expect(service.getState().readiness.key).toBe('checking');
    service.dispose();
  });

  test('the pre-flight does not wait for the wallet history read', async () => {
    let answer;
    const api = createApi();
    api.getHealth.mockResolvedValue(ok({ status: 'ok', version: 'antd/0.5.58', chainReady: true }));
    const getWalletTxCount = jest.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const { service, published } = setup({ api, getWalletTxCount });
    // Resolves while the RPC read is still out, holding meanwhile.
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });
    expect(getWalletTxCount).toHaveBeenCalledTimes(1);
    // The answer lands later and is broadcast on its own.
    answer(0);
    await settle();
    expect(service.getState().readiness.key).toBe('needs-storage');
    expect(published.at(-1).readiness.key).toBe('needs-storage');
    service.dispose();
  });
});

describe('publish readiness', () => {
  test('reads chain init, mode, peers and usable stamps', async () => {
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ usable: true }, { usable: false }] }));

    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: true,
      reason: null,
      message: 'Ready to publish. 1 storage batch available.',
    });
    expect(api.getHealth).toHaveBeenCalledTimes(1);
    expect(api.getNode).toHaveBeenCalledTimes(1);
    expect(api.getReadiness).toHaveBeenCalledTimes(1);
    expect(api.getStamps).toHaveBeenCalledTimes(1);
  });

  test('a full immutable batch is not storage: readiness asks for a plan', async () => {
    // depth 20, bucketDepth 16: a bucket holds 2^4 = 16 chunks.
    const full = {
      batchID: BATCH_A,
      usable: true,
      immutableFlag: true,
      depth: 20,
      bucketDepth: 16,
      utilization: 16,
    };
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [full] }));
    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: false,
      reason: 'no-usable-stamps',
      message: 'Your storage is full. Buy a storage plan to keep publishing.',
    });
    expect(service.getState().stamps).toMatchObject({ usable: 0, total: 1 });

    // One chunk short of full still publishes; so does a full mutable batch,
    // which keeps stamping by overwriting (messaging relies on it).
    const { service: room, api: roomApi } = setup();
    roomApi.getStamps.mockResolvedValue(
      ok({
        stamps: [
          { ...full, utilization: 15 },
          { ...full, batchID: BATCH_B, immutableFlag: false },
        ],
      })
    );
    await expect(room.getPublishReadiness()).resolves.toMatchObject({ ok: true });
    expect(room.getState().stamps).toMatchObject({ usable: 2 });
  });

  test('during chain init it reports node-not-ready, not missing stamps', async () => {
    // antd answers GET /stamps with an empty list until chain init is done.
    const { service, api } = setup();
    api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: false }));

    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-not-ready',
    });
    expect(api.getStamps).not.toHaveBeenCalled();
  });

  test("/readiness 503 'unready' is connecting until it turns 200", async () => {
    // Ant v0.5.57 (freedom-hq/ant#136) answers 503 until a routing peer that
    // is not a bootnode can serve, and again if every such peer drops.
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ usable: true }] }));
    api.getReadiness.mockResolvedValue({
      ok: false,
      status: 503,
      data: { status: 'unready', version: 'antd/0.5.57' },
      message: null,
    });
    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: false,
      reason: 'node-not-ready',
      message: 'The Swarm node is connecting to peers…',
    });

    api.getReadiness.mockResolvedValue(ok({ status: 'ready', version: 'antd/0.5.57' }));
    jest.advanceTimersByTime(2_500); // past the probe's 2 s reuse window
    await expect(service.getPublishReadiness()).resolves.toMatchObject({ ok: true });
  });

  test('treats a node without the chainReady flag as ready', async () => {
    const { service, api } = setup();
    api.getHealth.mockResolvedValue(ok({ status: 'ok' }));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ usable: true }] }));

    await expect(service.getPublishReadiness()).resolves.toMatchObject({ ok: true });
  });

  test('reuses a fresh probe instead of asking the node again', async () => {
    const { service, api } = setup();
    await service.getPublishReadiness();
    await service.getPublishReadiness();
    expect(api.getHealth).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(2_500);
    await service.getPublishReadiness();
    expect(api.getHealth).toHaveBeenCalledTimes(2);
  });

  test('asks nothing of a node that is not running', async () => {
    const { service, api } = setup({ status: 'stopped' });
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-stopped',
    });
    expect(api.getHealth).not.toHaveBeenCalled();
  });

  test('an unreachable node is stopped for the provider', async () => {
    const { service, api } = setup();
    api.getHealth.mockResolvedValue({ ok: false, status: 0, data: null, unreachable: true });
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-stopped',
    });
  });
});

describe('the armed purchase', () => {
  test('waits for the payment, then buys exactly once with the quoted amount', async () => {
    const { service, api, askSpend } = setup();
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: true });
    await settle();

    expect(api.getStorageQuote).toHaveBeenCalledWith({ depth: 20, days: 30 });
    // The first price asks the approvals panel; approved, main quotes again
    // at once, since the price may have aged while the user read it.
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(api.getStorageQuote).toHaveBeenCalledTimes(2);
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      quote: { send: { display: '0.45' }, walletAddress: WALLET },
    });
    expect(api.buyStorage).not.toHaveBeenCalled();

    // Still short on the next quote: nothing is bought.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.getStorageQuote).toHaveBeenCalledTimes(3);
    expect(api.buyStorage).not.toHaveBeenCalled();

    // The payment lands, at a higher per-chunk price than the one approved:
    // asked again, then bought at it.
    api.getStorageQuote.mockResolvedValue(ok(funded({ amountPerChunk: '70000000' })));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);

    expect(askSpend).toHaveBeenCalledTimes(2);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(api.buyStorage).toHaveBeenCalledWith({
      depth: 20,
      amountPerChunk: '70000000',
      immutable: true,
      // The quote's swap input caps the swap (freedom-hq/ant#332).
      maxXdaiWei: '432000000000000000',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A },
    });

    // Done means done: no more quotes, no second buy.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 5);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(api.getStorageQuote).toHaveBeenCalledTimes(5);
  });

  test('buys at once when the node already holds enough', async () => {
    const { service, api } = setup();
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'plus' });
    await settle();

    expect(api.getStorageQuote).toHaveBeenCalledWith({ depth: 22, days: 365 });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('never runs a second buy while one is on its way', async () => {
    const { service, api } = setup();
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let finishBuy;
    api.buyStorage.mockReturnValue(
      new Promise((resolve) => {
        finishBuy = resolve;
      })
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation.phase).toBe('executing');

    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 10);
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: false });
    expect(service.cancel()).toMatchObject({ ok: false });
    expect(service.getState().canRestart).toBe(false);
    // The price the panel approved, and the one main took right after.
    expect(api.getStorageQuote).toHaveBeenCalledTimes(2);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);

    finishBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    expect(service.getState().operation.phase).toBe('done');
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('two quotes that both see the funds still buy once', async () => {
    // The timer's re-quote is slow; the payment confirmation starts a second
    // one that answers first. Whichever lands second must not buy again.
    const { service, api, getTransactionStatus } = setup();
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    let answerSlowQuote;
    api.getStorageQuote
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerSlowQuote = resolve;
        })
      )
      .mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);

    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    service.trackFundingTx(TX_HASH);
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);

    answerSlowQuote(ok(funded()));
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('on 409 it waits, re-quotes and tries again', async () => {
    const { service, api } = setup();
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage
      .mockResolvedValueOnce(fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'))
      .mockResolvedValueOnce(ok({ batchID: BATCH_A }, 201));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'quoting',
      notice: 'another on-chain operation of this node is in progress; retry when it finishes',
    });

    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // The approved price, the one right after it, and the one after the 409.
    expect(api.getStorageQuote).toHaveBeenCalledTimes(3);
    expect(api.buyStorage).toHaveBeenCalledTimes(2);
    expect(service.getState().operation.phase).toBe('done');
  });

  // freedom-hq/ant#332 (v0.5.80): a swap that would now cost more than the
  // quote's cap is refused with nothing sent. Buying at the new price needs
  // the user, so the operation fails with the node's reason, once.
  test('a price that moved past the quoted cap fails once, with nothing bought', async () => {
    const { service, api } = setup();
    const moved =
      'the cost of the xBZZ swap changed since your quote (the xBZZ price moved, or there is ' +
      'more xBZZ to buy): the swap now needs 0.45360000 xDAI, more than the 0.43200000 xDAI ' +
      'you approved; nothing was sent, get a new quote and try again';
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(fail(400, moved));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: moved });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a funds race sends it back to a new price with the node’s message, offering no payment until then', async () => {
    const { service, api } = setup();
    // Funded for the approved price and for the one right after it, which
    // buys; short once the race is lost.
    api.getStorageQuote
      .mockResolvedValueOnce(ok(funded()))
      .mockResolvedValueOnce(ok(funded()))
      .mockResolvedValue(ok(quoteBody({ xdaiToSendWei: '120000000000000000' })));
    api.buyStorage.mockResolvedValue(
      fail(400, 'not enough xDAI: send 0.1200 more xDAI to your account, then try again')
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'quoting',
      notice: 'not enough xDAI: send 0.1200 more xDAI to your account, then try again',
    });

    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      notice: null,
      quote: { send: { display: '0.12' } },
    });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('after a timeout it looks for the new batch before calling it a failure', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps
      .mockResolvedValueOnce(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }))
      .mockResolvedValue(
        ok({
          stamps: [
            { batchID: BATCH_A, usable: true },
            // Linked to this payment: its depth and per-chunk balance.
            { batchID: BATCH_B, usable: true, depth: 20, amount: '65318400' },
          ],
        })
      );
    api.buyStorage.mockResolvedValue(fail(504, 'chain transaction timed out'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_B },
    });
  });

  test('an unconfirmed buy fails as uncertain and is never retried on its own', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    api.buyStorage.mockResolvedValue({ ok: false, status: 0, data: null, timedOut: true });

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const op = service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', uncertain: true });
    expect(op.error).toMatch(/may still go through/);

    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 10);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Codex round 1 on #1369, 2: through the real antRequest, a buy the
  // transport refused before any request of it existed (a write session
  // that couldn't be prepared: ant-write-sessions.js's AntNotDialled, here
  // at the loopback dial's test seam) left nothing on chain, and says so.
  test('a buy main never dialled fails as certain: the node is unreachable, nothing may go through', async () => {
    const antStorageApi = require('./ant-storage-api');
    const { AntNotDialled } = require('./ant-write-sessions');
    const registry = require('../service-registry');
    registry.updateService('ant', { api: 'http://127.0.0.1:1633' });
    try {
      const fetchImpl = jest.fn(async () => {
        throw new AntNotDialled(
          'a write session resolves its proxy as DIRECT, its request session as SOCKS5 127.0.0.1:9150: not dialled'
        );
      });
      const { service, api, pendingSwapStore } = setup({ registryMode: 'external' });
      api.getStorageQuote.mockResolvedValue(ok(funded()));
      api.buyStorage.mockImplementation((params) =>
        antStorageApi.buyStorage(params, { fetchImpl })
      );

      service.arm({ kind: 'buy', planId: 'starter' });
      await settle();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await expect(api.buyStorage.mock.results[0].value).resolves.toMatchObject({
        status: 0,
        timedOut: false,
        unreachable: true,
        refused: true,
      });
      expect(service.getState().operation).toMatchObject({
        phase: 'failed',
        uncertain: false,
        error: 'Cannot reach the Swarm node.',
      });
      // Never sent, so no swap can be pending (round 17).
      expect(pendingSwapStore.load()).toEqual([]);
    } finally {
      registry.updateService('ant', { api: null });
    }
  });

  test('a chain error fails with the node’s reason, in context', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(fail(502, 'swap xDAI for xBZZ: transaction reverted: 0x0'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error: 'Buying storage failed on Gnosis Chain: swap xDAI for xBZZ: transaction reverted: 0x0',
    });
  });

  test('an out-of-gas postage write fails with the node’s reason (Ant v0.5.81)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const reason =
      'buy storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)';
    api.buyStorage.mockResolvedValue(fail(502, reason));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error: `Buying storage failed on Gnosis Chain: ${reason}`,
    });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('keeps quoting through chain init and says so', async () => {
    const { service, api } = setup();
    api.getStorageQuote
      .mockResolvedValueOnce(fail(503, 'chain init in progress; retry shortly'))
      .mockResolvedValue(ok(quoteBody()));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'quoting' });
    expect(service.getState().operation.notice).toMatch(/still connecting to Gnosis Chain/);

    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation).toMatchObject({ phase: 'awaiting-funds', notice: null });
  });

  test('a node without the storage routes fails the purchase and stops offering it', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(fail(501, 'not implemented in ant'));
    api.getSettlementDeposit.mockResolvedValue(fail(501, 'not implemented in ant'));
    service.watch('test:card', true);
    await settle();
    expect(service.getState().account.storage).toBe('missing');
    expect(service.getState().canBuy).toBe(false);

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      error: 'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant.',
    });
  });

  test('cancel stops the re-quoting', async () => {
    const { service, api } = setup();
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    expect(service.cancel()).toMatchObject({ ok: true });
    expect(service.getState().operation).toBeNull();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 5);
    // The approved price and the one right after it, nothing since.
    expect(api.getStorageQuote).toHaveBeenCalledTimes(2);
  });

  test('a cancel naming another operation leaves the current one alone', async () => {
    const { service } = setup();
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const { id } = service.getState().operation;

    expect(service.cancel(id + 1)).toMatchObject({ ok: true });
    expect(service.getState().operation).toMatchObject({ id });
    expect(service.cancel(id)).toMatchObject({ ok: true });
    expect(service.getState().operation).toBeNull();
  });

  test('a window leaving a finished result drops it only once no other window shows it', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(fail(501, 'not implemented in ant'));
    api.getSettlementDeposit.mockResolvedValue(fail(501, 'not implemented in ant'));
    service.watch('1:publish-setup', true);
    service.watch('2:publish-setup', true);
    service.watch('2:node-card', true);
    await settle();
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const { id } = service.getState().operation;
    expect(service.getState().operation.phase).toBe('failed');

    // Window 1 leaves (a tab switch): window 2 still has the failure up.
    service.watch('1:publish-setup', false);
    expect(service.dismiss(id, '1:')).toMatchObject({ ok: true });
    expect(service.getState().operation).toMatchObject({ id, phase: 'failed' });

    // Window 2 leaves too: nobody shows it any more. Its node card does not
    // count as showing the result.
    service.watch('2:publish-setup', false);
    expect(service.dismiss(id, '2:')).toMatchObject({ ok: true });
    expect(service.getState().operation).toBeNull();
  });

  async function failedWithTwoScreens() {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(fail(501, 'not implemented in ant'));
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(501, 'not implemented in ant'));
    ctx.service.watch('1:publish-setup', true);
    ctx.service.watch('2:publish-setup', true);
    await settle();
    ctx.service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('failed');
    return { ...ctx, id: ctx.service.getState().operation.id };
  }

  test('a window that already left a result does not keep it alive by reopening', async () => {
    const { service, id } = await failedWithTwoScreens();
    // Window 1 leaves (deferred: window 2 shows it), then reopens the screen,
    // which hides the result it already left and never dismisses it again.
    service.watch('1:publish-setup', false);
    service.dismiss(id, '1:');
    service.watch('1:publish-setup', true);
    expect(service.getState().operation).toMatchObject({ id, phase: 'failed' });

    // Window 2 leaves: only window 1's screen is up, and it left the result.
    service.watch('2:publish-setup', false);
    service.dismiss(id, '2:');
    expect(service.getState().operation).toBeNull();
  });

  test('closing the last window showing a result another left drops it', async () => {
    const { service, id } = await failedWithTwoScreens();
    service.watch('1:publish-setup', false);
    service.dismiss(id, '1:');
    expect(service.getState().operation).toMatchObject({ id });

    // Window 2 closes with the result on screen: no dismissal ever comes.
    service.unwatchPrefix('2:');
    expect(service.getState().operation).toBeNull();
  });

  test('a result nobody has left yet survives its screens going away', async () => {
    const { service, id } = await failedWithTwoScreens();
    service.unwatchPrefix('1:');
    service.watch('2:publish-setup', false);
    expect(service.getState().operation).toMatchObject({ id, phase: 'failed' });
  });

  test('a dismissal never drops a running operation or another one', async () => {
    const { service } = setup();
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const { id } = service.getState().operation;
    expect(service.getState().operation.phase).not.toMatch(/done|failed/);

    expect(service.dismiss(id, '1:')).toMatchObject({ ok: true });
    expect(service.dismiss(id + 1, '1:')).toMatchObject({ ok: true });
    expect(service.getState().operation).toMatchObject({ id });
  });

  test('refuses requests it cannot price', () => {
    const { service } = setup();
    expect(service.arm({ kind: 'buy', planId: 'huge' })).toEqual({
      ok: false,
      error: 'Unknown storage plan.',
    });
    expect(service.arm({ kind: 'extend', batchId: 'xyz', days: 30 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'extend', batchId: BATCH_A, days: 0 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'extend', batchId: BATCH_A, days: -1 })).toMatchObject({
      ok: false,
    });
    expect(service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 3 })).toMatchObject({
      ok: false,
    });
    expect(service.arm({ kind: 'withdraw' })).toMatchObject({ ok: false });
    expect(service.getState().operation).toBeNull();
  });

  test('buys a custom size and duration the same way as a plan (#1257)', async () => {
    const { service, api } = setup();
    expect(service.arm({ kind: 'buy', depth: 24, days: 45 })).toMatchObject({ ok: true });
    await settle();

    expect(api.getStorageQuote).toHaveBeenCalledWith({ depth: 24, days: 45 });
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      request: { kind: 'buy', depth: 24, days: 45 },
    });

    api.getStorageQuote.mockResolvedValue(ok(funded({ amountPerChunk: '70000000' })));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);

    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(api.buyStorage).toHaveBeenCalledWith({
      depth: 24,
      amountPerChunk: '70000000',
      immutable: true,
      maxXdaiWei: '432000000000000000',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  test('refuses a custom size or duration outside the picker (#1257)', () => {
    const { service } = setup();
    expect(service.arm({ kind: 'buy', depth: 18, days: 30 })).toEqual({
      ok: false,
      error: 'Choose a size from the list.',
    });
    expect(service.arm({ kind: 'buy', depth: 29, days: 30 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'buy', depth: '20', days: 30 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'buy', depth: 20, days: 0 })).toEqual({
      ok: false,
      error: 'Choose a whole number of days from 1 to 3650.',
    });
    expect(service.arm({ kind: 'buy', depth: 20, days: 3651 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'buy', depth: 20, days: 1.5 })).toMatchObject({ ok: false });
    expect(service.arm({ kind: 'buy', depth: 20 })).toMatchObject({ ok: false });
    expect(service.getState().operation).toBeNull();
  });

  test('never spends from a node Freedom found already running', () => {
    const { service, api } = setup({ registryMode: 'reused' });
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: false });
    expect(api.getStorageQuote).not.toHaveBeenCalled();
    expect(service.getState().canBuy).toBe(false);
  });
});

describe('confirming a bought batch', () => {
  // Bee's shape for a batch that exists but may not stamp yet.
  const pending = { batchID: BATCH_A, usable: false, exists: true, batchTTL: 2_592_000 };
  const usable = { batchID: BATCH_A, usable: true, exists: true, batchTTL: 2_592_000 };

  test('stays confirming until the node calls the new batch usable', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'confirming',
      result: { batchId: BATCH_A },
    });
    // Busy, not done: no second purchase, and the readiness says why.
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: false });
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      ok: false,
      reason: 'node-not-ready',
      message: 'Your new storage is reaching the Swarm network. Publishing works in a moment.',
    });

    api.getStamps.mockResolvedValue(ok({ stamps: [usable] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A },
    });
    expect(service.getState().operation.result.slow).toBeUndefined();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('gives up waiting after the confirm window and says the network is slow', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    await jest.advanceTimersByTimeAsync(CONFIRM_TIMEOUT_MS + CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A, slow: true },
    });
  });

  test('a propagating batch lets publishing through while it reaches the network', async () => {
    // Ant v0.5.52+ takes uploads with such a batch and holds each push.
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: true }] }));
    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: true,
      reason: null,
      message:
        'Your new storage is reaching the Swarm network. Uploads you start now finish once it arrives.',
    });
    expect(service.getState().readiness.key).toBe('storage-pending');
    expect(service.getState().stamps).toMatchObject({ usable: 0, pending: 1 });
  });

  test('a batch peers rejected asks for a plan at once', async () => {
    // Same shape as a fresh batch, but Ant says waiting won't help.
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: false }] }));
    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: false,
      reason: 'no-usable-stamps',
      message: 'None of your storage can be used anymore. Buy a storage plan to publish.',
    });
    expect(service.getState().stamps).toMatchObject({ usable: 0, pending: 0, total: 1 });
  });

  test('a bought batch peers reject fails the purchase instead of holding the spinner', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: true }] }));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation.phase).toBe('confirming');

    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: false }] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error: expect.stringMatching(/did not accept it/),
    });
    // Not stuck for the confirm window: a new plan can be armed right away.
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: true });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a batch not listed yet, or still without the flag, keeps confirming', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation.phase).toBe('confirming');
  });

  test('a node without the flag: the awaiting-confirmations shape is pending, and publishing is held back', async () => {
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));
    await expect(service.getPublishReadiness()).resolves.toEqual({
      ok: false,
      reason: 'node-not-ready',
      message: 'Your new storage is reaching the Swarm network. Publishing works in a moment.',
    });
    expect(service.getState().readiness.key).toBe('storage-pending');
  });

  test('a batch that is gone or expired is not pending', async () => {
    const { service, api } = setup();
    api.getStamps.mockResolvedValue(
      ok({
        stamps: [
          { batchID: BATCH_A, usable: false, exists: false, batchTTL: -1 },
          { batchID: BATCH_B, usable: false, exists: true, batchTTL: 0 },
        ],
      })
    );
    await expect(service.getPublishReadiness()).resolves.toMatchObject({
      reason: 'no-usable-stamps',
    });
    expect(service.getState().stamps).toEqual({ known: true, usable: 0, pending: 0, total: 2 });
  });
});

describe('a dropped Gnosis Chain connection (#992)', () => {
  // antd's 502 when its connection to the chain bridge is reset mid-step: a
  // transaction step wraps the RPC error (`rpc: http: …`), a read does not.
  const URL_TEXT = 'error sending request for url (http://127.0.0.1:53211/ant-chain/[redacted])';
  const droppedTx = (step) => fail(502, `${step}: rpc: http: ${URL_TEXT}`);
  const droppedRead = (step) => fail(502, `${step}: http: ${URL_TEXT}`);

  test.each([
    ['buy', 'authorise payment: rpc: http: error sending request for url (x)', 'retry'],
    ['buy', 'read xBZZ balance: http: error sending request for url (x)', 'retry'],
    ['buy', 'read xDAI balance: http: connection closed', 'retry'],
    ['buy', 'read swap price: http: error sending request for url (x)', 'retry'],
    ['buy', 'authorise payment: rpc: rpc: nonce too low', 'failed'],
    ['buy', 'read xDAI balance: decode: bad hex', 'failed'],
    ['buy', 'swap xDAI for xBZZ: rpc: http: error sending request for url (x)', 'swap'],
    ['buy', 'swap xDAI for xBZZ: transaction never mined: 0xab (timeout 60s)', 'swap'],
    ['buy', 'prepare swap: rpc: http: error sending request for url (x)', 'swap'],
    ['buy', 'swap xDAI for xBZZ: transaction reverted: 0x0', 'failed'],
    ['buy', 'buy storage: rpc: http: error sending request for url (x)', 'uncertain'],
    ['buy', 'buy storage: transaction never mined: 0xab (timeout 60s)', 'unmined'],
    // Ant v0.5.80's TxError::Timeout and HashMismatch (freedom-hq/ant#343,
    // #317): sent, fate unknown.
    [
      'buy',
      'buy storage: transaction 0xab12 was sent but no receipt arrived within 70s; it may still be mined',
      'unmined',
    ],
    [
      'buy',
      'buy storage: transaction 0xab12 was sent but no receipt arrived within 80s; it may still be mined (last receipt poll: http: operation timed out)',
      'unmined',
    ],
    [
      'buy',
      'swap xDAI for xBZZ: transaction 0xab12 was sent but no receipt arrived within 70s; it may still be mined',
      'swap',
    ],
    [
      'buy',
      'buy storage: receipt transactionHash is 0xcd34, not the signed transaction 0xab12',
      'unmined',
    ],
    // v0.5.80's dry run of a capped swap (freedom-hq/ant#332) comes before it.
    ['buy', 'check the capped swap: http: error sending request for url (x)', 'retry'],
    ['extend', 'check the capped swap: http: operation timed out', 'retry'],
    ['deposit', 'check the capped swap: http: connection closed', 'retry'],
    ['buy', 'check the capped swap: rpc: empty answer', 'failed'],
    ['buy', 'buy storage: transaction reverted: 0x0', 'failed'],
    // Ant v0.5.81 (freedom-hq/ant#364): a mined postage write that used its
    // whole 1,000,000 gas limit, or all but the 1/64 EIP-150 keeps back, says
    // so. Mined and failed: nothing went through.
    [
      'buy',
      'buy storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)',
      'failed',
    ],
    [
      'extend',
      'extend storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)',
      'failed',
    ],
    [
      'extend',
      'resize storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)',
      'failed',
    ],
    [
      'buy',
      'buy storage: transaction reverted after using 990000 of its 1000000 gas limit, most likely out of gas in a contract call it made (receipt status 0x0)',
      'failed',
    ],
    [
      'extend',
      'resize storage: transaction reverted after using 990000 of its 1000000 gas limit, most likely out of gas in a contract call it made (receipt status 0x0)',
      'failed',
    ],
    [
      'deposit',
      'deposit into chequebook: deposit transfer: transaction ran out of gas: used all of its 200000 gas limit (receipt status 0x0)',
      'failed',
    ],
    // An out-of-gas step before payment is still a failure, not a retry.
    [
      'buy',
      'authorise payment: transaction ran out of gas: used all of its 100000 gas limit (receipt status 0x0)',
      'failed',
    ],
    ['buy', 'batch registration failed: http: error sending request for url (x)', 'uncertain'],
    // A send the RPC refused, or a failure that is not a lost connection,
    // shows its own reason: nothing says it may still go through.
    ['buy', 'buy storage: rpc: rpc: insufficient funds for gas * price + value', 'failed'],
    ['buy', 'swap xDAI for xBZZ: rpc: rpc: insufficient funds for gas * price + value', 'failed'],
    ['buy', 'prepare swap: rpc: rpc: nonce too low', 'failed'],
    ['buy', 'batch registration failed: node loop busy', 'failed'],
    ['buy', 'storage purchase receipt had no batch', 'failed'],
    ['buy', 'some new step: rpc: rpc: execution reverted', 'failed'],
    ['buy', 'some new step: rpc: http: error sending request for url (x)', 'uncertain'],
    ['extend', 'extend storage: rpc: rpc: nonce too low', 'failed'],
    ['extend', 'resize storage: transaction never mined: 0xab (timeout 60s)', 'unmined'],
    ['deposit', 'deposit into chequebook: the wallet holds no xBZZ to deposit', 'failed'],
    ['extend', 'read batch: http: error sending request for url (x)', 'retry'],
    ['extend', 'authorise payment: rpc: http: error sending request for url (x)', 'retry'],
    ['extend', 'extend storage: rpc: http: error sending request for url (x)', 'uncertain'],
    ['extend', 'resize storage: rpc: http: error sending request for url (x)', 'uncertain'],
    ['deposit', 'verify the chequebook before depositing into it: http: reset', 'retry'],
    ['deposit', 'read xBZZ balance: http: error sending request for url (x)', 'retry'],
    // A deposit reads these again after its transfer.
    ['deposit', 'read settlement deposit: http: error sending request for url (x)', 'uncertain'],
    ['deposit', 'read swap price: http: error sending request for url (x)', 'uncertain'],
    // antd wraps the top-up's own steps (chequebook_store.rs's
    // top_up_chequebook): its reads come before the transfer, the
    // transfer is the payment.
    [
      'deposit',
      'deposit into chequebook: read chequebook deposit: http: error sending request for url (x)',
      'retry',
    ],
    ['deposit', 'deposit into chequebook: read wallet xBZZ: http: connection closed', 'retry'],
    ['deposit', 'deposit into chequebook: read wallet xBZZ: decode: bad hex', 'failed'],
    [
      'deposit',
      'deposit into chequebook: deposit transfer: rpc: http: error sending request for url (x)',
      'uncertain',
    ],
    [
      'deposit',
      'deposit into chequebook: deposit transfer: transaction never mined: 0xab (timeout 60s)',
      'unmined',
    ],
    [
      'deposit',
      'deposit into chequebook: deposit transfer: transaction 0xab was sent but no receipt arrived within 70s; it may still be mined',
      'unmined',
    ],
    [
      'deposit',
      'deposit into chequebook: deposit transfer: rpc: rpc: insufficient funds for gas * price + value',
      'failed',
    ],
    ['deposit', 'deposit into chequebook: deposit transfer: transaction reverted: 0x0', 'failed'],
    [
      'deposit',
      'deposit into chequebook: could not verify the chequebook before depositing into it: factory.deployedContracts eth_call: http: reset',
      'failed',
    ],
  ])('a %s that fails with "%s" is %s', (kind, message, expected) => {
    expect(classifyChainFailure(fail(502, message), kind)).toBe(expected);
  });

  test('only a 502 with a message is a chain failure', () => {
    expect(classifyChainFailure(fail(400, 'authorise payment: rpc: http: x'), 'buy')).toBe(
      'failed'
    );
    expect(classifyChainFailure(fail(502), 'buy')).toBe('failed');
    expect(classifyChainFailure(null, 'buy')).toBe('failed');
  });

  test('before paying, it waits and tries again on its own, still on its way, and buys once', async () => {
    const { service, api } = setup();
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage
      .mockResolvedValueOnce(droppedTx('authorise payment'))
      .mockResolvedValueOnce(ok({ batchID: BATCH_A }, 201));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'executing', error: null });
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: false });
    expect(service.cancel()).toMatchObject({ ok: false });

    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS - 1);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(api.buyStorage).toHaveBeenCalledTimes(2);
    expect(api.buyStorage).toHaveBeenLastCalledWith({
      depth: 20,
      amountPerChunk: '65318400',
      immutable: true,
      maxXdaiWei: '432000000000000000',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A },
    });
    // The approved price and the one right after it: the retry writes the same.
    expect(api.getStorageQuote).toHaveBeenCalledTimes(2);
  });

  test('when the connection keeps dropping before paying, it stops and says the funds are safe', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(droppedRead('read xBZZ balance'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * MAX_TRANSIENT_RETRIES);
    expect(api.buyStorage).toHaveBeenCalledTimes(MAX_TRANSIENT_RETRIES + 1);
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error:
        'Buying storage failed: the connection to Gnosis Chain dropped. Your funds are still in your node wallet, and trying again only pays for what is still missing.',
    });

    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
    expect(api.buyStorage).toHaveBeenCalledTimes(MAX_TRANSIENT_RETRIES + 1);
  });

  test('a swap that may still be pending is never retried on its own; it is unknown, and the user checks the wallet first (round 13)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(droppedTx('swap xDAI for xBZZ'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: true,
      check: 'wallet',
      error:
        "Buying storage failed while your Swarm node was swapping xDAI for xBZZ, and Freedom couldn't tell whether the swap went through. Unchanged balances can still mean it is pending, and a change alone may be unrelated. A purchase or top-up that needs another swap can start once Freedom sees this swap land, or after 15 minutes; any xBZZ it got stays in the node wallet.",
    });

    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a retry that meets a busy node goes back to quoting, then buys', async () => {
    const { service, api } = setup();
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage
      .mockResolvedValueOnce(droppedTx('authorise payment'))
      .mockResolvedValueOnce(fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'))
      .mockResolvedValueOnce(ok({ batchID: BATCH_A }, 201));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(service.getState().operation.phase).toBe('quoting');
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(3);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('dispose stops a pending retry', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(droppedTx('authorise payment'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    service.dispose();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a write that answers after dispose schedules no retry', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answer;
    api.buyStorage.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      })
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    service.dispose();
    answer(droppedTx('authorise payment'));
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a retry whose stamp check is still out at dispose sends nothing', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(droppedTx('authorise payment'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    let answerStamps;
    api.getStamps.mockReturnValueOnce(
      new Promise((resolve) => {
        answerStamps = resolve;
      })
    );
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    service.dispose();
    answerStamps(ok({ stamps: [] }));
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test.each(['buy storage', 'batch registration failed'])(
    'after "%s" fails, it never buys again on its own and says the payment may have gone through',
    async (step) => {
      const { service, api } = setup();
      api.getStorageQuote.mockResolvedValue(ok(funded()));
      api.getStamps.mockResolvedValue(ok({ stamps: [] }));
      api.buyStorage.mockResolvedValue(droppedTx(step));

      service.arm({ kind: 'buy', planId: 'starter' });
      await settle();
      // A drop during registration comes after the payment: the payment went through, saving it didn't.
      expect(service.getState().operation).toMatchObject({
        phase: 'failed',
        uncertain: true,
        error:
          step === 'batch registration failed'
            ? "The payment went through, but your Swarm node couldn't save the new storage. Restart the node and let it find your storage before you buy again."
            : 'The connection to Gnosis Chain dropped after your Swarm node sent the payment, so it may still go through. Restart the node so it sees the result, then check your storage before you try again.',
      });

      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
      expect(api.buyStorage).toHaveBeenCalledTimes(1);
    }
  );

  test('a payment the RPC refused shows its own reason, not a dropped connection', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(
      fail(502, 'buy storage: rpc: rpc: insufficient funds for gas * price + value')
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const { operation } = service.getState();
    expect(operation).toMatchObject({ phase: 'failed', uncertain: false });
    expect(operation.error).toMatch(/insufficient funds for gas/);
    expect(operation.error).not.toMatch(/connection to Gnosis Chain dropped|may still go through/);

    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a swap the RPC refused shows its own reason, not "may still go through"', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(
      fail(502, 'swap xDAI for xBZZ: rpc: rpc: insufficient funds for gas * price + value')
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const { operation } = service.getState();
    expect(operation).toMatchObject({ phase: 'failed', uncertain: false });
    expect(operation.error).toMatch(/insufficient funds for gas/);
    expect(operation.error).not.toMatch(/may still go through/);
  });

  test('a payment never seen mined may still go through, without blaming the connection', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    api.buyStorage.mockResolvedValue(
      fail(502, 'buy storage: transaction never mined: 0xab (timeout 60s)')
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: true,
      error:
        "Gnosis Chain didn't confirm the payment, so it may still go through. Your Swarm node may not list it by itself, and an empty list while it is pending proves nothing: restart the node and let it finish looking for your storage before you buy again.",
    });
  });

  test('after the payment step fails, a new batch the node lists is the purchase', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps
      .mockResolvedValueOnce(ok({ stamps: [] }))
      .mockResolvedValue(ok({ stamps: [{ batchID: BATCH_B, usable: true, depth: 20, amount: '65318400' }] }));
    api.buyStorage.mockResolvedValue(droppedTx('buy storage'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_B },
    });
  });

  test('an extension or deposit whose payment may have gone through is uncertain too', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded({ settlementDepositPlur: '0' })));
    api.extendStorage.mockResolvedValue(droppedTx('resize storage'));
    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    // The top-up was paid before the resize; the new size is unconfirmed.
    expect(service.getState().operation.error).toMatch(/top-up went through.*may still go through/s);

    // A deposit reads its chequebook again after the transfer: a dropped
    // read there may follow a deposit that went through.
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockResolvedValue(droppedRead('read settlement deposit'));
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(service.getState().operation.error).toMatch(
      /check the chequebook deposit before you top it up again\.$/
    );

    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
    expect(api.extendStorage).toHaveBeenCalledTimes(1);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  test('a deposit whose transfer lost its connection may still go through, and is not sent again', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockResolvedValue(
      droppedTx('deposit into chequebook: deposit transfer')
    );
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(service.getState().operation.error).toMatch(
      /check the chequebook deposit before you top it up again\.$/
    );
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 5);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  test('a deposit whose own re-read before the transfer dropped is tried again on its own', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockResolvedValue(
      droppedRead('deposit into chequebook: read wallet xBZZ')
    );
    service.arm({ kind: 'deposit' });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * MAX_TRANSIENT_RETRIES);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(MAX_TRANSIENT_RETRIES + 1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed' });
    expect(service.getState().operation.uncertain).toBeFalsy();
    expect(service.getState().operation.error).toMatch(/the connection to Gnosis Chain dropped/);
  });

  test('a dropped read while extending, before paying, is retried with the extend label', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded({ settlementDepositPlur: '0' })));
    api.extendStorage.mockResolvedValue(droppedRead('read batch'));
    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * MAX_TRANSIENT_RETRIES);
    expect(api.extendStorage).toHaveBeenCalledTimes(MAX_TRANSIENT_RETRIES + 1);
    expect(service.getState().operation.error).toMatch(/^Extending storage failed: the connection/);
  });
});

describe('a dropped connection on a deposit of a chosen amount (#992)', () => {
  const AMOUNT = '1000000000000000'; // 0.1 xBZZ
  const URL_TEXT = 'error sending request for url (http://127.0.0.1:53211/ant-chain/[redacted])';
  const droppedRead = (step) => fail(502, `${step}: http: ${URL_TEXT}`);
  const funded = () =>
    ok(
      depositBody({
        needsTopUp: true,
        walletXdaiWei: '100000000000000000',
        swapInputWei: '85000000000000000',
        xdaiRequiredWei: '100000000000000000',
        xdaiToSendWei: '0',
        sufficientFunds: true,
      })
    );

  test('is tried again within the approved cap, and deposits', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(funded());
    api.topUpSettlementDeposit
      .mockResolvedValueOnce(droppedRead('read xDAI balance'))
      .mockResolvedValueOnce(ok(depositBody({ needsTopUp: false })));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(2);
    for (const [args] of api.topUpSettlementDeposit.mock.calls) {
      expect(args).toEqual({ amountPlur: AMOUNT, maxXdaiWei: '85000000000000000' });
    }
    expect(service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true } });
  });

  test('a connection that keeps dropping stops it, the write never sent past its retries', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(funded());
    api.topUpSettlementDeposit.mockResolvedValue(droppedRead('read xDAI balance'));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * (MAX_TRANSIENT_RETRIES + 1));
    expect(api.topUpSettlementDeposit.mock.calls.length).toBeLessThanOrEqual(MAX_TRANSIENT_RETRIES + 1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed' });
    expect(service.getState().operation.error).toMatch(/the connection to Gnosis Chain dropped/);
  });
});

describe('extend and deposit', () => {
  test('pays only for one of the node\'s own batches, and asks nothing for another', async () => {
    const { service, api, askSpend } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: 'bb'.repeat(32), usable: true, depth: 20 }] }));
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      error: expect.stringMatching(/isn't one of your Swarm node's batches/),
    });
    expect(api.getStorageQuote).not.toHaveBeenCalled();
    expect(askSpend).not.toHaveBeenCalled();
    expect(api.extendStorage).not.toHaveBeenCalled();
  });

  test('a resize must make the batch bigger, to a size Freedom offers', async () => {
    const { service, api, askSpend } = setup();
    ownBatch(api, 22);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 });
    await settle();
    expect(service.getState().operation.error).toMatch(/larger size/);
    expect(askSpend).not.toHaveBeenCalled();
    expect(service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 40 })).toMatchObject({
      ok: false,
      error: 'Choose a size from the list.',
    });
  });

  test('the chain bridge checks a top-up at the batch\'s depth now', async () => {
    const open = jest.fn();
    const { service, api } = setup({ spendPolicy: { open, close: jest.fn(), spent: jest.fn(() => null) } });
    ownBatch(api, 21);
    // Priced at the batch's depth, as Ant prices a top-up: per chunk times 2^21.
    api.getStorageQuote.mockResolvedValue(
      ok(quoteBody({ depth: 21, planCostPlur: (65318400n * 2n ** 21n).toString(), settlementDepositPlur: '0', bzzToAcquirePlur: (65318400n * 2n ** 21n).toString(), walletXdaiWei: '447000000000000000', xdaiToSendWei: '0', sufficientFunds: true }))
    );
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 });
    await settle();
    expect(open).toHaveBeenCalled();
    expect(open.mock.calls[0][1].batch).toMatchObject({ action: 'extend', depth: 21, newDepth: null, batchId: BATCH_A });
  });

  test('extends by days, and resizes with a depth, passing the quoted amount', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(
      // The wallet holds the xBZZ: no swap, the gas reserve alone.
      ok(funded({ amountPerChunk: '99', settlementDepositPlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000' }))
    );

    ownBatch(api);
    service.arm({ kind: 'extend', batchId: `0x${BATCH_A.toUpperCase()}`, days: 90 });
    await settle();
    expect(api.getStorageQuote).toHaveBeenLastCalledWith({
      batchId: BATCH_A,
      days: 90,
      depth: undefined,
    });
    expect(api.extendStorage).toHaveBeenLastCalledWith({
      batchId: BATCH_A,
      amountPerChunk: '99',
      depth: undefined,
      // A wallet already holding the xBZZ: a cap of 0 forbids a swap.
      maxXdaiWei: '0',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A },
    });

    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 });
    await settle();
    expect(api.getStorageQuote).toHaveBeenLastCalledWith({ batchId: BATCH_A, days: 0, depth: 22 });
    expect(api.extendStorage).toHaveBeenLastCalledWith({
      batchId: BATCH_A,
      amountPerChunk: '99',
      depth: 22,
      maxXdaiWei: '0',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  test('caps a target top-up at its quote’s swap input (freedom-hq/ant#332)', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(
      ok(
        depositBody({
          walletXdaiWei: '15700000000000000',
          xdaiToSendWei: '0',
          sufficientFunds: true,
        })
      )
    );
    service.arm({ kind: 'deposit' });
    await settle();
    expect(api.getSettlementDeposit).toHaveBeenCalledWith({ amountPlur: undefined });
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(api.topUpSettlementDeposit).toHaveBeenLastCalledWith({
      amountPlur: undefined,
      maxXdaiWei: '700000000000000',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  test('tops up the deposit only when it is short, once the xDAI is there', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody()));

    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      quote: { send: { display: '0.02' }, depositXbzz: '0.001' },
    });
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();

    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { deposit: true },
    });
  });

  test('a full deposit needs nothing; a missing or unmanaged chequebook is explained', async () => {
    const { service, api } = setup();
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { deposit: true, alreadyFull: true },
    });

    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ chequebook: null, needsTopUp: false }))
    );
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation.error).toMatch(/first storage purchase creates/);

    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ managed: false, needsTopUp: false }))
    );
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation.error).toMatch(/its own configuration/);
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });
});

describe('a deposit of a chosen amount (freedom-hq/ant#126)', () => {
  const AMOUNT = '1000000000000000'; // 0.1 xBZZ
  const SHORT = 'not enough xDAI: send 0.1201 more xDAI to your account, then try again';
  // Ant v0.5.80+'s `?amount=` read prices the amount itself: the swap's cap,
  // the gas reserve, what the wallet holds and what it still needs.
  const priced = ({ wallet, required = '120000000000000000', swap = '105000000000000000', ...rest } = {}) =>
    ok(
      depositBody({
        needsTopUp: false,
        shortfallPlur: '0',
        walletXdaiWei: wallet,
        swapInputWei: swap,
        gasReserveWei: (BigInt(required) - BigInt(swap)).toString(),
        xdaiRequiredWei: required,
        xdaiToSendWei: BigInt(wallet) >= BigInt(required) ? '0' : (BigInt(required) - BigInt(wallet)).toString(),
        sufficientFunds: BigInt(wallet) >= BigInt(required),
        ...rest,
      })
    );

  test('priced by the amount read: the pay step asks for what is missing, and it deposits once there', async () => {
    const { service, api, askSpend } = setup();
    // A full deposit is no reason to skip an amount the user asked for.
    api.getSettlementDeposit.mockResolvedValue(priced({ wallet: '0' }));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(api.getSettlementDeposit).toHaveBeenLastCalledWith({ amountPlur: AMOUNT });
    // Nothing is written while the wallet is short.
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      request: { kind: 'deposit', amountPlur: AMOUNT },
      quote: {
        walletAddress: WALLET,
        send: { display: '0.12', wei: '120000000000000000' },
        depositXbzz: '0.1',
        sufficientFunds: false,
      },
    });
    // The panel asked for the amount, with the swap and the reserve apart.
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(askSpend.mock.calls[0][0]).toMatchObject({
      action: 'deposit',
      deposit: AMOUNT,
      cost: '105000000000000000',
      reserve: '15000000000000000',
      toSend: '120000000000000000',
    });

    // Some arrived; the read's own figure for what is missing shows.
    api.getSettlementDeposit.mockResolvedValue(priced({ wallet: '110000000000000000' }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(service.getState().operation.quote.send.display).toBe('0.01');

    // A lower requirement the wallet already meets goes ahead at once, at
    // that read's cap, without waiting for more than it needs.
    api.getSettlementDeposit.mockResolvedValue(
      priced({ wallet: '110000000000000000', required: '100000000000000000', swap: '85000000000000000' })
    );
    api.topUpSettlementDeposit.mockResolvedValue(ok(depositBody({ needsTopUp: false })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(api.topUpSettlementDeposit).toHaveBeenLastCalledWith({
      amountPlur: AMOUNT,
      maxXdaiWei: '85000000000000000',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true } });
  });

  test('a node that already holds the xDAI deposits once approved', async () => {
    const { service, api, askSpend } = setup();
    api.getSettlementDeposit.mockResolvedValue(priced({ wallet: '900000000000000000' }));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(askSpend.mock.calls[0][0].toSend).toBeNull();
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('a higher price than approved asks again before anything is written', async () => {
    const { service, api, askSpend } = setup();
    api.getSettlementDeposit.mockResolvedValue(priced({ wallet: '0' }));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(askSpend).toHaveBeenCalledTimes(1);
    api.getSettlementDeposit.mockResolvedValue(
      priced({ wallet: '200000000000000000', required: '130000000000000000', swap: '115000000000000000' })
    );
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(askSpend).toHaveBeenCalledTimes(2);
  });

  test('a read whose swap and reserve do not make its total is not a price', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(
      priced({ wallet: '900000000000000000', xdaiRequiredWei: '1', swap: '105000000000000000' })
    );
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(service.getState().operation.phase).toBe('quoting');
  });

  test('a write refused for want of xDAI asks the read again before offering a payment', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(priced({ wallet: '900000000000000000' }));
    api.topUpSettlementDeposit.mockResolvedValue(fail(400, SHORT));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.phase).toBe('quoting');
  });

  test('keeps the deposit route’s guards: no chequebook, unmanaged', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: null })));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(service.getState().operation.error).toMatch(/first storage purchase creates/);

    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ managed: false })));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(service.getState().operation.error).toMatch(/its own configuration/);
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test('an amount out of range or not a PLUR integer is refused before anything runs', () => {
    const { service, api } = setup();
    for (const amountPlur of [
      '0',
      '-1',
      '1.5',
      'abc',
      '01000000000000000',
      1e15,
      '9999999999999',
    ]) {
      expect(service.arm({ kind: 'deposit', amountPlur })).toEqual({
        ok: false,
        error: expect.stringMatching(/between 0\.001 and 10 xBZZ/),
      });
    }
    expect(service.arm({ kind: 'deposit', amountPlur: '100000000000000001' }).ok).toBe(false);
    expect(parseDepositAmount('10000000000000')).toBe('10000000000000');
    expect(parseDepositAmount('100000000000000000')).toBe('100000000000000000');
    expect(api.getSettlementDeposit).not.toHaveBeenCalled();
  });


});

describe('the payment from the Freedom wallet', () => {
  test('a payment on its way withdraws the old figure; a failed re-read offers none, a smaller shortfall shows the new one (Codex on #1565)', async () => {
    const { service, api, getTransactionStatus } = setup();
    api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: new (require('events').EventEmitter)() });
    await settle();
    expect(service.getState().operation.phase).toBe('awaiting-funds');
    expect(service.trackFundingTx('0x' + 'ab'.repeat(32))).toEqual({ ok: true });
    expect(service.getState().operation.phase).toBe('quoting');
    api.getStorageQuote.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation.phase).toBe('quoting');
    // While the payment is pending, a read that still sees the unfunded wallet offers nothing (round 2).
    api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation.phase).toBe('quoting');
    // Confirmed: the next read's smaller shortfall is the one offered.
    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    api.getStorageQuote.mockResolvedValue(ok(quoteBody({ xdaiToSendWei: '10000000000000000' })));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(service.getState().operation).toMatchObject({ phase: 'awaiting-funds', quote: { xdaiToSendWei: '10000000000000000' } });
  });

  test('a confirmed payment re-quotes at once instead of waiting for the next tick', async () => {
    const { service, api, getTransactionStatus } = setup();
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    expect(service.trackFundingTx(TX_HASH)).toEqual({ ok: true });
    expect(service.getState().operation.fundingTx).toEqual({ hash: TX_HASH, status: 'pending' });
    await settle();
    expect(getTransactionStatus).toHaveBeenCalledWith(TX_HASH, 100);

    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(FUNDING_TX_POLL_MS);

    expect(service.getState().operation.phase).toBe('done');
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a reverted payment is reported, and the purchase stays armed', async () => {
    const { service, getTransactionStatus } = setup();
    getTransactionStatus.mockResolvedValue({ status: 'failed' });
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    service.trackFundingTx(TX_HASH);
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'quoting',
      fundingTx: { status: 'failed' },
    });
    expect(service.getState().operation.notice).toMatch(/failed on Gnosis Chain/);

    // The next quote keeps the payment failure on screen.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation.notice).toMatch(/failed on Gnosis Chain/);
  });

  test('ignores a hash without an armed purchase or in the wrong shape', () => {
    const { service } = setup();
    expect(service.trackFundingTx(TX_HASH)).toEqual({ ok: false });
    service.arm({ kind: 'buy', planId: 'starter' });
    expect(service.trackFundingTx('0x123')).toMatchObject({ ok: false });
  });
});

describe('watching and the account snapshot', () => {
  test('polls the chain-backed account only while a surface watches', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ walletXdaiWei: '250000000000000000' }))
    );
    api.getStamps.mockResolvedValue(ok({ stamps: [{ usable: true }] }));

    await settle();
    expect(api.getSettlementDeposit).not.toHaveBeenCalled();

    service.watch('1:node-card', true);
    await settle();
    expect(api.getSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(service.getState().account).toEqual({
      readAt: expect.any(Number),
      stale: false,
      storage: 'available',
      walletAddress: WALLET,
      xdai: '0.25',
      xdaiWei: '250000000000000000',
      bzz: '0',
      chequebook: {
        address: CHEQUEBOOK,
        deposit: '0',
        target: '0.001',
        needsTopUp: true,
        managed: true,
      },
    });

    await jest.advanceTimersByTimeAsync(WATCH_REFRESH_MS);
    expect(api.getSettlementDeposit).toHaveBeenCalledTimes(2);

    service.unwatchPrefix('1:');
    await jest.advanceTimersByTimeAsync(WATCH_REFRESH_MS * 4);
    expect(api.getSettlementDeposit).toHaveBeenCalledTimes(2);
  });

  test('reads balances through the Bee API on a node without the storage routes', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValue(fail(404, 'Not Found'));
    service.watch('1:node-card', true);
    await settle();

    expect(service.getState().account).toEqual({
      readAt: expect.any(Number),
      stale: false,
      storage: 'missing',
      walletAddress: WALLET,
      xdai: '0.25',
      xdaiWei: '250000000000000000',
      bzz: '0.5',
      chequebook: {
        address: CHEQUEBOOK,
        deposit: '0.001',
        target: null,
        needsTopUp: false,
        managed: null,
      },
    });
  });

  test('forgets the node’s snapshot when it stops, and broadcasts only real changes', async () => {
    const { service, node, published } = setup();
    service.watch('1:node-card', true);
    await settle();
    expect(service.getState().account).not.toBeNull();

    const before = published.length;
    service.handleNodeStatus();
    expect(published).toHaveLength(before);

    node.status = 'stopped';
    service.handleNodeStatus();
    expect(published).toHaveLength(before + 1);
    expect(service.getState()).toMatchObject({
      account: null,
      readiness: { key: 'stopped' },
      stamps: { known: false },
    });
  });
});

describe('restart', () => {
  test('restarts the node once, from main, and reports a failure', async () => {
    const { service, restartNode } = setup({ status: 'error', error: 'Health check failed' });

    const first = service.restartNode();
    await expect(service.restartNode()).resolves.toMatchObject({ ok: false });
    await expect(first).resolves.toEqual({ ok: true, error: null });
    expect(restartNode).toHaveBeenCalledTimes(1);

    restartNode.mockRejectedValueOnce(new Error('port in use'));
    await expect(service.restartNode()).resolves.toEqual({ ok: false, error: 'port in use' });
    expect(service.getState().restart).toEqual({ inProgress: false, error: 'port in use' });
  });

  test('leaves nodes it does not manage alone', async () => {
    const { service, restartNode } = setup({ registryMode: 'reused' });
    await expect(service.restartNode()).resolves.toMatchObject({ ok: false });
    expect(restartNode).not.toHaveBeenCalled();
  });
});

describe('pickers', () => {
  test('prices every plan', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockImplementation(async ({ depth }) =>
      depth === 22 ? fail(502, 'rpc error') : ok(quoteBody({ depth }))
    );

    const { plans } = await service.getPlans();
    expect(api.getStorageQuote.mock.calls.map(([args]) => args)).toEqual(
      PLANS.map(({ depth, days }) => ({ depth, days }))
    );
    expect(plans.map((p) => [p.id, p.quote?.price.display ?? null])).toEqual([
      ['starter', '0.45'],
      ['advanced', '0.45'],
      ['plus', null],
    ]);
    expect(plans[2].error).toBe('Getting a price failed on Gnosis Chain: rpc error');
  });

  test('offers only sizes above the batch’s depth, keeping its expiry', async () => {
    const { service, api } = setup();
    const { durations, sizes } = await service.getExtendOptions(BATCH_A, 21);

    expect(durations.map((d) => d.days)).toEqual([30, 90, 180, 365]);
    // Every size up to the picker's largest, not only the plans' (#1257).
    expect(sizes.map((s) => s.depth)).toEqual([22, 23, 24, 25, 26, 27, 28]);
    expect(sizes[0]).toMatchObject({ depth: 22, usableBytes: 7_730_000_000 });
    expect(api.getStorageQuote).toHaveBeenCalledWith({ batchId: BATCH_A, days: 0, depth: 22 });
    expect(api.getStorageQuote).toHaveBeenCalledWith({ batchId: BATCH_A, days: 0, depth: 28 });
    expect(durations[0].quote).toMatchObject({ price: { display: '0.45' } });
    await expect(service.getExtendOptions(BATCH_A, 28)).resolves.toMatchObject({ sizes: [] });

    await expect(service.getExtendOptions('nope', 20)).resolves.toMatchObject({
      durations: [],
      sizes: [],
    });
  });
});

describe('sizes and custom prices (#1257)', () => {
  test("plans and the picker are sized by Swarm's table", () => {
    expect(PLANS.map((p) => [p.id, p.depth, p.usableBytes])).toEqual([
      ['starter', 20, 687_620_000],
      ['advanced', 21, 2_600_000_000],
      ['plus', 22, 7_730_000_000],
    ]);
    expect(SIZES.map((s) => s.depth)).toEqual([19, 20, 21, 22, 23, 24, 25, 26, 27, 28]);
    expect(SIZES.every((s) => Number.isInteger(s.usableBytes) && s.usableBytes > 0)).toBe(true);
    const { service } = setup();
    expect(service.getState()).toMatchObject({ sizes: SIZES, maxDays: MAX_STORAGE_DAYS });
  });

  test('prices a custom buy or extend request without arming it', async () => {
    const { service, api } = setup();

    await expect(service.quote({ kind: 'buy', depth: 23, days: 45 })).resolves.toMatchObject({
      request: { kind: 'buy', depth: 23, days: 45 },
      quote: { price: { display: '0.45' } },
      error: null,
    });
    expect(api.getStorageQuote).toHaveBeenLastCalledWith({ depth: 23, days: 45 });

    await expect(
      service.quote({ kind: 'extend', batchId: BATCH_A, days: 400 })
    ).resolves.toMatchObject({ request: { kind: 'extend', days: 400 }, error: null });
    expect(api.getStorageQuote).toHaveBeenLastCalledWith({
      batchId: BATCH_A,
      days: 400,
      depth: undefined,
    });
    expect(service.getState().operation).toBeNull();
  });

  test('a refused request or a failed price says why', async () => {
    const { service, api } = setup();
    await expect(service.quote({ kind: 'buy', depth: 40, days: 30 })).resolves.toEqual({
      request: null,
      quote: null,
      error: 'Choose a size from the list.',
    });
    await expect(service.quote({ kind: 'deposit' })).resolves.toMatchObject({
      quote: null,
      error: 'Unknown operation.',
    });
    expect(api.getStorageQuote).not.toHaveBeenCalled();

    api.getStorageQuote.mockResolvedValue(fail(502, 'rpc error'));
    await expect(service.quote({ kind: 'buy', depth: 20, days: 2 })).resolves.toMatchObject({
      quote: null,
      error: 'Getting a price failed on Gnosis Chain: rpc error',
    });
  });
});

describe('registerPublishSetupIpc', () => {
  const path = require('path');
  const { pathToFileURL } = require('url');
  const RENDERER = path.resolve(__dirname, '..', '..', 'renderer');

  const statusListeners = [];
  const antManager = {
    getStatus: jest.fn(() => ({ status: 'stopped', error: null })),
    onStatusChange: jest.fn((listener) => statusListeners.push(listener)),
    restartAnt: jest.fn().mockResolvedValue(),
  };

  // One app instance for the block, as in main: the service is a lazy
  // singleton wired to ant-manager when its IPC is registered.
  beforeAll(() => {
    mockIpcHandlers.clear();
    jest.isolateModules(() => {
      jest.doMock('../ant-manager', () => antManager);
      jest.doMock('../service-registry', () => ({
        getRegistry: () => ({ ant: { mode: 'bundled' } }),
        getAntApiUrl: () => null,
      }));
      jest.doMock('../wallet/transaction-service', () => ({ getTransactionStatus: jest.fn() }));
      require('./publish-setup-service').registerPublishSetupIpc();
    });
  });

  beforeEach(() => {
    mockWebContents.length = 0;
  });

  const contents = (url) => ({
    getURL: () => url,
    send: jest.fn(),
  });

  test('registers the setup channels and follows the node', async () => {
    expect([...mockIpcHandlers.keys()].sort()).toEqual(
      [
        'swarm:setup-arm',
        'swarm:setup-cancel',
        'swarm:setup-get-extend-options',
        'swarm:setup-get-plans',
        'swarm:setup-get-state',
        'swarm:setup-quote',
        'swarm:setup-restart-node',
        'swarm:setup-track-funding-tx',
        'swarm:setup-watch',
      ].sort()
    );
    expect(statusListeners).toHaveLength(1);

    await expect(mockIpcHandlers.get('swarm:setup-get-state')()).resolves.toMatchObject({
      readiness: { key: 'stopped' },
    });
    // ant-manager's restart, which the bundled node's Swarm subscriptions
    // wait through (restartingUrl), and one planned
    // restart, so page calls made meanwhile wait too (#988).
    await mockIpcHandlers.get('swarm:setup-restart-node')();
    expect(antManager.restartAnt).toHaveBeenCalledTimes(1);
  });

  test('pushes state to the chrome and internal pages, never to a web page', () => {
    const chrome = contents(pathToFileURL(path.join(RENDERER, 'index.html')).href);
    const settings = contents(pathToFileURL(path.join(RENDERER, 'pages', 'settings.html')).href);
    const page = contents('https://example.com/');
    const lookalike = contents('file:///tmp/pages/settings.html');
    mockWebContents.push(chrome, settings, page, lookalike);

    antManager.getStatus.mockReturnValue({ status: 'error', error: 'Startup timed out' });
    statusListeners[0]({ status: 'error', error: 'Startup timed out' });

    expect(chrome.send).toHaveBeenCalledWith(
      'swarm:setup-state',
      expect.objectContaining({ readiness: expect.objectContaining({ key: 'error' }) })
    );
    expect(settings.send).toHaveBeenCalledTimes(1);
    expect(page.send).not.toHaveBeenCalled();
    expect(lookalike.send).not.toHaveBeenCalled();
  });

  test('setup-cancel with { dismiss: true } is a dismissal, not a cancel', () => {
    const cancel = mockIpcHandlers.get('swarm:setup-cancel');
    const armed = mockIpcHandlers.get('swarm:setup-arm')({}, { kind: 'buy', planId: 'starter' });
    expect(armed).toMatchObject({ ok: true });
    const { id } = armed.state.operation;

    // A dismissal never drops a purchase that is still running…
    expect(cancel({ sender: { id: 3 } }, id, { dismiss: true })).toMatchObject({
      ok: true,
      state: { operation: { id } },
    });
    expect(cancel({ sender: { id: 3 } }, 'x', { dismiss: true })).toMatchObject({
      state: { operation: { id } },
    });
    // …while a cancel does.
    expect(cancel({ sender: { id: 3 } }, id)).toMatchObject({
      ok: true,
      state: { operation: null },
    });
  });

  test('drops a closed window’s watches', async () => {
    const destroyed = [];
    const sender = { id: 7, once: jest.fn((event, cb) => destroyed.push([event, cb])) };

    await mockIpcHandlers.get('swarm:setup-watch')({ sender }, 'node-card', true);
    await mockIpcHandlers.get('swarm:setup-watch')({ sender }, 'storage', true);
    expect(sender.once).toHaveBeenCalledTimes(1);
    expect(destroyed[0][0]).toBe('destroyed');
    destroyed[0][1]();

    // Watching again after the window went away registers a new cleanup.
    await mockIpcHandlers.get('swarm:setup-watch')({ sender }, 'node-card', true);
    expect(sender.once).toHaveBeenCalledTimes(2);
  });
});

// The sidebar only chooses a purchase: the node wallet pays once the user
// approves it in the approvals panel of the window that chose it
// (wallet-approvals.js `confirmStorage`), from main's own record of it, and
// the chain bridge holds the bundled node to that record's ceilings.
describe("the approvals panel approves what the node's wallet spends", () => {
  const CHROME = { id: 501 };
  const { usableBytesForDepth } = jest.requireActual('./batch-sizes');
  const { EventEmitter } = require('events');

  function deferredPanel() {
    const asks = [];
    const askSpend = jest.fn((request) => new Promise((resolve) => asks.push({ request, resolve })));
    return { askSpend, asks };
  }
  const rejectAll = (asked) =>
    jest.fn(async (request) => {
      asked.push(request);
      return { approved: false, code: 'USER_REJECTED' };
    });

  test("nothing is quoted again or written while it asks; the view is main's record, the swap cap and the reserve apart", async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation.phase).toBe('approving');
    expect(panel.asks[0].request).toEqual({
      sender: CHROME,
      signal: expect.any(AbortSignal),
      action: 'buy',
      wallet: WALLET,
      chainId: 100,
      cost: '432000000000000000',
      reserve: '15000000000000000',
      toSend: null,
      price: '68491306598400',
      deposit: '10000000000000',
      size: usableBytesForDepth(20),
      days: 30,
      immutable: true,
      batch: null,
      earlier: null,
    });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 5);
    expect(api.getStorageQuote).toHaveBeenCalledTimes(1);
    expect(api.buyStorage).not.toHaveBeenCalled();
    panel.asks[0].resolve({ approved: true });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('rejected: dropped, nothing spent or quoted again; no approval to be had: failed, nothing spent', async () => {
    const { service, api } = setup({ askSpend: rejectAll([]) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toBeNull();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 5);
    expect(api.getStorageQuote).toHaveBeenCalledTimes(1);
    for (const [answer, message] of [
      [{ approved: false, code: 'NO_WINDOW' }, 'has closed'],
      [{ approved: false, code: 'LIMIT_EXCEEDED' }, 'Too many approvals'],
      [new Error('gone'), 'could not ask you'],
    ]) {
      const ctx = setup({ askSpend: jest.fn(async () => (answer instanceof Error ? Promise.reject(answer) : answer)) });
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      ctx.service.arm({ kind: 'buy', planId: 'starter' });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining(message) });
      expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    }
    expect(api.buyStorage).not.toHaveBeenCalled();
  });

  test('a price above the approval by a single wei asks again (raw, not cent-rounded); a lower one buys without asking', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(panel.asks[0].request).toMatchObject({ toSend: '447000000000000000' });
    panel.asks[0].resolve({ approved: true });
    await settle();
    expect(service.getState().operation.phase).toBe('awaiting-funds');
    api.getStorageQuote.mockResolvedValue(ok(funded({ swapInputWei: '432000000000000001', xdaiRequiredWei: '447000000000000001' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(panel.asks).toHaveLength(2);
    expect(panel.asks[1].request.cost).toBe('432000000000000001');
    panel.asks[1].resolve({ approved: false, code: 'USER_REJECTED' });
    await settle();
    expect(service.getState().operation).toBeNull();
    expect(api.buyStorage).not.toHaveBeenCalled();

    // A higher storage price alone asks too; a lower price buys at once.
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    api.getStorageQuote.mockResolvedValue(ok(funded({ planCostPlur: '70000000000000' })));
    panel.asks[2].resolve({ approved: true });
    await settle();
    expect(panel.asks).toHaveLength(4);
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(
      ok(funded({ swapInputWei: '425000000000000000', xdaiRequiredWei: '440000000000000000', planCostPlur: '60000000000000' }))
    );
    panel.asks[3].resolve({ approved: true });
    await settle();
    expect(panel.asks).toHaveLength(4);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Codex's finding 4: the same price from another wallet is not the approval.
  test('an equal price from another payer asks again, and the write checks the payer at dispatch itself', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    const OTHER = '0x' + '99'.repeat(20);
    api.getStorageQuote.mockResolvedValue(ok(funded({ walletAddress: OTHER })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(panel.asks).toHaveLength(2);
    expect(panel.asks[1].request.wallet).toBe(OTHER);
    // Approved for the other wallet, but the node answering at dispatch pays from the first.
    panel.asks[1].resolve({ approved: true });
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining('changed since you approved') });
  });

  // Codex's finding 8: the owner closing while an equal funded price is out; a real shutdown.
  test('the window that chose it closing revokes it at an equal funded price; dispose stops it at once', async () => {
    const owner = new EventEmitter();
    const { service, api } = setup();
    let answerQuote;
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody())).mockReturnValueOnce(new Promise((resolve) => (answerQuote = resolve)));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: owner });
    await settle();
    owner.emit('destroyed');
    expect(service.getState().operation).toBeNull();
    answerQuote(ok(funded()));
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();

    let late;
    api.getStorageQuote.mockReset().mockReturnValue(new Promise((resolve) => (late = resolve)));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: new EventEmitter() });
    service.dispose();
    late(ok(funded()));
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
  });

  test('how each operation ended stays readable by id: done after its dismissal, cancelled when rejected or replaced', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(api);
    const first = service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME }).state.operation.id;
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(service.outcomeOf(first)).toMatchObject({ phase: 'done' });
    service.dismiss(first);
    expect(service.getState().operation).toBeNull();
    expect(service.outcomeOf(first)).toMatchObject({ phase: 'done' });

    const second = service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME }).state.operation.id;
    await settle();
    panel.asks[1].resolve({ approved: false, code: 'USER_REJECTED' });
    await settle();
    expect(service.outcomeOf(second)).toMatchObject({ phase: 'cancelled' });
    const third = service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME }).state.operation.id;
    service.arm({ kind: 'buy', planId: 'plus' }, { sender: CHROME });
    expect(service.outcomeOf(third)).toMatchObject({ phase: 'cancelled' });
  });

  test('on an external node, a connection lost at "authorise payment", after a possible swap, is not tried again', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(fail(502, 'authorise payment: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error: expect.stringMatching(/^Buying storage failed: the connection to Gnosis Chain dropped after your Swarm node swapped any xDAI it needed/),
    });
  });

  test('closing the window during the reads before the write, or during a retry wait, sends nothing (Codex on #1565)', async () => {
    // Closed while the payer is read, after the approval: no write.
    const owner = new EventEmitter();
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answerPayer;
    api.getAddresses.mockReturnValueOnce(new Promise((resolve) => (answerPayer = resolve)));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: owner });
    await settle();
    expect(service.getState().operation.phase).toBe('executing');
    owner.emit('destroyed');
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/closed before Freedom sent it/) });

    // Closed during the wait before a retry: the retry sends nothing.
    const second = new EventEmitter();
    api.getAddresses.mockResolvedValue(ok({ ethereum: WALLET }));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'read xDAI balance: http: error sending request for url (http://127.0.0.1:1/ant-chain/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: second });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    second.emit('destroyed');
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.phase).toBe('failed');
  });

  test('a write handed to the transport but not yet sent stops when its window closes; a retry stopped after a write says what may be spent (round 2)', async () => {
    const owner = new (require('events').EventEmitter)();
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let release;
    api.buyStorage.mockImplementationOnce((_args, opts) => new Promise((resolve) => {
      // As the transport does: a signal aborted before the dial sends nothing.
      release = () => resolve(opts.signal.aborted ? { ok: false, status: 0, data: null, message: null, notSent: true } : ok({ batchID: BATCH_A }));
    }));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: owner });
    await settle();
    owner.emit('destroyed');
    release();
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/Nothing was spent/) });

    // The first write went out and dropped at "authorise payment"; the window closes in the retry wait.
    const second = new (require('events').EventEmitter)();
    api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: second });
    await settle();
    second.emit('destroyed');
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/may already have swapped/) });
  });

  test('a buy dispatched before its window closes finishes once, with its own batch (round 3)', async () => {
    const owner = new (require('events').EventEmitter)();
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answer;
    api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: owner });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    owner.emit('destroyed');
    answer(ok({ batchID: BATCH_A }));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(service.getState().operation).toMatchObject({ phase: 'done', result: { batchId: BATCH_A } });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a remote write the transport refused to dial because its window closed says nothing was spent, not a timeout (round 3)', async () => {
    const owner = new (require('events').EventEmitter)();
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answer;
    api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: owner });
    await settle();
    owner.emit('destroyed');
    answer({ ok: false, status: 0, data: null, message: 'not dialled', timedOut: true, refused: true });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/Nothing was spent/) });
  });

  test("an extension retry whose last list read fails says an earlier attempt may have spent, not that nothing was (round 3)", async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const listed = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20 }] });
    let failNext = false;
    api.getStamps.mockImplementation(() => Promise.resolve(failNext && service.getState().operation?.phase === 'executing' ? fail(504, 'timed out') : listed));
    api.extendStorage.mockResolvedValueOnce(fail(502, 'authorise payment: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(api.extendStorage).toHaveBeenCalledTimes(1);
    failNext = true;
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.extendStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/may already have swapped/) });
    expect(service.getState().operation.error).not.toMatch(/Nothing was spent/);
  });

  test('a chosen deposit whose write failed after a transfer of its amount is done only if the deposit grew by it; otherwise unknown (rounds 3-4)', async () => {
    for (const landed of [true, false]) {
      const spent = new Map();
      const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null };
      const { service, api } = setup({ spendPolicy });
      const priced = (depositPlur) =>
        // As Ant v0.5.81 answers: the book's shortfall from its target, and no xBZZ to acquire with enough in the wallet.
        ok(depositBody({ depositPlur, shortfallPlur: (BigInt(depositPlur) >= 10_000_000_000_000n ? 0n : 10_000_000_000_000n - BigInt(depositPlur)).toString(), needsTopUp: BigInt(depositPlur) < 10_000_000_000_000n, walletBzzPlur: '20000000000000', bzzToAcquirePlur: '0', walletXdaiWei: '900000000000000000', swapInputWei: '0', gasReserveWei: '15000000000000000', xdaiRequiredWei: '15000000000000000', xdaiToSendWei: '0', sufficientFunds: true }));
      api.getSettlementDeposit.mockResolvedValue(priced('0'));
      api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        // The bridge let one transfer of exactly the amount out, then refused the write's own.
        spent.set(service.getState().operation.id, { depositPlur: 10_000_000_000_000n });
        api.getSettlementDeposit.mockResolvedValue(priced(landed ? '10000000000000' : '0'));
        return fail(502, 'deposit into chequebook: deposit transfer: Freedom refused the transaction: Not the deposit that was approved');
      });
      service.arm({ kind: 'deposit', amountPlur: '10000000000000' }, { sender: CHROME });
      await settle();
      if (landed) {
        expect(service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true } });
      } else {
        expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/couldn't confirm/) });
      }
      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 2);
      expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    }
  });

  test('a chosen top-up after a transfer of its amount: a revert only the node reports, growth a refill could explain, or from an unmatched or unreadable balance, is unconfirmed (round 5)', async () => {
    // Ant's own receipt comes unverified: a revert it reports for a transfer
    // the bridge let out is unknown until the verified receipt says so, and
    // no balance settles it meanwhile (#1571).
    const reported = { phase: 'failed', uncertain: true, error: expect.stringMatching(/^Your Swarm node says the top-up's transfer reverted on Gnosis Chain, but Freedom couldn't verify that/) };
    const cases = [
      { message: 'deposit into chequebook: deposit transfer: transaction reverted: 0x0', after: '10000000000000', expect: reported, holds: true },
      // A receipt the RPC answered without a status (Ant writes it as ""): no
      // proof it failed. The book's growth decides, as for any unclear end.
      { message: 'deposit into chequebook: deposit transfer: transaction reverted: ', after: '10000000000000', expect: { phase: 'done' } },
      { message: 'deposit into chequebook: deposit transfer: transaction reverted: ', after: '0', expect: { phase: 'failed', uncertain: true }, holds: true },
      // Growth a refill could explain, or no refill record: the next read of
      // that same balance can't settle the pending top-up either (round 13).
      { refilled: 10_000_000_000_000n, after: '10000000000000', expect: { phase: 'failed', uncertain: true }, holds: true },
      { wallet: '0x' + '9'.repeat(40), after: '10000000000000', expect: { phase: 'failed', uncertain: true }, holds: true },
      // Another book's balance confirms nothing.
      { chequebook: '0x' + 'a1'.repeat(20), after: '10000000000000', expect: { phase: 'failed', uncertain: true } },
      // A swap that reverted is not the transfer's revert: unconfirmed, not a definite failure.
      { message: 'deposit into chequebook: swap xDAI for xBZZ: transaction reverted: 0x0', after: '0', expect: { phase: 'failed', uncertain: true } },
      { message: 'deposit into chequebook: deposit transfer: transaction ran out of gas: used all of its 100000 gas limit (receipt status 0x0)', after: '10000000000000', expect: reported, holds: true },
      { after: 'lots', expect: { phase: 'failed', uncertain: true } },
      // A refill record that can't be read is unknown, not empty.
      { refilled: null, after: '10000000000000', expect: { phase: 'failed', uncertain: true }, holds: true },
    ];
    for (const c of cases) {
      const spent = new Map();
      const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null, refilledSince: () => ('refilled' in c ? c.refilled : 0n) };
      const { service, api, pendingBooks } = setup({ spendPolicy });
      const priced = (depositPlur, walletAddress = WALLET, chequebook = CHEQUEBOOK) =>
        // As Ant v0.5.81 answers: the book's shortfall from its target, and no xBZZ to acquire with enough in the wallet.
        ok(depositBody({ depositPlur, walletAddress, chequebook, shortfallPlur: /^\d+$/.test(depositPlur) && BigInt(depositPlur) < 10_000_000_000_000n ? (10_000_000_000_000n - BigInt(depositPlur)).toString() : '0', needsTopUp: /^\d+$/.test(depositPlur) && BigInt(depositPlur) < 10_000_000_000_000n, walletBzzPlur: '20000000000000', bzzToAcquirePlur: '0', walletXdaiWei: '900000000000000000', swapInputWei: '0', gasReserveWei: '15000000000000000', xdaiRequiredWei: '15000000000000000', xdaiToSendWei: '0', sufficientFunds: true }));
      api.getSettlementDeposit.mockResolvedValue(priced('0'));
      api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        spent.set(service.getState().operation.id, { depositPlur: 10_000_000_000_000n });
        api.getSettlementDeposit.mockResolvedValue(priced(c.after, c.wallet, c.chequebook));
        return fail(502, c.message ?? 'deposit into chequebook: deposit transfer: Freedom refused the transaction: Not the deposit that was approved');
      });
      service.arm({ kind: 'deposit', amountPlur: '10000000000000' }, { sender: CHROME });
      await settle();
      expect(service.getState().operation).toMatchObject(c.expect);
      expect(service.getState().operation.error ?? '').not.toMatch(/Added/);
      if (c.holds) {
        await service.refresh({ withAccount: true, freshAccount: true });
        // Kept for the approved chequebook, whatever the read showed; shown
        // only while the node's own wallet and chequebook are read.
        expect(pendingBooks()).toEqual([CHEQUEBOOK]);
        if (!c.wallet && !c.chequebook) expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
      }
    }
  });

  test('a node that answers neither the payer nor the version on a retry keeps the earlier-attempt warning (round 5)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    api.getAddresses.mockResolvedValue(fail(504, 'timed out'));
    api.getHealth.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation.error).toMatch(/couldn't reach your Swarm node/);
    expect(service.getState().operation.error).toMatch(/may already have swapped/);
    expect(service.getState().operation.error).not.toMatch(/0\.5\.80/);
  });

  test('a registration 503 after a paid batch, or with no budget left, is a payment warning: no new price, no second POST (round 9)', async () => {
    for (const [paid, message] of [
      [true, 'buy storage: chain not ready'],
      [false, 'node loop is no longer accepting commands'],
      [false, 'node loop dropped the batch registration request'],
    ]) {
      const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: () => (paid ? { storagePlur: 1n, depositPlur: 0n, gasWei: 0n } : null) };
      const { service, api } = setup({ spendPolicy });
      api.getStorageQuote.mockResolvedValue(ok(funded()));
      api.buyStorage.mockResolvedValueOnce(fail(503, message));
      service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
      expect(api.buyStorage).toHaveBeenCalledTimes(1);
      expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    }
  });

  test('on an external node with no debit here: a reverted resize after the top-up, an unconfirmed one, a reverted top-up, and a failed registration (round 10)', async () => {
    const cases = [
      ['extend', 'resize storage: transaction reverted: 0x0', { uncertain: true }, /top-up went through.*size didn't change/s],
      ['extend', 'resize storage: rpc: Chain request failed: all sources down', { uncertain: true }, /may still go through/],
      ['extend', 'extend storage: transaction reverted: 0x0', { uncertain: false }, /./],
      ['buy', 'batch registration failed: register batch: No space left on device (os error 28)', { uncertain: true }, /couldn't save the new storage/],
    ];
    for (const [kind, message, expected, says] of cases) {
      const { service, api } = setup({ registryMode: 'external' });
      api.getStorageQuote.mockResolvedValue(ok(kind === 'extend' ? resizeQuote() : funded()));
      ownBatch(api);
      api.extendStorage.mockResolvedValueOnce(fail(502, message));
      api.buyStorage.mockResolvedValueOnce(fail(502, message));
      service.arm(kind === 'extend' ? { kind, batchId: BATCH_A, days: 0, depth: 21 } : { kind, planId: 'starter' }, { sender: CHROME });
      await settle();
      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 2);
      expect(service.getState().operation).toMatchObject({ phase: 'failed', ...expected });
      expect(service.getState().operation.error).toMatch(says);
      expect(kind === 'extend' ? api.extendStorage : api.buyStorage).toHaveBeenCalledTimes(1);
    }
  });

  test('on an external node, an RPC error at a payment step or the deposit read is ambiguous: one write, uncertain, the right check (round 11)', async () => {
    const cases = [
      ['buy', 'buy storage: rpc: rpc: {"code":-32005,"message":"limit exceeded"}', /storage/i],
      ['deposit', 'read settlement deposit: rpc: limit exceeded', /chequebook deposit/],
    ];
    for (const [kind, message, check] of cases) {
      const { service, api } = setup({ registryMode: 'external' });
      api.getStorageQuote.mockResolvedValue(ok(funded()));
      api.getSettlementDeposit.mockResolvedValue(
        ok(
          depositBody({
            needsTopUp: true,
            depositPlur: '0',
            walletBzzPlur: '0',
            bzzToAcquirePlur: '1000000000000000',
            swapInputWei: '85000000000000000',
            gasReserveWei: '15000000000000000',
            xdaiRequiredWei: '100000000000000000',
            walletXdaiWei: '900000000000000000',
            xdaiToSendWei: '0',
            sufficientFunds: true,
          })
        )
      );
      api.buyStorage.mockResolvedValueOnce(fail(502, message));
      api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, message));
      service.arm(kind === 'buy' ? { kind, planId: 'starter' } : { kind, amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 2);
      expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
      expect(service.getState().operation.error).toMatch(check);
      expect(kind === 'buy' ? api.buyStorage : api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    }
    // A send the RPC refused stays definite.
    const { service, api } = setup({ registryMode: 'external' });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'buy storage: rpc: insufficient funds for gas * price + value'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false });
  });

  test('an unconfirmed resize: the chain depth decides when it already landed; otherwise the warning says Storage may lag (round 11)', async () => {
    for (const chainDepth of [21, 20]) {
      const { service, api, askSpend } = setup({ registryMode: 'external' });
      api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
      ownBatch(api);
      api.getChainBatch = jest.fn(async () => ok({ batchID: BATCH_A, depth: chainDepth }));
      api.extendStorage.mockResolvedValueOnce(fail(502, 'resize storage: rpc: Chain request failed: all sources down'));
      service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
      await settle();
      // The approval shows the resize's own price, and no deposit.
      expect(askSpend.mock.calls[0][0]).toMatchObject({ action: 'extend', batch: BATCH_A, size: usableBytesForDepth(21), price: '68491306598400', deposit: null });
      if (chainDepth === 21) {
        expect(service.getState().operation).toMatchObject({ phase: 'done' });
      } else {
        expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
        expect(service.getState().operation.error).toMatch(/even after a restart/);
      }
    }
  });

  // An empty book a chosen 0.1 xBZZ top-up can pay for from the node wallet.
  const EMPTY_BOOK = () =>
    ok(
      depositBody({
        needsTopUp: true,
        depositPlur: '0',
        walletBzzPlur: '0',
        bzzToAcquirePlur: '1000000000000000',
        swapInputWei: '85000000000000000',
        gasReserveWei: '15000000000000000',
        xdaiRequiredWei: '100000000000000000',
        walletXdaiWei: '900000000000000000',
        xdaiToSendWei: '0',
        sufficientFunds: true,
      })
    );
  const DEPOSIT_AMBIGUOUS = /^Freedom couldn't tell whether the top-up went through\. Check the chequebook deposit before you top it up again\.$/;
  const NOT_SENT_CLAIM = /after your Swarm node sent the payment/;

  // Ant v0.5.81's own messages (funding.rs, chequebook_store.rs, lib.rs).
  test.each([
    ['buy', 'buy storage: rpc: rpc: {"code":-32000,"message":"already known"}', true, /^Gnosis Chain didn't confirm the payment, so it may still go through\./],
    // A receipt without a status (Ant writes it as ""): no proof it failed. Status 0x0 is.
    ['buy', 'buy storage: transaction reverted: ', true, /^Gnosis Chain didn't confirm the payment, so it may still go through\./],
    ['buy', 'buy storage: transaction reverted: 0x0', false, /transaction reverted: 0x0/],
    ['deposit', 'deposit into chequebook: deposit transfer: transaction reverted: ', true, DEPOSIT_AMBIGUOUS],
    ['deposit', 'deposit into chequebook: deposit transfer: transaction reverted: 0x0', false, /transaction reverted: 0x0/],
    // A refusal phrase in a read after the transfer proves no send was refused.
    ['deposit', 'read settlement deposit: rpc: insufficient funds for gas * price + value', true, DEPOSIT_AMBIGUOUS],
    // Nor does a mined failure's wording inside a read: there is no transfer receipt there.
    ['deposit', 'read settlement deposit: rpc: transaction reverted: 0x0', true, DEPOSIT_AMBIGUOUS],
    ['deposit', 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"insufficient funds for gas * price + value"}', false, /insufficient funds/],
    ['deposit', 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"already known"}', true, DEPOSIT_AMBIGUOUS],
    ['deposit', 'read settlement deposit: rpc: limit exceeded', true, DEPOSIT_AMBIGUOUS],
    ['deposit', 'read settlement deposit: decode: ABI return shorter than word', true, DEPOSIT_AMBIGUOUS],
    ['deposit', 'read settlement deposit: decode: Odd number of digits', true, DEPOSIT_AMBIGUOUS],
    ['buy', 'storage purchase receipt had no batch', true, /^Gnosis Chain didn't confirm the payment, so it may still go through\./],
    // Before anything that moves value: plain failures, nothing said about a payment.
    ['deposit', 'read xBZZ balance: rpc: limit exceeded', false, /limit exceeded/],
    ['deposit', 'read xBZZ balance: decode: Odd number of digits', false, /Odd number of digits/],
    ['deposit', 'deposit into chequebook: read chequebook deposit: rpc: limit exceeded', false, /limit exceeded/],
    // The swap: unknown, so it is checked before trying again.
    ['buy', 'swap xDAI for xBZZ: rpc: rpc: {"code":-32005,"message":"limit exceeded"}', true, /couldn't tell whether the swap went through\. Unchanged balances can still mean it is pending, and a change alone may be unrelated\. A purchase or top-up that needs another swap can start once Freedom sees this swap land, or after 15 minutes/],
  ])('on an external node, %s failing with "%s": uncertain %s (rounds 12–13)', async (kind, message, uncertain, says) => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    api.buyStorage.mockResolvedValueOnce(fail(502, message));
    api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, message));
    service.arm(kind === 'buy' ? { kind, planId: 'starter' } : { kind, amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 2);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain });
    expect(service.getState().operation.error).toMatch(says);
    expect(service.getState().operation.error).not.toMatch(NOT_SENT_CLAIM);
    expect(kind === 'buy' ? api.buyStorage : api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  test("on the bundled node, a top-up's final read that fails after the bridge let its transfer out is ambiguous (round 13)", async () => {
    const spent = new Map();
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null };
    const { service, api } = setup({ spendPolicy });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      spent.set(service.getState().operation.id, { depositPlur: 10_000_000_000_000n, storagePlur: 0n, gasWei: 1n });
      return fail(502, 'read settlement deposit: decode: Odd number of digits');
    });
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(service.getState().operation.error).toMatch(DEPOSIT_AMBIGUOUS);
    // Nothing went out: the same read failing is a plain failure.
    const other = setup({ spendPolicy: { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: () => null } });
    other.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    other.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'read settlement deposit: decode: Odd number of digits'));
    other.service.arm({ kind: 'deposit' });
    await settle();
    expect(other.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false });
  });

  test('a top-up that may still be pending holds back another until a read of its own chequebook shows it (round 13)', async () => {
    const { service, api, askSpend, pendingBooks } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'deposit into chequebook: deposit transfer: rpc: receipt unavailable'));
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(service.getState().pendingDeposit).toEqual({ amountPlur: '1000000000000000', since: expect.any(Number), until: expect.any(Number), expired: false, landed: false, confirmedAt: null, awaitingRead: false, readAt: expect.any(Number), holdUntil: expect.any(Number), confirmed: null });
    // Another top-up into that chequebook is held back meanwhile, from any surface.
    expect(service.arm({ kind: 'deposit' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/may still be on its way/) });
    // A fresh read of the same book, still empty: it may be on its way.
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).not.toBeNull();
    // The same chequebook under another wallet settles nothing; its warning
    // isn't shown on that wallet's screen, and the record is kept.
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ walletAddress: '0x' + '9'.repeat(40), depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' }))
    );
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
    expect(pendingBooks()).toEqual([CHEQUEBOOK]);
    // Another chequebook (B) holding the amount settles nothing either, and
    // B isn't held: its own top-up may be armed.
    const BOOK_B = '0x' + 'cd'.repeat(20);
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ chequebook: BOOK_B, depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' }))
    );
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
    expect(pendingBooks()).toEqual([CHEQUEBOOK]);
    // With B cached, a top-up arms; its price names the first chequebook,
    // still empty: held there, before anything is asked.
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    askSpend.mockClear();
    expect(service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false, error: expect.stringMatching(/may still be on its way/) });
    expect(askSpend).not.toHaveBeenCalled();
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    // The same book with the amount: it landed.
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' })));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
    expect(pendingBooks()).toEqual([]);
  });

  test('after fifteen minutes a pending top-up holds back nothing, but stays as a caution until the balance shows it (round 13)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'read settlement deposit: rpc: limit exceeded'));
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    await jest.advanceTimersByTimeAsync(15 * 60_000 + 1000);
    expect(service.getState().pendingDeposit).toMatchObject({ expired: true });
    expect(service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    service.cancel();
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' })));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
  });

  const SWAP_LOST = 'swap xDAI for xBZZ: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}';
  const OTHER_WALLET = '0x' + '9'.repeat(40);

  // A swap from the node wallet whose outcome is unknown, on an empty book.
  async function loseSwap(ctx) {
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, SWAP_LOST));
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, check: 'wallet' });
  }

  test('an unclear swap leaves no pending top-up, but a pending swap for its wallet (rounds 13–15)', async () => {
    const ctx = setup({ registryMode: 'external' });
    await loseSwap(ctx);
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    expect(ctx.service.getState().pendingSwap).toEqual({ since: expect.any(Number), until: expect.any(Number) });
    expect(ctx.pendingSwapStore.load()).toEqual([
      expect.objectContaining({ wallet: WALLET, xdaiWei: '900000000000000000', bzzPlur: '0', swapXdaiWei: '85000000000000000' }),
    ]);
  });

  test('a pending swap survives a restart of Freedom: no second swap is asked for that wallet, another wallet is not held, and the swap showing ends it (round 15)', async () => {
    const pendingSwapStore = createMemoryPendingStore();
    const first = setup({ registryMode: 'external', pendingSwapStore });
    await loseSwap(first);
    first.service.dispose();

    const again = setup({ registryMode: 'external', pendingSwapStore });
    again.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    await again.service.watch('deposit', true, { fresh: true });
    // Same wallet, unchanged balances: the warning, and no second swap approval.
    expect(again.service.getState().pendingSwap).not.toBeNull();
    again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(again.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/swap of xDAI for xBZZ your node started may still be on its way/) });
    expect(again.askSpend).not.toHaveBeenCalled();
    expect(again.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    // Another wallet is not held.
    again.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, walletAddress: OTHER_WALLET }));
    again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(again.askSpend).toHaveBeenCalledTimes(1);
    again.service.cancel();
    // Back on the first wallet, still unchanged: still held (B didn't drop it).
    again.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(again.askSpend).toHaveBeenCalledTimes(1);
    expect(again.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/may still be on its way/) });
    // The swap shows (the wallet holds xBZZ now): ended, here and in the store.
    again.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, walletBzzPlur: '1000000000000000', bzzToAcquirePlur: '0', swapInputWei: '0' }));
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingSwap).toBeNull();
    expect(pendingSwapStore.load()).toEqual([]);
    again.service.watch('deposit', false);
  });

  // The wallet after the lost swap: a small unrelated credit (0.00001 xBZZ),
  // or xDAI gone on fees, the book still empty.
  const PARTIAL_CREDIT = () => ok({ ...EMPTY_BOOK().data, walletBzzPlur: '100000000000' });
  const XDAI_ONLY = () => ok({ ...EMPTY_BOOK().data, walletXdaiWei: '800000000000000000' });

  test.each([
    ['a partial xBZZ credit, read by a fresh watch', PARTIAL_CREDIT, 'watch'],
    ['a partial xBZZ credit, read by the retry price alone', PARTIAL_CREDIT, 'price'],
    ['xDAI gone with no xBZZ, read by a fresh watch', XDAI_ONLY, 'watch'],
  ])('after a restart, %s proves nothing: the swap stays held, nothing is asked or sent (round 16)', async (_label, read, via) => {
    const pendingSwapStore = createMemoryPendingStore();
    const first = setup({ registryMode: 'external', pendingSwapStore });
    await loseSwap(first);
    first.service.dispose();
    // Freedom starts again some minutes later: the hold keeps its own end.
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    const again = setup({ registryMode: 'external', pendingSwapStore });
    again.api.getSettlementDeposit.mockResolvedValue(read());
    if (via === 'watch') {
      await again.service.watch('deposit', true, { fresh: true });
      expect(again.service.getState().pendingSwap).toMatchObject({ until: pendingSwapStore.load()[0].at + 15 * 60_000 });
    }
    again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(again.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/swap of xDAI for xBZZ your node started may still be on its way/) });
    expect(again.askSpend).not.toHaveBeenCalled();
    expect(again.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(pendingSwapStore.load()).toHaveLength(1);
    expect(again.service.getState().pendingSwap).not.toBeNull();
    // Its own end: ten more minutes, from the first record, not a new fifteen.
    await jest.advanceTimersByTimeAsync(10 * 60_000 + 1000);
    expect(again.service.getState().pendingSwap).toBeNull();
    if (via === 'watch') again.service.watch('deposit', false);
  });

  test("only the swap's own receipt, verified and complete, ends a hold with a hash; another's, an empty one or an unverified one doesn't (round 17)", async () => {
    const hash = `0x${'5'.repeat(64)}`;
    const SWAP_HELPER = '0x5f346eee2056edfae2a98e6675f63f34702c3f68';
    const own = { transactionHash: hash, blockNumber: '0x10', status: '0x1', from: WALLET, to: SWAP_HELPER };
    const answers = [
      ['none yet', { receipt: null, verified: false }, true],
      ["another transaction's", { receipt: { ...own, transactionHash: `0x${'7'.repeat(64)}` }, verified: true }, true],
      ['an empty one', { receipt: {}, verified: true }, true],
      ['one with no status', { receipt: { ...own, status: undefined }, verified: true }, true],
      ['one from another sender', { receipt: { ...own, from: '0x' + '9'.repeat(40) }, verified: true }, true],
      ['one to another contract', { receipt: { ...own, to: '0x' + '8'.repeat(40) }, verified: true }, true],
      ['one with no block number', { receipt: { ...own, blockNumber: null }, verified: true }, true],
      ['its own, unverified', { receipt: own, verified: false }, true],
      ['its own, verified', { receipt: own, verified: true }, false],
    ];
    const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: Date.now(), xdaiWei: '900000000000000000', bzzPlur: '0', swapXdaiWei: '85000000000000000', requiredBzzPlur: '1000000000000000', swapHash: hash }]);
    const getSwapReceipt = jest.fn();
    const { service, api, askSpend } = setup({ registryMode: 'external', pendingSwapStore, getSwapReceipt });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    for (const [label, answer, held] of answers) {
      getSwapReceipt.mockResolvedValueOnce(answer);
      await service.refresh({ withAccount: true });
      await settle();
      expect([label, service.getState().pendingSwap !== null, pendingSwapStore.load().length === 1]).toEqual([label, held, held]);
      if (held) {
        service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
        await settle();
        expect(askSpend).not.toHaveBeenCalled();
      }
    }
    expect(getSwapReceipt).toHaveBeenCalledWith(hash);
  });

  test('with a recorded hash, no balance ends the hold, not even a full credit; without one, growth by the minimum output does, from any starting balance (round 17)', async () => {
    const hash = `0x${'5'.repeat(64)}`;
    for (const [swapHash, before, after, held] of [
      [hash, '0', '1000000000000000', true],
      [null, '99990000000000', '1099989999999999', true],
      [null, '99990000000000', '1099990000000000', false],
    ]) {
      const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: Date.now(), xdaiWei: '900000000000000000', bzzPlur: before, swapXdaiWei: '85000000000000000', requiredBzzPlur: '1000000000000000', swapHash }]);
      const { service, api } = setup({ registryMode: 'external', pendingSwapStore });
      api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, walletBzzPlur: after }));
      await service.refresh({ withAccount: true });
      expect([swapHash, after, service.getState().pendingSwap !== null]).toEqual([swapHash, after, held]);
    }
  });

  test("a refill of Ant's own since the hold leaves the balance proving nothing (round 17)", async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: () => null, refilledSince: () => 10_000_000_000_000n };
    const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: Date.now(), xdaiWei: '1', bzzPlur: '0', swapXdaiWei: '1', requiredBzzPlur: '1000000000000000', swapHash: null }]);
    const { service, api } = setup({ spendPolicy, pendingSwapStore });
    api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, walletBzzPlur: '2000000000000000' }));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingSwap).not.toBeNull();
  });

  test("a lost answer after the bridge let a swap out holds the wallet's swap, across a restart; with nothing let out, none (round 16)", async () => {
    for (const swapLetOut of [true, false]) {
      const pendingSwapStore = createMemoryPendingStore();
      const spent = new Map();
      const hash = `0x${'6'.repeat(64)}`;
      const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null, swapHashes: () => (swapLetOut ? [hash] : []) };
      const first = setup({ spendPolicy, pendingSwapStore });
      first.api.getStorageQuote.mockResolvedValue(ok(funded()));
      first.api.buyStorage.mockImplementationOnce(async () => {
        if (swapLetOut) spent.set(first.service.getState().operation.id, { swapXdaiWei: 432000000000000000n, gasWei: 1n, storagePlur: 0n, depositPlur: 0n });
        return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
      });
      first.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      expect(first.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
      expect(pendingSwapStore.load()).toHaveLength(swapLetOut ? 1 : 0);
      if (swapLetOut) expect(pendingSwapStore.load()[0]).toMatchObject({ wallet: WALLET, swapHash: hash, requiredBzzPlur: '78491306598400' });
      first.service.dispose();
      const again = setup({ pendingSwapStore });
      again.api.getStorageQuote.mockResolvedValue(ok(funded()));
      again.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      expect(again.askSpend).toHaveBeenCalledTimes(swapLetOut ? 0 : 1);
      again.service.cancel();
    }
  });

  test("on an external node, a gateway's own 502, with a message or none, places nothing: a buy that could swap holds the wallet's swap; a known step after the swap doesn't (round 17)", async () => {
    for (const [answer, held] of [
      [fail(502, 'Bad Gateway'), true],
      [fail(502), true],
      // Ant names the payment step: it got there only once the swap was mined.
      [fail(502, 'buy storage: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}'), false],
    ]) {
      const ctx = setup({ registryMode: 'external' });
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      ctx.api.buyStorage.mockResolvedValueOnce(answer);
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
      expect([answer.message, ctx.pendingSwapStore.load().length]).toEqual([answer.message, held ? 1 : 0]);
      // A top-up needing a swap from that wallet: held unasked, or asked.
      ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
      ctx.askSpend.mockClear();
      ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      expect(ctx.askSpend).toHaveBeenCalledTimes(held ? 0 : 1);
      ctx.service.cancel();
    }
  });

  test('on the bundled node a matching new batch with no batch payment let out is not this purchase: the swap stays held (round 17)', async () => {
    const spent = new Map();
    const hash = `0x${'6'.repeat(64)}`;
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null, swapHashes: () => [hash] };
    const { service, api, pendingSwapStore } = setup({ spendPolicy });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    // Another batch of the same depth and per-chunk amount appears meanwhile.
    api.getStamps.mockResolvedValueOnce(ok({ stamps: [] })).mockResolvedValue(ok({ stamps: [{ batchID: BATCH_B, depth: 20, amount: '65318400', usable: true }] }));
    api.buyStorage.mockImplementationOnce(async () => {
      spent.set(service.getState().operation.id, { swapXdaiWei: 432000000000000000n, gasWei: 1n, storagePlur: 0n, depositPlur: 0n });
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(pendingSwapStore.load()).toEqual([expect.objectContaining({ swapHash: hash })]);
  });

  // A book the wallet's own xBZZ can top up: no swap needed.
  // A credited book reads as Ant would: nothing short, nothing to top up.
  const FUNDED_WALLET_BOOK = (depositPlur = '0') =>
    ok({
      ...EMPTY_BOOK().data,
      depositPlur,
      ...(BigInt(depositPlur) > 0n ? { needsTopUp: false, shortfallPlur: '0' } : {}),
      walletBzzPlur: '2000000000000000',
      bzzToAcquirePlur: '0',
      swapInputWei: '0',
      xdaiRequiredWei: '15000000000000000',
    });

  test.each([
    ['an empty body', fail(503)],
    ['"Service Unavailable"', fail(503, 'Service Unavailable')],
    ['a gateway 409', fail(409, 'Conflict')],
    ['a gateway 500', fail(500, 'Internal Server Error')],
    ['a near match of the busy text', fail(409, 'another on-chain operation is in progress at the gateway')],
    // Reads like Ant's refusal but isn't it: no automatic retry.
    ['a near match of the catch-up text', fail(503, 'Upstream response lost, nothing was sent back to the client')],
    ["Ant's text without its JSON shape", { ok: false, status: 503, data: { message: 'chain init in progress; retry shortly' }, message: 'chain init in progress; retry shortly' }],
  ])("a gateway's own 503, 409 or 500 after an external top-up (%s) is unknown: one POST, the warning, the record, no silent retry (rounds 18–19)", async (_label, answer) => {
    const ctx = setup({ registryMode: 'external' });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(answer);
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // The next price would even show the first deposit in full.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/couldn't tell whether the top-up went through/) });
    expect(ctx.pendingBooks()).toEqual([CHEQUEBOOK]);
    // No swap could be pending: none was possible (a zero cap).
    expect(ctx.pendingSwapStore.load()).toEqual([]);
    // A second top-up into that chequebook is refused, unasked.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test("Ant's own pre-write refusals still go back to pricing: its chain-init 503 and its busy 409 (round 18)", async () => {
    for (const answer of [
      fail(503, 'chain init in progress; retry shortly'),
      fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes"),
      fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'),
    ]) {
      const ctx = setup({ registryMode: 'external' });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(answer);
      ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation.phase).toBe('quoting');
      await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
      expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(2);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    }
  });

  test("a gateway's 503 after an external top-up that could swap holds the swap too (round 18)", async () => {
    const ctx = setup({ registryMode: 'external' });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(503, 'Service Unavailable'));
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.pendingSwapStore.load()).toHaveLength(1);
    expect(ctx.pendingBooks()).toEqual([CHEQUEBOOK]);
  });

  test('on an external node a matching new batch is not this purchase: the swap stays held and the result uncertain (round 18)', async () => {
    const ctx = setup({ registryMode: 'external' });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getStamps.mockResolvedValueOnce(ok({ stamps: [] })).mockResolvedValue(ok({ stamps: [{ batchID: BATCH_B, depth: 20, amount: '65318400', usable: true }] }));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'Bad Gateway'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(ctx.pendingSwapStore.load()).toHaveLength(1);
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.askSpend.mockClear();
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
  });

  // A spend policy that tells of swaps the way the real one does.
  function eventPolicy() {
    let listener = null;
    const spent = new Map();
    return {
      open: jest.fn(),
      pause: jest.fn(),
      close: jest.fn(),
      spent: (id) => spent.get(id) ?? null,
      swapHashes: (id) => spent.get(id)?.hashes ?? [],
      subscribeSwaps(fn) {
        listener = fn;
        return () => (listener = null);
      },
      admit(id, hash) {
        spent.set(id, { swapXdaiWei: 432000000000000000n, gasWei: 1n, storagePlur: 0n, depositPlur: 0n, hashes: [hash] });
        listener?.({ type: 'admitted', kind: 'swap', opId: id, wallet: WALLET, hash, xdaiWei: 432000000000000000n });
      },
      release(id, hash) {
        spent.set(id, { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n, hashes: [] });
        listener?.({ type: 'released', kind: 'swap', opId: id, wallet: WALLET, hash });
      },
      // Admitted, then (unless `sent: false`) sent for certain, as the bridge tells it.
      admitTransfer(id, hash, plur, { sent = true } = {}) {
        spent.set(id, { swapXdaiWei: 0n, gasWei: 1n, storagePlur: 0n, depositPlur: BigInt(plur), hashes: [] });
        listener?.({ type: 'admitted', kind: 'transfer', opId: id, wallet: WALLET, hash, chequebook: CHEQUEBOOK, bzzPlur: BigInt(plur) });
        if (sent) listener?.({ type: 'sent', kind: 'transfer', opId: id, wallet: WALLET, hash });
      },
      uncertainTransfer(id, hash) {
        listener?.({ type: 'uncertain', kind: 'transfer', opId: id, wallet: WALLET, hash });
      },
      // The budget closed (a stop): no spend, no uncertainty left to read.
      forget(id) {
        spent.delete(id);
      },
      releaseTransfer(id, hash) {
        spent.set(id, { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n, hashes: [] });
        listener?.({ type: 'released', kind: 'transfer', opId: id, wallet: WALLET, hash });
      },
    };
  }

  const LOST = { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };

  test('a transfer that was never sent leaves its hash free: a new top-up sending the same transaction gets its own hold, across a restart (round 19)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    // First attempt: admitted, then not sent (the core unavailable).
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, hash, '1000000000000000');
      policy.releaseTransfer(id, hash);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(pendingStore.load()).toEqual([]);
    // A new top-up re-signs the same transaction; this time it goes out, and the answer is lost.
    await jest.advanceTimersByTimeAsync(60_000);
    let admittedAt;
    let answer;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      admittedAt = Date.now();
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      return new Promise((resolve) => (answer = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // The answer comes five seconds later, lost.
    await jest.advanceTimersByTimeAsync(5_000);
    answer(LOST);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    // Its own hold, from its own admission, not the answer's time.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: hash, at: admittedAt })]);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    expect(again.askSpend).not.toHaveBeenCalled();
  });

  test('a swap that was never sent leaves no hold, even hashless, and a new purchase sending the same swap gets its own (round 19)', async () => {
    const hash = `0x${'6'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    // Given back before Ant's own wait for its receipt times out.
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admit(id, hash);
      policy.release(id, hash);
      return fail(502, `swap xDAI for xBZZ: transaction ${hash} was sent but no receipt arrived within 70s; it may still be mined`);
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.pendingSwapStore.load()).toEqual([]);
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return LOST;
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.pendingSwapStore.load()).toEqual([expect.objectContaining({ swapHash: hash })]);
  });

  test("a swap's hold stays after a successful write or a later step while its verified receipt can't be had (round 19)", async () => {
    for (const answer of [ok({ batchID: BATCH_B }), fail(502, 'authorise payment: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}')]) {
      const hash = `0x${'6'.repeat(64)}`;
      const policy = eventPolicy();
      const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      ctx.api.buyStorage.mockImplementationOnce(async () => {
        policy.admit(ctx.service.getState().operation.id, hash);
        return answer;
      });
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      expect(getSwapReceipt).toHaveBeenCalledWith(hash);
      expect(ctx.pendingSwapStore.load()).toEqual([expect.objectContaining({ swapHash: hash })]);
      ctx.service.dispose();
    }
  });

  test('a verified mined transfer: the top-up is done, and the hold stays until a read started after shows the credit; a verified revert frees a new one (round 19)', async () => {
    for (const status of ['0x1', '0x0']) {
      const hash = `0x${'7'.repeat(64)}`;
      const policy = eventPolicy();
      let answerReceipt;
      const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
        return LOST;
      });
      ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
      // A fresh read still shows zero (the transfer not mined yet), then the receipt comes.
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
      expect(ctx.service.getState().account.chequebook).toMatchObject({ deposit: '0' });
      let held;
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (held = resolve)));
      answerReceipt({ receipt: { transactionHash: hash, blockNumber: '0x10', status, from: WALLET, to: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' }, verified: true });
      await settle();
      if (status === '0x1') {
        // Landed: done, and still held while the balance is read again.
        expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
        expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
        expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
        held?.(FUNDED_WALLET_BOOK('1000000000000000'));
        await settle();
        expect(ctx.service.getState().pendingDeposit).toBeNull();
      } else {
        held?.(FUNDED_WALLET_BOOK());
        await settle();
        expect(ctx.service.getState().pendingDeposit).toBeNull();
        expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
        ctx.service.cancel();
      }
      ctx.service.dispose();
    }
  });

  const VERIFIED = (hash, status = '0x1') => ({
    receipt: { transactionHash: hash, blockNumber: '0x10', status, from: WALLET, to: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' },
    verified: true,
  });

  test('the credit before the receipt: the top-up is done, its outcome too, and no Try Again stays on it (round 20)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    // The credit shows while the receipt lookup is still out.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'done' });
    // The receipt comes after: still done.
    answerReceipt?.(VERIFIED(hash));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'done' });
  });

  test("the receipt during the failed POST's balance check: the answer that follows reads it, and the top-up is done (round 20)", async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => VERIFIED(hash));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      // The failed POST's own balance check is held after it read zero.
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation.phase).toBe('executing');
    // Meanwhile a watch verifies the transfer and reads the credit.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await settle();
    // The held check answers its old zero.
    releaseCheck(FUNDED_WALLET_BOOK());
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true } });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'done' });
  });

  test('a landed top-up stays landed through a read that still shows zero and past fifteen minutes, until a read shows the credit (round 20)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // Verified just before the fifteen minutes run out.
    await jest.advanceTimersByTimeAsync(14 * 60_000);
    getSwapReceipt.mockResolvedValueOnce(VERIFIED(hash));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    // A later read still shows zero (the balance source behind): still landed.
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    // Past the old fifteen minutes, still landed, still held; and across a restart.
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(pendingStore.load()).toEqual([expect.objectContaining({ landed: true })]);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    // The read that shows the credit: gone.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
  });

  test("a top-up's failed write that the book already shows as added: done, and its record goes with it (round 20)", async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
      return fail(502, 'deposit into chequebook: deposit transfer: Freedom refused the transaction: Not the deposit that was approved');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true } });
    expect(ctx.pendingBooks()).toEqual([]);
  });

  test("a refill of Ant's own after the hold leaves even full growth proving nothing (round 20)", async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: () => null, refilledSince: (since) => (since >= Date.now() - 1000 ? 5n : 0n) };
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: '1000000000000000', proof: 'growth', at: Date.now() },
    ]);
    const { service, api } = setup({ spendPolicy, pendingStore });
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000000'));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
  });

  test('a failure is classed by the node mode the write was approved under, not one it changed to meanwhile (round 20)', async () => {
    const ctx = setup({ registryMode: 'bundled' });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      // The registry says external now, and the service has seen it; the
      // write went to the bundled node.
      ctx.node.registryMode = 'external';
      ctx.service.handleNodeStatus();
      expect(ctx.service.getState().node.registryMode).toBe('external');
      return fail(502, 'read settlement deposit: decode: Odd number of digits');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // Bundled, with no transfer let out (no bridge debit): a plain failure, no swap hold.
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false });
    expect(ctx.pendingSwapStore.load()).toEqual([]);
  });

  // A top-up whose transfer went out and whose answer was lost: failed, uncertain, held.
  async function lostTopUp(ctx, policy, hash) {
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    return ctx.service.getState().operation.id;
  }

  test.each([
    ['no balance read answers after it, to minute 75', 'no-read'],
    ['the machine sleeps across the deadline while the read is out', 'sleep'],
  ])('a confirmed top-up never turns back into "used up" from the snapshot read before it: %s (round 21)', async (_label, how) => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, hash);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(14 * 60_000);
    // Verified; the read that follows doesn't answer (failing, or out while asleep).
    getSwapReceipt.mockResolvedValueOnce(VERIFIED(hash));
    if (how === 'no-read') ctx.api.getSettlementDeposit.mockResolvedValue(fail(504, 'timed out'));
    else ctx.api.getSettlementDeposit.mockImplementation(() => new Promise(() => {}));
    void ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, awaitingRead: true, expired: false });
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    const state = ctx.service.getState();
    // Past the hour: no longer holding a deliberate top-up in main, but the
    // snapshot is marked last known and the confirmation still says so.
    expect(state.pendingDeposit).toMatchObject({ landed: true, awaitingRead: true, expired: true, confirmedAt: expect.any(Number) });
    expect(state.account).toMatchObject({ stale: true, chequebook: { deposit: '0' } });
    // Main's refusal ends with the hour; a deliberate top-up still needs its
    // price read, which fails here: nothing is asked.
    ctx.askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    await jest.advanceTimersByTimeAsync(1000);
    expect(ctx.askSpend).not.toHaveBeenCalled();
    ctx.service.cancel();
  });

  test('a balance read since the confirmation that still lacks the credit: past the hour, a caution beside it, and a new top-up allowed (round 21)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, hash);
    getSwapReceipt.mockResolvedValueOnce(VERIFIED(hash));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // The read after the confirmation answers zero (the balance source behind).
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, awaitingRead: false, expired: false });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, awaitingRead: false, expired: true });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    ctx.service.cancel();
  });

  test('the credit first, then the receipt, then a read that goes back to zero: still confirmed and held (round 21)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, hash);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    // The receipt now, and the balance source answers the old zero again.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    answerReceipt(VERIFIED(hash));
    await settle();
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
  });

  test("a dismissed top-up whose receipt comes later has its recorded outcome made done, and the one on screen is left alone (round 21)", async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const ended = [];
    ctx.service.onOperationEnd((outcome) => ended.push(outcome));
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    // B, a purchase, now on screen.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.askSpend.mockImplementationOnce(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const second = ctx.service.getState().operation.id;
    void ctx.service.refresh({ withAccount: true });
    await settle();
    answerReceipt(VERIFIED(hash));
    await settle();
    expect(ctx.service.outcomeOf(first)).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
    expect(ended.at(-1)).toMatchObject({ id: first, phase: 'done' });
    expect(ctx.service.getState().operation).toMatchObject({ id: second, kind: 'buy', phase: 'approving' });
    expect(ctx.published.at(-1).operation).toMatchObject({ id: second });
  });

  test('an uncertain send stays uncertain when the budget closes during the amount check: a matching credit then proves nothing (round 21)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, hash, '1000000000000000');
      policy.uncertainTransfer(id, hash);
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // The node stops while the amount check is out: the budget is gone.
    policy.forget(ctx.service.getState().operation.id);
    releaseCheck(FUNDED_WALLET_BOOK('1000000000000000'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(ctx.pendingStore.load()).toEqual([expect.objectContaining({ uncertain: true, proof: 'none' })]);
  });

  test('a transfer the bridge never said was sent (its broadcast cut short) has no balance proof (round 21)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, hash, '1000000000000000', { sent: false });
      policy.forget(id);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.pendingStore.load()).toEqual([expect.objectContaining({ proof: 'none', requiredPlur: null })]);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ expired: false });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed' });
  });

  test('a top-up done on a balance whose verified receipt then says it reverted is a failure after all (round 21)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, hash);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    answerReceipt(VERIFIED(hash, '0x0'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false, error: expect.stringMatching(/reverted/) });
  });

  test('while a top-up is held, the watch reads the balance even in its startup cadence (round 21)', async () => {
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() },
    ]);
    const { service, api } = setup({ pendingStore });
    // The stamp list unknown: the watch stays in its startup cadence.
    api.getStamps.mockResolvedValue(fail(503));
    service.watch('deposit', true);
    await settle();
    const before = api.getSettlementDeposit.mock.calls.length;
    await jest.advanceTimersByTimeAsync(STARTUP_REFRESH_MS + 100);
    expect(api.getSettlementDeposit.mock.calls.length).toBeGreaterThan(before);
    service.watch('deposit', false);
  });

  test('a confirmation time ahead of the clock counts from now, kept so, and its hold ends an hour later (round 21)', async () => {
    const future = Date.now() + 365 * 24 * 60 * 60_000;
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: null, proof: 'none', at: future, landed: true, landedAt: future, transferHash: `0x${'7'.repeat(64)}` },
    ]);
    const { service, api } = setup({ pendingStore });
    await settle();
    expect(pendingStore.load()[0].landedAt).toBeLessThan(future);
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await service.refresh({ withAccount: true });
    const { until } = service.getState().pendingDeposit;
    expect(until).toBeLessThanOrEqual(Date.now() + 60 * 60_000 + 1000);
    expect(service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    await jest.advanceTimersByTimeAsync(until - Date.now() + 1);
    expect(service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    service.cancel();
  });

  test.each([
    ["A's confirmation first, then B's revert", 'A-then-B'],
    ["B's revert first, then A's confirmation", 'B-then-A'],
  ])("a retry B that reverts while the earlier top-up A is confirmed: A's confirmation stays, B is done, no Try Again, a new top-up is refused, also after a restart (round 23): %s", async (_label, order) => {
    const hashA = `0x${'7'.repeat(64)}`;
    const hashB = `0x${'8'.repeat(64)}`;
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    // A: lost, the book still empty.
    const opA = await lostTopUp(ctx, policy, hashA);
    const atA = pendingStore.load()[0].at;
    // Minute 16: A's fifteen-minute hold is over; Try Again (linked to A) approves B.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hashB, '1000000000000000');
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000', retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(opB).not.toBe(opA);
    expect(ctx.service.getState().operation.phase).toBe('executing');
    // While B's amount check is out: A verified, B reverted, in either order.
    await jest.advanceTimersByTimeAsync(30_000);
    if (order === 'A-then-B') {
      receipts[hashA] = VERIFIED(hashA);
      receipts[hashB] = VERIFIED(hashB, '0x0');
      await ctx.service.refresh({ withAccount: true });
      await settle();
    } else {
      receipts[hashB] = VERIFIED(hashB, '0x0');
      await ctx.service.refresh({ withAccount: true });
      await settle();
      receipts[hashA] = VERIFIED(hashA);
      await ctx.service.refresh({ withAccount: true });
      await settle();
    }
    // B's check answers zero.
    releaseCheck(FUNDED_WALLET_BOOK());
    await settle();
    // A is done in history; B is done because A landed: no Try Again.
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done' });
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true } });
    // A's confirmation, with its first time and amount, still speaks; a new top-up is refused unasked.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: hashA, at: atA, amountPlur: '1000000000000000', landed: true })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    ctx.askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    // After a restart, the same.
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    await settle();
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    await settle();
    expect(again.askSpend).not.toHaveBeenCalled();
    // A's credit shows: a deliberate top-up may go.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  // Round 24: Try Again on a top-up is a linked retry. A is lost at minute 0
  // with the book at zero; at minute 16 B repeats it for the same 0.1 xBZZ.
  const TENTH = '1000000000000000';
  const HASH_A = `0x${'7'.repeat(64)}`;
  const HASH_B = `0x${'8'.repeat(64)}`;
  // B's write: Ant's 502 at the transfer, its outcome unknown.
  const B_502 = () => fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
  function receiptWorld() {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    return { policy, receipts, getSwapReceipt };
  }
  const opensFor = (policy, id) => policy.open.mock.calls.filter(([opId]) => opId === id);

  test("a retry B whose own uncertain result is on screen: B's verified revert keeps Check Deposit first while A is unresolved, and A's success then makes B done, recorded and told (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const ends = [];
    ctx.service.onOperationEnd((outcome) => ends.push(outcome));
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH);
      return B_502();
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    // B's check reads zero before either receipt: B may have gone out.
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: true, retryOf: opA, earlier: 'unconfirmed' });
    // B's verified revert alone, the book still at zero: B added nothing, and A may still land.
    receipts[HASH_B] = VERIFIED(HASH_B, '0x0');
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({
      id: opB,
      phase: 'failed',
      uncertain: false,
      earlier: 'unconfirmed',
      error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing. The earlier top-up you retried may still land: check the chequebook deposit before you try again.",
    });
    expect(ctx.service.outcomeOf(opB)).toMatchObject({ phase: 'failed', earlier: 'unconfirmed' });
    // A's verified success; the read after it shows exactly A's 0.1.
    receipts[HASH_A] = VERIFIED(HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const done = { phase: 'done', result: { deposit: true, earlierLanded: true }, earlier: 'landed', error: null };
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, ...done });
    expect(ctx.service.getState().operation.result.withdrawn).toBeUndefined();
    expect(ctx.service.outcomeOf(opB)).toMatchObject(done);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
    expect(ends.filter((outcome) => outcome.id === opB).at(-1)).toMatchObject(done);
    // A's credit retired its hold. Try Again on A has nothing to retry; a
    // deliberate top-up (no link) still goes.
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/has landed, so there is nothing to try again/) });
    ctx.askSpend.mockClear();
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true }, retryOf: null, earlier: null });
  });

  test.each([
    ["A verified and credited, then B's revert", 'credit-first'],
    ["B's revert, then A verified and credited", 'revert-first'],
  ])("A's credit clears its record before B's paused check answers: B is still done because A landed, and its outcome too (round 24): %s", async (_label, order) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH);
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return B_502();
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation.phase).toBe('executing');
    await jest.advanceTimersByTimeAsync(30_000);
    const creditA = async () => {
      receipts[HASH_A] = VERIFIED(HASH_A);
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
      await settle();
      // The credit read cleared A's record: no confirmation is left to find.
      expect(pendingStore.load().some((entry) => entry.transferHash === HASH_A)).toBe(false);
    };
    const revertB = async () => {
      receipts[HASH_B] = VERIFIED(HASH_B, '0x0');
      await ctx.service.refresh({ withAccount: true });
      await settle();
    };
    if (order === 'credit-first') {
      await creditA();
      await revertB();
    } else {
      await revertB();
      await creditA();
    }
    // B's paused check answers its old zero.
    releaseCheck(FUNDED_WALLET_BOOK());
    await settle();
    const done = { phase: 'done', result: { deposit: true, earlierLanded: true } };
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, ...done });
    expect(ctx.service.outcomeOf(opB)).toMatchObject(done);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done' });
    expect(pendingStore.load()).toEqual([]);
    // A deliberate top-up still goes.
    ctx.askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test('the same revert on a top-up chosen afresh, not a Try Again: its own failure is said, whatever else landed (round 24)', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH);
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return B_502();
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    receipts[HASH_A] = VERIFIED(HASH_A);
    receipts[HASH_B] = VERIFIED(HASH_B, '0x0');
    await ctx.service.refresh({ withAccount: true });
    await settle();
    releaseCheck(FUNDED_WALLET_BOOK());
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({
      id: opB,
      phase: 'failed',
      uncertain: false,
      error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing.",
      retryOf: null,
      earlier: null,
    });
  });

  test.each([
    ['the same amount', { kind: 'deposit', amountPlur: TENTH }],
    ['a top-up to the target', { kind: 'deposit' }],
  ])("past a confirmed top-up's hour, a deliberate new top-up whose payer read fails says so, not that an earlier one landed (round 24): %s", async (_label, request) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    ctx.api.getAddresses.mockImplementation(async () =>
      ctx.service.getState().operation?.phase === 'executing' ? fail(503, 'unavailable') : ok({ ethereum: WALLET })
    );
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm(request, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', result: null, error: expect.stringMatching(/^Freedom couldn't confirm which wallet would pay/) });
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test.each([
    ['a Try Again (linked to A)', true],
    ['a top-up chosen afresh', false],
  ])("A confirmed while B's payer read is out: B is never sent, no POST and no budget (round 24): %s", async (_label, linked) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementation(() =>
      ctx.service.getState().operation?.phase === 'executing' && !answerPayer
        ? new Promise((resolve) => (answerPayer = resolve))
        : Promise.resolve(ok({ ethereum: WALLET }))
    );
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, ...(linked ? { retryOf: opA } : {}) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation.phase).toBe('executing');
    expect(answerPayer).not.toBeNull();
    // A verified while the payer is read, the book still at zero: a fresh hold.
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, opB)).toEqual([]);
    if (linked) {
      expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    } else {
      expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: false, error: expect.stringMatching(/^Your last top-up landed.* Nothing was spent\.$/) });
    }
  });

  test.each([
    ['a Try Again (linked to A)', true],
    ['a top-up chosen afresh', false],
  ])("A confirmed during B's automatic retry wait after a pre-payment 502: one POST for B, no B transfer, no second POST (round 24): %s", async (_label, linked) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockClear();
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'read xBZZ balance: http: error sending request for url (x)'));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, ...(linked ? { retryOf: opA } : {}) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation.phase).toBe('executing');
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // A linked retry between tries is withdrawn at once.
    if (linked) expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(opensFor(policy, opB)).toHaveLength(1);
    expect(policy.spent(opB)).toBeNull();
    if (!linked) expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', error: expect.stringMatching(/^Your last top-up landed/) });
  });

  test("A confirmed and credited while B's approval is open: the ask is withdrawn and B is never sent; the panel had named A as unconfirmed (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    let answerB = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerB = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', earlier: 'unconfirmed' });
    const asked = askSpend.mock.calls.at(-1)[0];
    expect(asked).toMatchObject({ action: 'deposit', deposit: TENTH, earlier: { state: 'unconfirmed', deposit: TENTH } });
    // A verified, and the book shows its 0.1.
    receipts[HASH_A] = VERIFIED(HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(asked.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    answerB({ approved: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, opB)).toEqual([]);
    // A deliberate top-up still goes, asked with no earlier attempt.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ earlier: null });
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['in one run', false],
    ['with a restart between the reads', true],
  ])("one credit settles one top-up: A's 0.1 explains a read of 0.1, and B's hold stays until the book shows 0.2 (round 24): %s", async (_label, restart) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    // B, a deliberate second 0.1 priced at the same zero, lost the same way.
    const opB = await lostTopUp(ctx, policy, HASH_B);
    expect(pendingStore.load()).toEqual([
      expect.objectContaining({ transferHash: HASH_A, proof: 'growth', beforePlur: '0' }),
      expect.objectContaining({ transferHash: HASH_B, proof: 'growth', beforePlur: '0' }),
    ]);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // One read shows 0.1: A's credit, and none of it B's.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_B, beforePlur: TENTH, landed: false })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: false, expired: false });
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: true });
    let service = ctx.service;
    let api = ctx.api;
    if (restart) {
      ctx.service.dispose();
      const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
      again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
      await again.service.refresh({ withAccount: true });
      ({ service, api } = again);
    }
    expect(service.getState().pendingDeposit).toMatchObject({ landed: false, expired: false });
    expect(service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false });
    // 0.2: B's own credit too.
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000000'));
    await service.refresh({ withAccount: true, freshAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
    if (!restart) expect(service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, confirmedLater: true } });
  });

  test("B's own amount check reads A's credit: growth A explains is not B's, so B stays unconfirmed (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH);
      // A is verified while B's write is out, and the book shows A's 0.1.
      receipts[HASH_A] = VERIFIED(HASH_A);
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
      await ctx.service.refresh({ withAccount: true });
      return B_502();
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, result: null, error: expect.stringMatching(/couldn't confirm/) });
  });

  test('age alone never removes an unresolved record: six lost top-ups stay, in memory and saved, past day eight, until their credits settle them (round 30)', async () => {
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    // A lost top-up every 16 minutes, the book staying at zero: each adds a record.
    const hashes = ['1', '2', '3', '4', '5', '6'].map((digit) => `0x${digit.repeat(64)}`);
    for (const hash of hashes) {
      await lostTopUp(ctx, policy, hash);
      await jest.advanceTimersByTimeAsync(16 * 60_000);
    }
    expect(pendingStore.load().map((entry) => entry.transferHash)).toEqual(hashes);
    // Day eight: still all kept; nothing holds, the newest speaks as an expired caution.
    await jest.advanceTimersByTimeAsync(8 * 24 * 60 * 60_000);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load().map((entry) => entry.transferHash)).toEqual(hashes);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ expired: true, landed: false, holdUntil: null });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    ctx.service.cancel();
    // Also across a restart.
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load().map((entry) => entry.transferHash)).toEqual(hashes);
    // One credit settles one record, the oldest.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load().map((entry) => entry.transferHash)).toEqual(hashes.slice(1));
    // The book shows all six credits: each settles on its own, oldest first.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('6000000000000000'));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
  });

  test("the cap never takes the node's own chequebook's records, nor any chequebook's only confirmation: only other chequebooks' extra confirmations go (round 31, round 32)", async () => {
    const minute = 60_000;
    const book = (digit) => `0x${digit.repeat(40)}`;
    const [Y, Z, W] = [book('9'), book('8'), book('7')];
    let n = 0;
    const unresolved = (chequebook, at) => ({ wallet: WALLET, chequebook, amountPlur: TENTH, beforePlur: '0', requiredPlur: TENTH, proof: 'growth', at, transferHash: null, owner: `old:${(n += 1)}` });
    const confirmed = (chequebook, at, beforePlur = '0') => {
      n += 1;
      return { wallet: WALLET, chequebook, amountPlur: TENTH, beforePlur, requiredPlur: null, proof: 'none', at, transferHash: `0x${n.toString(16).padStart(64, '0')}`, landed: true, landedAt: at + minute, owner: `old:${n}` };
    };
    const ownConfirmedAt = Date.now() - 61 * minute;
    const entries = [
      // The node's own chequebook: one unresolved, two confirmations past their hour.
      unresolved(CHEQUEBOOK, Date.now() - 500 * minute),
      confirmed(CHEQUEBOOK, Date.now() - 600 * minute),
      confirmed(CHEQUEBOOK, ownConfirmedAt - minute),
      // Sixteen unresolved on Y.
      ...Array.from({ length: 16 }, (_, i) => unresolved(Y, Date.now() - (300 - i) * minute)),
      // Z: a lone confirmation. W: three confirmations, each later one priced
      // with the earlier credits already in its baseline (none depends on another).
      confirmed(Z, Date.now() - 900 * minute),
      confirmed(W, Date.now() - 800 * minute, '0'),
      confirmed(W, Date.now() - 700 * minute, TENTH),
      confirmed(W, Date.now() - 650 * minute, '2000000000000000'),
    ];
    const pendingStore = createMemoryPendingStore(entries);
    const { service, api } = setup({ pendingStore });
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await service.refresh({ withAccount: true, freshAccount: true });
    const kept = pendingStore.load();
    const on = (chequebook) => kept.filter((entry) => entry.chequebook === chequebook);
    // Only W's two older confirmations went; W keeps its newest.
    expect(on(W)).toEqual([expect.objectContaining({ at: Date.now() - 650 * minute })]);
    expect(on(Z)).toHaveLength(1);
    expect(on(Y)).toHaveLength(16);
    expect(on(CHEQUEBOOK)).toHaveLength(3);
    // The node's own chequebook still says the payment landed, past its hour: no hold, a deliberate top-up allowed.
    expect(service.getState().pendingDeposit).toMatchObject({ landed: true, expired: true, holdUntil: null, confirmedAt: ownConfirmedAt });
    expect(service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    service.cancel();
  });

  test("the cap keeps a chequebook's only confirmation even when another record there can still revert, and after that one reverts the confirmation speaks, also after a restart (round 32)", async () => {
    const minute = 60_000;
    const Y = `0x${'9'.repeat(40)}`;
    const HASH_C = `0x${'c'.repeat(64)}`;
    const confirmedAt = Date.now() - 90 * minute;
    const entries = [
      // The current chequebook X: fifteen older unresolved records.
      ...Array.from({ length: 15 }, (_, i) => ({ wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', requiredPlur: TENTH, proof: 'growth', at: Date.now() - (300 - i) * minute, transferHash: null, owner: `old:${i}` })),
      // Y: A confirmed 90 minutes ago, its credit not shown; B unresolved, another transaction.
      { wallet: WALLET, chequebook: Y, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: confirmedAt - minute, transferHash: HASH_A, landed: true, landedAt: confirmedAt, owner: 'old:a' },
      { wallet: WALLET, chequebook: Y, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 20 * minute, transferHash: HASH_C, uncertain: true, owner: 'old:b' },
    ];
    const pendingStore = createMemoryPendingStore(entries);
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const ctx = setup({ pendingStore, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await settle();
    expect(pendingStore.load()).toContainEqual(expect.objectContaining({ chequebook: Y, transferHash: HASH_A, landed: true }));
    // Back on Y, at zero: B's verified revert.
    const onY = ok({ ...FUNDED_WALLET_BOOK().data, chequebook: Y });
    ctx.api.getSettlementDeposit.mockResolvedValue(onY);
    receipts[HASH_C] = { receipt: { transactionHash: HASH_C, blockNumber: '0x10', status: '0x0', from: WALLET, to: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' }, verified: true };
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await settle();
    const expectA = { landed: true, expired: true, holdUntil: null, confirmedAt };
    expect(ctx.service.getState().pendingDeposit).toMatchObject(expectA);
    // After a restart, the same.
    ctx.service.dispose();
    const again = setup({ pendingStore, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    again.api.getSettlementDeposit.mockResolvedValue(onY);
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject(expectA);
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  test('a record whose time is corrected for a clock set back is still the one a matching credit settles (round 24)', async () => {
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: eventPolicy(), pendingStore });
    // An external top-up's answer lost, nothing admitted: a hashless record.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(LOST);
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: null, proof: 'growth' })]);
    // The clock goes back three hours: the record's time is corrected to now.
    jest.setSystemTime(Date.now() - 3 * 60 * 60_000);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ expired: false });
    expect(pendingStore.load()[0].at).toBe(Date.now());
    // Its credit settles it.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load()).toEqual([]);
    expect(ctx.service.getState().pendingDeposit).toBeNull();
  });

  test('a dismissed uncertain top-up whose verified receipt then says it reverted: its recorded outcome says so plainly, and listeners hear it (round 24)', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const ends = [];
    ctx.service.onOperationEnd((outcome) => ends.push(outcome));
    const opA = await lostTopUp(ctx, policy, HASH_A);
    ctx.service.dismiss(opA);
    expect(ctx.service.getState().operation).toBeNull();
    receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const told = { phase: 'failed', uncertain: false, error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing." };
    expect(ctx.service.outcomeOf(opA)).toMatchObject(told);
    expect(ends.at(-1)).toMatchObject({ id: opA, ...told });
  });

  test("a restart while A is confirmed but uncredited and B is pending keeps both, with their hashes and times: B's warning first, then A's once B alone reverts (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    const atA = pendingStore.load()[0].at;
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    const atB = pendingStore.load().find((entry) => entry.transferHash === HASH_B).at;
    await jest.advanceTimersByTimeAsync(60_000);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const landedAt = pendingStore.load().find((entry) => entry.transferHash === HASH_A).landedAt;
    expect(landedAt).toBe(Date.now());
    ctx.service.dispose();
    const later = {};
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt: jest.fn(async (hash) => later[hash] ?? { receipt: null, verified: false }) });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    await settle();
    expect(pendingStore.load()).toEqual([
      expect.objectContaining({ transferHash: HASH_A, at: atA, landed: true, landedAt }),
      expect.objectContaining({ transferHash: HASH_B, at: atB, landed: false }),
    ]);
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: false, expired: false, since: atB });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/may still be on its way/) });
    // B alone reverts: A's confirmation speaks, and still refuses.
    later[HASH_B] = VERIFIED(HASH_B, '0x0');
    await again.service.refresh({ withAccount: true });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA, landed: true, landedAt })]);
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, since: atA, confirmedAt: landedAt });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
  });

  test("B's transfer given back while A is confirmed: A's confirmation survives it, and a restart (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    const atA = pendingStore.load()[0].at;
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_B, TENTH, { sent: false });
      // A is verified while B's transfer is held; then the bridge gives B's back.
      receipts[HASH_A] = VERIFIED(HASH_A);
      await ctx.service.refresh({ withAccount: true });
      policy.releaseTransfer(id, HASH_B);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA, landed: true })]);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, since: atA });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
  });

  test("B's warning gives way to A's confirmation when B's fifteen minutes end, pushed on a quiet node; holdUntil is A's hour throughout (round 24)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    await jest.advanceTimersByTimeAsync(60_000);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const before = ctx.service.getState().pendingDeposit;
    expect(before).toMatchObject({ landed: false, expired: false });
    expect(before.holdUntil).toBe(Date.now() + 60 * 60_000);
    expect(before.holdUntil).toBeGreaterThan(before.until);
    ctx.published.length = 0;
    // No read, no request: main pushes the change when B's hold ends.
    await jest.advanceTimersByTimeAsync(before.until - Date.now() + 2);
    expect(ctx.published.at(-1).pendingDeposit).toMatchObject({ landed: true, expired: false, holdUntil: before.holdUntil, confirmed: null });
    // Past A's hour too, with zero read again (round 25): B's caution
    // speaks, and A's confirmation, which no read has shown, is published
    // beside it. Nothing holds; a deliberate top-up may go.
    const confirmedAt = before.holdUntil - 60 * 60_000;
    await jest.advanceTimersByTimeAsync(before.holdUntil - Date.now() + 2);
    expect(ctx.published.at(-1).pendingDeposit).toMatchObject({ landed: false, expired: true, holdUntil: null, confirmed: { amountPlur: TENTH, confirmedAt } });
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({
      landed: false,
      expired: true,
      holdUntil: null,
      confirmed: { amountPlur: TENTH, confirmedAt, awaitingRead: false },
    });
    expect(ctx.service.getState().account.chequebook).toMatchObject({ deposit: '0', needsTopUp: true });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    ctx.service.cancel();
  });

  test("after a restart with both records and no receipt for B, past A's hour: B's caution speaks with A's confirmation beside it, and a deliberate top-up may go (round 25)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    await jest.advanceTimersByTimeAsync(60_000);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const landedAt = pendingStore.load().find((entry) => entry.transferHash === HASH_A).landedAt;
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })) });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await jest.advanceTimersByTimeAsync(landedAt + 60 * 60_000 - Date.now() + 1);
    await again.service.refresh({ withAccount: true, freshAccount: true });
    const atB = pendingStore.load().find((entry) => entry.transferHash === HASH_B).at;
    expect(again.service.getState().pendingDeposit).toMatchObject({
      since: atB,
      landed: false,
      expired: true,
      holdUntil: null,
      confirmed: { amountPlur: TENTH, confirmedAt: landedAt, awaitingRead: false },
    });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  test('past both holds, the newer unresolved caution speaks, not an older confirmation (round 24)', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    const atB = pendingStore.load().find((entry) => entry.transferHash === HASH_B).at;
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    // A's confirmation, which the read after it didn't show, stays beside it (round 25).
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: false, expired: true, since: atB, holdUntil: null, confirmed: { amountPlur: TENTH } });
  });

  test.each([[31], [32]])("after %i retries that failed before any approval or POST, the next retry still names A as unconfirmed, and A's success withdraws it: no budget, no POST (round 25)", async (failures) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    let answerLast = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerLast = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockClear();
    // Each Try Again repeats the failure on screen; each price is refused.
    let shown = opA;
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(400, 'bad request'));
    for (let i = 0; i < failures; i += 1) {
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: shown }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      const op = ctx.service.getState().operation;
      expect(op).toMatchObject({ phase: 'failed', uncertain: false, earlier: 'unconfirmed', retryOf: opA });
      shown = op.id;
    }
    expect(askSpend).toHaveBeenCalledTimes(1);
    // The next one prices: its panel names A, still unconfirmed.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: shown }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', earlier: 'unconfirmed', retryOf: opA });
    const asked = askSpend.mock.calls.at(-1)[0];
    expect(asked).toMatchObject({ earlier: { state: 'unconfirmed', deposit: TENTH } });
    // A verified, and the book shows its 0.1: the ask is withdrawn.
    receipts[HASH_A] = VERIFIED(HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(asked.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    answerLast({ approved: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, opB)).toEqual([]);
    // A fresh Top Up still goes.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  test("a swap another operation let out while a write's payer is read: the write that needs a swap stops before it is sent (round 25)", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    // A top-up whose price needs a swap.
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementation(() =>
      ctx.service.getState().operation?.phase === 'executing' && !answerPayer
        ? new Promise((resolve) => (answerPayer = resolve))
        : Promise.resolve(ok({ ethereum: WALLET }))
    );
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(answerPayer).not.toBeNull();
    // An earlier operation's swap is let out meanwhile (a late admission).
    policy.admit(id - 1, `0x${'5'.repeat(64)}`);
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, id)).toEqual([]);
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'failed', error: expect.stringMatching(/^A swap of xDAI for xBZZ your node started may still be on its way/) });
  });

  test("every balance read since A's confirmation fails, past both holds: B's caution speaks, with A beside it awaiting a read (round 26)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    const atB = pendingStore.load().find((entry) => entry.transferHash === HASH_B).at;
    // From here every balance read times out.
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(60_000);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const landedAt = pendingStore.load().find((entry) => entry.transferHash === HASH_A).landedAt;
    expect(landedAt).toBe(Date.now());
    // Within the hour: B first while it holds, then A.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false });
    // Minute 78, past both holds, the read failing again.
    await jest.advanceTimersByTimeAsync(landedAt + 60 * 60_000 - Date.now() + 1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({
      since: atB,
      landed: false,
      expired: true,
      holdUntil: null,
      confirmed: { amountPlur: TENTH, confirmedAt: landedAt, awaitingRead: true },
    });
    expect(ctx.service.getState().account).toMatchObject({ stale: true });
    // Nothing holds: a deliberate top-up may arm (its price read fails here, so nothing is asked).
    ctx.askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    ctx.service.cancel();
  });

  test("a refusal while B may still be on its way and A's confirmation holds longer doesn't promise 15 minutes (round 26)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_B);
    await jest.advanceTimersByTimeAsync(60_000);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const refused = ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toBe(
      "Your last top-up may still be on its way, and an earlier one landed that the balance doesn't show yet. Check the chequebook deposit: another top-up can start once the balance shows them, or within the hour if it doesn't."
    );
    expect(refused.error).not.toMatch(/15 minutes/);
  });

  test("after 32 retries that each priced, were approved, posted and failed for certain (HTTP 400), the next retry still names A as unconfirmed, and A's success withdraws it: no budget, no POST (round 26)", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    let deferNext = false;
    let answerLast = null;
    const askSpend = jest.fn(async () => (deferNext ? new Promise((resolve) => (answerLast = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend, exposeTestHooks: true });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    // Each retry prices, is approved and posts; Ant refuses each for certain,
    // with no transfer. Each reached the node, so none is skipped as spending nothing.
    ctx.api.topUpSettlementDeposit.mockClear();
    ctx.api.topUpSettlementDeposit.mockResolvedValue(fail(400, 'invalid deposit amount'));
    let shown = opA;
    for (let i = 0; i < 32; i += 1) {
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: shown }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      const op = ctx.service.getState().operation;
      expect(op).toMatchObject({ phase: 'failed', uncertain: false, earlier: 'unconfirmed', retryOf: shown });
      shown = op.id;
    }
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(32);
    // The 33rd: its panel names A, still unconfirmed.
    deferNext = true;
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: shown }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', earlier: 'unconfirmed', retryOf: shown });
    const asked = askSpend.mock.calls.at(-1)[0];
    expect(asked).toMatchObject({ earlier: { state: 'unconfirmed', deposit: TENTH } });
    // Its lineage keeps what can still matter: the attempt it repeats, and A.
    // The 32 that added nothing for good don't pile up in every entry.
    expect(ctx.service.testHooks.lineageOf(opB)).toEqual([shown, opA]);
    // A verified, and the book shows its 0.1: the ask is withdrawn.
    receipts[HASH_A] = VERIFIED(HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(asked.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    answerLast({ approved: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, opB)).toEqual([]);
    // The recorded retries that failed for certain are corrected too.
    expect(ctx.service.outcomeOf(shown)).toMatchObject({ phase: 'done', result: { deposit: true, earlierLanded: true } });
    // A fresh Top Up still goes.
    deferNext = false;
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(ok(depositBody({ needsTopUp: false })));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true }, retryOf: null });
  });

  test("an ancestor gone from the ledger counts as one that may still land, never as one that added nothing (round 26)", async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    let answerLast = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerLast = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend, exposeTestHooks: true });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    // B retries A: approved, posted, refused for certain. It added nothing.
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'invalid deposit amount'));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', earlier: 'unconfirmed' });
    // A's entry is lost. With nothing known of it, B's caution stays.
    ctx.service.testHooks.forgetDeposit(opA);
    await ctx.service.refresh();
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, earlier: 'unconfirmed' });
    // C retries B: B added nothing, but A is unknown, so the panel cautions.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opB }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', earlier: 'unconfirmed', retryOf: opB });
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ earlier: { state: 'unconfirmed' } });
    expect(answerLast).not.toBeNull();
    ctx.service.cancel();
  });

  // Round 27 (Codex on #1571): A's transfer was let out, A's result came to
  // "nothing" or unknown, and its receipt is asked for across the hour after
  // which attempts are pruned. B retries A and is refused for certain (400);
  // C retries B. A's verified success must withdraw C.
  test.each([
    ["the node stops and closes A's budget before Ant's 502 is handled", 'budget-closed'],
    ["Ant reports A's transfer reverted, on its own unverified receipt", 'reported-revert'],
  ])("A's transfer let out, its receipt asked across the hour (%s): C, retrying B, is withdrawn when A lands, with no budget and no POST (round 27)", async (_label, how) => {
    const policy = eventPolicy();
    let deferA = false;
    let answerA = null;
    const getSwapReceipt = jest.fn((hash) =>
      hash === HASH_A && deferA ? new Promise((resolve) => (answerA = resolve)) : Promise.resolve({ receipt: null, verified: false })
    );
    let deferAsk = false;
    let answerAsk = null;
    const askSpend = jest.fn(async () => (deferAsk ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH);
      if (how === 'budget-closed') {
        // The node stopped: main closed the budget, and its counters with it.
        policy.forget(id);
        return B_502();
      }
      return fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0');
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opA = ctx.service.getState().operation.id;
    const atA = Date.now();
    if (how === 'budget-closed') {
      // The transfer the bridge let out still counts: the amount is read
      // again, and the outcome is unknown, not a plain failure.
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/^Freedom couldn't confirm the top-up: a transfer of that amount/) });
    } else {
      // Ant's word alone, unverified: unknown too (round 28).
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/couldn't verify that, so it may still have landed/) });
    }
    // Minute 16: B retries A; it posts and is refused for certain, with no transfer.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'invalid deposit amount'));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', retryOf: opA, earlier: 'unconfirmed' });
    // 59:59 after A's admission, a receipt pass asks for A's, and waits.
    await jest.advanceTimersByTimeAsync(atA + 60 * 60_000 - 1000 - Date.now());
    deferA = true;
    void ctx.service.refresh({ withAccount: true });
    await settle();
    expect(answerA).not.toBeNull();
    // One hour and 1 ms after it: Try Again on B, and C's approval stays open.
    await jest.advanceTimersByTimeAsync(1001);
    deferAsk = true;
    ctx.api.topUpSettlementDeposit.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opB }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const opC = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', retryOf: opB, earlier: 'unconfirmed' });
    const asked = askSpend.mock.calls.at(-1)[0];
    expect(asked).toMatchObject({ earlier: { state: 'unconfirmed' } });
    // A's receipt: verified, landed; the book shows its 0.1.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    answerA(VERIFIED(HASH_A));
    await settle();
    await settle();
    expect(asked.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ id: opC, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    expect(ctx.service.outcomeOf(opB)).toMatchObject({ phase: 'done', result: { deposit: true, earlierLanded: true } });
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
    answerAsk({ approved: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(opensFor(policy, opC)).toEqual([]);
    // A fresh top-up, approved on its own, still goes.
    deferAsk = false;
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(ok(depositBody({ needsTopUp: false })));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true }, retryOf: null });
  });

  // Round 28 (Codex on #1571): A's transfer let out, Ant reports it reverted,
  // and no verified receipt ever says so. A's result stays unconfirmed for
  // good, past the hour its lookups stop and its attempt is pruned.
  async function reportedRevert(ctx, policy) {
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed' });
    return ctx.service.getState().operation.id;
  }

  test.each([
    ['no verified receipt ever comes', 'unverified'],
    ['its verified receipt says 0x0 (the control)', 'verified'],
  ])("Ant reports A reverted and %s: at minute 66, C (retrying B, refused for certain) is asked accordingly, and A stays in its history unless proven (round 28)", async (_label, how) => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    let answerAsk = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend, exposeTestHooks: true });
    const opA = await reportedRevert(ctx, policy);
    if (how === 'verified') {
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await ctx.service.refresh({ withAccount: true });
      await settle();
      // Proven: a plain failure, Try Again first.
      expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', uncertain: false, error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing." });
    }
    // B retries A at minute 16, approved, and is refused for certain.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'invalid deposit amount'));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    const opB = ctx.service.getState().operation.id;
    // Minute 66: past the hour, a last receipt pass finds nothing, and A's transfer is no longer looked up.
    await jest.advanceTimersByTimeAsync(50 * 60_000);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // C retries B.
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opB }, { sender: CHROME });
    await settle();
    const opC = ctx.service.getState().operation.id;
    expect(answerAsk).not.toBeNull();
    if (how === 'unverified') {
      expect(askSpend.mock.calls.at(-1)[0].earlier.state).toBe('unconfirmed');
      expect(ctx.service.getState().operation).toMatchObject({ earlier: 'unconfirmed' });
      expect(ctx.service.testHooks.lineageOf(opC)).toEqual([opB, opA]);
    } else {
      // Both proven to have added nothing: said so, and A leaves the history.
      expect(askSpend.mock.calls.at(-1)[0].earlier.state).toBe('nothing');
      expect(ctx.service.testHooks.lineageOf(opC)).toEqual([opB]);
    }
    ctx.service.cancel();
    if (how !== 'unverified') return;
    // D retries C and is cancelled in the panel before anything went out: a
    // retry of D links past it, and A stays in the history.
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opC }, { sender: CHROME });
    await settle();
    const opD = ctx.service.getState().operation.id;
    ctx.service.cancel();
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opD }, { sender: CHROME });
    await settle();
    const opE = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ retryOf: opB, earlier: 'unconfirmed' });
    expect(ctx.service.testHooks.lineageOf(opE)).toEqual([opB, opA]);
    ctx.service.cancel();
  });

  test("Ant reports A reverted, unverified, and A stays on screen past the hour: Check Deposit comes first, and Try Again on A directly is asked as unconfirmed (round 28)", async () => {
    const policy = eventPolicy();
    let answerAsk = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), askSpend });
    const opA = await reportedRevert(ctx, policy);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/couldn't verify that/) });
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', uncertain: true });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    expect(answerAsk).not.toBeNull();
    expect(askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    ctx.service.cancel();
  });

  test("Ant reports A reverted, unverified, and the next balance read shows the 0.1: A doesn't settle on that unproven record, nothing says to pay again, and a retry is asked as unconfirmed (round 28)", async () => {
    const policy = eventPolicy();
    let answerAsk = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), askSpend, pendingStore });
    const opA = await reportedRevert(ctx, policy);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, error: expect.stringMatching(/couldn't verify that/) });
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, proof: 'none', requiredPlur: null })]);
    // The next read shows the 0.1.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    // Not settled: the record has no balance proof, A isn't made done.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: false })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: false, expired: false });
    expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', uncertain: true, result: null });
    // Check Deposit first (uncertain), and another top-up is refused while held.
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/may still be on its way/) });
    // Past the hold: Try Again on A is asked as unconfirmed, with the warning that both may land.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    expect(answerAsk).not.toBeNull();
    expect(askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    ctx.service.cancel();
  });

  test("a target top-up whose sole transfer's verified 0x0 arrives while its POST runs, then a closed budget and an RPC 502: a failure, not unknown (round 28)", async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      // The book's shortfall, as the bridge's budget for a target top-up allows.
      policy.admitTransfer(id, HASH_A, '10000000000000');
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await ctx.service.refresh({ withAccount: true });
      policy.forget(id);
      return B_502();
    });
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false });
  });

  // Round 29 (Codex on #1571): B's transfer let out and given back before
  // broadcast must not lose A's caution, and a fresh top-up names A.
  test("Ant reports A reverted, unverified; at minute 66 B retries it and its transfer is given back: A's caution stays on Check Deposit, and a fresh Top Up's approval names A, also when its price shows A's credit (round 29)", async () => {
    const policy = eventPolicy();
    let answerAsk = null;
    let deferFresh = false;
    const askSpend = jest.fn(async () => (deferFresh ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), askSpend, pendingStore });
    const opA = await reportedRevert(ctx, policy);
    const atA = pendingStore.load()[0].at;
    // Minute 66: Try Again; B is approved (warned about A), let out, then given back before broadcast.
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_B, TENTH, { sent: false });
      policy.releaseTransfer(id, HASH_B);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', earlier: 'unconfirmed' });
    // Check Deposit: B's result dismissed; A's record is still kept, and a fresh zero read shows its caution.
    ctx.service.dismiss(opB);
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA })]);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ since: atA, expired: true, landed: false, amountPlur: TENTH });
    // A fresh Top Up (no link): its approval names A, unconfirmed, even with
    // A's credit now in the price read.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    ctx.api.topUpSettlementDeposit.mockClear();
    deferFresh = true;
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', retryOf: null });
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'deposit', deposit: TENTH, earlier: { state: 'unconfirmed', deposit: TENTH } });
    expect(answerAsk).not.toBeNull();
    // A's unproven record doesn't settle on that credit, and the caution stays.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A })]);
    ctx.service.cancel();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test("with A's record gone from the pending list, the ledger still keeps its caution on Check Deposit and in a fresh top-up's approval (round 29)", async () => {
    const policy = eventPolicy();
    let answerAsk = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), askSpend, exposeTestHooks: true });
    await reportedRevert(ctx, policy);
    const admittedAt = Date.now();
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    // The pending list loses A's record.
    ctx.service.testHooks.forgetPendingRecord(HASH_A);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ since: admittedAt, expired: true, landed: false, amountPlur: TENTH, holdUntil: null });
    // A fresh top-up still may go, and its approval names A.
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    expect(answerAsk).not.toBeNull();
    ctx.service.cancel();
  });

  test("a withdrawn retry whose earlier history is still unresolved says only that it wasn't sent and an earlier top-up may still land (round 29)", async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    let answerAsk = null;
    const askSpend = jest.fn(async (request) => (request.earlier ? new Promise((resolve) => (answerAsk = resolve)) : { approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    // A: sent for certain, its answer lost, zero growth: unresolved, with growth proof.
    const opA = await lostTopUp(ctx, policy, HASH_A);
    // Minute 16: B retries A; only Ant's word that its transfer reverted.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH);
      return fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: true });
    // Minute 32: C retries B, its approval open.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opB }, { sender: CHROME });
    await settle();
    const opC = ctx.service.getState().operation.id;
    expect(answerAsk).not.toBeNull();
    // A read of 0.1 settles A by growth: C is withdrawn.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ id: opC, phase: 'done', result: { deposit: true, earlierLanded: true, withdrawn: true } });
    // Then A alone is verified reverted; B is still unresolved.
    receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({
      id: opC,
      phase: 'failed',
      uncertain: false,
      earlier: 'unconfirmed',
      error: "This retry wasn't sent. An earlier top-up it repeats may still land: check the chequebook deposit before you try again.",
    });
    expect(op.error).not.toMatch(/turned out to add nothing|Try again to top up/);
  });

  test('a chosen top-up whose sole transfer is verified reverted, then a closed budget and a lost answer: a failure, not unknown (round 29)', async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH);
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await ctx.service.refresh({ withAccount: true });
      policy.forget(id);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false, error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing." });
  });

  // Round 30 (Codex on #1571): the persisted list is the source of truth for
  // an unresolved attempt. A's caution survives a later attempt's
  // replacement, proof and give-back, and a restart, with no test hooks.
  test.each([
    ["B's amount check inconclusive, then B verified reverted", 'reverted'],
    ["B re-sends A's very transaction, and the bridge gives it back", 'same-hash'],
  ])("Ant reports A reverted, unverified; at minute 66 B retries it (%s); after B's dismissal and a restart, Check Deposit keeps A's caution and a fresh approval names A, also on a credited quote (round 30)", async (_label, how) => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    const opA = await reportedRevert(ctx, policy);
    const atA = pendingStore.load()[0].at;
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    let admittedBoth = 0;
    let released = false;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      if (how === 'reverted') {
        policy.admitTransfer(id, HASH_B, TENTH);
        return B_502();
      }
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      // Both attempts' records, side by side.
      admittedBoth = pendingStore.load().filter((entry) => entry.transferHash === HASH_A).length;
      policy.releaseTransfer(id, HASH_A);
      released = true;
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opA }, { sender: CHROME });
    await settle();
    const opB = ctx.service.getState().operation.id;
    if (how === 'same-hash') {
      expect(admittedBoth).toBe(2);
      expect(released).toBe(true);
    }
    if (how === 'reverted') {
      // B ends unconfirmed (zero growth); its own verified revert comes later.
      expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: true });
      receipts[HASH_B] = VERIFIED(HASH_B, '0x0');
      await ctx.service.refresh({ withAccount: true });
      await settle();
    }
    // A's record is still in the list, with its own time.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA })]);
    ctx.service.dismiss(opB);
    // Freedom restarts: the list alone carries A.
    ctx.service.dispose();
    let answerAsk = null;
    const again = setup({
      spendPolicy: eventPolicy(),
      getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })),
      pendingStore,
      askSpend: jest.fn(() => new Promise((resolve) => (answerAsk = resolve))),
    });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ since: atA, expired: true, holdUntil: null, landed: false, amountPlur: TENTH });
    // A fresh top-up, its price showing A's 0.1: the approval names A, unconfirmed.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(again.service.getState().operation).toMatchObject({ phase: 'approving', retryOf: null });
    expect(again.askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    expect(answerAsk).not.toBeNull();
    // A's unproven record didn't settle on that credit.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA })]);
    again.service.cancel();
    expect(again.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  // Round 31 (Codex on #1571): records keep the attempt that owns them
  // across a restart; a re-sent transaction is credited once; a retry's
  // approval tells everything a fresh one would.
  async function restartAfterA() {
    const policy = eventPolicy();
    const pendingStore = createMemoryPendingStore();
    const first = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    await reportedRevert(first, policy);
    const atA = pendingStore.load()[0].at;
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    first.service.dispose();
    const policyB = eventPolicy();
    let answerAsk = null;
    const askSpend = jest.fn(async () => (answerAsk ? { approved: true } : { approved: true }));
    const ctx = setup({ spendPolicy: policyB, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    return { ctx, policy: policyB, pendingStore, atA, askSpend, setAnswer: (fn) => (answerAsk = fn) };
  }

  test("a restart between A and a fresh B that re-sends A's transaction and is given back: A's restored record stays, and after another restart Check Deposit and a credited quote's approval still name A (round 31)", async () => {
    const { ctx, policy, pendingStore, atA, askSpend } = await restartAfterA();
    let atAdmission = null;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      atAdmission = pendingStore.load().filter((entry) => entry.transferHash === HASH_A);
      policy.releaseTransfer(id, HASH_A);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    // B's approval warned of A (restored from the list).
    expect(askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    // At admission both records; after the give-back A's alone, as it was.
    expect(atAdmission).toHaveLength(2);
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA, proof: 'none', requiredPlur: null })]);
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.service.dispose();
    let answer = null;
    const again = setup({
      spendPolicy: eventPolicy(),
      getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })),
      pendingStore,
      askSpend: jest.fn(() => new Promise((resolve) => (answer = resolve))),
    });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ since: atA, expired: true, holdUntil: null, landed: false });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(again.askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    expect(answer).not.toBeNull();
    again.service.cancel();
    expect(again.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test("a restart with both A's and B's records of one re-sent transaction keeps both, apart; its verified success and one 0.1 credit settle both (round 31)", async () => {
    const { ctx, policy, pendingStore, atA } = await restartAfterA();
    // B re-sends A's very transaction, and its answer is lost.
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const saved = pendingStore.load();
    expect(saved).toHaveLength(2);
    expect(new Set(saved.map((entry) => entry.owner)).size).toBe(2);
    const atB = saved.find((entry) => entry.at !== atA).at;
    expect(atB).toBeGreaterThan(atA);
    // Another restart: both come back, apart.
    ctx.service.dispose();
    const receipts = {};
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt: jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false }), pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    await settle();
    expect(pendingStore.load()).toHaveLength(2);
    expect(pendingStore.load()).toContainEqual(expect.objectContaining({ at: atA }));
    // Live, B (the newer) speaks: both were restored apart.
    expect(again.service.getState().pendingDeposit).toMatchObject({ since: atB });
    // The transaction's verified success: one confirmation, one credit, with A's time.
    receipts[HASH_A] = VERIFIED(HASH_A);
    await again.service.refresh({ withAccount: true });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: true, at: atA })]);
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
  });

  test('one run, A and B sending the same transaction 16 minutes apart, both unresolved: one verified success and one 0.1 credit clear both holds (round 31)', async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_A);
    expect(pendingStore.load()).toHaveLength(2);
    receipts[HASH_A] = VERIFIED(HASH_A);
    getSwapReceipt.mockClear();
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // Asked once for the two attempts.
    expect(getSwapReceipt.mock.calls.filter(([hash]) => hash === HASH_A)).toHaveLength(1);
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: true })]);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    ctx.service.cancel();
  });

  test("after a restart, a fresh B fails on a full approvals panel; Try Again on B is asked about A, still unconfirmed, not told B added nothing (round 31)", async () => {
    const { ctx } = await restartAfterA();
    ctx.askSpend.mockImplementationOnce(async () => ({ approved: false, code: 'LIMIT_EXCEEDED' }));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const opB = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'failed', uncertain: false });
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    let answer = null;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, retryOf: opB }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', retryOf: opB });
    expect(ctx.askSpend.mock.calls.at(-1)[0].earlier).toEqual({ state: 'unconfirmed', deposit: TENTH });
    expect(answer).not.toBeNull();
    ctx.service.cancel();
  });

  test('a receipt pass asks each transaction once, recent ones first, then at most four older ones (round 31)', async () => {
    const old = Date.now() - 3 * 60 * 60_000;
    const entry = (hash, at, owner) => ({ wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at, transferHash: hash, owner });
    const oldHashes = ['1', '2', '3', '4', '5', '6'].map((digit) => `0x${digit.repeat(64)}`);
    const pendingStore = createMemoryPendingStore([
      ...oldHashes.map((hash, i) => entry(hash, old + i * 1000, `old:${i}`)),
      // One recent transaction, sent by two attempts.
      entry(HASH_B, Date.now() - 60_000, 'old:b1'),
      entry(HASH_B, Date.now() - 30_000, 'old:b2'),
    ]);
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const { service, api } = setup({ pendingStore, getSwapReceipt });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    await service.refresh({ withAccount: true });
    await settle();
    const asked = getSwapReceipt.mock.calls.map(([hash]) => hash);
    expect(asked[0]).toBe(HASH_B);
    expect(asked.filter((hash) => hash === HASH_B)).toHaveLength(1);
    expect(asked.filter((hash) => oldHashes.includes(hash))).toHaveLength(4);
  });

  // Round 32 (Codex on #1571): a verified receipt confirms the attempts
  // that sent it, on their own records; a transaction is answered for every
  // live attempt; a twin settled in a pass is skipped.
  test.each([
    ['in one run', false],
    ['with A restored and its first lookup deferred', true],
  ])("A settled by its credit while its receipt is out; the balance goes back to zero; a fresh B lets A's transaction out unsent; A's verified success confirms A itself, and B's give-back leaves that confirmation (round 32): %s", async (_label, restored) => {
    let answerA = null;
    const getSwapReceipt = jest.fn((hash) =>
      hash === HASH_A && answerA === null ? new Promise((resolve) => (answerA = resolve)) : Promise.resolve({ receipt: null, verified: false })
    );
    const pendingStore = createMemoryPendingStore();
    let policy = eventPolicy();
    let ctx = setup({ spendPolicy: policy, getSwapReceipt: restored ? jest.fn(async () => ({ receipt: null, verified: false })) : getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    const atA = pendingStore.load()[0].at;
    if (restored) {
      ctx.service.dispose();
      policy = eventPolicy();
      ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      await ctx.service.refresh({ withAccount: true });
      await settle();
    }
    expect(answerA).not.toBeNull();
    // The book shows A's 0.1: A's record settles on it.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load()).toEqual([]);
    // The balance source goes back to zero; a fresh B lets A's very transaction out, unsent, its POST still open.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let finishB;
    let idB;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      idB = ctx.service.getState().operation.id;
      policy.admitTransfer(idB, HASH_A, TENTH, { sent: false });
      return new Promise((resolve) => (finishB = resolve));
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(finishB).toBeDefined();
    // A's verified success, and the fresh zero read after it.
    answerA(VERIFIED(HASH_A));
    await settle();
    await settle();
    const confirmation = pendingStore.load().find((entry) => entry.landed);
    expect(confirmation).toMatchObject({ transferHash: HASH_A, at: atA, beforePlur: '0', landed: true });
    // B is given back: its own record goes, A's confirmation stays.
    policy.releaseTransfer(idB, HASH_A);
    finishB(fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent'));
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, at: atA, beforePlur: '0', landed: true })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    // After a restart, the same hold.
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false });
    // Past the hour: a deliberate top-up may go, beside the warning that A landed.
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: true, holdUntil: null });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  test('two attempts of one transaction and another, all at zero with no receipts: one read of 0.2 settles all three, each credit counted once (round 32)', async () => {
    const policy = eventPolicy();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    const opJ = await lostTopUp(ctx, policy, HASH_B);
    expect(pendingStore.load()).toHaveLength(3);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load()).toEqual([]);
    expect(ctx.service.getState().operation).toMatchObject({ id: opJ, phase: 'done' });
  });

  test("a transaction's verified success answers every live attempt of it, one the hourly throttle left out included (round 32)", async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    // Minute 59: a pass finds no receipt.
    await jest.advanceTimersByTimeAsync(59 * 60_000);
    await ctx.service.refresh({ withAccount: true });
    await settle();
    // Minute 66: B re-sends A's transaction, its answer lost. A is throttled; B is recent.
    await jest.advanceTimersByTimeAsync(7 * 60_000);
    const opB = await lostTopUp(ctx, policy, HASH_A);
    receipts[HASH_A] = VERIFIED(HASH_A);
    getSwapReceipt.mockClear();
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(getSwapReceipt.mock.calls.filter(([hash]) => hash === HASH_A)).toHaveLength(1);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done' });
    expect(ctx.service.getState().operation).toMatchObject({ id: opB, phase: 'done' });
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: true })]);
    // The credit shows: nothing is left, and no caution speaks.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
  });

  // Round 33 (Codex on #1571).
  test("a send the bridge calls uncertain (never sent), its answer lost: its verified success makes it done and holds another top-up through a restart, until its credit or the hour (round 33)", async () => {
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.uncertainTransfer(id, HASH_A);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const opA = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    receipts[HASH_A] = VERIFIED(HASH_A);
    getSwapReceipt.mockClear();
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(getSwapReceipt).toHaveBeenCalledWith(HASH_A);
    // Its own record is the confirmation: an uncertain send counts as sent.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: true, owner: expect.stringMatching(new RegExp(`:${opA}$`)) })]);
    // Minute 16, still at zero.
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    const state = ctx.service.getState();
    expect([state.operation.phase, state.pendingDeposit.landed, ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME }).ok]).toEqual(['done', true, false]);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'done', result: { deposit: true, confirmedLater: true } });
    // Through a restart: still held.
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    // Its credit ends the hold.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  test("a transaction verified mined while its only attempt may still be given back: its confirmation is a record of its own, which the give-back leaves (round 33)", async () => {
    const policy = eventPolicy();
    let answer = null;
    const getSwapReceipt = jest.fn(() => (answer === null ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ receipt: null, verified: false })));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let finish;
    let id;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      return new Promise((resolve) => (finish = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    // A receipt pass while the POST is open: the transaction is verified mined.
    void ctx.service.refresh({ withAccount: true });
    await settle();
    answer(VERIFIED(HASH_A));
    await settle();
    await settle();
    expect(pendingStore.load()).toContainEqual(expect.objectContaining({ transferHash: HASH_A, landed: true }));
    // The attempt is given back: its own record goes, the confirmation stays.
    policy.releaseTransfer(id, HASH_A);
    finish(fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent'));
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: HASH_A, landed: true })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
  });

  test("a pruned confirmation's credit never settles another payment's hold: with A's credit depended on by B, the cap keeps A; one 0.1 read clears A only, 0.2 clears B (round 33)", async () => {
    const minute = 60_000;
    const Y = `0x${'9'.repeat(40)}`;
    const HASH_C = `0x${'c'.repeat(64)}`;
    const entries = [
      ...Array.from({ length: 15 }, (_, i) => ({ wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', requiredPlur: TENTH, proof: 'growth', at: Date.now() - (300 - i) * minute, transferHash: null, owner: `old:${i}` })),
      // Y: A and B, both 0.1 priced at zero, confirmed 90 and 20 minutes ago, neither credit shown.
      { wallet: WALLET, chequebook: Y, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 91 * minute, transferHash: HASH_A, landed: true, landedAt: Date.now() - 90 * minute, owner: 'old:a' },
      { wallet: WALLET, chequebook: Y, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 21 * minute, transferHash: HASH_C, landed: true, landedAt: Date.now() - 20 * minute, owner: 'old:b' },
    ];
    const pendingStore = createMemoryPendingStore(entries);
    const ctx = setup({ pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    // Over the cap, yet both of Y's confirmations stay: B's growth counts past A's credit.
    expect(pendingStore.load().filter((entry) => entry.chequebook === Y)).toHaveLength(2);
    // Back on Y after a restart: 0.1 shows, enough for A alone.
    ctx.service.dispose();
    const onY = (deposit) => ok({ ...FUNDED_WALLET_BOOK(deposit).data, chequebook: Y });
    const again = setup({ pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(onY(TENTH));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(pendingStore.load().filter((entry) => entry.chequebook === Y)).toEqual([expect.objectContaining({ transferHash: HASH_C, landed: true })]);
    expect(again.service.getState().pendingDeposit).toMatchObject({ landed: true, expired: false });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    // 0.2: B's credit too.
    again.api.getSettlementDeposit.mockResolvedValue(onY('2000000000000000'));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
  });

  test('records of one transaction merged by its verified success are saved at once, even when the confirmation keeps its time (round 33)', async () => {
    const minute = 60_000;
    const pendingStore = createMemoryPendingStore([
      // A: confirmed long ago, its credit not shown; and a recent unresolved copy of the same transaction.
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 200 * minute, transferHash: HASH_A, landed: true, landedAt: Date.now() - 199 * minute, owner: 'old:a' },
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 5 * minute, transferHash: HASH_A, uncertain: true, owner: 'old:b' },
    ]);
    const getSwapReceipt = jest.fn(async () => VERIFIED(HASH_A));
    const { service, api } = setup({ pendingStore, getSwapReceipt });
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await service.refresh({ withAccount: true });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ owner: 'old:a', landed: true })]);
    // No hold: A's old confirmation keeps its time.
    expect(service.getState().pendingDeposit).toMatchObject({ landed: true, expired: true, holdUntil: null });
  });

  test('the service carries no test hooks unless asked for (round 27)', () => {
    expect(setup().service.testHooks).toBeUndefined();
    expect(setup({ exposeTestHooks: true }).service.testHooks).toEqual({ forgetDeposit: expect.any(Function), lineageOf: expect.any(Function), forgetPendingRecord: expect.any(Function) });
  });

  test("a late receipt for top-up A never replaces a later top-up B's hold on the same chequebook (round 22)", async () => {
    const hashA = `0x${'7'.repeat(64)}`;
    const hashB = `0x${'8'.repeat(64)}`;
    const policy = eventPolicy();
    const receipts = {};
    const getSwapReceipt = jest.fn((hash) => receipts[hash] ?? Promise.resolve({ receipt: null, verified: false }));
    let answerA;
    receipts[hashA] = new Promise((resolve) => (answerA = resolve));
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    // A: its answer lost, then the book shows its 0.1; its hold clears, it is done.
    await lostTopUp(ctx, policy, hashA);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().pendingDeposit).toBeNull();
    await jest.advanceTimersByTimeAsync(60_000);
    // B, a deliberate second 0.1: its send uncertain (the bridge says
    // uncertain instead of sent), its answer lost.
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, hashB, '1000000000000000', { sent: false });
      policy.uncertainTransfer(id, hashB);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    const heldB = pendingStore.load()[0];
    expect(heldB).toMatchObject({ transferHash: hashB, uncertain: true, proof: 'none' });
    await jest.advanceTimersByTimeAsync(60_000);
    // A's verified receipt comes now.
    answerA(VERIFIED(hashA));
    await settle();
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    // B's hold, its time and its warning stay; no second top-up is asked.
    expect(pendingStore.load()).toEqual([expect.objectContaining({ transferHash: hashB, at: heldB.at, uncertain: true })]);
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: false, expired: false });
    ctx.askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    expect(ctx.askSpend).not.toHaveBeenCalled();
    // Also after a restart.
    ctx.service.dispose();
    receipts[hashB] = Promise.resolve({ receipt: null, verified: false });
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await again.service.refresh({ withAccount: true });
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false });
    // B's own receipt and credit settle it.
    receipts[hashB] = Promise.resolve(VERIFIED(hashB));
    await again.service.refresh({ withAccount: true });
    await settle();
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000000'));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
  });

  test('after a restart, a credit that clears an unresolved record and then its receipt: the confirmation keeps its evidence, and the credit read settles it (round 22)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const at = Date.now() - 60_000;
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: '1000000000000000', proof: 'growth', at, transferHash: hash },
    ]);
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const { service, api } = setup({ pendingStore, getSwapReceipt });
    api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await service.refresh({ withAccount: true });
    expect(pendingStore.load()).toEqual([]);
    // Minutes later, the receipt: a confirmation rebuilt from the restored
    // evidence, with the record's own time and the confirmation's.
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    let held;
    api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (held = resolve)));
    answerReceipt(VERIFIED(hash));
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ landed: true, amountPlur: '1000000000000000', beforePlur: '0', at, landedAt: Date.now() })]);
    // Part of it shown: still held.
    held(FUNDED_WALLET_BOOK('500000000000000'));
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ landed: true });
    // All of it: settled.
    await service.refresh({ withAccount: true, freshAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
  });

  test('with no chequebook known yet, a refusal while only confirmations are held says the top-up landed (round 23)', async () => {
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now(), landed: true, landedAt: Date.now(), transferHash: `0x${'7'.repeat(64)}` },
    ]);
    const { service } = setup({ pendingStore });
    expect(service.getState().account).toBeNull();
    expect(service.arm({ kind: 'deposit' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
  });

  test("an expired caution for another chequebook doesn't keep the startup cadence reading balances (round 23)", async () => {
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: '0x' + 'cd'.repeat(20), amountPlur: '1', beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now() - 30 * 60_000 },
    ]);
    const { service, api } = setup({ pendingStore });
    api.getStamps.mockResolvedValue(fail(503));
    service.watch('deposit', true);
    await settle();
    const before = api.getSettlementDeposit.mock.calls.length;
    await jest.advanceTimersByTimeAsync(STARTUP_REFRESH_MS + 100);
    expect(api.getSettlementDeposit.mock.calls.length).toBe(before);
    service.watch('deposit', false);
  });

  test.each([
    ['a swap input alone', { swapInputWei: '85000000000000000', bzzToAcquirePlur: '0' }],
    ['xBZZ to acquire alone', { swapInputWei: '0', bzzToAcquirePlur: '1000000000000000' }],
  ])("a held swap stops a request that needs another, by %s (round 23)", async (_label, signs) => {
    const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: Date.now(), xdaiWei: '900000000000000000', bzzPlur: '0', swapXdaiWei: '85000000000000000', requiredBzzPlur: '1000000000000000', swapHash: null }]);
    const ctx = setup({ registryMode: 'external', pendingSwapStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, ...signs }));
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/swap of xDAI for xBZZ your node started may still be on its way/) });
    expect(ctx.askSpend).not.toHaveBeenCalled();
  });

  test("its own verified revert during the amount check outweighs a matching credit: a failure, not done (round 22)", async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => VERIFIED(hash, '0x0'));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000');
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // A watch verifies the revert while the check is out.
    await ctx.service.refresh({ withAccount: true });
    await settle();
    releaseCheck(FUNDED_WALLET_BOOK('1000000000000000'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: false, error: expect.stringMatching(/reverted/) });
  });

  test('a dismissed top-up done on a balance, whose receipt then says it reverted: its recorded outcome becomes a failure (round 22)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const ended = [];
    ctx.service.onOperationEnd((outcome) => ended.push(outcome));
    const id = await lostTopUp(ctx, policy, hash);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('1000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    ctx.service.dismiss(id);
    answerReceipt(VERIFIED(hash, '0x0'));
    await settle();
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'failed', error: expect.stringMatching(/reverted/) });
    expect(ended.at(-1)).toMatchObject({ id, phase: 'failed' });
  });

  test('a transfer admitted and never told sent or uncertain, with the budget still live: a matching credit during the amount check proves nothing (round 22)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let releaseCheck;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, hash, '1000000000000000', { sent: false });
      ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseCheck = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    releaseCheck(FUNDED_WALLET_BOOK('1000000000000000'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
  });

  test('a confirmation and the read before it in the same millisecond: still the read before it (round 22)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, hash);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    // No time passes; the receipt is verified, and the next read never answers.
    getSwapReceipt.mockResolvedValueOnce(VERIFIED(hash));
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise(() => {}));
    void ctx.service.refresh({ withAccount: true });
    await Promise.resolve();
    await Promise.resolve();
    await settle();
    expect(ctx.service.getState().pendingDeposit).toMatchObject({ landed: true, awaitingRead: true });
    expect(ctx.service.getState().account).toMatchObject({ stale: true });
  });

  test('a confirmed hold ends exactly an hour after its confirmation, across a restart (round 22)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    const pendingStore = createMemoryPendingStore();
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, hash);
    await jest.advanceTimersByTimeAsync(14 * 60_000);
    const minute14 = Date.now();
    getSwapReceipt.mockResolvedValueOnce(VERIFIED(hash));
    await ctx.service.refresh({ withAccount: true });
    await settle();
    const confirmedAt = pendingStore.load()[0].landedAt;
    expect(confirmedAt).toBe(minute14);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), pendingStore, getSwapReceipt });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit.until).toBe(confirmedAt + 60 * 60_000);
    await jest.advanceTimersByTimeAsync(confirmedAt + 60 * 60_000 - Date.now());
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/landed/) });
    await jest.advanceTimersByTimeAsync(1);
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    again.service.cancel();
  });

  test('an old unresolved transfer is no longer looked up on every pass, but still once an hour while its record is kept (round 22, round 30)', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', beforePlur: '0', requiredPlur: null, proof: 'none', at: Date.now(), transferHash: hash, uncertain: true },
    ]);
    const getSwapReceipt = jest.fn(async () => ({ receipt: null, verified: false }));
    const { service, api } = setup({ pendingStore, getSwapReceipt });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    await service.refresh({ withAccount: true });
    await settle();
    expect(getSwapReceipt).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    getSwapReceipt.mockClear();
    for (let pass = 0; pass < 3; pass += 1) {
      await service.refresh({ withAccount: true });
      await settle();
    }
    // Past its first hour: once in the hour, not on every pass.
    expect(getSwapReceipt).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(30 * 60_000);
    for (let pass = 0; pass < 3; pass += 1) {
      await service.refresh({ withAccount: true });
      await settle();
    }
    expect(getSwapReceipt).toHaveBeenCalledTimes(1);
    // An hour later, its verified receipt can still settle it.
    getSwapReceipt.mockResolvedValue(VERIFIED(hash, '0x0'));
    await jest.advanceTimersByTimeAsync(31 * 60_000);
    await service.refresh({ withAccount: true });
    await settle();
    expect(getSwapReceipt).toHaveBeenCalledTimes(2);
    expect(pendingStore.load()).toEqual([]);
  });

  test('a late answer never brings back a swap whose hold has run out, or one a verified receipt ended (round 18)', async () => {
    for (const ending of ['expiry', 'verified']) {
      const hash = `0x${'6'.repeat(64)}`;
      const policy = eventPolicy();
      const receipt = { transactionHash: hash, blockNumber: '0x10', status: '0x1', from: WALLET, to: '0x5f346eee2056edfae2a98e6675f63f34702c3f68' };
      // Verified once, then the source goes quiet.
      const getSwapReceipt = jest.fn(async () => (ending === 'verified' && getSwapReceipt.mock.calls.length === 1 ? { receipt, verified: true } : { receipt: null, verified: false }));
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      let answer;
      ctx.api.buyStorage.mockImplementationOnce(async () => {
        policy.admit(ctx.service.getState().operation.id, hash);
        return new Promise((resolve) => (answer = resolve));
      });
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      const first = ctx.pendingSwapStore.load()[0];
      expect(first).toMatchObject({ swapHash: hash });
      if (ending === 'expiry') {
        // With the wallet read, a state read past the end lets it go.
        await jest.advanceTimersByTimeAsync(15 * 60_000 + 1);
        await ctx.service.refresh({ withAccount: true });
        ctx.service.getState();
      } else {
        await ctx.service.refresh({ withAccount: true });
        await settle();
      }
      expect(ctx.pendingSwapStore.load()).toEqual([]);
      // The POST times out at last: no hold comes back.
      answer({ ok: false, status: 504, data: null, message: null });
      await settle();
      expect(ctx.pendingSwapStore.load()).toEqual([]);
      ctx.askSpend.mockClear();
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      ctx.service.cancel();
    }
  });

  test('a swap the bridge gave back while the stamp list was read is not brought back by the answer (round 18)', async () => {
    const hash = `0x${'6'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let releaseList;
    ctx.api.getStamps.mockResolvedValueOnce(ok({ stamps: [] })).mockImplementationOnce(() => new Promise((resolve) => (releaseList = resolve)));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.pendingSwapStore.load()).toHaveLength(1);
    // The bridge gives the swap back (its broadcast refused) while the list is read.
    policy.release(ctx.service.getState().operation.id, hash);
    expect(ctx.pendingSwapStore.load()).toEqual([]);
    releaseList(ok({ stamps: [] }));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed' });
    expect(ctx.pendingSwapStore.load()).toEqual([]);
  });

  test("Ant's own unverified receipt saying a let-out swap reverted is disputed: held and uncertain until its verified receipt (round 18)", async () => {
    const hash = `0x${'6'.repeat(64)}`;
    const policy = eventPolicy();
    const receipt = { transactionHash: hash, blockNumber: '0x10', status: '0x0', from: WALLET, to: '0x5f346eee2056edfae2a98e6675f63f34702c3f68' };
    const getSwapReceipt = jest.fn(async () => ({ receipt: { transactionHash: hash, status: '0x0' }, verified: false }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return fail(502, 'swap xDAI for xBZZ: transaction reverted: 0x0');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true, check: 'wallet' });
    expect(ctx.pendingSwapStore.load()).toHaveLength(1);
    ctx.askSpend.mockClear();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    // The verified revert: released.
    getSwapReceipt.mockResolvedValue({ receipt, verified: true });
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.pendingSwapStore.load()).toEqual([]);
  });

  test('on an external node a lost answer holds the swap only when the write could swap (a positive cap) (round 16)', async () => {
    for (const cap of ['85000000000000000', '0']) {
      const ctx = setup({ registryMode: 'external' });
      ctx.api.getSettlementDeposit.mockResolvedValue(
        cap === '0'
          ? ok({ ...EMPTY_BOOK().data, walletBzzPlur: '1000000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000' })
          : EMPTY_BOOK()
      );
      ctx.api.topUpSettlementDeposit.mockResolvedValueOnce({ ok: false, status: 504, data: null, message: null });
      ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
      expect(ctx.pendingSwapStore.load()).toHaveLength(cap === '0' ? 0 : 1);
    }
  });

  test('a pending swap outlasts a replacement that is then rejected, and holds exactly fifteen minutes (round 15)', async () => {
    // The first top-up is approved; every request after it is rejected.
    const askSpend = jest.fn().mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    const ctx = setup({ registryMode: 'external', askSpend });
    await loseSwap(ctx);
    // Keep Longer on an existing batch, paid from xBZZ already in the wallet
    // (no swap): asked, then rejected. The failed operation is gone.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ depth: 20, days: 30, settlementDepositPlur: '0', walletBzzPlur: '68491306598400', bzzToAcquirePlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000', walletXdaiWei: '900000000000000000' })));
    ownBatch(ctx.api);
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(ctx.service.getState().operation?.check ?? null).toBeNull();
    // The swap warning stays; a top-up that needs a swap is held, unasked.
    expect(ctx.service.getState().pendingSwap).not.toBeNull();
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/may still be on its way/) });
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    // Make Bigger, needing a swap: held too, for that batch, with nothing sent.
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(ctx.service.getState().operation).toMatchObject({
      kind: 'extend',
      request: { batchId: BATCH_A, depth: 21 },
      phase: 'failed',
      error: expect.stringMatching(/swap of xDAI for xBZZ your node started may still be on its way/),
    });
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    // Still held just before fifteen minutes, free just after.
    await jest.advanceTimersByTimeAsync(15 * 60_000 - 5_000);
    expect(ctx.service.getState().pendingSwap).not.toBeNull();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(ctx.service.getState().pendingSwap).toBeNull();
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(3);
  });

  test('a kept time ahead of the clock counts from now and is kept so: a record no balance can settle still ends (round 15)', async () => {
    const future = Date.now() + 365 * 24 * 60 * 60_000;
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: null, proof: 'none', at: future },
    ]);
    const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: future, xdaiWei: '1', bzzPlur: '0', swapXdaiWei: '1' }]);
    const { service, api } = setup({ registryMode: 'external', pendingStore, pendingSwapStore });
    await settle();
    // Rewritten from now: a restart can't renew it.
    expect(pendingStore.load()[0].at).toBeLessThan(future);
    expect(pendingSwapStore.load()[0].at).toBeLessThan(future);
    api.getSettlementDeposit.mockResolvedValue(FUNDED_BOOK());
    await service.refresh({ withAccount: true });
    // Growth settles nothing here ('none'); the hold still ends. The swap,
    // with nothing saved that proves it, survives the read and ends too.
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    expect(service.getState().pendingSwap).not.toBeNull();
    await jest.advanceTimersByTimeAsync(15 * 60_000 + 1000);
    expect(service.getState().pendingDeposit).toMatchObject({ expired: true });
    expect(service.getState().pendingSwap).toBeNull();
    expect(service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: true });
    service.cancel();
  });

  test('two chequebooks pending at once: each read settles only its own (round 15)', async () => {
    const BOOK_B = '0x' + 'cd'.repeat(20);
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: '1000000000000000', proof: 'growth', at: Date.now() },
      { wallet: WALLET, chequebook: BOOK_B, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: '1000000000000000', proof: 'growth', at: Date.now() },
    ]);
    const { service, api, pendingBooks } = setup({ pendingStore });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: BOOK_B, depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' })));
    await service.refresh({ withAccount: true });
    expect(pendingBooks()).toEqual([CHEQUEBOOK]);
    expect(service.getState().pendingDeposit).toBeNull();
  });

  test('an eight-day-old unresolved record still shows its caution, expired, on its own chequebook, and holds nothing back (round 15, round 30)', async () => {
    const at = Date.now() - 8 * 24 * 60 * 60_000;
    const pendingStore = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', beforePlur: '0', requiredPlur: '1', proof: 'growth', at },
    ]);
    const { service, api } = setup({ pendingStore });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toMatchObject({ since: at, expired: true, holdUntil: null });
    await settle();
    expect(pendingStore.load()).toEqual([expect.objectContaining({ at })]);
    expect(service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    service.cancel();
  });

  test("a target top-up whose transfer the bridge let out is settled by its shortfall, not by less (round 15)", async () => {
    const spent = new Map();
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: (id) => spent.get(id) ?? null, refilledSince: () => 0n, depositUncertain: () => false };
    const { service, api } = setup({ spendPolicy });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      spent.set(service.getState().operation.id, { depositPlur: 10_000_000_000_000n });
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '9999999999999', shortfallPlur: '1', sufficientFunds: true })));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '10000000000000', shortfallPlur: '0', needsTopUp: false })));
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
  });

  test("a fresh watch superseded by another window's answers with that newer read, not the old snapshot (round 13)", async () => {
    const { service, api } = setup();
    service.watch('card', true);
    await settle();
    const releaseA = holdAccountRead(api);
    let answeredA = false;
    const watchA = service.watch('a:deposit', true, { fresh: true }).then(() => (answeredA = true));
    await settle();
    const releaseB = holdAccountRead(api);
    const watchB = service.watch('b:deposit', true, { fresh: true });
    await settle();
    // A's read answers first, but B's fresh read supersedes it: A waits for B.
    releaseA(ok(depositBody()));
    await settle();
    expect(answeredA).toBe(false);
    releaseB(FUNDED_BOOK());
    await Promise.all([watchA, watchB]);
    expect(service.getState().account).toMatchObject({ stale: false, chequebook: { deposit: '0.1' } });
    for (const key of ['card', 'a:deposit', 'b:deposit']) service.watch(key, false);
  });

  test('a legacy account read that a newer read overtook while it read the Bee API is dropped (round 13)', async () => {
    const { service, api } = setup();
    api.getSettlementDeposit.mockResolvedValueOnce(fail(404, 'Not Found'));
    let releaseWallet;
    api.getWallet.mockImplementationOnce(() => new Promise((resolve) => (releaseWallet = resolve)));
    const legacy = service.refresh({ withAccount: true });
    await settle();
    // A newer read answers while the legacy one still reads the wallet.
    api.getSettlementDeposit.mockResolvedValueOnce(FUNDED_BOOK());
    await service.watch('deposit', true, { fresh: true });
    releaseWallet(ok({ nativeTokenBalance: '1', bzzBalance: '1', walletAddress: WALLET }));
    await legacy;
    expect(service.getState().account).toMatchObject({ storage: 'available', chequebook: { deposit: '0.1' } });
    service.watch('deposit', false);
  });

  test('an old balance read can never settle a newer pending top-up (round 13)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    service.watch('card', true);
    await settle();
    // A background read already under way saw the funded book ...
    const releaseOld = holdAccountRead(api);
    void service.refresh({ withAccount: true });
    await settle();
    // ... a peer cashed a cheque since: the price reads an empty one.
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'deposit into chequebook: deposit transfer: rpc: receipt unavailable'));
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    // The old funded answer arrives after the record: it settles nothing,
    // and doesn't show as current.
    releaseOld(FUNDED_BOOK());
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    expect(service.getState().account.chequebook).toMatchObject({ deposit: '0' });
    // Check Deposit's fresh read: still empty, still pending.
    await service.watch('deposit', true, { fresh: true });
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    // The credit arrives.
    api.getSettlementDeposit.mockResolvedValue(FUNDED_BOOK());
    await service.refresh({ withAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
    service.watch('card', false);
    service.watch('deposit', false);
  });

  test('only a read started after the pending record can settle it, even one started after the price (round 13)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let releaseDuring;
    api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      // A background read starts while the write runs, before its outcome is known.
      releaseDuring = holdAccountRead(api);
      void service.refresh({ withAccount: true });
      await Promise.resolve();
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: receipt unavailable');
    });
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    releaseDuring(FUNDED_BOOK());
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    // A read started now settles it.
    api.getSettlementDeposit.mockResolvedValue(FUNDED_BOOK());
    await service.refresh({ withAccount: true, freshAccount: true });
    expect(service.getState().pendingDeposit).toBeNull();
  });

  test('a restart of Freedom keeps a pending top-up: its warning and its hold survive, until the credit shows (round 14)', async () => {
    const pendingStore = createMemoryPendingStore();
    const first = setup({ registryMode: 'external', pendingStore });
    first.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    first.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}'));
    first.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(first.service.getState().pendingDeposit).toMatchObject({ expired: false });
    expect(pendingStore.load()).toEqual([
      expect.objectContaining({ wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1000000000000000', beforePlur: '0', requiredPlur: '1000000000000000', proof: 'growth', at: expect.any(Number) }),
    ]);
    first.service.dispose();

    // Freedom starts again against the same node, which still reads zero.
    const again = setup({ registryMode: 'external', pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    await again.service.watch('deposit', true, { fresh: true });
    expect(again.service.getState().pendingDeposit).toEqual({ amountPlur: '1000000000000000', since: expect.any(Number), until: expect.any(Number), expired: false, landed: false, confirmedAt: null, awaitingRead: false, readAt: expect.any(Number), holdUntil: expect.any(Number), confirmed: null });
    expect(again.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME })).toMatchObject({ ok: false, error: expect.stringMatching(/may still be on its way/) });
    expect(again.askSpend).not.toHaveBeenCalled();
    // The credit shows: settled, and the kept record goes too.
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_BOOK());
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().pendingDeposit).toBeNull();
    expect(pendingStore.load()).toEqual([]);
    again.service.watch('deposit', false);
  });

  test("the app keeps pending top-ups in the profile's settings, as antPendingTopUps", () => {
    const saved = [];
    let settings = { antPendingTopUps: [{ wallet: WALLET }] };
    const store = createPendingTopUpSettingsStore({
      loadSettings: () => settings,
      saveSettings: (patch) => {
        saved.push(patch);
        settings = { ...settings, ...patch };
        return true;
      },
    });
    expect(store.load()).toEqual([{ wallet: WALLET }]);
    expect(store.save([])).toBe(true);
    expect(saved).toEqual([{ antPendingTopUps: [] }]);
    settings = { antPendingTopUps: 'junk' };
    expect(store.load()).toEqual([]);
  });

  test('a kept record that is unreadable, or long past its hold, is dropped on start', () => {
    const pendingStore = createMemoryPendingStore([
      { wallet: 'nope', chequebook: CHEQUEBOOK, at: Date.now() },
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', beforePlur: '0', requiredPlur: '1', proof: 'growth', at: Date.now() - 8 * 24 * 60 * 60_000 },
    ]);
    const { service } = setup({ pendingStore });
    expect(service.arm({ kind: 'deposit' }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test('a refill of Ant\'s own raises what settles the record: the amount plus the refill; an uncertain send leaves only the time limit (round 14)', async () => {
    for (const evidence of ['refill', 'uncertain']) {
      const spent = new Map();
      const spendPolicy = {
        open: jest.fn(),
        pause: jest.fn(),
        close: jest.fn(),
        spent: (id) => spent.get(id) ?? null,
        // The refill was admitted before the top-up was chosen, none since its hold.
        refilledSince: (since) => (evidence === 'refill' && since < Date.now() - 60_000 ? 10_000_000_000_000n : 0n),
        depositUncertain: () => evidence === 'uncertain',
      };
      const { service, api } = setup({ spendPolicy });
      const book = (depositPlur) => ok(depositBody({ depositPlur, shortfallPlur: '0', needsTopUp: depositPlur === '0', walletBzzPlur: '20000000000000', bzzToAcquirePlur: '0', walletXdaiWei: '900000000000000000', swapInputWei: '0', xdaiRequiredWei: '15000000000000000', xdaiToSendWei: '0', sufficientFunds: true }));
      api.getSettlementDeposit.mockResolvedValue(book('0'));
      api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        spent.set(service.getState().operation.id, { depositPlur: 10_000_000_000_000n });
        api.getSettlementDeposit.mockResolvedValue(book('10000000000000'));
        return fail(502, 'deposit into chequebook: deposit transfer: Freedom refused the transaction: Not the deposit that was approved');
      });
      service.arm({ kind: 'deposit', amountPlur: '10000000000000' }, { sender: CHROME });
      await settle();
      expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
      // Grown by the amount plus the refill.
      api.getSettlementDeposit.mockResolvedValue(book('20000000000000'));
      await service.refresh({ withAccount: true, freshAccount: true });
      if (evidence === 'refill') expect(service.getState().pendingDeposit).toBeNull();
      else expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    }
  });

  test('a later completed top-up, here an already-full one, does not clear a pending record (round 14)', async () => {
    const { service, api, pendingBooks } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, 'read settlement deposit: rpc: limit exceeded'));
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(15 * 60_000 + 1000);
    // A target top-up on a full book, after the hold: done at once.
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '20000000000000', shortfallPlur: '0', needsTopUp: false })));
    service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
    // Not grown by the pending amount since it was priced (0 → 0.002): kept,
    // and still shown as the caution, not only in the store.
    expect(pendingBooks()).toEqual([CHEQUEBOOK]);
    expect(service.getState().pendingDeposit).toMatchObject({ expired: true });
  });

  test('a read answers with the balance as of when it was asked, not when it answered (round 14)', async () => {
    const { service, api } = setup();
    const release = holdAccountRead(api);
    const asked = Date.now();
    const reading = service.refresh({ withAccount: true });
    await jest.advanceTimersByTimeAsync(5_000);
    release(FUNDED_BOOK());
    await reading;
    expect(service.getState().account.readAt).toBeLessThan(asked + 1_000);
  });

  test("an older read released after the price, while the approval is open, doesn't show over it (round 14)", async () => {
    let approve;
    const { service, api } = setup({ askSpend: jest.fn(() => new Promise((resolve) => (approve = resolve))) });
    // Started before the price: it saw a funded book.
    const releaseOld = holdAccountRead(api);
    void service.refresh({ withAccount: true });
    await settle();
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation.phase).toBe('approving');
    releaseOld(FUNDED_BOOK());
    await settle();
    expect(service.getState().account.chequebook).toMatchObject({ deposit: '0' });
    approve({ approved: false, code: 'USER_REJECTED' });
    await settle();
  });

  test('the record notes the read sequence: a read that entered before the failure cannot settle it, even with the fresh read held (round 14)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let releaseDuring;
    let releaseHealth;
    api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      // A background deposit read enters while the write runs.
      const before = api.getSettlementDeposit.mock.calls.length;
      releaseDuring = holdAccountRead(api);
      void service.refresh({ withAccount: true });
      for (let i = 0; i < 50 && api.getSettlementDeposit.mock.calls.length === before; i += 1) await Promise.resolve();
      expect(api.getSettlementDeposit.mock.calls.length).toBe(before + 1);
      // The failure's own fresh read waits at its health check.
      api.getHealth.mockImplementationOnce(() => new Promise((resolve) => (releaseHealth = resolve)));
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}');
    });
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    // The read that entered before the failure answers with the credit.
    releaseDuring(FUNDED_BOOK());
    await settle();
    expect(service.getState().pendingDeposit).toMatchObject({ expired: false });
    releaseHealth(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' }));
    await settle();
  });

  test('a resize the chain reports for another batch is not this one (round 12)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(api);
    api.getChainBatch = jest.fn(async () => ok({ batchID: 'ee'.repeat(32), depth: 21 }));
    api.extendStorage.mockResolvedValueOnce(
      fail(502, 'resize storage: rpc: Chain request failed: all sources down')
    );
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', uncertain: true });
  });

  test('an account read that fails after a good one marks the snapshot stale, and keeps its read time (round 12)', async () => {
    const { service, api } = setup();
    service.watch('screen', true);
    await settle();
    const { readAt } = service.getState().account;
    expect(service.getState()).toMatchObject({ accountError: false, account: { stale: false, readAt: expect.any(Number) } });
    api.getSettlementDeposit.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(1000);
    await service.refresh({ withAccount: true });
    expect(service.getState()).toMatchObject({ accountError: true, account: { stale: true, readAt } });
    service.watch('screen', false);
  });

  // An account read held until the test releases it.
  function holdAccountRead(api) {
    let release;
    api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    return (res) => release(res);
  }
  const FUNDED_BOOK = () => ok(depositBody({ depositPlur: '1000000000000000', needsTopUp: false, shortfallPlur: '0' }));

  test('a fresh watch reads the account at once, and a read started before it can no longer answer (round 13)', async () => {
    const { service, api } = setup();
    service.watch('card', true);
    await settle();
    // A read already under way when the deposit screen opens: it saw the empty book.
    const releaseOld = holdAccountRead(api);
    void service.refresh({ withAccount: true });
    await settle();
    api.getSettlementDeposit.mockResolvedValueOnce(FUNDED_BOOK());
    await service.watch('deposit', true, { fresh: true });
    expect(service.getState().account).toMatchObject({ stale: false, chequebook: { deposit: '0.1' } });
    releaseOld(ok(depositBody()));
    await settle();
    // The older zero never replaces the newer read.
    expect(service.getState().account).toMatchObject({ stale: false, chequebook: { deposit: '0.1' } });
    service.watch('card', false);
    service.watch('deposit', false);
  });

  test('a fresh check that could not read keeps saying so when an older read answers, until a new read does (round 13)', async () => {
    const { service, api } = setup();
    service.watch('card', true);
    await settle();
    const releaseOld = holdAccountRead(api);
    void service.refresh({ withAccount: true });
    await settle();
    // The deposit screen opens while the chain can't be read.
    api.getHealth.mockResolvedValue(fail(503, 'chain unavailable'));
    await jest.advanceTimersByTimeAsync(10_000);
    await service.watch('deposit', true, { fresh: true });
    expect(service.getState()).toMatchObject({ accountError: true, account: { stale: true } });
    // The read started before the check answers an empty book: it no longer
    // counts; the snapshot from before stays, as last known.
    releaseOld(ok(depositBody()));
    await settle();
    expect(service.getState()).toMatchObject({ accountError: true, account: { stale: true, chequebook: { deposit: '0.001', needsTopUp: false } } });
    // A read started afterwards answers: current again.
    api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' }));
    api.getSettlementDeposit.mockResolvedValueOnce(FUNDED_BOOK());
    await jest.advanceTimersByTimeAsync(10_000);
    await service.refresh({ withAccount: true });
    expect(service.getState()).toMatchObject({ accountError: false, account: { stale: false, chequebook: { deposit: '0.1' } } });
    service.watch('card', false);
    service.watch('deposit', false);
  });

  test("a buy's settlement expires on its own after two minutes (round 9)", async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const { service, api } = setup({ spendPolicy });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = service.getState().operation.id;
    expect(spendPolicy.openSettlement).toHaveBeenCalledWith(`settle:${id}`, expect.objectContaining({ depositPlur: 10_000_000_000_000n }));
    expect(spendPolicy.close).not.toHaveBeenCalledWith(`settle:${id}`);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(spendPolicy.close).toHaveBeenCalledWith(`settle:${id}`);
  });

  test('a delayed older quote across a confirmation is never shown or asked about (rounds 3-4)', async () => {
    const panel = deferredPanel();
    const { service, api, getTransactionStatus } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    expect(service.getState().operation.phase).toBe('awaiting-funds');
    service.trackFundingTx('0x' + 'cd'.repeat(32));
    // The next read is slow and sees a higher, unfunded price.
    let late;
    api.getStorageQuote.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // The payment confirms; the fresh read is held too.
    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    let fresh;
    api.getStorageQuote.mockReturnValueOnce(new Promise((resolve) => (fresh = resolve)));
    await jest.advanceTimersByTimeAsync(4_000);
    expect(fresh).toBeDefined();
    // The older, higher read answers first: no second ask, no stored quote from it.
    late(ok(quoteBody({ swapInputWei: '500000000000000000', xdaiRequiredWei: '515000000000000000', xdaiToSendWei: '515000000000000000' })));
    await settle();
    expect(panel.asks).toHaveLength(1);
    expect(service.getState().operation.quote?.xdaiToSendWei).not.toBe('515000000000000000');
    // Then the fresh, funded one buys.
    listBoughtBatchAsUsable(api);
    fresh(ok(funded()));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(panel.asks).toHaveLength(1);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('a higher price while a payment is pending asks without "needs more" (round 4)', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    service.trackFundingTx('0x' + 'ab'.repeat(32));
    api.getStorageQuote.mockResolvedValue(ok(quoteBody({ swapInputWei: '500000000000000000', xdaiRequiredWei: '515000000000000000', xdaiToSendWei: '515000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(panel.asks).toHaveLength(2);
    expect(panel.asks[1].request.toSend).toBeNull();
  });

  test('a version read held across a confirmation never revives the old price in the panel (round 4)', async () => {
    const panel = deferredPanel();
    const { service, api, getTransactionStatus } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    service.trackFundingTx('0x' + 'ee'.repeat(32));
    // A higher, unfunded price needs another approval; its version read is held.
    let health;
    api.getHealth.mockReturnValueOnce(new Promise((resolve) => (health = resolve)));
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody({ swapInputWei: '500000000000000000', xdaiRequiredWei: '515000000000000000', xdaiToSendWei: '515000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(health).toBeDefined();
    // The payment confirms and the fresh read is held; then the old version read answers.
    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    let fresh;
    api.getStorageQuote.mockReturnValueOnce(new Promise((resolve) => (fresh = resolve)));
    await jest.advanceTimersByTimeAsync(4_000);
    health(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' }));
    await settle();
    expect(panel.asks).toHaveLength(1);
    listBoughtBatchAsUsable(api);
    fresh(ok(funded()));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(panel.asks).toHaveLength(1);
    expect(service.getState().operation.phase).toBe('done');
  });

  test('a payer read that fails on a retry after a possible swap says an earlier attempt may have spent (round 4)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    api.getAddresses.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/couldn't confirm which wallet/) });
    expect(service.getState().operation.error).toMatch(/may already have swapped/);
    expect(service.getState().operation.error).not.toMatch(/nothing was sent|Nothing was spent/i);
  });

  test('a funded quote that runs into a 409 keeps the payment tracked, and its confirmation shows what is missing (round 3)', async () => {
    const { service, api, getTransactionStatus } = setup();
    api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    service.trackFundingTx('0x' + 'ef'.repeat(32));
    // The node sees the payment and quotes funded; another client's buy gets a 409.
    api.getStorageQuote.mockResolvedValueOnce(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation.phase).toBe('quoting');
    // The other client spent part of it: a shortfall, hidden while the payment is pending...
    api.getStorageQuote.mockResolvedValue(ok(quoteBody({ xdaiToSendWei: '20000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation.phase).toBe('quoting');
    // ...and shown once the payment confirms: the tracking survived the write.
    getTransactionStatus.mockResolvedValue({ status: 'confirmed' });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(service.getState().operation).toMatchObject({ phase: 'awaiting-funds', quote: { xdaiToSendWei: '20000000000000000' } });
  });

  test('a node switched during the last batch read gets no extension write (round 2)', async () => {
    const { service, api } = setup();
    let url = 'http://node-a';
    api.currentNodeUrl = jest.fn(() => url);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const listed = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20 }] });
    let answerLast = null;
    // Node A lists the batch; the read right before the write waits.
    api.getStamps.mockImplementation(() =>
      service.getState().operation?.phase === 'executing' ? new Promise((resolve) => (answerLast = resolve)) : Promise.resolve(listed)
    );
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(answerLast).not.toBeNull();
    // Another node answers now; A's list still names the batch.
    url = 'http://node-b';
    answerLast(listed);
    await settle();
    expect(api.extendStorage).not.toHaveBeenCalled();
    expect(service.getState().operation.phase).toBe('failed');
  });

  test('on an external node, a deposit that dropped after its swap ("deposit into chequebook") is not tried again (round 2)', async () => {
    const { service, api } = setup({ registryMode: 'external' });
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ needsTopUp: true, walletXdaiWei: '900000000000000000', swapInputWei: '85000000000000000', gasReserveWei: '15000000000000000', xdaiRequiredWei: '100000000000000000', xdaiToSendWei: '0', sufficientFunds: true }))
    );
    api.topUpSettlementDeposit.mockResolvedValue(fail(502, 'deposit into chequebook: read wallet xBZZ: http: connection closed'));
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    // Any swap it needed was mined before this read: its xBZZ is in the
    // wallet, and a new price counts it (round 13).
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      uncertain: false,
      error: expect.stringMatching(/dropped after your Swarm node swapped any xDAI it needed for xBZZ\. That xBZZ is in your node wallet, and trying again only swaps what is still missing\.$/),
    });
  });

  test("an extension is paid only on the node that lists the batch: another node's quote for it never becomes a write", async () => {
    const { service, api } = setup();
    // Node A lists the batch; the operation waits for funds.
    ownBatch(api);
    api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(service.getState().operation.phase).toBe('awaiting-funds');
    // Now node B answers: it quotes the batch, funded, but doesn't list it.
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(api.extendStorage).not.toHaveBeenCalled();
    expect(service.getState().operation.phase).toBe('failed');
  });

  test('the version is read again right before the write: a node rolled back to v0.5.79 gets none', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    // The ask saw v0.5.81; the same endpoint serves v0.5.79, same wallet, by the write.
    api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.79' }));
    panel.asks[0].resolve({ approved: true });
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
    expect(service.getState().operation.phase).toBe('failed');
  });

  test("Reject in the panel ends the purchase: nothing written, no budget opened, its outcome cancelled", async () => {
    const panel = deferredPanel();
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), spent: jest.fn(() => null) };
    const { service, api } = setup({ askSpend: panel.askSpend, spendPolicy });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const id = service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME }).state.operation.id;
    await settle();
    expect(service.getState().operation.phase).toBe('approving');
    panel.asks[0].resolve({ approved: false, code: 'USER_REJECTED' });
    await settle();
    expect(service.getState().operation).toBeNull();
    expect(service.outcomeOf(id)).toMatchObject({ phase: 'cancelled' });
    expect(api.buyStorage).not.toHaveBeenCalled();
    expect(spendPolicy.open).not.toHaveBeenCalled();
  });

  test('a cancel, or another purchase chosen, withdraws the open ask; a late approval then spends nothing', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.cancel()).toMatchObject({ ok: true, state: { operation: null } });
    expect(panel.asks[0].request.signal.aborted).toBe(true);
    panel.asks[0].resolve({ approved: true });
    await settle();
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    service.arm({ kind: 'buy', planId: 'plus' }, { sender: CHROME });
    expect(panel.asks[1].request.signal.aborted).toBe(true);
    panel.asks[1].resolve({ approved: true });
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
    service.dispose();
    expect(panel.asks[2].request.signal.aborted).toBe(true);
  });

  test('an extension and a deposit show what they buy and what they cost', async () => {
    const asked = [];
    const { service, api } = setup({ askSpend: rejectAll(asked) });
    // The extension acquires only its own price (no deposit rides along).
    api.getStorageQuote.mockResolvedValue(ok(funded({ depth: 22, days: 90, settlementDepositPlur: '0', bzzToAcquirePlur: '68491306598400' })));
    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 90, depth: 22 }, { sender: CHROME });
    await settle();
    expect(asked[0]).toMatchObject({ action: 'extend', batch: BATCH_A, days: 90, size: usableBytesForDepth(22), price: '68491306598400', deposit: null });
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody()));
    service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(asked[1]).toMatchObject({ action: 'deposit', price: null, deposit: '10000000000000', cost: '700000000000000', reserve: '15000000000000000' });
    const AMOUNT = '1000000000000000';
    api.getNode.mockResolvedValue(ok({ beeMode: 'light', settlement: { supported: true, swapSwitch: true } }));
    // A chosen 0.1 xBZZ from an empty wallet acquires all of it, priced for it.
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ needsTopUp: true, walletXdaiWei: '0', bzzToAcquirePlur: AMOUNT, swapInputWei: '7000000000000000', xdaiRequiredWei: '22000000000000000', xdaiToSendWei: '22000000000000000' }))
    );
    service.arm({ kind: 'deposit', amountPlur: AMOUNT }, { sender: CHROME });
    await settle();
    expect(asked[2]).toMatchObject({ action: 'deposit', deposit: AMOUNT, cost: '7000000000000000', reserve: '15000000000000000' });
    expect(api.extendStorage).not.toHaveBeenCalled();
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  // Codex's finding 3: Ant v0.5.79 answers a swap input, but prices the
  // target whatever the amount and ignores the cap on the write.
  test('an Ant before v0.5.80 (its real v0.5.79 answer): nothing asked, nothing written', async () => {
    const askSpend = jest.fn(async () => ({ approved: true }));
    const { service, api } = setup({ askSpend });
    api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.79' }));
    api.getNode.mockResolvedValue(ok({ beeMode: 'light', settlement: { supported: true, swapSwitch: true } }));
    api.getSettlementDeposit.mockResolvedValue(
      // Ant v0.5.79 at its target with a full book: wallet-only funding, every pricing field zero.
      ok(depositBody({ needsTopUp: false, depositPlur: '10000000000000', shortfallPlur: '0', walletXdaiWei: '900000000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0', xdaiToSendWei: '0', sufficientFunds: false }))
    );
    service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining('Ant 0.5.80 or newer') });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining('Ant 0.5.80 or newer') });
    expect(askSpend).not.toHaveBeenCalled();
    expect(api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(api.buyStorage).not.toHaveBeenCalled();
  });

  test("an approval opens the chain bridge's budget, per component; the operation's end closes it", async () => {
    const spendPolicy = { open: jest.fn(), close: jest.fn() };
    const { service, api } = setup({ spendPolicy });
    listBoughtBatchAsUsable(api);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const [opId, budget] = spendPolicy.open.mock.calls[0];
    expect(budget).toEqual({
      wallet: WALLET,
      chequebook: null,
      swapXdaiWei: 432000000000000000n,
      gasWei: 15000000000000000n,
      storagePlur: 68491306598400n,
      depositPlur: 10000000000000n,
      batch: { action: 'buy', depth: 20, newDepth: null, perChunk: 65318400n, batchId: null, immutable: true },
      exactDeposit: false,
    });
    expect(service.getState().operation.phase).toBe('done');
    // The operation's budget closes at its end; only a settlement budget may follow (openSettlement).
    expect(spendPolicy.close).toHaveBeenCalledWith(opId);
  });
});
